//! A Kraken-compressed inner image, and the layout descriptor that lets the console read it.
//!
//! The image is data-first: every file's bytes, then the zeros between the data and the
//! metadata base, then the metadata region, each cut into blocks of up to 256 KiB that never
//! cross a file boundary, each block compressed ([`crate::kraken`]) and stored back to back.
//! The descriptor (`naps_pkg_layout.dat`) records every block: where its compressed bytes end,
//! how long its even half is, and each half's mode. Its format was decoded from Sony's own
//! packages and is written up in `docs/research/2026-09-23-ps5-kraken-package-blocks.md`.
//!
//! Compression runs across every core as a streaming pipeline, and every block is decoded
//! again and compared with its source before it is kept, so a package never carries a block
//! the console could not read back. The compressed image goes to a spool file first, because
//! the outer image's geometry depends on its final length.

use std::fs::File;
use std::io::{BufWriter, Read, Seek, SeekFrom, Write};
use std::sync::atomic::AtomicBool;

use crate::crypto::Hasher;
use crate::kraken::{self, Half};
use crate::plan::{self, Plan};
use crate::{format_err, Result};

const UBLOCK: u64 = 0x4_0000;
const WINDOW: u64 = 0x4_0000;
/// The `fidx` type byte of an entry that starts a stretch with no stored data.
const GAP_TYPE: u8 = 0x40;

/// What a block holds.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Owner {
    /// A content file, by afid.
    File(usize),
    /// Zeros between the data and the metadata base.
    Gap,
    /// The inner file system's metadata region.
    Meta,
}

/// One stored block.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct StoredBlock {
    pub logical: u64,
    pub len: u32,
    /// Where its compressed bytes start in the image.
    pub stored_at: u64,
    /// `(stored length, is LZ)` per half, even then odd.
    pub halves: Vec<(u32, bool)>,
    /// Per half: literals delta-coded (literal mode 0).
    pub delta: [bool; 2],
    pub owner: Owner,
    /// What the install metadata (`naps_meta_18`'s `ihsh` and `rhsh`) records of the
    /// block's logical bytes.
    pub integrity: crate::si_write::Integrity,
}

impl StoredBlock {
    pub fn stored_len(&self) -> u64 {
        self.halves.iter().map(|h| u64::from(h.0)).sum()
    }
}

/// The compressed image, spooled to disk, and everything the package needs about it.
pub struct KrakenImage {
    pub blocks: Vec<StoredBlock>,
    /// The spooled image's length, padded to 64 KiB.
    pub image_len: u64,
    /// `SHA3-256` of each file's logical bytes, by afid.
    pub file_digests: Vec<[u8; 32]>,
    /// Where each file's first byte is stored, by afid.
    pub file_stored_at: Vec<u64>,
    pub mount_size: u64,
    /// The logical end of the data.
    pub data_end: u64,
    pub meta_base: u64,
}

/// A block to build, before compression.
struct Todo {
    logical: u64,
    len: usize,
    /// How much of `len` is the file's own; the rest is gap.
    real: usize,
    owner: Owner,
    /// For a file block: the path and the offset within the file.
    source: Option<(String, u64)>,
    generated_keystone: bool,
}

fn plan_blocks(plan: &Plan) -> (Vec<Todo>, u64) {
    let mut todo = Vec::new();
    let mut end = 0u64;
    for (afid, &fi) in plan.afid_order.iter().enumerate() {
        let f = &plan.files[fi];
        // Blocks tile a file up to the next file's start: the descriptor gives no other length.
        // That is the file itself, plus the zeros of a gap the planner spread it by.
        // Up to a hole when one comes first (see `Plan::span_end`).
        let span = plan.span_end(afid) - f.logical_offset;
        let mut off = 0u64;
        while off < span {
            let len = (span - off).min(UBLOCK);
            todo.push(Todo {
                logical: f.logical_offset + off,
                len: len as usize,
                real: f.size.saturating_sub(off).min(len) as usize,
                owner: Owner::File(afid),
                source: Some((f.path.clone(), off)),
                generated_keystone: f.generated && f.path == plan::KEYSTONE,
            });
            off += len;
        }
        end = end.max(f.logical_offset + f.size);
    }
    let mut at = end;
    while at < plan.meta_base {
        let len = (plan.meta_base - at).min(UBLOCK);
        todo.push(Todo {
            logical: at,
            len: len as usize,
            real: 0,
            owner: Owner::Gap,
            source: None,
            generated_keystone: false,
        });
        at += len;
    }
    let mount = plan.ndblock * crate::BLOCK;
    let mut at = plan.meta_base;
    while at < mount {
        let len = (mount - at).min(UBLOCK);
        todo.push(Todo {
            logical: at,
            len: len as usize,
            real: 0,
            owner: Owner::Meta,
            source: None,
            generated_keystone: false,
        });
        at += len;
    }
    (todo, end)
}

/// How many blocks [`compress`] cuts `plan` into, without making them: [`plan_blocks`]'s count.
pub fn block_count(plan: &Plan) -> u64 {
    let mut blocks = 0u64;
    let mut end = 0u64;
    for (afid, &fi) in plan.afid_order.iter().enumerate() {
        let f = &plan.files[fi];
        // Up to a hole when one comes first (see `Plan::span_end`).
        let span = plan.span_end(afid) - f.logical_offset;
        blocks += span.div_ceil(UBLOCK);
        end = end.max(f.logical_offset + f.size);
    }
    blocks += plan.meta_base.saturating_sub(end).div_ceil(UBLOCK);
    blocks += (plan.ndblock * crate::BLOCK)
        .saturating_sub(plan.meta_base)
        .div_ceil(UBLOCK);
    blocks
}

/// The length of the descriptor [`layout`] writes for an image of `image_len` stored bytes cut
/// into `blocks` blocks stored back to back (as [`compress`] stores them), over a mount of
/// `mount_size` bytes holding `files` files. Its records: one per block, one anchor opening each
/// window of 16, the terminator and the sentinel.
pub fn layout_len(files: u64, mount_size: u64, image_len: u64, blocks: u64) -> u64 {
    let mut records = blocks + blocks.div_ceil(15).max(1);
    // A terminator that would end a window (16k+15) or open one (16k) takes the last
    // block into the next window instead: two redundant anchors or one, and that window's own.
    records += match records % 16 {
        15 => 3,
        0 => 2,
        _ => 0,
    };
    records += 2;
    let groups = mount_size.div_ceil(UBLOCK) / 8 + 1;
    let head = (16 + 8 * image_len.div_ceil(crate::BLOCK) + 6 * (files + 3) + 10 * groups)
        .next_multiple_of(8);
    (head + 3 + 9 * records).next_multiple_of(8)
}

/// Store every block uncompressed instead of compressing it: `PS5UPLOAD_FPKG_KRAKEN_STORE=1`.
/// Compression is the default since the console's hardware decoder accepted our blocks (a
/// compressed Minecraft played on a FW 5.10 console); storing stays available as a fallback.
fn store_only() -> bool {
    std::env::var("PS5UPLOAD_FPKG_KRAKEN_STORE").is_ok_and(|v| v == "1")
}

/// A source-file range reader.
pub type SourceRead<'r> = &'r mut dyn FnMut(&str, u64, usize) -> Result<Vec<u8>>;

/// Like [`crate::ffpfsc::pipeline`], but the calling thread both produces the work and consumes
/// the results, so neither needs to be `Send` — a source tree and a progress callback usually are
/// not. Only `work` runs on the pool. Results reach `sink` in production order.
fn pipeline_local<T: Send, U: Send>(
    threads: usize,
    mut produce: impl FnMut() -> Result<Option<T>>,
    work: impl Fn(T) -> Result<U> + Sync,
    mut sink: impl FnMut(U) -> Result<()>,
) -> Result<()> {
    use std::sync::mpsc::sync_channel;
    use std::sync::{Arc, Mutex};
    let depth = threads * 8;
    std::thread::scope(|s| {
        let (tx_in, rx_in) = sync_channel::<(u64, T)>(depth);
        let (tx_out, rx_out) = sync_channel::<(u64, Result<U>)>(depth);
        let rx_in = Arc::new(Mutex::new(rx_in));
        let work = &work;
        let lane = crate::workshop::Lane::current();
        for _ in 0..threads {
            let rx_in = Arc::clone(&rx_in);
            let tx_out = tx_out.clone();
            s.spawn(move || loop {
                lane.enter();
                let next = rx_in.lock().map(|rx| rx.recv());
                match next {
                    Ok(Ok((i, item))) => {
                        if tx_out.send((i, work(item))).is_err() {
                            return;
                        }
                    }
                    _ => return,
                }
            });
        }
        drop(rx_in);
        drop(tx_out);
        let (mut sent, mut next, mut finished) = (0u64, 0u64, false);
        let mut pending = std::collections::BTreeMap::new();
        let result = (|| -> Result<()> {
            loop {
                // Keep the pool fed without letting more than `depth` items be in flight.
                while !finished && sent - next < depth as u64 {
                    match produce()? {
                        Some(item) => {
                            tx_in
                                .send((sent, item))
                                .map_err(|_| crate::Error::Format("the pool stopped".into()))?;
                            sent += 1;
                        }
                        None => finished = true,
                    }
                }
                if next == sent {
                    return Ok(());
                }
                let (i, r) = rx_out
                    .recv()
                    .map_err(|_| crate::Error::Format("the pool stopped".into()))?;
                pending.insert(i, r);
                while let Some(r) = pending.remove(&next) {
                    sink(r?)?;
                    next += 1;
                }
            }
        })();
        drop(tx_in);
        result
    })
}

/// Compress the image described by `plan` into `spool` from byte `base` on. `read` fetches a byte range of a source
/// file, `metadata` is the metadata region's logical bytes and `keystone` the generated one.
#[allow(clippy::too_many_arguments)]
pub fn compress(
    plan: &Plan,
    metadata: &[u8],
    keystone: &[u8],
    read: SourceRead<'_>,
    spool: File,
    base: u64,
    threads: usize,
    level: kraken::Level,
    cancel: &AtomicBool,
    progress: &mut dyn FnMut(u64, u64),
) -> Result<KrakenImage> {
    let (todo, data_end) = plan_blocks(plan);
    let mount = plan.ndblock * crate::BLOCK;
    if metadata.len() as u64 != mount - plan.meta_base {
        return format_err("the metadata region does not fill the mount above its base");
    }
    let total: u64 = todo.iter().map(|t| t.len as u64).sum();
    let mut spool = spool;
    spool.seek(SeekFrom::Start(base))?;
    let mut out = BufWriter::with_capacity(8 << 20, spool);
    let mut next = todo.into_iter();
    let mut blocks: Vec<StoredBlock> = Vec::new();
    let mut cursor = 0u64;
    let files = plan.afid_order.len();
    let mut file_digests = vec![[0u8; 32]; files];
    let mut file_stored_at = vec![0u64; files];
    let mut open: Option<(usize, Hasher)> = None;
    let mut done = 0u64;
    // Whether the last block stored was a PlayGo placeholder's.
    let mut in_placeholder = false;
    pipeline_local(
        threads.max(1),
        || {
            let Some(t) = next.next() else {
                return Ok(None);
            };
            if crate::workshop::checkpoint(cancel) {
                return format_err("the build was cancelled");
            }
            let bytes = match (&t.owner, &t.source) {
                (Owner::File(_), Some((path, off))) => {
                    let mut b = if t.real == 0 {
                        Vec::new()
                    } else if t.generated_keystone {
                        keystone
                            .get(*off as usize..*off as usize + t.real)
                            .ok_or_else(|| crate::Error::Format("keystone is short".into()))?
                            .to_vec()
                    } else {
                        let b = read(path, *off, t.real)?;
                        if b.len() != t.real {
                            return format_err(format!(
                                "{path} gave {} bytes at {off} where the plan fixed {}",
                                b.len(),
                                t.real
                            ));
                        }
                        b
                    };
                    b.resize(t.len, 0);
                    b
                }
                (Owner::Meta, _) => {
                    let at = (t.logical - plan.meta_base) as usize;
                    metadata[at..at + t.len].to_vec()
                }
                _ => vec![0u8; t.len],
            };
            Ok(Some((t, bytes)))
        },
        |(t, bytes)| {
            // Stored (`PS5UPLOAD_FPKG_KRAKEN_STORE=1`, see `store_only`): every half raw, the same
            // layout with nothing for the console's decoder to decompress.
            let halves = if store_only() || level == kraken::Level::Stored {
                bytes
                    .chunks(kraken::HALF)
                    .map(|h| Half::Raw(h.to_vec()))
                    .collect()
            } else {
                kraken::encode_block_at(&bytes, level)
            };
            // Proof before it is kept: the block decodes back to exactly its source.
            if kraken::decode_block(&halves, bytes.len())? != bytes {
                return format_err(format!("block at {:#x} does not round-trip", t.logical));
            }
            let integrity = crate::si_write::Integrity::of(&bytes);
            Ok((t, bytes, halves, integrity))
        },
        |(t, bytes, halves, integrity)| {
            // Everything is stored back to back, so the stored position never jumps and the only
            // anchors the descriptor needs are the ones that open each 16-record window.
            // Except around PlayGo's placeholders: each starts on a 64 KiB unit of its
            // own, and what follows the last one on the next, so every chunk past 0 owns whole
            // units no other chunk shares (see `playgo::sdk_shape`). The stored position jumps
            // there, which the descriptor marks with an anchor, as Sony's do.
            let placeholder =
                matches!(&t.source, Some((path, _)) if crate::playgo::is_placeholder(path));
            let opens = matches!(&t.source, Some((_, 0)));
            // The zeros after the data and the metadata each start on a 64 KiB unit of
            // their own too, as in Publishing Tools 2.79's packages (It Takes Two, Uncharted):
            // the install descriptor's last record (`naps_meta_300`, chunk 1001) names the
            // stored range from the zeros' unit to the image's end, and the metadata's first
            // block opens the unit after the zeros'.
            let region_opens = blocks.last().is_some_and(|b: &StoredBlock| {
                !matches!(
                    (b.owner, t.owner),
                    (Owner::File(_), Owner::File(_))
                        | (Owner::Gap, Owner::Gap)
                        | (Owner::Meta, Owner::Meta)
                )
            });
            if (placeholder && opens) || (in_placeholder && !placeholder) || region_opens {
                let pad = cursor.next_multiple_of(crate::BLOCK) - cursor;
                out.write_all(&vec![0u8; pad as usize])?;
                cursor += pad;
            }
            in_placeholder = placeholder;
            if let Owner::File(afid) = t.owner {
                if open.as_ref().is_none_or(|(a, _)| *a != afid) {
                    if let Some((a, h)) = open.take() {
                        file_digests[a] = h.finish();
                    }
                    open = Some((afid, Hasher::new()));
                    file_stored_at[afid] = cursor;
                }
                if let Some((_, h)) = open.as_mut() {
                    h.update(&bytes[..t.real]);
                }
            }
            let stored_at = cursor;
            let mut parts = Vec::with_capacity(2);
            let mut delta = [false; 2];
            for (k, h) in halves.iter().enumerate() {
                let b = h.bytes();
                out.write_all(b)?;
                cursor += b.len() as u64;
                parts.push((b.len() as u32, h.is_lz()));
                delta[k] = h.is_delta();
            }
            blocks.push(StoredBlock {
                logical: t.logical,
                len: t.len as u32,
                stored_at,
                halves: parts,
                delta,
                owner: t.owner,
                integrity,
            });
            done += t.len as u64;
            progress(done, total);
            Ok(())
        },
    )?;
    if let Some((a, h)) = open.take() {
        file_digests[a] = h.finish();
    }
    // Files with no bytes still have a digest: that of nothing.
    for (afid, &fi) in plan.afid_order.iter().enumerate() {
        if plan.files[fi].size == 0 {
            file_digests[afid] = Hasher::new().finish();
            file_stored_at[afid] = blocks
                .iter()
                .find(|b| b.logical >= plan.files[fi].logical_offset)
                .map_or(cursor, |b| b.stored_at);
        }
    }
    let image_len = cursor.next_multiple_of(crate::BLOCK).max(crate::BLOCK);
    out.write_all(&vec![0u8; (image_len - cursor) as usize])?;
    out.flush()?;
    Ok(KrakenImage {
        blocks,
        image_len,
        file_digests,
        file_stored_at,
        mount_size: mount,
        data_end,
        meta_base: plan.meta_base,
    })
}

