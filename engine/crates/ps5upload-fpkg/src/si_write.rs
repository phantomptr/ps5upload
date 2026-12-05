//! The install-metadata (SI) segment: the chunk CRCs, the NAPS metric records and the
//! trailing STORED ZIP. The PlayGo tables are [`crate::playgo`]'s.
//!
//! The header fields and the member order are the samples'. `naps_meta_18` is the AES-128-XTS TLV
//! metric blob whose key material is fixed across packages.

use crate::crypto::{sha3, XtsKeys};
use crate::keys;
use crate::naps::UBLOCK;
use crate::xts::Xts;
use crate::{format_err, Result, BLOCK};

/// The 64 KiB CRC reduction over the mount image, little-endian per block.
pub fn chunk_crc(mount_image: &[u8]) -> Vec<u8> {
    let blocks = mount_image.len().div_ceil(BLOCK as usize);
    let mut out = Vec::with_capacity(blocks * 4);
    for i in 0..blocks {
        let at = i * BLOCK as usize;
        let end = (at + BLOCK as usize).min(mount_image.len());
        out.extend_from_slice(&crate::crypto::crc32c(&mount_image[at..end]).to_le_bytes());
    }
    out
}

/// One record of the PlayGo install descriptor `naps_meta_300/301/302/308` (and the
/// `pgpl`/`pgil`/`pgpi`/`pgpu` records of `naps_meta_18`): a chunk id and the stored range of the
/// inner image its data occupies, `(id, offset, length)`.
pub type PgRecord = (u64, u64, u64);

/// The id of the descriptor's last record, the range from the zeros after the data to the
/// end of the stored image (the metadata among it).
pub const META_CHUNK: u64 = 0x3E9;

/// `naps_meta_300/301/302/308`: three `u64` (zero, zero, the first record's offset) and a
/// `(id, offset, length)` record per range, little-endian.
///
/// Publishing Tools 2.79's packages (It Takes Two, Uncharted) carry a record per PlayGo
/// chunk past 0 (its placeholder's 64 KiB unit) and the [`META_CHUNK`] record from the unit of
/// the zeros after the data to the image's end, all in stored offsets. Ours carried the
/// [`META_CHUNK`] record alone, at the mount's size less 64 KiB, which for a compressed image is
/// past the stored image's end.
pub fn naps_meta_300(records: &[PgRecord]) -> Vec<u8> {
    let mut d = Vec::with_capacity(24 + records.len() * 24);
    d.extend_from_slice(&0u64.to_le_bytes());
    d.extend_from_slice(&0u64.to_le_bytes());
    d.extend_from_slice(&records.first().map_or(0, |r| r.1).to_le_bytes());
    for (id, at, len) in records {
        d.extend_from_slice(&id.to_le_bytes());
        d.extend_from_slice(&at.to_le_bytes());
        d.extend_from_slice(&len.to_le_bytes());
    }
    d
}

/// The descriptor's records from where the placeholders' data and the tail sit: one per
/// placeholder `(chunk, first stored byte, end)`, in chunk order and widened to whole 64 KiB
/// units, then [`META_CHUNK`] from `tail_at` (rounded down to its unit) to `image_len`.
pub fn pg_records(placeholders: &[(u16, u64, u64)], tail_at: u64, image_len: u64) -> Vec<PgRecord> {
    let mut out: Vec<PgRecord> = placeholders
        .iter()
        .map(|&(k, at, end)| {
            let at = at / BLOCK * BLOCK;
            let end = end.max(at + 1).next_multiple_of(BLOCK);
            (u64::from(k), at, end - at)
        })
        .collect();
    out.sort_by_key(|r| r.0);
    let tail = (tail_at / BLOCK * BLOCK).min(image_len.saturating_sub(BLOCK));
    out.push((META_CHUNK, tail, image_len - tail));
    out
}

/// [`pg_records`] for a compressed image: the placeholders' stored bytes and the first
/// block past the data (the zeros', else the metadata's).
pub fn kraken_pg_records(
    image: &crate::kraken_image::KrakenImage,
    plan: &crate::plan::Plan,
) -> Vec<PgRecord> {
    use crate::kraken_image::Owner;
    let mut spans: std::collections::BTreeMap<u16, (u64, u64)> = Default::default();
    let mut tail_at = image.image_len;
    for b in &image.blocks {
        match b.owner {
            Owner::File(afid) => {
                let path = &plan.files[plan.afid_order[afid]].path;
                if let Some(k) = crate::playgo::placeholder_index(path) {
                    let e = spans.entry(k).or_insert((u64::MAX, 0));
                    e.0 = e.0.min(b.stored_at);
                    e.1 = e.1.max(b.stored_at + b.stored_len());
                }
            }
            _ => tail_at = tail_at.min(b.stored_at),
        }
    }
    let placeholders: Vec<(u16, u64, u64)> =
        spans.into_iter().map(|(k, (a, e))| (k, a, e)).collect();
    pg_records(&placeholders, tail_at, image.image_len)
}

/// [`pg_records`] for an uncompressed image of `inner_size` bytes, where each file sits
/// at its on-disk offset.
pub fn plan_pg_records(plan: &crate::plan::Plan, inner_size: u64) -> Vec<PgRecord> {
    let placeholders: Vec<(u16, u64, u64)> = plan
        .files
        .iter()
        .filter_map(|f| {
            let k = crate::playgo::placeholder_index(&f.path)?;
            Some((k, f.on_disk_offset, f.on_disk_offset + f.size))
        })
        .collect();
    let tail = plan.data_end.next_multiple_of(BLOCK);
    pg_records(&placeholders, tail, inner_size.max(BLOCK))
}

/// One record of the `naps_meta_18` TLV stream: the tag bytes reversed, a version byte,
/// three zero bytes, a little-endian u64 length and the payload.
fn tlv(out: &mut Vec<u8>, tag: &[u8; 4], payload: &[u8]) {
    tlv_v(out, tag, 1, payload);
}

/// [`tlv`] with the record's version byte given.
fn tlv_v(out: &mut Vec<u8>, tag: &[u8; 4], version: u8, payload: &[u8]) {
    out.extend_from_slice(&[tag[3], tag[2], tag[1], tag[0], version, 0, 0, 0]);
    out.extend_from_slice(&(payload.len() as u64).to_le_bytes());
    out.extend_from_slice(payload);
}

/// What `naps_meta_18` records of a block's logical bytes: their `SHA3-256` (`ihsh`), an
/// Adler-style checksum (`ihsh`'s first eight bytes) and a rolling hash (`rhsh`). Measured on
/// Publishing Tools 2.79's It Takes Two package, every one of 822 file blocks checked, with the
/// reductions LibProsperoPkg's `ProsperoNapsMeta.ComputeInputReductions` writes.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct Integrity {
    pub digest: [u8; 32],
    pub checksum: u64,
    pub rolling: u64,
}

impl Integrity {
    pub fn of(bytes: &[u8]) -> Self {
        let (checksum, rolling) = reductions(bytes);
        Self {
            digest: sha3(bytes),
            checksum,
            rolling,
        }
    }
}

/// The checksum and the rolling hash of [`Integrity`]: over the first 64 KiB a byte sum `s` and
/// the sum of its running values `w`, in 64 bits; the checksum carries on over the rest in 32 bits
/// and is `s | (len + w) << 32`, the rolling hash `s ^ (w + (64 KiB - n) * s) << 25` over the
/// first 64 KiB alone (`n` of its bytes present).
pub fn reductions(bytes: &[u8]) -> (u64, u64) {
    let n = bytes.len().min(BLOCK as usize);
    let (mut sum, mut weighted) = (0u64, 0u64);
    for &b in &bytes[..n] {
        sum = sum.wrapping_add(u64::from(b));
        weighted = weighted.wrapping_add(sum);
    }
    let padded = weighted.wrapping_add((BLOCK - n as u64).wrapping_mul(sum));
    let (mut s32, mut w32) = (sum as u32, weighted as u32);
    for &b in &bytes[n..] {
        s32 = s32.wrapping_add(u32::from(b));
        w32 = w32.wrapping_add(s32);
    }
    let high = (bytes.len() as u32).wrapping_add(w32);
    (
        u64::from(s32) | u64::from(high) << 32,
        sum ^ padded.wrapping_shl(25),
    )
}

/// One `naps_meta_18` block-map entry.
#[derive(Debug, Clone)]
pub struct Block {
    /// Where its stored bytes start in the image, and how many.
    pub co: u64,
    pub cs: u32,
    /// Its logical length.
    pub ps: u32,
    /// The even and odd halves' stored lengths.
    pub c0: u32,
    pub c1: u32,
    pub flag: u32,
    /// The owning file's afid index (for file blocks).
    pub owner: Option<usize>,
    /// The block's logical offset in the mount.
    pub logical: u64,
    /// What the block's bytes reduce to; `None` where the writer never held them (an
    /// uncompressed image's file spans).
    pub integrity: Option<Integrity>,
}

/// An `i2ob` flag word: `0x4000_0000`, the even half's kind at bits 16–19 and the odd
/// half's at 20–23. Read off Publishing Tools 2.79's map (It Takes Two, Uncharted), against each
/// block's descriptor record: an even half is `9` raw, `5` LZ, `7` LZ with delta literals, `1` a
/// bare entropy array; an odd one `9` raw, `4` LZ, `6` LZ with delta literals, `1` an entropy
/// array, `0` absent.
pub fn half_flags(even: (bool, bool), odd: Option<(bool, bool)>) -> u32 {
    let even = match even {
        (false, _) => 9,
        (true, false) => 5,
        (true, true) => 7,
    };
    let odd = match odd {
        None => 0,
        Some((false, _)) => 9,
        Some((true, false)) => 4,
        Some((true, true)) => 6,
    };
    0x4000_0000 | odd << 20 | even << 16
}