/// Read the spooled image back one 64 KiB block at a time; it starts at byte `base`.
pub fn spool_block(spool: &mut File, base: u64, index: u64, buf: &mut [u8]) -> Result<()> {
    spool.seek(SeekFrom::Start(base + index * crate::BLOCK))?;
    spool.read_exact(buf)?;
    Ok(())
}

// ─────────────────────────────── the layout descriptor ───────────────────────────────

fn block_record(b: &StoredBlock) -> u128 {
    let mut v = u128::from(((b.logical % WINDOW) >> 4) as u32 & 0x3FFF);
    v |= u128::from(b.halves[0].0 - 1) << 14;
    v |= 1u128 << 31;
    let mut flags = 0u32;
    if b.halves[0].1 {
        flags |= 1 << 1; // even half is LZ
        if b.delta[0] {
            flags |= 1; // ... with delta literals (literal mode 0)
        }
    }
    match b.halves.get(1) {
        Some(&(_, true)) => {
            flags |= 1 << 4; // odd half is LZ
            if b.delta[1] {
                flags |= 1 << 3; // ... with delta literals
            }
        }
        // An odd half stored raw restarts the decoder (the console's `odd_reset`, bit 34). Sony
        // sets it on every such block (over 150,000 in Spider-Man 2); without it the console's
        // layout check rejects the record (status 0x80010017, measured on a FW 5.10 Phat).
        Some(&(_, false)) => flags |= 1 << 2,
        None => {}
    }
    v |= u128::from(flags) << 32;
    v |= u128::from(((b.stored_at + b.stored_len()) % WINDOW) as u32) << 48;
    v
}

/// An anchor carries its stored position three ways: in 1 MiB units (bits 0–25), in 256 KiB
/// windows (bits 26–47) and within the window (bits 48–65) — measured on Sony's packages, whose
/// anchors past 8 MiB have exactly these values.
fn anchor_record(position: u64) -> u128 {
    u128::from(position >> 20) & ((1 << 26) - 1)
        | (u128::from(position / WINDOW) << 26)
        | (u128::from((position % WINDOW) as u32) << 48)
}

/// The descriptor for `image` with `plan`'s own `fidx` entries, holes included.
pub fn layout_for(image: &KrakenImage, plan: &Plan) -> Result<Vec<u8>> {
    layout_entries(image, &plan.fidx_entries())
}

/// The descriptor for `image`, with `fidx` its boundary table: each file's logical start in
/// afid order, then the data end, the metadata base and the mount size.
pub fn layout(image: &KrakenImage, file_starts: &[u64]) -> Result<Vec<u8>> {
    let entries: Vec<(u64, u8)> = file_starts.iter().map(|&s| (s, 0)).collect();
    layout_entries(image, &entries)
}

/// [`layout`] with each `fidx` entry's type given: a [`GAP_TYPE`] entry starts a stretch no block
/// covers, the way Sony's own descriptors leave one (ours never do; the tests do).
fn layout_entries(image: &KrakenImage, entries: &[(u64, u8)]) -> Result<Vec<u8>> {
    // Bit 66 of a record says the next record is an anchor. It is how a reader tells the two
    // apart — nothing in an anchor itself does — so it is set before every anchor, and two
    // anchors never follow each other.
    const RUN_END: u128 = 1 << 66;
    const TERMINATOR: u128 = 2 << 66;
    let mut recs: Vec<u128> = vec![0]; // index 0: the start anchor, at stored position 0
                                       // Each record's key, which the record BEFORE it carries the low four bits of (bits 68–71):
                                       // a block's exact logical start, an anchor's stored position in 64 KiB units. The record
                                       // itself holds the start only to 16 bytes, so this nibble is what makes it exact. Verified on
                                       // every record of Spider-Man 2 (1,140,474) and the Web Browser; the one exception is the
                                       // record before the terminator, which carries none. We wrote zeros here, so the console read
                                       // most blocks as starting up to 15 bytes early and decoded the wrong bytes.
    let mut keys: Vec<Option<u64>> = vec![Some(0)];
    // Which records are anchors, for the window rule below.
    let mut anchor: Vec<bool> = vec![true];
    let mut block_index: Vec<(u64, usize)> = Vec::with_capacity(image.blocks.len());
    let mut cursor = 0u64;
    let mut last_block: Option<usize> = None;
    let push_anchor = |recs: &mut Vec<u128>,
                       keys: &mut Vec<Option<u64>>,
                       anchor: &mut Vec<bool>,
                       last: Option<usize>,
                       at: u64| {
        if let Some(i) = last {
            recs[i] |= RUN_END;
        }
        recs.push(anchor_record(at));
        keys.push(Some(at >> 16));
        anchor.push(true);
    };
    // A redundant anchor (the stored position of the block it precedes) before the
    // latest block of the current window that follows another block, moving the rest of the
    // window one record on. Within a window, two records in a row that are both blocks always
    // exist when this is called (the window's anchor, then at most fourteen records with no two
    // anchors adjacent, at most three of them added here).
    fn pad_window(
        image: &KrakenImage,
        recs: &mut Vec<u128>,
        keys: &mut Vec<Option<u64>>,
        anchor: &mut Vec<bool>,
        block_index: &mut [(u64, usize)],
        last_block: &mut Option<usize>,
    ) -> Result<()> {
        let window = recs.len() / 16 * 16;
        let q = (window + 2..recs.len())
            .rev()
            .find(|&q| !anchor[q] && !anchor[q - 1])
            .ok_or_else(|| {
                crate::Error::Format("a layout window has no room for a redundant anchor".into())
            })?;
        let ordinal = block_index.partition_point(|e| e.1 < q);
        let at = image.blocks[ordinal].stored_at;
        recs[q - 1] |= RUN_END;
        recs.insert(q, anchor_record(at));
        keys.insert(q, Some(at >> 16));
        anchor.insert(q, true);
        for e in &mut block_index[ordinal..] {
            e.1 += 1;
        }
        *last_block = last_block.map(|i| i + 1);
        Ok(())
    }
    // Where the terminator lands if the last block is laid out from record `r`, its
    // stored position jumping or not (the loop below, with its jump rule).
    let terminator_at = |r: usize, jump: bool| -> usize {
        let block = match (jump, r % 16) {
            (true, 15) => r + 2,
            (true, _) | (false, 0) => r + 1,
            (false, _) => r,
        };
        block + 1
    };
    // The start anchor takes the first block's stored position, so a first block that
    // does not start the image is no jump: its anchor would follow the start anchor, and two
    // anchors never follow each other. Ours always starts at 0; this keeps any other layout
    // inside the window rule too.
    if let Some(first) = image.blocks.first() {
        recs[0] = anchor_record(first.stored_at);
        keys[0] = Some(first.stored_at >> 16);
        cursor = first.stored_at;
    }
    let count = image.blocks.len();
    for (n, b) in image.blocks.iter().enumerate() {
        // An anchor where the stored position jumps (Sony's layouts do, at file boundaries; ours
        // are contiguous), and one opening every 16-record window. A block always separates two
        // anchors, which is what lets bit 66 announce them.
        let jump = b.stored_at != cursor;
        // The terminator is an anchor too, so it can't be a window's last record either:
        // the sentinel after it would open the next window without being an anchor. Nor does it
        // open a window itself (its tweak index is zero, which no window anchor's is): every
        // descriptor of Sony's ends with a window anchor, at least one block and the terminator.
        // Measured on a console: Uncharted's terminator fell on record 0x9ebbf, and the APR
        // metadata build refused the package (`validate_bind`, statuses 0x8001001c, 0x8001002d,
        // 0x80010032 at the sentinel 0x9ebc0, the ublock past the end that maps to it and the
        // mount's end in `fidx`). Redundant anchors earlier in the window carry the last block
        // into the next one.
        if n + 1 == count {
            while matches!(terminator_at(recs.len(), jump) % 16, 0 | 15) {
                pad_window(
                    image,
                    &mut recs,
                    &mut keys,
                    &mut anchor,
                    &mut block_index,
                    &mut last_block,
                )?;
            }
        }
        let mut anchored = false;
        if jump {
            // A jump's anchor can't be a window's last record: the block after it would
            // open the next window, which only an anchor may (index 16k), and two anchors never
            // follow each other. Sony's layouts never have one there. Measured on a console:
            // a build whose PlayGo placeholders each start a 64 KiB unit put a jump at record
            // 0x2d13f of It Takes Two, and the APR metadata build refused the package
            // (`validate_bind`, statuses 0x8001001c, 0x8001002d, 0x80010032 at the record, its
            // ublock and the placeholder's fidx).
            // A redundant anchor before an earlier block of this window moves the jump onto the
            // window's anchor.
            if recs.len() % 16 == 15 {
                pad_window(
                    image,
                    &mut recs,
                    &mut keys,
                    &mut anchor,
                    &mut block_index,
                    &mut last_block,
                )?;
            }
            push_anchor(&mut recs, &mut keys, &mut anchor, last_block, b.stored_at);
            anchored = true;
        }
        if recs.len().is_multiple_of(16) && !anchored {
            push_anchor(&mut recs, &mut keys, &mut anchor, last_block, b.stored_at);
        }
        block_index.push((b.logical, recs.len()));
        last_block = Some(recs.len());
        recs.push(block_record(b));
        keys.push(Some(b.logical));
        anchor.push(false);
        cursor = b.stored_at + b.stored_len();
    }
    if let Some(i) = last_block {
        recs[i] |= RUN_END;
    }
    // The terminator's anchor carries no tweak index (bits 0–25 zero), as LibProsperoPkg writes
    // it. Ours carried the cursor's, and the console logged the record after it as
    // `print_compression_entry ... invalid element` on every mount (FW 5.10 Phat).
    recs.push(anchor_record(cursor) & !((1u128 << 26) - 1) | TERMINATOR);
    keys.push(None);
    let sentinel = recs.len();
    recs.push(u128::from(
        ((image.mount_size % WINDOW) >> 4) as u32 & 0x3FFF,
    ));
    keys.push(None);
    for i in 0..recs.len() - 1 {
        if let Some(key) = keys[i + 1] {
            recs[i] |= u128::from((key & 0xF) as u8) << 68;
        }
    }

    let ublocks = image.mount_size.div_ceil(UBLOCK);
    let files = entries.len() + 3;
    let outer_blocks = image.image_len.div_ceil(crate::BLOCK);
    let records = recs.len();
    if records < 2 || records - 2 > 0xFF_FFFF || ublocks > 0xFF_FFFF {
        return format_err("the image is past what the layout descriptor can describe");
    }

    // u2c: per ublock, the first block record starting at or after it.
    let first: Vec<usize> = (0..=ublocks)
        .map(|n| {
            let target = n * UBLOCK;
            let p = block_index.partition_point(|(logical, _)| *logical < target);
            block_index.get(p).map_or(sentinel, |(_, idx)| *idx)
        })
        .collect();
    let groups = (ublocks / 8 + 1) as usize;

    let mut blob =
        Vec::with_capacity(64 + outer_blocks as usize * 8 + files * 6 + groups * 10 + records * 9);
    let word0 = (files as u64 - 1) & 0xFF_FFFF | 2 << 24 | (ublocks & 0xFF_FFFF) << 32;
    let word1 = outer_blocks & 0xFF_FFFF | ((records as u64 - 2) & 0xFF_FFFF) << 24;
    blob.extend_from_slice(&word0.to_le_bytes());
    blob.extend_from_slice(&word1.to_le_bytes());
    blob.resize(blob.len() + outer_blocks as usize * 8, 0);
    let mut fidx: Vec<(u64, u8)> = entries.to_vec();
    fidx.push((image.data_end, 0));
    fidx.push((image.meta_base, 0));
    fidx.push((image.mount_size, 0x40));
    for (offset, kind) in fidx {
        blob.extend_from_slice(&offset.to_le_bytes()[..5]);
        blob.push(kind);
    }
    for g in 0..groups {
        let at = |n: usize| *first.get(n).unwrap_or(&sentinel);
        let base = at(g * 8);
        blob.extend_from_slice(&(base as u32).to_le_bytes()[..3]);
        for j in 1..8 {
            // A clamped delta would send the console to the wrong record, so a group this dense
            // is refused; `plan::build_with` spreads small files to keep them under a byte.
            let Ok(delta) = u8::try_from(at(g * 8 + j) - base) else {
                return format_err(format!(
                    "ublocks {}..{} hold too many blocks for the layout descriptor",
                    g * 8,
                    g * 8 + 8
                ));
            };
            blob.push(delta);
        }
    }
    blob.resize(blob.len().next_multiple_of(8), 0);
    // What every plain build measured carries here, at 128 KiB blocks too (see `describe`).
    blob.extend_from_slice(&[0x00, 0x00, 0x04]);
    for r in &recs {
        blob.extend_from_slice(&r.to_le_bytes()[..9]);
    }
    blob.resize(blob.len().next_multiple_of(8), 0);

    // Read it back the way the console will, and require exactly the blocks we stored.
    let walked = describe(&blob)?;
    // And everything else the console's APR metadata build checks (see
    // `check_descriptor`): every window opened by an anchor, the descriptor's end included, the
    // ublock index, the boundary table and the terminator and sentinel.
    check_descriptor(&blob)?;
    if walked.len() != image.blocks.len() {
        return format_err("the descriptor does not walk back to its blocks");
    }
    for (w, b) in walked.iter().zip(&image.blocks) {
        if w.logical != b.logical
            || w.len != u64::from(b.len)
            || w.stored_at != b.stored_at
            || w.stored_len != b.stored_len()
            || w.even_len != u64::from(b.halves[0].0)
        {
            return format_err(format!(
                "the descriptor misdescribes the block at {:#x}",
                b.logical
            ));
        }
    }
    Ok(blob)
}

/// A block as a descriptor records it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DescribedBlock {
    pub logical: u64,
    pub len: u64,
    pub stored_at: u64,
    pub even_len: u64,
    pub stored_len: u64,
    pub even_lz: bool,
    pub odd_lz: bool,
    /// The record's mode bits 32..=36, as stored: 32 and 35 mark delta literals (literal mode 0)
    /// in the even and odd halves, 33 and 36 mark LZ halves, 34 is `odd_reset` (the odd half restarts the decoder;
    /// set on every raw odd half and on Sony's bare entropy-array halves). Lets a
    /// reader with a full Kraken decoder read Sony's own blocks, which ours does not.
    pub mode_bits: u8,
    /// The block's byte shuffle, an index into [`SHUFFLES`] (0: none).
    pub shuffle: u8,
}

/// The PFSv3 byte shuffles (LibProsperoPkg's 13 concrete `PfsShufflePattern`s, `None` first),
/// as the field sizes of one 8- or 16-byte vector. A shuffled block is stored as a
/// structure-of-arrays de-interleave of each 64 KiB unit: every vector's first field, then every
/// vector's second, ...; a trailing partial vector stays as it is. A descriptor's shuffle table
/// lists a pattern as these sizes, zero-padded to 8 bytes.
pub const SHUFFLES: [&[u8]; 13] = [
    &[],
    &[4, 4],
    &[2, 2, 4],
    &[1, 1, 6],
    &[1, 1, 1, 1, 1, 1, 1, 1],
    &[8, 2, 2, 4],
    &[1, 1, 6, 2, 2, 4],
    &[1, 1, 6, 1, 1, 6],
    &[4, 4, 4, 4],
    &[8, 8],
    &[8, 4, 4],
    &[2, 6],
    &[2, 6, 2, 6],
];
const SHUFFLE_UNIT: usize = 0x1_0000;

/// Undo shuffle `SHUFFLES[pattern]` in `data`, a decoded block, one 64 KiB unit at a time.
fn deshuffle(data: &mut [u8], pattern: u8) -> Result<()> {
    let Some(&fields) = SHUFFLES.get(pattern as usize) else {
        return format_err(format!(
            "shuffle pattern {pattern} is not one of the 13 known"
        ));
    };
    let stride: usize = fields.iter().map(|&f| f as usize).sum();
    if stride == 0 {
        return Ok(());
    }
    let mut unit = Vec::with_capacity(SHUFFLE_UNIT.min(data.len()));
    for chunk in data.chunks_mut(SHUFFLE_UNIT) {
        unit.clear();
        unit.extend_from_slice(chunk);
        let vectors = chunk.len() / stride;
        let (mut off, mut at) = (0, 0);
        for &f in fields {
            let f = f as usize;
            for v in 0..vectors {
                chunk[v * stride + off..][..f].copy_from_slice(&unit[at..at + f]);
                at += f;
            }
            off += f;
        }
    }
    Ok(())
}

/// Walk a descriptor the way the console does: records in order, anchors moving the stored
/// cursor, blocks tiling the mount from each file boundary. Used to check what [`layout`]
/// writes, and able to read Sony's own packages.
///
/// The descriptor is untrusted input (a package being read back, or someone else's): every
/// count and offset is checked against the blob before it sizes or slices anything, so a
/// truncated or corrupt one is a [`crate::Error::Format`], never a panic. Each block it returns
/// is at most 256 KiB long.
pub fn describe(blob: &[u8]) -> Result<Vec<DescribedBlock>> {
    let word = |at: usize| u64::from_le_bytes(blob[at..at + 8].try_into().unwrap());
    if blob.len() < 16 {
        return format_err("descriptor too short");
    }
    let (w0, w1) = (word(0), word(8));
    let files = (w0 & 0xFF_FFFF) as usize + 1;
    let ublocks = (w0 >> 32) & 0xFF_FFFF;
    let outer = (w1 & 0xFF_FFFF) as usize;
    let shuffle = ((w0 >> 28) & 0xF) as usize;
    let records = ((w1 >> 24) & 0xFF_FFFF) as usize + 2;
    // The outer-block digests, then the shuffle-pattern table (8 B each), then `fidx`.
    let fidx_at = 16 + (outer + shuffle) * 8;
    // Every count is a 24-bit field, so these sums cannot overflow; the tables they place must
    // all lie inside the blob before the boundary table is sliced or a record read.
    let u2c_end = fidx_at + files * 6 + (ublocks / 8 + 1) as usize * 10;
    let rec_at = u2c_end.next_multiple_of(8) + 3;
    if blob.len() < rec_at + records * 9 {
        return format_err("descriptor shorter than its records");
    }
    // Each listed pattern as an index into `SHUFFLES`; all zeros is the identity.
    let table = (0..shuffle)
        .map(|p| {
            let e = &blob[16 + (outer + p) * 8..][..8];
            let used = e.iter().position(|&x| x == 0).unwrap_or(8);
            SHUFFLES
                .iter()
                .position(|s| e[used..].iter().all(|&x| x == 0) && **s == e[..used])
                .map(|id| id as u8)
                .ok_or_else(|| {
                    crate::Error::Format(format!(
                        "shuffle pattern {p}: unknown descriptor {e:02x?}"
                    ))
                })
        })
        .collect::<Result<Vec<u8>>>()?;
    let entries: Vec<(u64, u8)> = (0..files)
        .map(|i| {
            let r = &blob[fidx_at + i * 6..fidx_at + i * 6 + 6];
            (
                u64::from_le_bytes([r[0], r[1], r[2], r[3], r[4], 0, 0, 0]),
                r[5],
            )
        })
        .collect();
    let mount = entries.last().map_or(0, |e| e.0);
    if let Some(e) = entries.iter().find(|e| e.0 > mount) {
        return format_err(format!(
            "a file boundary at {:#x} lies past the mount's end {mount:#x}",
            e.0
        ));
    }
    let mut bounds: Vec<u64> = entries.iter().map(|e| e.0).collect();
    bounds.sort_unstable();
    bounds.dedup();
    // An entry of type 0x40 starts a stretch with no stored data: no record describes it and the
    // walk steps over it to the next entry (Sony's Astro Bot has 1,988 of them; the last entry,
    // the mount's end, carries the same type). Where an ordinary entry starts at the same offset,
    // that one wins.
    let ordinary: std::collections::HashSet<u64> = entries
        .iter()
        .filter(|e| e.1 != GAP_TYPE)
        .map(|e| e.0)
        .collect();
    let gaps: std::collections::HashMap<u64, u64> = entries
        .iter()
        .filter(|e| e.1 == GAP_TYPE && e.0 < mount && !ordinary.contains(&e.0))
        .map(|e| {
            let at = bounds.partition_point(|&b| b <= e.0);
            (e.0, bounds.get(at).copied().unwrap_or(mount))
        })
        .collect();
    // The three bytes before the records read `00 00 04` in every plain build measured (Sony's,
    // LibProsperoPkg's at 128 and 256 KiB blocks, ours). Other builders carry other values
    // there (`00 00 06` in a LIH patch, PPSA23566 01.006; `00 00 55` in PSVIETHOA's updates and
    // remasters), and their records' carried nibbles don't follow the rule below; their blocks
    // are placed exactly as a plain build's are, so only those two checks are left out.
    let strict = blob[rec_at - 3..rec_at] == [0x00, 0x00, 0x04];
    let rec = |i: usize| {
        let mut x = [0u8; 16];
        x[..9].copy_from_slice(&blob[rec_at + i * 9..rec_at + i * 9 + 9]);
        u128::from_le_bytes(x)
    };
    let mut out = Vec::new();
    let (mut cursor, mut logical) = (0u64, 0u64);
    let mut next_is_anchor = true; // index 0 is the start anchor
                                   // The previous record's bits 68–71: the low nibble of this record's key (see `layout`).
    let mut carried_nibble = 0u64;
    for i in 0..records.saturating_sub(1) {
        let v = rec(i);
        let f = |lo: u32, w: u32| ((v >> lo) & ((1u128 << w) - 1)) as u64;
        let nibble = std::mem::replace(&mut carried_nibble, f(68, 4));
        let anchor = next_is_anchor;
        next_is_anchor = f(66, 1) == 1 && !anchor;
        if anchor {
            cursor = (f(26, 22) << 18) | f(48, 18);
            // The terminator (the second-last record) is the one key nobody carries.
            let terminator = i + 2 == records;
            if strict && i > 0 && !terminator && nibble != (cursor >> 16) & 0xF {
                return format_err(format!(
                    "record {i}: the anchor's position nibble disagrees"
                ));
            }
            continue;
        }
        while let Some(&end) = gaps.get(&logical) {
            logical = end;
        }
        if strict && i > 0 && nibble != logical & 0xF {
            return format_err(format!(
                "record {i}: the exact start's low nibble disagrees (the console would read the \
                 block at the wrong offset)"
            ));
        }
        if logical >= mount {
            return format_err(format!(
                "record {i}: a block starts at {logical:#x}, at or past the mount's end {mount:#x}"
            ));
        }
        let next_bound = *bounds.iter().find(|&&b| b > logical).unwrap_or(&mount);
        if (logical % WINDOW) >> 4 != f(0, 14) {
            return format_err(format!("record {i}: logical offset disagrees"));
        }
        // A block runs to the next boundary, the mount's end or 256 KiB, whichever comes
        // first, unless the next block record starts before that: a build at a smaller block
        // size (128 KiB measured, LibProsperoPkg's `--block-size 128`) says so only by where
        // that record starts within its window (bits 0..13, to 16 bytes; the nibble the record
        // before it carries makes it exact). Its padding region still uses 256 KiB blocks.
        let cap = logical + (next_bound.min(mount) - logical).min(UBLOCK);
        // The record after an anchor is never one, and the sentinel (the last) is no block.
        let next = if f(66, 1) == 1 { i + 2 } else { i + 1 };
        let mut after_cap = cap;
        while let Some(&end) = gaps.get(&after_cap) {
            after_cap = end;
        }
        let next_key = rec(next.min(records - 1)) as u64 & 0x3FFF;
        // A next record where the full-length block would leave off says nothing: that also
        // keeps a block before a sparse stretch whole, whatever the stretch's length does to
        // the window offset (Sony's Astro Bot has 1,988 of them). A plain build's carried nibble
        // settles the last 16 bytes.
        let leaves_off_at_cap = next_key == (after_cap % WINDOW) >> 4
            && (!strict || (rec(next - 1) >> 68) as u64 & 0xF == after_cap & 0xF);
        let len = if next + 1 < records && !leaves_off_at_cap {
            let at16 = (logical & !(WINDOW - 1)) | (next_key << 4);
            let at16 = if at16 <= logical & !0xF {
                at16 + WINDOW
            } else {
                at16
            };
            // The low nibble: a plain build's carried one; elsewhere it isn't trusted, and a
            // block that ends before a boundary is a whole multiple of 64 KiB, so the next one
            // starts on this one's nibble.
            let low = if strict {
                (rec(next - 1) >> 68) as u64 & 0xF
            } else {
                logical & 0xF
            };
            let exact = at16 | low;
            // A next block under 16 bytes long (a 136 KiB build's file tail) starts within the
            // cap's own 16 bytes; only a plain build's carried nibble is trusted to say so.
            if at16 + 16 <= cap || (strict && exact < cap) {
                exact - logical
            } else {
                cap - logical
            }
        } else {
            cap - logical
        };
        // A block ends where its record says, within the window. The one case that cannot say
        // so is a block stored whole and raw — exactly 256 KiB, ending where it began modulo the
        // window — so a block whose halves are both raw takes the full window.
        let mut end = (cursor & !(WINDOW - 1)) | f(48, 18);
        if end < cursor {
            end += WINDOW;
        }
        let even_raw = f(33, 1) == 0 && f(14, 17) + 1 == len.min(kraken::HALF as u64);
        // Both halves raw is a whole raw block, whatever bit 34 (`odd_reset`) says: Sony sets it
        // on every raw odd half.
        let odd_raw = f(36, 1) == 0;
        if end == cursor && even_raw && odd_raw && len > kraken::HALF as u64 {
            end += WINDOW;
        }
        // Bits 44..47: 0 for none, else the table's pattern k - 1 (measured on LibProsperoPkg's
        // `--pfs v3` builds, every pattern and the predictive ones).
        let shuffle = match f(44, 4) as usize {
            0 => 0,
            k => *table.get(k - 1).ok_or_else(|| {
                crate::Error::Format(format!(
                    "record {i}: shuffle index {k} is past the table's {} pattern(s)",
                    table.len()
                ))
            })?,
        };
        out.push(DescribedBlock {
            logical,
            len,
            stored_at: cursor,
            even_len: f(14, 17) + 1,
            stored_len: end - cursor,
            even_lz: f(33, 1) == 1,
            odd_lz: f(36, 1) == 1,
            mode_bits: f(32, 5) as u8,
            shuffle,
        });
        cursor = end;
        logical += len;
    }
    while let Some(&end) = gaps.get(&logical) {
        logical = end;
    }
    if logical != mount {
        return format_err(format!(
            "blocks tile to {logical:#x}, the mount is {mount:#x}"
        ));
    }
    Ok(out)
}