/// A compressed image's block map: each block where its compressed bytes are, with the even
/// and odd halves' stored lengths and kinds (see [`half_flags`]).
pub fn kraken_blocks(image: &crate::kraken_image::KrakenImage) -> Vec<Block> {
    use crate::kraken_image::Owner;
    image
        .blocks
        .iter()
        .map(|b| {
            let even = (b.halves[0].1, b.delta[0]);
            let odd = b.halves.get(1).map(|h| (h.1, b.delta[1]));
            Block {
                co: b.stored_at,
                cs: b.stored_len() as u32,
                ps: b.len,
                c0: b.halves[0].0,
                c1: b.halves.get(1).map_or(0, |h| h.0),
                flag: half_flags(even, odd),
                owner: match b.owner {
                    Owner::File(afid) => Some(afid),
                    _ => None,
                },
                logical: b.logical,
                integrity: Some(b.integrity),
            }
        })
        .collect()
}

/// What the metric blob needs from the inner image: a digest per stored 64 KiB block and one
/// per content file. Both are computed while the image streams out, so the blob can be
/// built for a package too large to hold in memory.
pub struct InnerDigests {
    /// `SHA3-256` of each stored 64 KiB block of the image, in order — the `obdg` table.
    pub blocks: Vec<[u8; 32]>,
    pub files: Vec<[u8; 32]>,
}

impl InnerDigests {
    /// Digests of an image already in memory, in afid order as `files` lists it. A file's digest
    /// is over the bytes the image holds for it, which sit at its physical offset — the logical
    /// one names a position in the mount, not in the image.
    pub fn of_image(image: &[u8], files: &[(u64, u64, u64)]) -> Self {
        let files = files
            .iter()
            .map(|(_, on_disk, size)| {
                let at = (*on_disk as usize).min(image.len());
                let end = (at + *size as usize).min(image.len());
                sha3(&image[at..end])
            })
            .collect();
        Self {
            blocks: image.chunks(BLOCK as usize).map(sha3).collect(),
            files,
        }
    }
}

/// What [`naps_meta_18`] records of each file and of the image beside the block map.
pub struct Meta18Inputs<'a> {
    pub digests: &'a InnerDigests,
    /// The metadata region's logical bytes.
    pub meta: &'a [u8],
    /// The inner files in afid order `(path, offset, size)`.
    pub files: &'a [(String, u64, u64)],
    /// By afid: whether the file is an executable (see `plan::is_module_header`).
    pub modules: &'a [bool],
    pub meta_base: u64,
    /// The PlayGo install descriptor (see [`naps_meta_300`]).
    pub pg: &'a [PgRecord],
    /// The CRC-32C of each stored 64 KiB block of the inner image as the package holds it,
    /// little-endian (the PlayGo CRC table's entries for those blocks).
    pub obcc: &'a [u8],
}

/// The `naps_meta_18.dat` metric blob of an uncompressed image of `inner_size` bytes: one
/// map entry per file, then the zeros before the metadata, then the metadata.
pub fn naps_meta_18(inner_size: u64, data_end: u64, inputs: &Meta18Inputs) -> Result<Vec<u8>> {
    let mut blocks: Vec<Block> = Vec::new();
    let flat = |co: u64, ps: u32, flag: u32, owner: Option<usize>, integrity| Block {
        co,
        cs: ps,
        ps,
        c0: ps,
        c1: 0,
        flag,
        owner,
        logical: co,
        integrity,
    };
    for (i, (_, offset, size)) in inputs.files.iter().enumerate() {
        if *size == 0 {
            continue;
        }
        let cs = (*size).min(u32::MAX as u64) as u32;
        blocks.push(flat(*offset, cs, 0x4009_0000, Some(i), None));
    }
    let zeros = vec![0u8; UBLOCK as usize];
    let hole_start = data_end.div_ceil(UBLOCK) * UBLOCK;
    let mut at = hole_start;
    while at < inputs.meta_base {
        let ps = UBLOCK.min(inputs.meta_base - at) as u32;
        let integrity = Integrity::of(&zeros[..ps as usize]);
        blocks.push(flat(at, ps, 0x4009_0000, None, Some(integrity)));
        at += UBLOCK;
    }
    let mut at = inputs.meta_base;
    while at < inner_size {
        let ps = UBLOCK.min(inner_size - at) as u32;
        let from = (at - inputs.meta_base) as usize;
        let integrity = inputs.meta.get(from..from + ps as usize).map(Integrity::of);
        blocks.push(flat(at, ps, 0x4009_0000, None, integrity));
        at += UBLOCK;
    }
    naps_meta_18_blocks(inner_size, inner_size, &blocks, inputs)
}

/// The `naps_meta_18.dat` metric blob over an explicit block map, laid out as Publishing Tools
/// 2.79 writes it (measured on its It Takes Two and Uncharted packages): `phdr`, `file`
/// (version 2), `ftyp`, two `ibcl`, `i2ob`, `i2op`, `ihsh`, `rhsh`, `fstr`, `twek`, `obdg`,
/// `obcc`, the four PlayGo descriptor copies, `gitt`, `gith` and the 16-byte pad, in the clear.
/// `stored_size` is the image as stored and `mount_size` the mount it expands to.
///
/// What it cannot reproduce: Publishing Tools marks a few blocks of its own Kraken output with
/// `0x8` in the `i2ob` flag's top nibble and a 1 in the second `ibcl` (9 of 173,643 blocks in
/// It Takes Two); what decides it is its encoder's, so every block here carries the ordinary
/// `0x4` and a 0, as LibProsperoPkg writes them.
pub fn naps_meta_18_blocks(
    stored_size: u64,
    mount_size: u64,
    blocks: &[Block],
    inputs: &Meta18Inputs,
) -> Result<Vec<u8>> {
    let stored_blocks = stored_size.div_ceil(BLOCK) as u32;
    let files = inputs.files;
    let mut out: Vec<u8> = Vec::with_capacity(4096);

    // phdr: {1, 0x50, stored blocks, UBLOCK, 1, 0x10000}.
    {
        let mut p = Vec::with_capacity(0x18);
        for value in [1u32, 0x50, stored_blocks, UBLOCK as u32, 1, BLOCK as u32] {
            p.extend_from_slice(&value.to_le_bytes());
        }
        tlv(&mut out, b"phdr", &p);
    }

    // Where each block's PlayGo chunk is: a placeholder's, chunk 0 for the rest of the files,
    // the descriptor's last record for the zeros and the metadata.
    let chunk_of = |owner: Option<usize>| -> u64 {
        match owner {
            Some(i) => crate::playgo::placeholder_index(&files[i].0).map_or(0, u64::from),
            None => META_CHUNK,
        }
    };
    // The files that own blocks (an empty file owns none and is not listed), each with its
    // first block and block count, then the metadata pseudo-file over the blocks at or past the
    // metadata base.
    let mut spans: Vec<Option<(usize, usize)>> = vec![None; files.len()];
    let mut meta_span: Option<(usize, usize)> = None;
    for (n, b) in blocks.iter().enumerate() {
        let slot = match b.owner {
            Some(i) => spans.get_mut(i),
            None if b.logical >= inputs.meta_base => Some(&mut meta_span),
            None => None,
        };
        if let Some(slot) = slot {
            match slot {
                Some((_, count)) => *count += 1,
                None => *slot = Some((n, 1)),
            }
        }
    }
    let meta_len = mount_size.saturating_sub(inputs.meta_base);
    let mut listed: Vec<(&str, u64, usize, usize, u64, u32)> = Vec::new();
    for (i, span) in spans.iter().enumerate() {
        if let Some((first, count)) = span {
            let module = inputs.modules.get(i).copied().unwrap_or(false);
            listed.push((
                files[i].0.as_str(),
                files[i].2,
                *first,
                *count,
                chunk_of(Some(i)),
                u32::from(module),
            ));
        }
    }
    let (meta_first, meta_count) = meta_span.unwrap_or((blocks.len(), 0));
    listed.push((
        "*PFSmetadata",
        meta_len,
        meta_first,
        meta_count,
        META_CHUNK,
        0,
    ));

    // file (version 2): size, first block, block count, chunk, executable.
    {
        let mut body = Vec::with_capacity(listed.len() * 0x18);
        for (_, size, first, count, chunk, module) in &listed {
            body.extend_from_slice(&size.to_le_bytes());
            body.extend_from_slice(&(*first as u32).to_le_bytes());
            body.extend_from_slice(&(*count as u32).to_le_bytes());
            body.extend_from_slice(&(*chunk as u32).to_le_bytes());
            body.extend_from_slice(&module.to_le_bytes());
        }
        tlv_v(&mut out, b"file", 2, &body);
    }
    // ftyp: 1, the size twice, the block count, 24 zero bytes.
    {
        let mut body = Vec::with_capacity(listed.len() * 0x38);
        for (_, size, _, count, _, _) in &listed {
            body.extend_from_slice(&1u64.to_le_bytes());
            body.extend_from_slice(&size.to_le_bytes());
            body.extend_from_slice(&size.to_le_bytes());
            body.extend_from_slice(&(*count as u64).to_le_bytes());
            body.extend_from_slice(&[0u8; 24]);
        }
        tlv(&mut out, b"ftyp", &body);
    }

    // ibcl: one class byte per block, 0x01 for an executable's block and 0x0F otherwise; then
    // the second class table (see above).
    let ibcl: Vec<u8> = blocks
        .iter()
        .map(|b| match b.owner {
            Some(i) if inputs.modules.get(i).copied().unwrap_or(false) => 0x01,
            _ => 0x0F,
        })
        .collect();
    tlv(&mut out, b"ibcl", &ibcl);
    tlv(&mut out, b"ibcl", &vec![0u8; blocks.len()]);

    // i2ob / i2op: the offset projections per block.
    {
        let mut i2ob = Vec::with_capacity(blocks.len() * 0x28);
        let mut i2op = Vec::with_capacity(blocks.len() * 0x10);
        for b in blocks {
            i2ob.extend_from_slice(&b.co.to_le_bytes());
            i2ob.extend_from_slice(&b.cs.to_le_bytes());
            i2ob.extend_from_slice(&b.ps.to_le_bytes());
            i2ob.extend_from_slice(&b.c0.to_le_bytes());
            i2ob.extend_from_slice(&b.c1.to_le_bytes());
            i2ob.extend_from_slice(&((b.co >> 16) as u32).to_le_bytes());
            i2ob.extend_from_slice(&0u32.to_le_bytes());
            i2ob.extend_from_slice(&1u32.to_le_bytes());
            i2ob.extend_from_slice(&b.flag.to_le_bytes());
            i2op.extend_from_slice(&b.co.to_le_bytes());
            i2op.extend_from_slice(&(b.co >> 16).to_le_bytes());
        }
        tlv(&mut out, b"i2ob", &i2ob);
        tlv(&mut out, b"i2op", &i2op);
    }

    // ihsh: per block the checksum, the digest of its logical bytes and its chunk; rhsh: per
    // block the rolling hash. A block whose bytes the writer never held (an uncompressed
    // image's file span) falls back on its file's digest and zero reductions.
    {
        let mut ihsh = Vec::with_capacity(blocks.len() * 0x30);
        let mut rhsh = Vec::with_capacity(blocks.len() * 8);
        for b in blocks {
            let integrity = b.integrity.unwrap_or_else(|| Integrity {
                digest: b
                    .owner
                    .and_then(|i| inputs.digests.files.get(i).copied())
                    .unwrap_or_default(),
                checksum: 0,
                rolling: 0,
            });
            ihsh.extend_from_slice(&integrity.checksum.to_le_bytes());
            ihsh.extend_from_slice(&integrity.digest);
            ihsh.extend_from_slice(&chunk_of(b.owner).to_le_bytes());
            rhsh.extend_from_slice(&integrity.rolling.to_le_bytes());
        }
        tlv(&mut out, b"ihsh", &ihsh);
        tlv(&mut out, b"rhsh", &rhsh);
    }

    // fstr: NUL-terminated paths of the listed files, the metadata pseudo-file's last.
    {
        let mut body = Vec::new();
        for (path, ..) in &listed {
            body.extend_from_slice(path.as_bytes());
            body.push(0);
        }
        tlv(&mut out, b"fstr", &body);
    }

    // twek: the stored block count at 0x04.
    {
        let mut p = vec![0u8; 0x14];
        p[0x04..0x08].copy_from_slice(&stored_blocks.to_le_bytes());
        tlv(&mut out, b"twek", &p);
    }

    // obdg: one `SHA3-256` per stored 64 KiB block of the image, in order. Measured on
    // webbrowser.pkg, whose `obdg[0]` is exactly the digest of its stored image's first
    // block and whose table runs to one entry per stored block — as it does in every sample
    // (5, 3, 1 and 15736 entries). We wrote a single whole-image digest padded with zeros.
    let obdg: Vec<u8> = inputs.digests.blocks.iter().flatten().copied().collect();
    tlv(&mut out, b"obdg", &obdg);
    // obcc: the CRC-32C of each stored block, as the PlayGo CRC table has it.
    tlv(&mut out, b"obcc", inputs.obcc);

    // The four descriptor copies, the tool version and commit Publishing Tools 2.79 names,
    // then the pad.
    let descriptor = naps_meta_300(inputs.pg);
    for tag in [b"pgpl", b"pgil", b"pgpi", b"pgpu"] {
        tlv(&mut out, tag, &descriptor);
    }
    tlv(&mut out, b"gitt", b"v1.5.0\0");
    tlv(
        &mut out,
        b"gith",
        b"7553c74caeba25754fbd4bee717652da631c08e4\0",
    );
    let pad = (16 - (out.len() + 16) % 16) % 16;
    tlv(&mut out, b"zero", &vec![0u8; pad]);
    if !out.len().is_multiple_of(16) {
        return format_err("naps_meta_18 is not a multiple of 16 bytes");
    }
    Ok(out)
}