/// Check a descriptor's records against the console's window rule, which [`describe`]
/// does not need to walk them but the console's APR metadata build (`validate_bind`) enforces:
/// every 16th record (index 16k) is an anchor, the terminator and the sentinel after it
/// included. Two anchors never follow each other, so no anchor may sit at 16k+15. The
/// terminator is an anchor, so it may open a window: Publishing Tools 2.79 put it on record
/// 0x340 of a small build (a synthetic game, 834 records); [`layout`] still keeps it off a
/// window's first record, which no console test has covered yet.
///
/// A record is an anchor when the record before it, itself no anchor, sets bit 66 (index 0 is
/// the start anchor); the terminator is the second-last record, the sentinel the last. Sony's
/// packages and ours that play pass; the two the console refused fail: It Takes Two with a
/// placeholder's jump at record 0x2d13f, and Uncharted with its terminator at 0x9ebbf, which put
/// the sentinel on 0x9ebc0.
pub fn check_windows(blob: &[u8]) -> Result<()> {
    if blob.len() < 16 {
        return format_err("descriptor too short");
    }
    let word = |at: usize| u64::from_le_bytes(blob[at..at + 8].try_into().unwrap());
    let (w0, w1) = (word(0), word(8));
    let files = (w0 & 0xFF_FFFF) as usize + 1;
    let ublocks = ((w0 >> 32) & 0xFF_FFFF) as usize;
    let tables = (w1 & 0xFF_FFFF) as usize + ((w0 >> 28) & 0xF) as usize;
    let records = ((w1 >> 24) & 0xFF_FFFF) as usize + 2;
    let rec_at = (16 + tables * 8 + files * 6 + (ublocks / 8 + 1) * 10).next_multiple_of(8) + 3;
    if blob.len() < rec_at + records * 9 {
        return format_err("descriptor shorter than its records");
    }
    let run_end = |i: usize| blob[rec_at + i * 9 + 8] >> 2 & 1 == 1; // bit 66
    let (terminator, sentinel) = (records - 2, records - 1);
    let mut is_anchor = true; // record 0
    for i in 0..records {
        if i > 0 {
            is_anchor = run_end(i - 1) && !is_anchor;
        }
        let what = if i == terminator {
            "the terminator"
        } else if i == sentinel {
            "the sentinel"
        } else {
            "a block"
        };
        if i % 16 == 0 && !is_anchor {
            return format_err(format!(
                "layout record {i:#x} opens a window but is {what}, not an anchor (the console \
                 refuses the package: validate_bind)"
            ));
        }
        if i == terminator && !is_anchor {
            return format_err(format!(
                "layout record {i:#x}, the terminator, is not an anchor"
            ));
        }
        if i == sentinel && is_anchor {
            return format_err(format!("layout record {i:#x}, the sentinel, is an anchor"));
        }
    }
    Ok(())
}

/// Check everything the console's APR metadata build reads of a descriptor against
/// the rules Publishing Tools 2.79's packages keep (It Takes Two, Uncharted and 47 synthetic
/// builds of edge geometries, all passing), beyond what [`describe`] needs to walk it. The
/// console refused ours twice with `validate_bind` errors in the records (section 0x9), the
/// ublock index (0xa) and the boundary table (0xb); this is the read-back that fails a build
/// instead:
///
/// - the window rule ([`check_windows`]);
/// - the terminator: an anchor with no tweak index, bits 66–67 = 2; the sentinel: the mount's
///   end within its window (bits 0–13) and nothing else;
/// - every other anchor's position in 1 MiB units (bits 0–25) agrees with its exact position;
/// - the boundary table (`fidx`): offsets never go back, entry types 0 or 0x40, the mount's end
///   last with type 0x40, the data end no later than the metadata base and that no later than
///   the mount, and one ublock per 256 KiB of the mount;
/// - the ublock index (`u2c`): each ublock's entry, the ones past the mount's end included (as
///   many as the last group of eight holds), names the first block record starting at or after
///   the ublock, or the sentinel when none does;
/// - the blob ends on an 8-byte boundary after its records.
pub fn check_descriptor(blob: &[u8]) -> Result<()> {
    check_windows(blob)?;
    let blocks = describe(blob)?;
    let word = |at: usize| u64::from_le_bytes(blob[at..at + 8].try_into().unwrap());
    let (w0, w1) = (word(0), word(8));
    let files = (w0 & 0xFF_FFFF) as usize + 1;
    let ublocks = (w0 >> 32) & 0xFF_FFFF;
    let tables = (w1 & 0xFF_FFFF) as usize + ((w0 >> 28) & 0xF) as usize;
    let records = ((w1 >> 24) & 0xFF_FFFF) as usize + 2;
    let fidx_at = 16 + tables * 8;
    let u2c_at = fidx_at + files * 6;
    let groups = (ublocks / 8 + 1) as usize;
    let rec_at = (u2c_at + groups * 10).next_multiple_of(8) + 3;
    if !blob.len().is_multiple_of(8) || blob.len() < rec_at + records * 9 {
        return format_err(format!(
            "the descriptor is {:#x} bytes, not its records' end rounded to 8",
            blob.len()
        ));
    }
    let rec = |i: usize| {
        let mut x = [0u8; 16];
        x[..9].copy_from_slice(&blob[rec_at + i * 9..rec_at + i * 9 + 9]);
        u128::from_le_bytes(x)
    };
    let f = |v: u128, lo: u32, w: u32| ((v >> lo) & ((1u128 << w) - 1)) as u64;
    let entries: Vec<(u64, u8)> = (0..files)
        .map(|i| {
            let r = &blob[fidx_at + i * 6..fidx_at + i * 6 + 6];
            (
                u64::from_le_bytes([r[0], r[1], r[2], r[3], r[4], 0, 0, 0]),
                r[5],
            )
        })
        .collect();
    let mount = entries[files - 1].0;
    if files < 3 || entries[files - 1].1 != GAP_TYPE {
        return format_err("the boundary table does not end with the mount's end (type 0x40)");
    }
    if let Some(w) = entries.windows(2).find(|w| w[1].0 < w[0].0) {
        return format_err(format!(
            "the boundary table goes back from {:#x} to {:#x}",
            w[0].0, w[1].0
        ));
    }
    if let Some(e) = entries.iter().find(|e| e.1 != 0 && e.1 != GAP_TYPE) {
        return format_err(format!("boundary {:#x} has type {:#x}", e.0, e.1));
    }
    if ublocks != mount.div_ceil(UBLOCK) {
        return format_err(format!("{ublocks} ublocks for a mount of {mount:#x} bytes"));
    }
    let (terminator, sentinel) = (records - 2, records - 1);
    let t = rec(terminator);
    if f(t, 0, 26) != 0 || f(t, 66, 2) != 2 {
        return format_err(format!("layout record {terminator:#x} is no terminator"));
    }
    let s = rec(sentinel);
    if s != u128::from((mount % WINDOW) >> 4) {
        return format_err(format!(
            "the sentinel {s:#x} does not end the mount at {mount:#x}"
        ));
    }
    // Which records are blocks, in order: the anchors are the window rule's.
    let mut block_records = Vec::with_capacity(blocks.len());
    let mut is_anchor = true;
    for i in 0..sentinel {
        if i > 0 {
            is_anchor = f(rec(i - 1), 66, 1) == 1 && !is_anchor;
        }
        let v = rec(i);
        if is_anchor {
            let at = (f(v, 26, 22) << 18) | f(v, 48, 18);
            if i != terminator && f(v, 0, 26) != (at >> 20) & ((1 << 26) - 1) {
                return format_err(format!(
                    "layout record {i:#x}: the anchor's 1 MiB position disagrees with {at:#x}"
                ));
            }
        } else {
            block_records.push(i);
        }
    }
    if block_records.len() != blocks.len() {
        return format_err("the descriptor's block records and its walk disagree");
    }
    for g in 0..groups {
        let at = u2c_at + g * 10;
        let base = u32::from_le_bytes([blob[at], blob[at + 1], blob[at + 2], 0]) as usize;
        for j in 0..8 {
            let got = if j == 0 {
                base
            } else {
                base + blob[at + 2 + j] as usize
            };
            let u = (g * 8 + j) as u64;
            let p = blocks.partition_point(|b| b.logical < u * UBLOCK);
            let want = block_records.get(p).copied().unwrap_or(sentinel);
            if got != want {
                return format_err(format!(
                    "ublock {u:#x}'s index entry names record {got:#x}, not {want:#x}"
                ));
            }
        }
    }
    let (data_end, meta_base) = (entries[files - 3].0, entries[files - 2].0);
    if data_end > meta_base || meta_base > mount {
        return format_err(format!(
            "data end {data_end:#x}, metadata base {meta_base:#x}, mount {mount:#x} out of order"
        ));
    }
    Ok(())
}