/// `naps_meta_18` as the sdk-fpkg kit's packages before 2.79 and LibProsperoPkg's carry
/// it, AES-128-XTS-encrypted with the fixed key set as one data unit. Publishing Tools 2.79
/// leaves it in the clear (third-party readers tell the two apart that way); kept for
/// reading the older form.
pub fn encrypt_meta_18(blob: &mut [u8]) {
    let xts = Xts::new(&XtsKeys {
        tweak: keys::NAPS_META_18_TWEAK_KEY,
        data: keys::NAPS_META_18_DATA_KEY,
    });
    // One data unit numbered by the fixed tweak constant, not unit 0: a sample's blob
    // decrypts at this sector number and reads as garbage at 0.
    xts.encrypt(keys::NAPS_META_18_TWEAK_SECTOR, blob);
}

/// The SI member Publishing Tools 2.79 adds after the CRC table:
/// `config/<content id>/playgo-scenario.json`, the container's scenario entry byte for byte (It
/// Takes Two's is). `None` when the container carries none.
pub fn scenario_member(
    content_id: &str,
    extras: &[crate::cnt_write::ExtraEntry],
) -> Option<(String, Vec<u8>)> {
    let scenario = extras
        .iter()
        .find(|e| e.id == crate::cnt::ids::PLAYGO_SCENARIO_JSON)?;
    Some((
        format!("config/{content_id}/playgo-scenario.json"),
        scenario.data.clone(),
    ))
}

/// A STORED ZIP over the given members, in order, with a fixed DOS timestamp.
pub fn zip(members: &[(String, Vec<u8>)], time: (i64, u32)) -> Vec<u8> {
    let (date, clock) = dos_time(time.0);
    let mut out = Vec::new();
    let mut directory = Vec::new();
    for (name, data) in members {
        let offset = out.len() as u32;
        let crc = crate::crypto::crc32(data);
        out.extend_from_slice(&0x0403_4B50u32.to_le_bytes());
        out.extend_from_slice(&20u16.to_le_bytes()); // version needed
        out.extend_from_slice(&0u16.to_le_bytes()); // flags
        out.extend_from_slice(&0u16.to_le_bytes()); // STORED
        out.extend_from_slice(&clock.to_le_bytes());
        out.extend_from_slice(&date.to_le_bytes());
        out.extend_from_slice(&crc.to_le_bytes());
        out.extend_from_slice(&(data.len() as u32).to_le_bytes());
        out.extend_from_slice(&(data.len() as u32).to_le_bytes());
        out.extend_from_slice(&(name.len() as u16).to_le_bytes());
        out.extend_from_slice(&0u16.to_le_bytes()); // no extra field
        out.extend_from_slice(name.as_bytes());
        out.extend_from_slice(data);

        directory.extend_from_slice(&0x0201_4B50u32.to_le_bytes());
        directory.extend_from_slice(&0u16.to_le_bytes()); // version made by
        directory.extend_from_slice(&20u16.to_le_bytes());
        directory.extend_from_slice(&0u16.to_le_bytes());
        directory.extend_from_slice(&0u16.to_le_bytes());
        directory.extend_from_slice(&clock.to_le_bytes());
        directory.extend_from_slice(&date.to_le_bytes());
        directory.extend_from_slice(&crc.to_le_bytes());
        directory.extend_from_slice(&(data.len() as u32).to_le_bytes());
        directory.extend_from_slice(&(data.len() as u32).to_le_bytes());
        directory.extend_from_slice(&(name.len() as u16).to_le_bytes());
        directory.extend_from_slice(&0u16.to_le_bytes()); // extra
        directory.extend_from_slice(&0u16.to_le_bytes()); // comment
        directory.extend_from_slice(&0u16.to_le_bytes()); // disk
        directory.extend_from_slice(&0u16.to_le_bytes()); // internal attrs
        directory.extend_from_slice(&0u32.to_le_bytes()); // external attrs
        directory.extend_from_slice(&offset.to_le_bytes());
        directory.extend_from_slice(name.as_bytes());
    }
    let directory_at = out.len() as u32;
    let directory_len = directory.len() as u32;
    out.extend_from_slice(&directory);
    out.extend_from_slice(&0x0605_4B50u32.to_le_bytes());
    out.extend_from_slice(&0u16.to_le_bytes());
    out.extend_from_slice(&0u16.to_le_bytes());
    out.extend_from_slice(&(members.len() as u16).to_le_bytes());
    out.extend_from_slice(&(members.len() as u16).to_le_bytes());
    out.extend_from_slice(&directory_len.to_le_bytes());
    out.extend_from_slice(&directory_at.to_le_bytes());
    out.extend_from_slice(&0u16.to_le_bytes());
    out
}

fn dos_time(unix_seconds: i64) -> (u16, u16) {
    // Days since the Unix epoch to a civil date, then DOS's 1980-based stamps.
    let days = unix_seconds.div_euclid(86_400);
    let secs = unix_seconds.rem_euclid(86_400);
    let (year, month, day) = civil_from_days(days);
    let date = (((year - 1980).clamp(0, 127) as u16) << 9) | ((month as u16) << 5) | day as u16;
    let clock = ((secs / 3600) as u16) << 11
        | (((secs % 3600) / 60) as u16) << 5
        | ((secs % 60) / 2) as u16;
    (date, clock)
}