/// Decode block `b` of a stored image. `b` comes from [`describe`]; one built by hand is
/// checked the same way: a block longer than 256 KiB, or one running past the image, is an
/// error rather than an allocation or a panic.
pub fn decode_described(image: &[u8], b: &DescribedBlock) -> Result<Vec<u8>> {
    if b.len == 0 || b.len > UBLOCK {
        return format_err(format!(
            "a block of {:#x} bytes is not a Kraken block",
            b.len
        ));
    }
    // `describe` never gives a stored span over two windows; a longer one would be copied
    // before the decoder could refuse it.
    if b.stored_len > 2 * WINDOW || b.even_len > b.stored_len {
        return format_err(format!(
            "a block stored in {:#x} bytes ({:#x} even) is not a Kraken block",
            b.stored_len, b.even_len
        ));
    }
    let src = b
        .stored_at
        .checked_add(b.stored_len)
        .and_then(|end| Some(usize::try_from(b.stored_at).ok()?..usize::try_from(end).ok()?))
        .and_then(|range| image.get(range))
        .ok_or_else(|| crate::Error::Format("a block runs past the image".into()))?;
    let even_logical = b.len.min(kraken::HALF as u64);
    let mut halves = Vec::new();
    let (e, o) = src.split_at((b.even_len as usize).min(src.len()));
    let lz = |bytes: &[u8], delta: bool| {
        if delta {
            Half::LzDelta(bytes.to_vec())
        } else {
            Half::Lz(bytes.to_vec())
        }
    };
    // A half flagged LZ is an LZ chunk; one stored as long as it decodes is raw; one shorter
    // without the LZ flag is a bare entropy array (Sony's all-zero halves, #493: reading those
    // as LZ refused them as "chunk too short").
    let half = |bytes: &[u8], is_lz: bool, delta: bool, logical: u64| {
        if is_lz {
            lz(bytes, delta)
        } else if (bytes.len() as u64) < logical {
            Half::Entropy(bytes.to_vec())
        } else {
            Half::Raw(bytes.to_vec())
        }
    };
    halves.push(half(e, b.even_lz, b.mode_bits & 1 != 0, even_logical));
    if b.len > kraken::HALF as u64 {
        let odd_logical = b.len - kraken::HALF as u64;
        halves.push(half(o, b.odd_lz, b.mode_bits & 0b1000 != 0, odd_logical));
    }
    let mut data = kraken::decode_block(&halves, b.len as usize)?;
    deshuffle(&mut data, b.shuffle)?;
    Ok(data)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn image_of(
        blocks: Vec<StoredBlock>,
        mount: u64,
        data_end: u64,
        meta_base: u64,
    ) -> KrakenImage {
        let end = blocks.last().map_or(0, |b| b.stored_at + b.stored_len());
        KrakenImage {
            blocks,
            image_len: end.next_multiple_of(crate::BLOCK).max(crate::BLOCK),
            file_digests: Vec::new(),
            file_stored_at: Vec::new(),
            mount_size: mount,
            data_end,
            meta_base,
        }
    }

    fn b(logical: u64, len: u32, at: u64, halves: &[(u32, bool)], owner: Owner) -> StoredBlock {
        StoredBlock {
            logical,
            len,
            stored_at: at,
            halves: halves.to_vec(),
            delta: [false; 2],
            owner,
            integrity: Default::default(),
        }
    }

    /// `layout_len` is the length `layout` writes for blocks stored back to back, as `compress`
    /// stores them, at every window boundary.
    #[test]
    fn the_layout_length_is_known_before_the_layout() {
        for count in [1u64, 2, 14, 15, 16, 29, 30, 31, 100] {
            let mut blocks = Vec::new();
            let mut at = 0u64;
            for i in 0..count {
                let len = if i % 3 == 0 { 0x1000 } else { 0x40000 };
                let logical = blocks
                    .last()
                    .map_or(0, |p: &StoredBlock| p.logical + u64::from(p.len));
                blocks.push(b(
                    logical,
                    len,
                    at,
                    &[(len.min(0x20000), false)],
                    Owner::File(i as usize),
                ));
                at += u64::from(len.min(0x20000));
            }
            let mount = blocks.last().map_or(0, |p| p.logical + u64::from(p.len));
            let starts: Vec<u64> = blocks.iter().map(|p| p.logical).collect();
            let img = image_of(blocks, mount, mount, mount);
            let blob = layout(&img, &starts).unwrap();
            assert_eq!(
                blob.len() as u64,
                layout_len(count, mount, img.image_len, count),
                "{count} blocks"
            );
        }
    }

    /// `block_count` counts the blocks `plan_blocks` makes.
    #[test]
    fn the_block_count_matches_the_blocks_planned() {
        let mut files = vec![crate::source::SourceFile {
            path: "eboot.bin".into(),
            size: 0x9_1234,
        }];
        for i in 0..200u64 {
            files.push(crate::source::SourceFile {
                path: format!("data/{}/f{i}", i % 7),
                size: (i * 7919) % 0x9_0000,
            });
        }
        for spread in [false, true] {
            let plan = plan::build_with(&files, spread).unwrap();
            assert_eq!(block_count(&plan), plan_blocks(&plan).0.len() as u64);
        }
    }

    /// The Web Browser's own descriptor bytes, regenerated from its block list — every bit,
    /// including the next record's key nibble in bits 68–71 (0x14, 0x25, 0xa2 below are Sony's).
    #[test]
    fn records_and_tables_follow_the_decoded_format() {
        let blocks = vec![
            b(0, 0x60, 0, &[(0x60, false)], Owner::File(0)),
            b(0x60, 0x31d0, 0x10000, &[(0x31d0, false)], Owner::File(1)),
            b(0x3230, 0xa, 0x20000, &[(0xa, false)], Owner::File(2)),
            b(0x323a, 0x3a5e, 0x2000a, &[(0x6cc, true)], Owner::File(3)),
        ];
        // The Web Browser's first four files, as a mount of their own.
        let img = image_of(blocks, 0x6c98, 0x6c98, 0x6c98);
        let blob = layout(&img, &[0, 0x60, 0x3230, 0x323a]).unwrap();
        assert_eq!(describe(&blob).unwrap().len(), 4);
        // Records: start anchor, keystone, run end → anchor 0x10000, ...
        let files = 7;
        let rec_at = (16usize + 3 * 8 + files * 6 + 10).next_multiple_of(8) + 3;
        let rec = |i: usize| {
            let mut x = [0u8; 16];
            x[..9].copy_from_slice(&blob[rec_at + i * 9..rec_at + i * 9 + 9]);
            u128::from_le_bytes(x)
        };
        assert_eq!(rec(0), 0);
        let hex = |v: u128| v.to_le_bytes()[..9].to_vec();
        assert_eq!(
            hex(rec(1)),
            [0x00, 0xc0, 0x17, 0x80, 0x00, 0x00, 0x60, 0x00, 0x14]
        );
        assert_eq!(hex(rec(2)), [0, 0, 0, 0, 0, 0, 0, 0, 0x01]);
        assert_eq!(
            hex(rec(3)),
            [0x06, 0xc0, 0x73, 0x8c, 0x00, 0x00, 0xd0, 0x31, 0x25]
        );
        assert_eq!(hex(rec(4)), [0, 0, 0, 0, 0, 0, 0, 0, 0x02]);
        assert_eq!(
            hex(rec(5)),
            [0x23, 0x43, 0x02, 0x80, 0x00, 0x00, 0x0a, 0x00, 0xa2]
        );
        // The LZ block: flags 0x02 (even half LZ, literal mode 1), end 0x206d6.
        assert_eq!(
            hex(rec(6))[..8],
            [0x23, 0xc3, 0xb2, 0x81, 0x02, 0x00, 0xd6, 0x06]
        );
    }

    #[test]
    fn a_compressed_image_walks_back_to_its_blocks() {
        // Two files and a metadata region, laid out and walked back.
        let blocks = vec![
            b(
                0,
                0x40000,
                0,
                &[(0x100, true), (0x80, true)],
                Owner::File(0),
            ),
            b(0x40000, 0x1234, 0x180, &[(0x1234, false)], Owner::File(0)),
            b(0x41234, 0x1000, 0x13b4, &[(0x40, true)], Owner::File(1)),
            b(
                0x42234,
                0x3ddcc,
                0x13f4,
                &[(0x30, true), (0x30, true)],
                Owner::Gap,
            ),
            b(
                0x80000,
                0x40000,
                0x10000,
                &[(0x200, true), (0x200, true)],
                Owner::Meta,
            ),
        ];
        let img = image_of(blocks.clone(), 0xc0000, 0x42234, 0x80000);
        let blob = layout(&img, &[0, 0x41234]).unwrap();
        let d = describe(&blob).unwrap();
        assert_eq!(d.len(), blocks.len());
        for (want, got) in blocks.iter().zip(&d) {
            assert_eq!(got.logical, want.logical);
            assert_eq!(got.len, u64::from(want.len));
            assert_eq!(got.stored_at, want.stored_at);
            assert_eq!(got.stored_len, want.stored_len());
            assert_eq!(got.even_len, u64::from(want.halves[0].0));
        }
    }

    /// Sony's descriptors mark a stretch with no stored data by a `fidx` entry of type 0x40 (Astro
    /// Bot has 1,988, each one 256 KiB): no record describes it, and the walk steps over it. Read
    /// as a block, everything after the first one was placed 256 KiB late.
    #[test]
    fn a_gap_entry_has_no_record_and_is_stepped_over() {
        let blocks = vec![
            b(
                0,
                0x40000,
                0,
                &[(0x100, true), (0x80, true)],
                Owner::File(0),
            ),
            // 0x40000..0x80000: the gap, no block.
            b(0x80000, 0x230, 0x180, &[(0x230, false)], Owner::File(2)),
            b(0x80230, 0x1000, 0x3b0, &[(0x40, true)], Owner::File(3)),
            b(
                0x81230,
                0x3edd0,
                0x3f0,
                &[(0x30, true), (0x30, true)],
                Owner::Gap,
            ),
            b(
                0xc0000,
                0x40000,
                0x10000,
                &[(0x200, true), (0x200, true)],
                Owner::Meta,
            ),
        ];
        let img = image_of(blocks.clone(), 0x100000, 0x81230, 0xc0000);
        let entries = [(0, 0), (0x40000, GAP_TYPE), (0x80000, 0), (0x80230, 0)];
        let blob = layout_entries(&img, &entries).unwrap();
        let d = describe(&blob).unwrap();
        assert_eq!(d.len(), blocks.len());
        for (want, got) in blocks.iter().zip(&d) {
            assert_eq!(got.logical, want.logical);
            assert_eq!(got.len, u64::from(want.len));
            assert_eq!(got.stored_at, want.stored_at);
        }
        // The same entry as an ordinary file start is a stretch with a block missing.
        let plain: Vec<(u64, u8)> = entries.iter().map(|&(o, _)| (o, 0)).collect();
        assert!(layout_entries(&img, &plain).is_err());
    }

    #[test]
    fn a_window_anchor_opens_every_sixteenth_record() {
        let mut blocks = Vec::new();
        let mut at = 0u64;
        for i in 0..40u64 {
            blocks.push(b(
                i * 0x40000,
                0x40000,
                at,
                &[(0x100, true), (0x100, true)],
                Owner::File(0),
            ));
            at += 0x200;
        }
        let img = image_of(blocks.clone(), 40 * 0x40000, 40 * 0x40000, 40 * 0x40000);
        let blob = layout(&img, &[0]).unwrap();
        assert_eq!(describe(&blob).unwrap().len(), 40);
    }

    /// A stored jump that would put its anchor last in a window (record 16k+15) gets a
    /// redundant anchor earlier in the window, so the jump lands on the window's own anchor:
    /// every 16th record stays an anchor, and none sits at 16k+15 (It Takes Two's placeholders,
    /// refused by the console's `validate_bind` before this).
    #[test]
    fn a_jump_never_takes_a_windows_last_record() {
        for before in 1..40u64 {
            let mut blocks = Vec::new();
            let mut at = 0u64;
            for i in 0..before + 20 {
                if i == before || i == before + 5 {
                    at = at.next_multiple_of(0x10000) + 0x10000;
                }
                blocks.push(b(
                    i * 0x40000,
                    0x40000,
                    at,
                    &[(0x100, true), (0x100, true)],
                    Owner::File(0),
                ));
                at += 0x200;
            }
            let n = blocks.len() as u64;
            let img = image_of(blocks.clone(), n * 0x40000, n * 0x40000, n * 0x40000);
            let blob = layout(&img, &[0]).unwrap();
            let walked = describe(&blob).unwrap();
            assert_eq!(walked.len(), blocks.len());
            for (w, want) in walked.iter().zip(&blocks) {
                assert_eq!((w.logical, w.stored_at), (want.logical, want.stored_at));
            }
            let rec_at = field_at(&blob) + 3;
            let records = ((u64::from_le_bytes(blob[8..16].try_into().unwrap()) >> 24) & 0xFF_FFFF)
                as usize
                + 2;
            let rec = |i: usize| {
                let mut r = [0u8; 16];
                r[..9].copy_from_slice(&blob[rec_at + i * 9..rec_at + i * 9 + 9]);
                u128::from_le_bytes(r)
            };
            let mut is_anchor = vec![true];
            for i in 1..records {
                is_anchor.push(rec(i - 1) >> 66 & 1 == 1 && !is_anchor[i - 1]);
            }
            for (i, &a) in is_anchor.iter().enumerate().take(records - 2) {
                if i % 16 == 0 {
                    assert!(a, "before {before}: record {i} opens a window");
                }
                if i % 16 == 15 {
                    assert!(!a, "before {before}: record {i} is an anchor");
                }
            }
            check_windows(&blob).unwrap();
        }
    }

    /// Uncharted's geometry: whatever the block count, and with the stored position
    /// jumping (PlayGo's placeholders) at or just before the last blocks or not at all, the
    /// terminator lands neither last in a window (its sentinel would open the next one: the
    /// console refused Uncharted's at record 0x9ebc0) nor first. Every block still walks back,
    /// and a back-to-back layout is as long as `layout_len` says.
    #[test]
    fn the_terminator_never_ends_or_opens_a_window() {
        for count in 1..80u64 {
            for jumps in [&[][..], &[1], &[2], &[3], &[1, 3], &[2, 4], &[1, 2, 5]] {
                let jump_at: Vec<u64> = jumps
                    .iter()
                    .filter(|&&j| j < count)
                    .map(|&j| count - j)
                    .collect();
                if jump_at.len() != jumps.len() {
                    continue;
                }
                let mut blocks = Vec::new();
                let mut at = 0u64;
                for i in 0..count {
                    if jump_at.contains(&i) {
                        at = at.next_multiple_of(0x10000) + 0x10000;
                    }
                    blocks.push(b(
                        i * 0x40000,
                        0x40000,
                        at,
                        &[(0x100, true), (0x100, true)],
                        Owner::File(0),
                    ));
                    at += 0x200;
                }
                let img = image_of(
                    blocks.clone(),
                    count * 0x40000,
                    count * 0x40000,
                    count * 0x40000,
                );
                let blob = layout(&img, &[0]).unwrap_or_else(|e| panic!("{count} {jumps:?}: {e}"));
                check_windows(&blob).unwrap_or_else(|e| panic!("{count} {jumps:?}: {e}"));
                let walked = describe(&blob).unwrap();
                assert_eq!(walked.len(), blocks.len());
                for (w, want) in walked.iter().zip(&blocks) {
                    assert_eq!((w.logical, w.stored_at), (want.logical, want.stored_at));
                }
                let records = ((u64::from_le_bytes(blob[8..16].try_into().unwrap()) >> 24)
                    & 0xFF_FFFF) as usize
                    + 2;
                let terminator = records - 2;
                assert!(
                    (2..=14).contains(&(terminator % 16)),
                    "{count} {jumps:?}: terminator at {terminator}"
                );
                if jumps.is_empty() {
                    assert_eq!(
                        blob.len() as u64,
                        layout_len(1, count * 0x40000, img.image_len, count),
                        "{count} blocks"
                    );
                }
            }
        }
    }

    /// A descriptor with no tables and these records, anchors where `anchor` says (bit 66 set on
    /// the record before each), the last two the terminator and the sentinel.
    fn records_only(anchor: &[bool]) -> Vec<u8> {
        let records = anchor.len() as u64;
        let mut blob = Vec::new();
        blob.extend_from_slice(&(2u64 << 24).to_le_bytes());
        blob.extend_from_slice(&((records - 2) << 24).to_le_bytes());
        blob.resize(16 + 6 + 10, 0);
        blob.resize(blob.len().next_multiple_of(8), 0);
        blob.extend_from_slice(&[0x00, 0x00, 0x04]);
        for i in 0..anchor.len() {
            let mut r = [0u8; 9];
            if anchor.get(i + 1) == Some(&true) {
                r[8] |= 1 << 2;
            }
            blob.extend_from_slice(&r);
        }
        blob
    }

    /// The checker: Uncharted's descriptor ended with the terminator at 16k+15, It Takes Two's
    /// had a jump's anchor there; both put a block or the sentinel on a window's first record.
    #[test]
    fn the_window_check_refuses_what_the_console_refused() {
        // anchor, `blocks` blocks, terminator, sentinel.
        let ending = |blocks: usize| {
            let mut a = vec![true];
            a.extend(std::iter::repeat_n(false, blocks));
            a.extend([true, false]);
            a
        };
        check_windows(&records_only(&ending(13))).unwrap();
        check_windows(&records_only(&ending(1))).unwrap();
        // Uncharted: the terminator at 15, the sentinel at 16.
        let e = check_windows(&records_only(&ending(14))).unwrap_err();
        assert!(e.to_string().contains("the sentinel"), "{e}");
        // The terminator opening a window, as Publishing Tools 2.79 leaves it in some builds.
        check_windows(&records_only(&ending(15))).unwrap();
        // It Takes Two: a jump's anchor at 15, a block at 16.
        let mut itt = ending(20);
        itt[15] = true;
        let e = check_windows(&records_only(&itt)).unwrap_err();
        assert!(e.to_string().contains("a block"), "{e}");
        // The same jump moved onto the window's anchor passes.
        let mut fixed = ending(20);
        fixed[16] = true;
        check_windows(&records_only(&fixed)).unwrap();
    }

    /// A small deterministic generator for the property tests (xorshift64*).
    struct Rng(u64);

    impl Rng {
        fn below(&mut self, n: u64) -> u64 {
            self.0 ^= self.0 << 13;
            self.0 ^= self.0 >> 7;
            self.0 ^= self.0 << 17;
            self.0.wrapping_mul(0x2545_F491_4F6C_DD1D) % n.max(1)
        }

        /// A file size, often on a boundary: empty, under 16 bytes, a 64 KiB block or a 256 KiB
        /// ublock exactly or one byte either side, or anything up to a few ublocks.
        fn size(&mut self) -> u64 {
            let edge = [0x1_0000, UBLOCK, 2 * UBLOCK, crate::playgo::PLACEHOLDER_LEN];
            match self.below(8) {
                0 => 0,
                1 => 1 + self.below(16),
                2 | 3 => {
                    let e = edge[self.below(edge.len() as u64) as usize];
                    e + self.below(3) - 1
                }
                4 => 16 + self.below(4000),
                _ => 1 + self.below(4 * UBLOCK),
            }
        }

        /// How a block of `len` bytes is stored: both halves raw, or LZ halves of random sizes.
        fn halves(&mut self, len: u32) -> Vec<(u32, bool)> {
            let half = kraken::HALF as u32;
            let raw = self.below(3) == 0;
            let mut out = Vec::new();
            for part in [len.min(half), len.saturating_sub(half)] {
                if part == 0 {
                    break;
                }
                out.push(if raw {
                    (part, false)
                } else {
                    (1 + self.below(u64::from(part)) as u32, true)
                });
            }
            out
        }
    }

    /// Store `plan`'s blocks as `compress` does (back to back, a placeholder's first block, the
    /// block after the last placeholder and each region's first on a 64 KiB unit of its own),
    /// each with random halves.
    fn store(plan: &Plan, rng: &mut Rng) -> KrakenImage {
        let (todo, data_end) = plan_blocks(plan);
        let mut blocks: Vec<StoredBlock> = Vec::new();
        let mut cursor = 0u64;
        let mut in_placeholder = false;
        for t in todo {
            let placeholder =
                matches!(&t.source, Some((path, _)) if crate::playgo::is_placeholder(path));
            let opens = matches!(&t.source, Some((_, 0)));
            let region_opens = blocks.last().is_some_and(|b| {
                !matches!(
                    (b.owner, t.owner),
                    (Owner::File(_), Owner::File(_))
                        | (Owner::Gap, Owner::Gap)
                        | (Owner::Meta, Owner::Meta)
                )
            });
            if (placeholder && opens) || (in_placeholder && !placeholder) || region_opens {
                cursor = cursor.next_multiple_of(crate::BLOCK);
            }
            in_placeholder = placeholder;
            let halves = rng.halves(t.len as u32);
            let block = b(t.logical, t.len as u32, cursor, &halves, t.owner);
            cursor += block.stored_len();
            blocks.push(block);
        }
        KrakenImage {
            blocks,
            image_len: cursor.next_multiple_of(crate::BLOCK).max(crate::BLOCK),
            file_digests: Vec::new(),
            file_stored_at: Vec::new(),
            mount_size: plan.ndblock * crate::BLOCK,
            data_end,
            meta_base: plan.meta_base,
        }
    }

    /// Random games through the planner and the descriptor writer: file counts around
    /// the 30 starts a ublock takes, sizes on 16-byte, 64 KiB, 256 KiB and 1 MiB boundaries,
    /// empty files, tiny files in runs, and 0 to 254 PlayGo placeholders. Every descriptor
    /// must pass every check the console's APR metadata build makes ([`check_descriptor`]),
    /// walk back to exactly the blocks stored, and have as many blocks as [`block_count`]
    /// predicts; every `fidx` span is its file's size (16 bytes for a file under 16) or a hole's
    /// 256 KiB, and no ublock opens more than 30 files.
    #[test]
    fn random_games_lay_out_as_the_console_reads_them() {
        let mut rng = Rng(0x9E37_79B9_7F4A_7C15);
        let mut terminators = [0u32; 16];
        for case in 0..1500 {
            let mut files: Vec<crate::source::SourceFile> = vec![
                crate::source::SourceFile {
                    path: "eboot.bin".into(),
                    size: 1 + rng.below(UBLOCK * 3),
                },
                crate::source::SourceFile {
                    path: "sce_sys/keystone".into(),
                    size: 96,
                },
            ];
            let runs = 1 + rng.below(4);
            for r in 0..runs {
                let count = match rng.below(4) {
                    0 => 28 + rng.below(5),
                    1 => 58 + rng.below(5),
                    2 => rng.below(200),
                    _ => rng.below(12),
                };
                let tiny = rng.below(2) == 0;
                for i in 0..count {
                    let size = if tiny { rng.below(5000) } else { rng.size() };
                    files.push(crate::source::SourceFile {
                        path: format!("d{r}/f{i:04}"),
                        size,
                    });
                }
            }
            let chunks = match rng.below(4) {
                0 => 1,
                1 => 100,
                2 => 255,
                _ => 1 + rng.below(255) as u16,
            };
            for p in crate::playgo::placeholders(chunks, &["ja-JP", "en-US"]) {
                files.push(crate::source::SourceFile {
                    path: p,
                    size: crate::playgo::PLACEHOLDER_LEN,
                });
            }
            let plan = crate::plan::build_with(&files, true).unwrap();
            let img = store(&plan, &mut rng);
            assert_eq!(img.blocks.len() as u64, block_count(&plan), "case {case}");
            let blob = layout_for(&img, &plan).unwrap_or_else(|e| panic!("case {case}: {e}"));
            check_descriptor(&blob).unwrap_or_else(|e| panic!("case {case}: {e}"));
            let walked = describe(&blob).unwrap();
            assert_eq!(walked.len(), img.blocks.len(), "case {case}");
            for (w, want) in walked.iter().zip(&img.blocks) {
                assert_eq!(
                    (w.logical, w.len, w.stored_at, w.stored_len),
                    (
                        want.logical,
                        u64::from(want.len),
                        want.stored_at,
                        want.stored_len()
                    ),
                    "case {case}"
                );
            }
            let records = ((u64::from_le_bytes(blob[8..16].try_into().unwrap()) >> 24) & 0xFF_FFFF)
                as usize
                + 2;
            let terminator = records - 2;
            assert!(
                (2..=14).contains(&(terminator % 16)),
                "case {case}: terminator {terminator}"
            );
            terminators[terminator % 16] += 1;
            // The boundary table: a file's span is its size (a file under 16 bytes owns its
            // 16-byte unit), a hole's 256 KiB; at most 30 files start in a ublock.
            let fidx = plan.fidx_entries();
            let mut starts = std::collections::HashMap::<u64, u32>::new();
            for (i, &(at, kind)) in fidx.iter().enumerate() {
                let next = fidx.get(i + 1).map_or(img.data_end, |e| e.0);
                if kind == GAP_TYPE {
                    assert_eq!(next - at, UBLOCK, "case {case}: hole at {at:#x}");
                    continue;
                }
                let f = plan
                    .files
                    .iter()
                    .find(|f| f.logical_offset == at && f.size > 0)
                    .unwrap();
                if f.size >= 16 {
                    assert_eq!(
                        next - at,
                        f.size,
                        "case {case}: {} at {at:#x}, next {:?}",
                        f.path,
                        fidx.get(i + 1)
                    );
                } else {
                    assert!(
                        next - at >= f.size && next - at <= 16,
                        "case {case}: {} ({} bytes) at {at:#x}, next {:?}",
                        f.path,
                        f.size,
                        fidx.get(i + 1)
                    );
                }
                *starts.entry(at / UBLOCK).or_default() += 1;
            }
            assert!(
                starts.values().all(|&n| n <= plan::MAX_STARTS_PER_UBLOCK),
                "case {case}: a ublock opens more than 30 files"
            );
        }
        // The generator reached every position the terminator may take.
        assert!(terminators[2..15].iter().all(|&n| n > 0), "{terminators:?}");
    }

    /// Stored jumps anywhere (two or more blocks apart, as PlayGo's placeholders and the
    /// regions put them), holes, blocks of every length and storage: every descriptor passes
    /// [`check_descriptor`] and walks back, whatever record the jumps and the end fall on.
    #[test]
    fn random_jumps_and_holes_pass_every_check() {
        let mut rng = Rng(0xD1B5_4A32_D192_ED03);
        for case in 0..4000 {
            let mut blocks = Vec::new();
            let mut entries = Vec::new();
            let (mut logical, mut at) = (0u64, 0u64);
            let mut since_jump = 2;
            let files = 1 + rng.below(30);
            for fi in 0..files {
                if fi > 0 && rng.below(6) == 0 {
                    entries.push((logical, GAP_TYPE));
                    logical += UBLOCK;
                }
                entries.push((logical, 0));
                let size = match rng.below(4) {
                    0 => 16,
                    1 => UBLOCK * (1 + rng.below(3)),
                    _ => 16 + rng.below(3 * UBLOCK) / 16 * 16,
                };
                let mut off = 0;
                while off < size {
                    let len = (size - off).min(UBLOCK);
                    if since_jump >= 2 && rng.below(4) == 0 {
                        at = at.next_multiple_of(0x1_0000) + 0x1_0000 * rng.below(2);
                        since_jump = 0;
                    }
                    let halves = rng.halves(len as u32);
                    let block = b(
                        logical + off,
                        len as u32,
                        at,
                        &halves,
                        Owner::File(fi as usize),
                    );
                    at += block.stored_len();
                    blocks.push(block);
                    since_jump += 1;
                    off += len;
                }
                logical += size;
            }
            let data_end = logical;
            let mount = data_end + 0x1_0000 * (1 + rng.below(8));
            let mut off = data_end;
            at = at.next_multiple_of(0x1_0000);
            while off < mount {
                let len = (mount - off).min(UBLOCK);
                let halves = rng.halves(len as u32);
                let block = b(off, len as u32, at, &halves, Owner::Meta);
                at += block.stored_len();
                blocks.push(block);
                off += len;
            }
            let img = image_of(blocks.clone(), mount, data_end, data_end);
            let blob = layout_entries(&img, &entries).unwrap_or_else(|e| {
                panic!(
                    "case {case}: {e}; first {:?}",
                    blocks[..blocks.len().min(3)]
                        .iter()
                        .map(|b| (b.logical, b.len, b.stored_at))
                        .collect::<Vec<_>>()
                )
            });
            check_descriptor(&blob).unwrap_or_else(|e| panic!("case {case}: {e}"));
            let walked = describe(&blob).unwrap();
            assert_eq!(walked.len(), blocks.len(), "case {case}");
            for (w, want) in walked.iter().zip(&blocks) {
                assert_eq!(
                    (w.logical, w.len, w.stored_at, w.stored_len),
                    (
                        want.logical,
                        u64::from(want.len),
                        want.stored_at,
                        want.stored_len()
                    ),
                    "case {case}"
                );
            }
        }
    }

    /// [`check_descriptor`] refuses each section the console checks, broken one at a
    /// time: the ublock index, the boundary table, the terminator, the sentinel, an anchor's
    /// redundant position.
    #[test]
    fn the_descriptor_check_refuses_each_broken_section() {
        let good = sample_descriptor();
        check_descriptor(&good).unwrap();
        let w0 = u64::from_le_bytes(good[0..8].try_into().unwrap());
        let w1 = u64::from_le_bytes(good[8..16].try_into().unwrap());
        let files = (w0 & 0xFF_FFFF) as usize + 1;
        let fidx_at = 16 + (w1 & 0xFF_FFFF) as usize * 8;
        let u2c_at = fidx_at + files * 6;
        let rec_at = field_at(&good) + 3;
        let records = ((w1 >> 24) & 0xFF_FFFF) as usize + 2;
        let broken = |edit: &dyn Fn(&mut Vec<u8>)| {
            let mut blob = good.clone();
            edit(&mut blob);
            check_descriptor(&blob).unwrap_err().to_string()
        };
        // A ublock's index entry one record off.
        let e = broken(&|b| b[u2c_at + 3] = b[u2c_at + 3].wrapping_add(1));
        assert!(e.contains("index entry"), "{e}");
        // The mount's end without its type.
        let e = broken(&|b| b[fidx_at + (files - 1) * 6 + 5] = 0);
        assert!(e.contains("0x40"), "{e}");
        // The terminator carrying a tweak index.
        let e = broken(&|b| b[rec_at + (records - 2) * 9] |= 1);
        assert!(e.contains("terminator"), "{e}");
        // The sentinel past the mount's end.
        let e = broken(&|b| b[rec_at + (records - 1) * 9 + 1] ^= 0x10);
        assert!(e.contains("sentinel") || e.contains("tile"), "{e}");
        // The metadata base before the data end.
        let e = broken(&|b| {
            let at = fidx_at + (files - 2) * 6;
            b[at..at + 5].copy_from_slice(&[0; 5]);
        });
        assert!(e.contains("out of order") || e.contains("goes back"), "{e}");
    }

    /// A descriptor to corrupt: two files and a metadata region.
    fn sample_descriptor() -> Vec<u8> {
        let blocks = vec![
            b(
                0,
                0x40000,
                0,
                &[(0x100, true), (0x80, true)],
                Owner::File(0),
            ),
            b(0x40000, 0x1234, 0x180, &[(0x1234, false)], Owner::File(0)),
            b(0x41234, 0x1000, 0x13b4, &[(0x40, true)], Owner::File(1)),
            b(
                0x42234,
                0x3ddcc,
                0x13f4,
                &[(0x30, true), (0x30, true)],
                Owner::Gap,
            ),
            b(
                0x80000,
                0x40000,
                0x10000,
                &[(0x200, true), (0x200, true)],
                Owner::Meta,
            ),
        ];
        layout(&image_of(blocks, 0xc0000, 0x42234, 0x80000), &[0, 0x41234]).unwrap()
    }

    /// Every truncation of a good descriptor is an error, never a panic.
    #[test]
    fn a_truncated_descriptor_is_an_error() {
        let blob = sample_descriptor();
        assert!(describe(&blob).is_ok());
        let records = describe(&blob).unwrap().len();
        for cut in 0..blob.len() {
            // The tail past the last record is padding; cutting only that still describes.
            if let Ok(blocks) = describe(&blob[..cut]) {
                assert_eq!(blocks.len(), records, "cut at {cut}");
            }
        }
        assert!(describe(&blob[..blob.len() / 2]).is_err());
    }

    /// Counts that place the tables past the blob, and boundaries past the mount.
    #[test]
    fn corrupt_counts_and_bounds_are_errors() {
        let blob = sample_descriptor();
        let set = |at: usize, value: u64| {
            let mut b = blob.clone();
            b[at..at + 8].copy_from_slice(&value.to_le_bytes());
            b
        };
        let (w0, w1) = (
            u64::from_le_bytes(blob[0..8].try_into().unwrap()),
            u64::from_le_bytes(blob[8..16].try_into().unwrap()),
        );
        // The most files, ublocks, outer blocks and records the fields can say.
        for bad in [
            set(0, w0 | 0xFF_FFFF),
            set(0, w0 | 0xFF_FFFF << 32),
            set(8, w1 | 0xFF_FFFF),
            set(8, w1 | 0xFF_FFFF << 24),
        ] {
            assert!(describe(&bad).is_err());
        }
        // A file boundary (the second file's start) moved past the mount.
        let outer = (w1 & 0xFF_FFFF) as usize;
        let at = 16 + outer * 8 + 6;
        let mut bad = blob.clone();
        bad[at..at + 5].copy_from_slice(&[0, 0, 0, 0, 0x10]);
        assert!(describe(&bad).is_err());
    }

    /// Random damage anywhere in a descriptor, and the blocks it then describes decoded
    /// against an image too short for them: errors, never a panic or a huge allocation.
    #[test]
    fn damaged_descriptors_never_panic() {
        let blob = sample_descriptor();
        let image = vec![0x5Au8; 0x2000];
        let mut seed = 0x9E37_79B9_7F4A_7C15u64;
        let mut next = move || {
            seed ^= seed << 13;
            seed ^= seed >> 7;
            seed ^= seed << 17;
            seed
        };
        for _ in 0..4000 {
            let mut bad = blob.clone();
            for _ in 0..1 + next() % 4 {
                let at = (next() % bad.len() as u64) as usize;
                bad[at] = next() as u8;
            }
            if let Ok(blocks) = describe(&bad) {
                for block in blocks.iter().take(8) {
                    assert!(block.len <= UBLOCK);
                    let _ = decode_described(&image, block);
                }
            }
        }
    }

    /// A block built by hand is held to what `describe` guarantees.
    #[test]
    fn a_hand_built_block_is_checked() {
        let image = vec![0u8; 0x1000];
        let block = |len: u64, stored_at: u64, stored_len: u64| DescribedBlock {
            logical: 0,
            len,
            stored_at,
            even_len: stored_len,
            stored_len,
            even_lz: false,
            odd_lz: false,
            mode_bits: 0,
            shuffle: 0,
        };
        assert!(decode_described(&image, &block(1 << 40, 0, 0x100)).is_err());
        assert!(decode_described(&image, &block(0, 0, 0x100)).is_err());
        assert!(decode_described(&image, &block(0x100, u64::MAX, 2)).is_err());
        assert!(decode_described(&image, &block(0x100, 0xF00, 0x200)).is_err());
        assert!(decode_described(&vec![0u8; 0x100000], &block(0x100, 0, 0x90000)).is_err());
        // An LZ even half shorter than its eight-byte seed.
        let mut tiny = block(1, 0, 8);
        tiny.even_lz = true;
        assert!(decode_described(&image, &tiny).is_err());
        assert_eq!(
            decode_described(&image, &block(0x100, 0, 0x100)).unwrap(),
            vec![0u8; 0x100]
        );
    }

    /// Sony's all-zero block (#493): two bare 8-byte Huffman arrays, neither half flagged LZ,
    /// flags 0x04. Read as LZ chunks they were refused as "chunk too short".
    #[test]
    fn an_entropy_only_block_decodes() {
        let half = [0x27, 0xff, 0xfc, 0x00, 0x03, 0x00, 0x40, 0x00];
        let image = [half, half].concat();
        let block = DescribedBlock {
            logical: 0,
            len: UBLOCK,
            stored_at: 0,
            even_len: 8,
            stored_len: 16,
            even_lz: false,
            odd_lz: false,
            mode_bits: 0x04,
            shuffle: 0,
        };
        assert_eq!(
            decode_described(&image, &block).unwrap(),
            vec![0u8; UBLOCK as usize]
        );
        // The same bytes in a block one byte shorter do not fill its odd half.
        let short = DescribedBlock {
            len: UBLOCK - 1,
            ..block
        };
        assert!(decode_described(&image, &short).is_err());
    }

    /// Where `blob`'s three-byte field before the records starts.
    fn field_at(blob: &[u8]) -> usize {
        let w0 = u64::from_le_bytes(blob[0..8].try_into().unwrap());
        let w1 = u64::from_le_bytes(blob[8..16].try_into().unwrap());
        let (files, ublocks) = (
            (w0 & 0xFF_FFFF) as usize + 1,
            ((w0 >> 32) & 0xFF_FFFF) as usize,
        );
        let tables = ((w1 & 0xFF_FFFF) + ((w0 >> 28) & 0xF)) as usize * 8;
        (16 + tables + files * 6 + (ublocks / 8 + 1) * 10).next_multiple_of(8)
    }

    /// Only `00 00 04` before the records holds the records to their carried nibbles; any
    /// other value (a LIH patch's `00 00 06`, PSVIETHOA's `00 00 55`) walks the same blocks.
    #[test]
    fn only_the_plain_field_checks_the_carried_nibbles() {
        let good = sample_descriptor();
        let at = field_at(&good);
        assert_eq!(good[at..at + 3], [0, 0, 4]);
        let blocks = describe(&good).unwrap();
        // Record 1 (the first block) carries record 2's nibble in its last byte's top half.
        let mut off = good.clone();
        off[at + 3 + 9 + 8] ^= 0x30;
        assert!(describe(&off).is_err());
        for field in [[0, 0, 6], [0, 0, 0x55], [0x12, 0x34, 0x56], [0, 0, 0]] {
            let mut other = off.clone();
            other[at..at + 3].copy_from_slice(&field);
            assert_eq!(describe(&other).unwrap(), blocks, "{field:02x?}");
        }
    }

    /// A shuffle table entry: the pattern's field sizes, zero-padded to 8 bytes.
    fn entry(fields: &[u8]) -> [u8; 8] {
        let mut e = [0u8; 8];
        e[..fields.len()].copy_from_slice(fields);
        e
    }

    /// `blob` (with no shuffle table) listing `table`'s patterns.
    fn with_table(blob: &[u8], table: &[[u8; 8]]) -> Vec<u8> {
        let w0 = u64::from_le_bytes(blob[0..8].try_into().unwrap());
        let w1 = u64::from_le_bytes(blob[8..16].try_into().unwrap());
        let tables_end = 16 + (w1 & 0xFF_FFFF) as usize * 8;
        let mut out = blob[..tables_end].to_vec();
        out[..8].copy_from_slice(&(w0 | (table.len() as u64) << 28).to_le_bytes());
        out.extend(table.iter().flatten());
        out.extend_from_slice(&blob[tables_end..]);
        out
    }

    /// The shuffle-pattern table (header bits 28..31, 8 B a pattern) sits between the outer
    /// digests and `fidx`.
    #[test]
    fn a_shuffle_table_moves_the_boundary_table() {
        let blob = sample_descriptor();
        let blocks = describe(&blob).unwrap();
        let w0 = u64::from_le_bytes(blob[0..8].try_into().unwrap());
        for patterns in [1usize, 3, 15] {
            let table: Vec<_> = (0..patterns).map(|p| entry(SHUFFLES[1 + p % 12])).collect();
            let shuffled = with_table(&blob, &table);
            assert_eq!(describe(&shuffled).unwrap(), blocks, "{patterns} patterns");
            // Read as if there were none, the table is taken for boundaries.
            let mut unmarked = shuffled.clone();
            unmarked[..8].copy_from_slice(&w0.to_le_bytes());
            assert!(describe(&unmarked).is_err());
        }
    }

    /// The forward shuffle, as LibProsperoPkg's engine documents it: per 64 KiB unit, every
    /// whole vector's first field, then every vector's second, ...; a partial vector stays.
    fn shuffle_forward(data: &[u8], fields: &[u8]) -> Vec<u8> {
        let stride: usize = fields.iter().map(|&f| f as usize).sum();
        let mut out = Vec::with_capacity(data.len());
        for unit in data.chunks(SHUFFLE_UNIT) {
            let vectors = unit.len() / stride;
            let mut off = 0;
            for &f in fields {
                for v in 0..vectors {
                    out.extend_from_slice(&unit[v * stride + off..][..f as usize]);
                }
                off += f as usize;
            }
            out.extend_from_slice(&unit[vectors * stride..]);
        }
        out
    }

    /// Every pattern's inverse, over two whole 64 KiB units and a short last one that ends in
    /// a partial vector (1,005 bytes: 13 past the last 16-byte vector, 5 past an 8-byte one).
    #[test]
    fn every_shuffle_is_undone() {
        let len = 2 * SHUFFLE_UNIT + 1005;
        let plain: Vec<u8> = (0..len as u32).map(|i| (i * 7 + i / 251) as u8).collect();
        for (id, fields) in SHUFFLES.iter().enumerate().skip(1) {
            let mut data = shuffle_forward(&plain, fields);
            assert_ne!(data, plain, "{fields:?}");
            assert_eq!(
                data[len - 5..],
                plain[len - 5..],
                "{fields:?}: the partial vector"
            );
            deshuffle(&mut data, id as u8).unwrap();
            assert_eq!(data, plain, "{fields:?}");
        }
        // Shuffle44 by hand: two vectors, then three bytes left as they are.
        let mut data: Vec<u8> = [0, 1, 2, 3, 8, 9, 10, 11, 4, 5, 6, 7, 12, 13, 14, 15]
            .into_iter()
            .chain([16, 17, 18])
            .collect();
        deshuffle(&mut data, 1).unwrap();
        assert_eq!(data, (0..19).collect::<Vec<u8>>());
        // Identity leaves anything as it is; an id past the table is refused.
        deshuffle(&mut data, 0).unwrap();
        assert_eq!(data, (0..19).collect::<Vec<u8>>());
        assert!(deshuffle(&mut data, 13).is_err());
    }

    /// A 128 KiB build (LibProsperoPkg's `--block-size 128`): within a file each block ends
    /// where the next record starts in its window (0x00060 / 0x20060 alternating, the low
    /// nibble carried), not at 256 KiB; its padding run still uses 256 KiB blocks. `layout`
    /// walks it back exactly.
    #[test]
    fn blocks_of_128_kib_walk_to_their_lengths() {
        let spans = [
            (0, 0x60, Owner::File(0)),
            (0x60, 0x2_0000, Owner::File(1)),
            (0x2_0060, 0x2_0000, Owner::File(1)),
            (0x4_0060, 0x1_0000, Owner::File(1)),
            (0x5_0060, 0x4_0000, Owner::Gap),
            (0x9_0060, 0x3_ffa0, Owner::Gap),
            (0xd_0000, 0x2_0000, Owner::Meta),
            (0xf_0000, 0x2_0000, Owner::Meta),
        ];
        let mut at = 0u64;
        let blocks: Vec<StoredBlock> = spans
            .iter()
            .enumerate()
            .map(|(i, &(logical, len, owner))| {
                // Every other one stored raw: a raw block of 128 KiB is its even half alone.
                let half = kraken::HALF as u32;
                let halves = match (i % 2 == 0, len > half) {
                    (true, true) => vec![(half, false), (len - half, false)],
                    (true, false) => vec![(len, false)],
                    (false, true) => vec![(0x100, true), (0x80, true)],
                    (false, false) => vec![(0x100, true)],
                };
                let block = b(logical, len, at, &halves, owner);
                at += block.stored_len();
                block
            })
            .collect();
        let image = image_of(blocks, 0x11_0000, 0x5_0060, 0xd_0000);
        let blob = layout(&image, &[0, 0x60]).unwrap();
        let walked: Vec<_> = describe(&blob)
            .unwrap()
            .iter()
            .map(|b| (b.logical, b.len))
            .collect();
        let expected: Vec<_> = spans.iter().map(|&(l, n, _)| (l, u64::from(n))).collect();
        assert_eq!(walked, expected);
    }

    /// Outside a plain build the carried nibbles say nothing: 128 KiB blocks of a file starting
    /// off a 16-byte boundary still walk to their lengths with every nibble scrambled.
    #[test]
    fn short_blocks_keep_their_nibble_outside_a_plain_build() {
        let spans = [
            (0, 0x61, Owner::File(0)),
            (0x61, 0x2_0000, Owner::File(1)),
            (0x2_0061, 0x2_0000, Owner::File(1)),
            (0x4_0061, 0x1_ff9f, Owner::Gap),
            (0x6_0000, 0x2_0000, Owner::Meta),
        ];
        let mut at = 0u64;
        let blocks: Vec<StoredBlock> = spans
            .iter()
            .map(|&(logical, len, owner)| {
                let block = b(logical, len, at, &[(len.min(0x100), len > 0x100)], owner);
                at += block.stored_len();
                block
            })
            .collect();
        let image = image_of(blocks, 0x8_0000, 0x4_0061, 0x6_0000);
        let mut blob = layout(&image, &[0, 0x61]).unwrap();
        let expected: Vec<_> = spans.iter().map(|&(l, n, _)| (l, u64::from(n))).collect();
        let walk = |blob: &[u8]| -> Vec<(u64, u64)> {
            describe(blob)
                .unwrap()
                .iter()
                .map(|b| (b.logical, b.len))
                .collect()
        };
        assert_eq!(walk(&blob), expected);
        let field = field_at(&blob);
        blob[field..field + 3].copy_from_slice(&[0, 0, 0x55]);
        let records =
            (u64::from_le_bytes(blob[8..16].try_into().unwrap()) >> 24 & 0xFF_FFFF) as usize + 2;
        for r in 0..records {
            blob[field + 3 + r * 9 + 8] ^= 0xF0;
        }
        assert_eq!(walk(&blob), expected);
    }

    /// A 136 KiB build (`--block-size 136`): a file's 8-byte tail block starts within the
    /// 16 bytes before the next file's boundary, so only the carried nibble places it.
    #[test]
    fn a_tail_under_16_bytes_ends_the_block_before_it() {
        let spans = [
            (0, 0x2_2000, Owner::File(0)),
            (0x2_2000, 8, Owner::File(0)),
            (0x2_2008, 5, Owner::File(1)),
            (0x2_200d, 0x1_dff3, Owner::Gap),
            (0x4_0000, 0x2_0000, Owner::Meta),
        ];
        let mut at = 0u64;
        let blocks: Vec<StoredBlock> = spans
            .iter()
            .map(|&(logical, len, owner)| {
                let halves = if len > kraken::HALF as u32 {
                    vec![(0x100, true), (0x80, true)]
                } else {
                    vec![(len.min(0x100), len > 0x100)]
                };
                let block = b(logical, len, at, &halves, owner);
                at += block.stored_len();
                block
            })
            .collect();
        let image = image_of(blocks, 0x6_0000, 0x2_200d, 0x4_0000);
        let blob = layout(&image, &[0, 0x2_2008]).unwrap();
        let walked: Vec<_> = describe(&blob)
            .unwrap()
            .iter()
            .map(|b| (b.logical, b.len))
            .collect();
        let expected: Vec<_> = spans.iter().map(|&(l, n, _)| (l, u64::from(n))).collect();
        assert_eq!(walked, expected);
    }

    /// A block before a sparse stretch stays whole even when the stretch's length puts the next
    /// record's window offset inside the block, which alone would read as a short block.
    #[test]
    fn a_sparse_stretch_does_not_cut_the_block_before_it() {
        let blocks = vec![
            b(0, 0x8000, 0, &[(0x100, true)], Owner::File(0)),
            // 0x8000..0x44000: the gap, no block. 0x44000 is 0x4000 into its window.
            b(0x44000, 0x1000, 0x100, &[(0x40, true)], Owner::File(2)),
            b(
                0x45000,
                0x3b000,
                0x140,
                &[(0x30, true), (0x30, true)],
                Owner::Gap,
            ),
            b(
                0x80000,
                0x40000,
                0x10000,
                &[(0x200, true), (0x200, true)],
                Owner::Meta,
            ),
        ];
        let img = image_of(blocks.clone(), 0xc0000, 0x45000, 0x80000);
        let entries = [(0, 0), (0x8000, GAP_TYPE), (0x44000, 0)];
        let blob = layout_entries(&img, &entries).unwrap();
        let walked: Vec<_> = describe(&blob)
            .unwrap()
            .iter()
            .map(|b| (b.logical, b.len))
            .collect();
        let expected: Vec<_> = blocks
            .iter()
            .map(|b| (b.logical, u64::from(b.len)))
            .collect();
        assert_eq!(walked, expected);
    }

    /// A block record's bits 44..47 name its pattern: 0 none, k the table's pattern k - 1 (an
    /// all-zero entry is none too). An index past the table and an unknown entry are refused.
    #[test]
    fn shuffle_indices_resolve_through_the_table() {
        let table = [entry(&[4, 4]), entry(&[]), entry(&[2, 6])];
        let blob = with_table(&sample_descriptor(), &table);
        // Record 1 is the first block; byte 5's top nibble holds bits 44..47.
        let at = field_at(&blob) + 3 + 9 + 5;
        let with_index = |k: u8| {
            let mut b = blob.clone();
            b[at] = b[at] & 0x0F | k << 4;
            b
        };
        for (k, id) in [(0u8, 0u8), (1, 1), (2, 0), (3, 11)] {
            let blocks = describe(&with_index(k)).unwrap();
            assert_eq!(blocks[0].shuffle, id, "index {k}");
            assert!(blocks[1..].iter().all(|b| b.shuffle == 0));
        }
        for k in [4, 15] {
            let e = describe(&with_index(k)).unwrap_err().to_string();
            assert!(e.contains(&format!("shuffle index {k} is past")), "{e}");
        }
        for bad in [entry(&[3, 5]), entry(&[4, 4, 0, 4]), [0xFF; 8]] {
            let e = describe(&with_table(&sample_descriptor(), &[bad]))
                .unwrap_err()
                .to_string();
            assert!(e.contains("unknown descriptor"), "{e}");
        }
    }

    /// `decode_described` undoes a block's shuffle after decoding it (here a raw block).
    #[test]
    fn a_shuffled_block_decodes_to_its_bytes() {
        let plain: Vec<u8> = (0..0x1_8007u32).map(|i| (i ^ i >> 9) as u8).collect();
        let stored = shuffle_forward(&plain, SHUFFLES[6]);
        let block = DescribedBlock {
            logical: 0,
            len: plain.len() as u64,
            stored_at: 0,
            even_len: plain.len() as u64,
            stored_len: plain.len() as u64,
            even_lz: false,
            odd_lz: false,
            mode_bits: 0,
            shuffle: 6,
        };
        assert_eq!(decode_described(&stored, &block).unwrap(), plain);
        let unknown = DescribedBlock {
            shuffle: 13,
            ..block
        };
        assert!(decode_described(&stored, &unknown).is_err());
    }
}