/// Howard Hinnant's civil-from-days.
fn civil_from_days(z: i64) -> (i64, u32, u32) {
    let z = z + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z.rem_euclid(146_097);
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = (doy - (153 * mp + 2) / 5 + 1) as u32;
    let m = if mp < 10 { mp + 3 } else { mp - 9 } as u32;
    (if m <= 2 { y + 1 } else { y }, m, d)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The reductions of `ihsh` and `rhsh`, against a port of LibProsperoPkg's checked on every
    /// file block of Publishing Tools 2.79's It Takes Two package. A block of zeros is the
    /// `00000000 00000400` every zero block there carries.
    #[test]
    fn the_block_reductions_are_publishing_tools() {
        let pattern = |n: usize| -> Vec<u8> { (0..n).map(|i| ((i * 7 + 3) % 256) as u8).collect() };
        assert_eq!(
            reductions(&pattern(200_000)),
            (0xb030_cf00_0185_1660, 0x7f7a_fa00_007f_8000)
        );
        assert_eq!(
            reductions(&pattern(1000)),
            (0x03c3_0040_0001_edec, 0x03d4_4b34_f001_edec)
        );
        assert_eq!(reductions(&[0u8; 0x4_0000]), (0x4_0000u64 << 32, 0));
    }

    /// The `i2ob` flag words Publishing Tools 2.79 writes for each kind of block.
    #[test]
    fn the_map_flags_name_each_halfs_kind() {
        assert_eq!(half_flags((false, false), None), 0x4009_0000);
        assert_eq!(
            half_flags((false, false), Some((false, false))),
            0x4099_0000
        );
        assert_eq!(half_flags((true, false), None), 0x4005_0000);
        assert_eq!(half_flags((true, false), Some((true, false))), 0x4045_0000);
        assert_eq!(half_flags((true, true), Some((true, true))), 0x4067_0000);
        assert_eq!(half_flags((true, true), Some((true, false))), 0x4047_0000);
        assert_eq!(half_flags((true, false), Some((true, true))), 0x4065_0000);
        assert_eq!(half_flags((false, false), Some((true, false))), 0x4049_0000);
        assert_eq!(half_flags((true, false), Some((false, false))), 0x4095_0000);
    }

    /// The blob's records, in Publishing Tools 2.79's order and versions, in the clear; an
    /// empty file is not listed, an executable is flagged, a placeholder names its chunk.
    #[test]
    fn the_metric_blob_is_laid_out_as_publishing_tools_writes_it() {
        let files: Vec<(String, u64, u64)> = vec![
            ("eboot.bin".into(), 0, 0x5_0000),
            ("empty.txt".into(), 0x5_0000, 0),
            ("playgo-chunks/002.bin".into(), 0x6_0000, 0x1_0000),
        ];
        let digests = InnerDigests {
            blocks: vec![[1u8; 32]; 9],
            files: vec![[2u8; 32]; 3],
        };
        let meta = vec![0x5Au8; 0x4_0000];
        let blob = naps_meta_18(
            0x8_0000 + 0x4_0000,
            0x7_0000,
            &Meta18Inputs {
                digests: &digests,
                meta: &meta,
                files: &files,
                modules: &[true, false, false],
                meta_base: 0x8_0000,
                pg: &pg_records(&[(2, 0x6_0000, 0x7_0000)], 0x7_0000, 0x9_0000),
                obcc: &[7u8; 36],
            },
        )
        .unwrap();
        assert_eq!(&blob[..4], b"rdhp", "in the clear");
        let mut records = Vec::new();
        let mut at = 0;
        while at < blob.len() {
            let tag: Vec<u8> = blob[at..at + 4].iter().rev().copied().collect();
            let len = u64::from_le_bytes(blob[at + 8..at + 16].try_into().unwrap()) as usize;
            records.push((String::from_utf8(tag).unwrap(), blob[at + 4], at + 16, len));
            at += 16 + len;
        }
        let tags: Vec<&str> = records.iter().map(|r| r.0.as_str()).collect();
        assert_eq!(
            tags,
            [
                "phdr", "file", "ftyp", "ibcl", "ibcl", "i2ob", "i2op", "ihsh", "rhsh", "fstr",
                "twek", "obdg", "obcc", "pgpl", "pgil", "pgpi", "pgpu", "gitt", "gith", "zero"
            ]
        );
        let body = |name: &str| {
            let r = records.iter().find(|r| r.0 == name).unwrap();
            (r.1, &blob[r.2..r.2 + r.3])
        };
        assert_eq!(body("file").0, 2);
        let (_, file) = body("file");
        assert_eq!(
            file.len(),
            3 * 0x18,
            "eboot, the placeholder and the metadata"
        );
        let word = |b: &[u8], at: usize| u32::from_le_bytes(b[at..at + 4].try_into().unwrap());
        // eboot.bin: block 0, one block, chunk 0, executable.
        assert_eq!(
            (
                word(file, 8),
                word(file, 12),
                word(file, 16),
                word(file, 20)
            ),
            (0, 1, 0, 1)
        );
        // The placeholder: block 1, chunk 2.
        assert_eq!(
            (word(file, 0x20), word(file, 0x24), word(file, 0x28)),
            (1, 1, 2)
        );
        // The metadata (no zeros between: the data ends in the metadata base's ublock).
        assert_eq!(
            (word(file, 0x38), word(file, 0x3C), word(file, 0x40)),
            (2, 1, 0x3E9)
        );
        assert_eq!(
            body("fstr").1,
            b"eboot.bin\0playgo-chunks/002.bin\0*PFSmetadata\0"
        );
        assert_eq!(body("ibcl").1, [1, 0x0F, 0x0F]);
        assert_eq!(body("obcc").1, [7u8; 36]);
        assert_eq!(body("gitt").1, b"v1.5.0\0");
        let (_, phdr) = body("phdr");
        assert_eq!(word(phdr, 4), 0x50);
        let (_, ihsh) = body("ihsh");
        // The metadata block: its own bytes' reductions and digest, and chunk 1001.
        let m = Integrity::of(&meta);
        assert_eq!(&ihsh[2 * 48..2 * 48 + 8], &m.checksum.to_le_bytes());
        assert_eq!(&ihsh[2 * 48 + 8..2 * 48 + 40], &m.digest);
        assert_eq!(&ihsh[2 * 48 + 40..2 * 48 + 48], &0x3E9u64.to_le_bytes());
        assert_eq!(&ihsh[48 + 40..48 + 48], &2u64.to_le_bytes());
    }

    #[test]
    fn meta_300_carries_the_inner_geometry() {
        // It Takes Two as Publishing Tools 2.79 built it: chunk 1's unit first, chunk 99's
        // last, then the zeros' unit to the image's end.
        let placeholders: Vec<(u16, u64, u64)> = (1..100u16)
            .map(|k| {
                let at = 0xa_2c34_0000 + u64::from(k - 1) * BLOCK;
                (k, at, at + 0x123)
            })
            .rev()
            .collect();
        let recs = pg_records(&placeholders, 0xa_2c97_0000, 0xa_2c9d_0000);
        let m = naps_meta_300(&recs);
        assert_eq!(m.len(), 2424);
        let q = |i: usize| u64::from_le_bytes(m[i * 8..i * 8 + 8].try_into().unwrap());
        assert_eq!((q(0), q(1), q(2)), (0, 0, 0xa_2c34_0000));
        assert_eq!((q(3), q(4), q(5)), (1, 0xa_2c34_0000, BLOCK));
        assert_eq!((q(297), q(298), q(299)), (99, 0xa_2c96_0000, BLOCK));
        assert_eq!(
            (q(300), q(301), q(302)),
            (META_CHUNK, 0xa_2c97_0000, 0x6_0000)
        );
        // A package with one chunk: the tail record alone, in stored offsets.
        let m = naps_meta_300(&pg_records(&[], 0x5_0123, 0x9_0000));
        assert_eq!(m.len(), 48);
        let q = |i: usize| u64::from_le_bytes(m[i * 8..i * 8 + 8].try_into().unwrap());
        assert_eq!(
            (q(2), q(3), q(4), q(5)),
            (0x5_0000, META_CHUNK, 0x5_0000, 0x4_0000)
        );
    }

    #[test]
    fn chunk_crc_is_four_bytes_per_block() {
        let image = vec![0u8; 3 * BLOCK as usize + 5];
        let crc = chunk_crc(&image);
        assert_eq!(crc.len(), 4 * 4);
    }

    #[test]
    fn zip_round_trips_through_a_member_scan() {
        let members = vec![
            ("a.txt".to_string(), b"hello".to_vec()),
            ("dir/b.bin".to_string(), vec![7u8; 100]),
        ];
        let bytes = zip(&members, (1_700_000_000, 0));
        assert_eq!(&bytes[..4], &0x0403_4B50u32.to_le_bytes());
        // The member checksum must be the ZIP format's CRC-32, not the Castagnoli one the
        // PlayGo table uses — a standard unzip rejects the latter.
        assert_eq!(
            u32::from_le_bytes(bytes[14..18].try_into().unwrap()),
            crate::crypto::crc32(b"hello")
        );
        let eocd = bytes.len() - 22;
        assert_eq!(&bytes[eocd..eocd + 4], &0x0605_4B50u32.to_le_bytes());
        assert_eq!(
            u16::from_le_bytes(bytes[eocd + 10..eocd + 12].try_into().unwrap()),
            2
        );
    }
}
