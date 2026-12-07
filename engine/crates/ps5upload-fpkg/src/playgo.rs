//! The PlayGo tables: `playgo-chunk.dat`, `playgo-hash-table.dat` and `playgo-ficm.dat`.
//!
//! Measured on a Publishing Tools package with 64 chunks (Spider-Man 2, built by the
//! sdk-fpkg279 kit) and on the single-chunk packages that install:
//!
//! - **Chunks are equal slices of the data.** The mount image from its start to the end of
//!   the game files is cut into `n` slices on 64 KiB boundaries, the first `units % n` of them
//!   one unit longer; chunk `k` owns slice `k`. The rest of the image up to the container
//!   (the file system's own metadata, which a mount needs first) is one more mchunk, owned by
//!   chunk 0.
//! - **The hash table is a flat-path table of the image's files.** One entry per file (no
//!   directories): its [`flt::hash_path`], sorted. The single-chunk writer used to carry five
//!   constants here, which turned out to be path hashes from the sample packages.
//! - **The file map follows the hash table.** One `u16` chunk id per entry, in the same
//!   sorted order: the chunk holding the start of that file's data.
//!
//! `playgo-chunk.dat` is `plgx` version `0x1000` in the layout LibOrbisPkg documents for the
//! PS4, with two PS5 differences: the mchunk count is the byte at `0x20`, and a chunk's
//! mchunk list is `u32` entries. Every table is 16-byte aligned.
//!
//! A game package carries a placeholder file per chunk past 0 (see [`placeholders`]); with
//! those after the game's data, the tables take the official layout instead of the slices
//! ([`placeholder_shape`]).

use crate::flt;
use crate::{format_err, Result, BLOCK};

/// The single-chunk count: an app package's, and the floor a caller names to keep that shape.
pub const DEFAULT_CHUNKS: u16 = 1;
/// A request's chunk count that leaves it to the build: a game package then declares at least
/// [`GAME_MIN_CHUNKS`] (see [`chunks_for_request`]). What [`crate::build::BuildRequest::new`]
/// sets unless `PS5UPLOAD_FPKG_CHUNKS` names a count.
pub const AUTO_CHUNKS: u16 = 0;
/// The fewest chunks a game package declares when nothing names a count of its own.
///
/// A package with only chunk 0 answers a question about any other chunk with 0x80B2000C
/// (measured on FW 13.60), and games with no chunk table of their own still ask. Uncharted:
/// Legacy of Thieves (PPSA05684, no `playgo-chunk.dat`, not an Unreal game) stayed on a black
/// screen after its intro with one chunk, and played from the same dump with 100 chunks and a
/// placeholder in each (#1122, FW 12.40). 100 is what the official layout declares for a game
/// that carries no chunk layout of its own. A game's own table or Unreal pak chunks can ask for
/// more (up to [`MAX_CHUNKS`]).
pub const GAME_MIN_CHUNKS: u16 = 100;

/// The size of a chunk's placeholder file: 1 MiB of zeros.
pub const PLACEHOLDER_LEN: u64 = 1 << 20;
const LANGUAGE_DIR: &str = "playgo-languages/";
const CHUNK_DIR: &str = "playgo-chunks/";

/// The placeholder files of a package with `chunk_count` chunks whose game supports
/// `languages` (in [`crate::cnt_write::SCENARIO_LANGUAGES`] order): one per chunk past 0, in
/// chunk order. The console treats a chunk with no data as not installed, so each gets 1 MiB of
/// zeros of its own. Chunk `k` of the first `languages.len()` is that language's
/// (`playgo-languages/NN-xx-XX.bin`, its chunk record naming that language), every other one
/// `playgo-chunks/NNN.bin`, as in the official layout.
pub fn placeholders(chunk_count: u16, languages: &[&str]) -> Vec<String> {
    (1..chunk_count as usize)
        .map(|k| match languages.get(k - 1) {
            Some(lang) => format!("{LANGUAGE_DIR}{k:02}-{lang}.bin"),
            None => format!("{CHUNK_DIR}{k:03}.bin"),
        })
        .collect()
}

/// Whether `path` is named as a chunk placeholder (see [`placeholders`]).
pub fn is_placeholder(path: &str) -> bool {
    placeholder_chunk(path).is_some()
}

/// The chunk a placeholder belongs to.
pub fn placeholder_index(path: &str) -> Option<u16> {
    placeholder_chunk(path).map(|(k, _)| k)
}

/// The chunk a placeholder belongs to, and its language if it has one.
fn placeholder_chunk(path: &str) -> Option<(u16, Option<&str>)> {
    if let Some(name) = path.strip_prefix(LANGUAGE_DIR) {
        let (k, lang) = name.strip_suffix(".bin")?.split_once('-')?;
        if k.len() != 2 || !k.bytes().all(|b| b.is_ascii_digit()) {
            return None;
        }
        return Some((k.parse().ok()?, Some(lang)));
    }
    let stem = path.strip_prefix(CHUNK_DIR)?.strip_suffix(".bin")?;
    if stem.len() != 3 || !stem.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    Some((stem.parse().ok()?, None))
}

/// A language's bit in a PlayGo language mask (see [`language_mask`]); 0 for an unknown code.
fn language_bit(lang: &str) -> u64 {
    crate::cnt_write::SCENARIO_LANGUAGES
        .iter()
        .position(|l| *l == lang)
        .map_or(0, |i| 1u64 << (63 - i))
}

/// The chunk count a build uses: [`chunks_for_game`] with `requested` as the floor, and
/// [`GAME_MIN_CHUNKS`] as the floor when `requested` is [`AUTO_CHUNKS`]. A count named (an
/// app's [`DEFAULT_CHUNKS`], or `PS5UPLOAD_FPKG_CHUNKS=1` to go back to the single-chunk
/// shape) is still raised by what the game's own table or pak chunks ask for.
pub fn chunks_for_request<'a>(
    requested: u16,
    own_chunk_dat: &[u8],
    paths: impl IntoIterator<Item = &'a str>,
) -> u16 {
    let floor = match requested {
        AUTO_CHUNKS => GAME_MIN_CHUNKS,
        n => n,
    };
    chunks_for_game(floor, own_chunk_dat, paths)
}
/// The most chunks the format's scenario table and the SDK allow.
pub const MAX_CHUNKS: u16 = 255;

/// The three tables, and the map the install manifest repeats.
#[derive(Debug, Clone)]
pub struct PlayGo {
    pub chunk_dat: Vec<u8>,
    pub hash_table: Vec<u8>,
    pub ficm: Vec<u8>,
    /// Each chunk's mchunk ids, in chunk order.
    pub chunks: Vec<Vec<u32>>,
    /// Each mchunk's `(offset, size)` in the mount image.
    pub mchunks: Vec<(u64, u64)>,
}

impl PlayGo {
    /// Bytes in chunk `id`.
    pub fn chunk_size(&self, id: usize) -> u64 {
        self.chunks[id]
            .iter()
            .map(|&m| self.mchunks[m as usize].1)
            .sum()
    }
}

/// The tables for an image whose files are `files` (`(path, offset in the mount image,
/// size)`), whose container starts at `cnt_offset`, split into `chunk_count` chunks.
///
/// One chunk keeps the shape every installing single-chunk package has: one mchunk spanning
/// the whole image, and no labels. More chunks take the Publishing Tools shape above. The
/// count is lowered when the data has fewer 64 KiB units than chunks.
pub fn build(
    content_id: &str,
    files: &[(String, u64, u64)],
    cnt_offset: u64,
    chunk_count: u16,
) -> Result<PlayGo> {
    if content_id.len() != 36 {
        return format_err(format!(
            "content id must be 36 characters, got {}",
            content_id.len()
        ));
    }
    if chunk_count == 0 || chunk_count > MAX_CHUNKS {
        return format_err(format!(
            "PlayGo chunk count must be 1 through {MAX_CHUNKS}, not {chunk_count}"
        ));
    }
    let data_end = files
        .iter()
        .map(|(_, at, size)| at + size)
        .max()
        .unwrap_or(0)
        .next_multiple_of(BLOCK)
        .clamp(BLOCK, cnt_offset.max(BLOCK));
    if chunk_count > 1 {
        if let Some(p) = placeholder_shape(content_id, files, cnt_offset, chunk_count) {
            return Ok(p);
        }
    }
    let units = data_end / BLOCK;
    let n = u64::from(chunk_count).min(units).max(1);

    let (chunks, mchunks) = if n == 1 {
        (vec![vec![0u32]], vec![(0, cnt_offset)])
    } else {
        let mut mchunks = Vec::with_capacity(n as usize + 1);
        let mut at = 0u64;
        for k in 0..n {
            let len = units / n + u64::from(k < units % n);
            mchunks.push((at * BLOCK, len * BLOCK));
            at += len;
        }
        let mut chunks: Vec<Vec<u32>> = (0..n as u32).map(|k| vec![k]).collect();
        if cnt_offset > data_end {
            mchunks.push((data_end, cnt_offset - data_end));
            chunks[0].push(n as u32);
        }
        (chunks, mchunks)
    };

    // The file map, in the hash table's order.
    let mut entries: Vec<(u64, u16)> = files
        .iter()
        .map(|(path, at, _)| {
            let chunk = mchunks[..n as usize]
                .iter()
                .position(|(start, len)| *at < start + len)
                .unwrap_or(0) as u16;
            (flt::hash_path(path), if n == 1 { 0 } else { chunk })
        })
        .collect();
    entries.sort_by_key(|(hash, _)| *hash);

    Ok(PlayGo {
        chunk_dat: chunk_dat(content_id, &chunks, &mchunks, n > 1),
        hash_table: hash_table(&entries),
        ficm: ficm(&entries),
        chunks,
        mchunks,
    })
}

/// The official layout, when `files` hold a placeholder for every chunk past 0, after all the
/// game's data: chunk 0 owns the game (one mchunk from the image's start to the first
/// placeholder) and the tail up to the container; chunk `k` owns its placeholder's 64 KiB units
/// and nothing else. Each language chunk names its one language and the others the game's (the
/// union of those); the scenario starts with every chunk initial. `None` for any other layout,
/// which then keeps the equal slices.
fn placeholder_shape(
    content_id: &str,
    files: &[(String, u64, u64)],
    cnt_offset: u64,
    chunk_count: u16,
) -> Option<PlayGo> {
    let n = chunk_count as usize;
    let mut placed: Vec<Option<(u64, u64, Option<&str>)>> = vec![None; n];
    let mut game_end = 0u64;
    for (path, at, size) in files {
        match placeholder_chunk(path) {
            Some((k, lang)) if (1..n).contains(&(k as usize)) => {
                if placed[k as usize].is_some() {
                    return None;
                }
                let start = at / BLOCK * BLOCK;
                let end = (at + (*size).max(1)).next_multiple_of(BLOCK);
                placed[k as usize] = Some((start, end, lang));
            }
            Some(_) => return None,
            // An empty file has no bytes to place, wherever its offset points.
            None if *size == 0 => {}
            None => game_end = game_end.max(at + size),
        }
    }
    let first = placed.get(1).copied().flatten()?.0;
    if game_end > first || first == 0 {
        return None;
    }
    let mut mchunks: Vec<(u64, u64)> = Vec::with_capacity(n + 1);
    let mut langs: Vec<Option<&str>> = vec![None; n];
    mchunks.push((0, first));
    let mut last_end = first;
    for k in 1..n {
        let (start, end, lang) = placed[k]?;
        if start < last_end {
            return None;
        }
        mchunks.push((start, end - start));
        langs[k] = lang;
        last_end = end;
    }
    if last_end > cnt_offset {
        return None;
    }
    let mut chunks: Vec<Vec<u32>> = (0..n as u32).map(|k| vec![k]).collect();
    if cnt_offset > last_end {
        mchunks.push((last_end, cnt_offset - last_end));
        chunks[0].push(n as u32);
    }
    let game_mask = langs
        .iter()
        .flatten()
        .map(|l| language_bit(l))
        .fold(0u64, |a, b| a | b);
    let game_mask = if game_mask == 0 { u64::MAX } else { game_mask };
    let masks: Vec<u64> = langs
        .iter()
        .map(|l| l.map_or(game_mask, language_bit))
        .collect();

    let mut entries: Vec<(u64, u16)> = files
        .iter()
        .map(|(path, _, _)| {
            let chunk = placeholder_chunk(path).map_or(0, |(k, _)| k);
            (flt::hash_path(path), chunk)
        })
        .collect();
    entries.sort_by_key(|(hash, _)| *hash);
    let mut chunk_dat = chunk_dat(content_id, &chunks, &mchunks, true);
    set_placeholder_fields(&mut chunk_dat, game_mask, &masks);
    Some(PlayGo {
        chunk_dat,
        hash_table: hash_table(&entries),
        ficm: ficm(&entries),
        chunks,
        mchunks,
    })
}

/// What [`placeholder_shape`] sets past [`chunk_dat`]'s fields: the game's language mask, each
/// chunk's own, and every chunk in the scenario's initial set.
fn set_placeholder_fields(d: &mut [u8], game_mask: u64, masks: &[u64]) {
    let table = |i: usize| u32::from_le_bytes(d[0xC0 + i * 8..0xC4 + i * 8].try_into().unwrap());
    let attrs = table(0) as usize;
    let scenario = table(4) as usize;
    put64(d, 0x38, game_mask);
    for (k, mask) in masks.iter().enumerate() {
        put64(d, attrs + k * 0x20 + 0x10, *mask);
    }
    put16(d, scenario + 0x14, masks.len() as u16);
}

/// The languages a `playgo-chunk.dat` says its game supports: the `u64` at `0x38`, one bit per
/// language from the top bit down in the order of `cnt_write::SCENARIO_LANGUAGES` (bit 63 is
/// `ja-JP`, bit 62 `en-US`, …). `None` when the bytes are not a PS5 chunk table.
///
/// Measured on tables read out of games and packages: one that supports only `en-US` carries
/// `0x4000_0000_0000_0000` (and a scenario listing `en-US` alone), one that supports all 31
/// carries `0xFFFF_FFFE_0000_0000` (and a scenario listing the 31, with a chunk per language at
/// `0x8000…`, `0x4000…`, `0x2000…`), and one that names no languages carries every bit, the 33
/// that stand for no language included. Each chunk's own mask is the `u64` at `+0x10` of its
/// record, in the same bits.
pub fn language_mask(chunk_dat: &[u8]) -> Option<u64> {
    if chunk_dat.get(..4)? != b"plgx" {
        return None;
    }
    Some(u64::from_le_bytes(
        chunk_dat.get(0x38..0x40)?.try_into().ok()?,
    ))
}

/// How many chunks a game's own `playgo-chunk.dat` declares (the `u16` at `0x0A`); `None` when
/// the bytes are not a PS5 chunk table or declare none.
pub fn source_chunk_count(chunk_dat: &[u8]) -> Option<u16> {
    if chunk_dat.get(..4)? != b"plgx" {
        return None;
    }
    let count = u16::from_le_bytes(chunk_dat.get(0x0A..0x0C)?.try_into().ok()?);
    (count > 0).then_some(count)
}

/// The highest Unreal Engine pak chunk a game ships (`pakchunk<N>…` in a `.pak`, `.utoc` or
/// `.ucas` file name, any letter case), when it ships any.
///
/// Unreal's pak chunk `N` is PlayGo chunk `N` of the game's package, and Unreal's PlayGo
/// support asks where a chunk is (`scePlayGoGetLocus`) by that number. A package declaring fewer
/// chunks makes that call fail.
pub fn unreal_pak_chunk_max<'a>(paths: impl IntoIterator<Item = &'a str>) -> Option<u16> {
    paths
        .into_iter()
        .filter_map(|path| {
            let name = path.rsplit('/').next()?.to_ascii_lowercase();
            let ext = name.rsplit_once('.')?.1;
            if !matches!(ext, "pak" | "utoc" | "ucas") {
                return None;
            }
            let digits: String = name
                .strip_prefix("pakchunk")?
                .chars()
                .take_while(char::is_ascii_digit)
                .collect();
            digits.parse::<u16>().ok()
        })
        .max()
}

/// The chunk count a package of this game needs so that every chunk the game may ask PlayGo
/// about exists: the count its own `playgo-chunk.dat` declares, and one past its highest
/// Unreal pak chunk, whichever is more; at least `floor`, at most [`MAX_CHUNKS`].
///
/// Every chunk of a package installs whole, so each one reads as installed (locus 3, measured on
/// FW 13.60). A package with only chunk 0 answers a question about any other chunk with
/// 0x80B2000C, and a question about several at once that names one with 0x80B2000B (measured
/// on FW 13.60), where the game's own package would say "installed".
pub fn chunks_for_game<'a>(
    floor: u16,
    own_chunk_dat: &[u8],
    paths: impl IntoIterator<Item = &'a str>,
) -> u16 {
    let own = source_chunk_count(own_chunk_dat).unwrap_or(1);
    let unreal = unreal_pak_chunk_max(paths).map_or(1, |n| n.saturating_add(1));
    floor.max(own).max(unreal).clamp(1, MAX_CHUNKS)
}

fn put16(d: &mut [u8], at: usize, v: u16) {
    d[at..at + 2].copy_from_slice(&v.to_le_bytes());
}

fn put32(d: &mut [u8], at: usize, v: u32) {
    d[at..at + 4].copy_from_slice(&v.to_le_bytes());
}

fn put64(d: &mut [u8], at: usize, v: u64) {
    d[at..at + 8].copy_from_slice(&v.to_le_bytes());
}

/// `playgo-chunk.dat`. `labels` names the chunks `Chunk #k` and the scenario `Scenario #0`,
/// as the Publishing Tools package does; the single-chunk shape leaves both empty.
pub fn chunk_dat(
    content_id: &str,
    chunks: &[Vec<u32>],
    mchunks: &[(u64, u64)],
    labels: bool,
) -> Vec<u8> {
    let n = chunks.len();
    // Chunk labels, and each chunk's offset into them.
    let mut chunk_labels = Vec::new();
    let mut label_at = Vec::with_capacity(n);
    for k in 0..n {
        label_at.push(chunk_labels.len() as u32);
        if labels {
            chunk_labels.extend_from_slice(format!("Chunk #{k}").as_bytes());
            chunk_labels.push(0);
        }
    }
    if !labels {
        chunk_labels.push(0);
        label_at.fill(0);
    }
    let scenario_label: &[u8] = if labels { b"Scenario #0\0" } else { b"\0" };
    let mchunk_list: Vec<u32> = chunks.iter().flatten().copied().collect();

    // The tables, each on a 16-byte boundary, in the order the header lists them.
    let sizes = [
        n * 0x20,              // chunk attrs
        mchunk_list.len() * 4, // chunk mchunks
        chunk_labels.len(),    // chunk labels
        mchunks.len() * 0x10,  // mchunk attrs
        0x20,                  // scenario attrs
        n * 2,                 // scenario chunks
        scenario_label.len(),  // scenario labels
    ];
    let mut offsets = Vec::with_capacity(sizes.len());
    let mut at = 0x100usize;
    for size in sizes {
        offsets.push(at);
        at = (at + size).next_multiple_of(16);
    }
    let total = at;

    let mut d = vec![0u8; total];
    d[0x00..0x04].copy_from_slice(b"plgx");
    put16(&mut d, 0x04, 0x1000);
    put16(&mut d, 0x08, 1); // images
    put16(&mut d, 0x0A, n as u16);
    put16(&mut d, 0x0E, 1); // scenarios
    put32(&mut d, 0x10, total as u32);
    put16(&mut d, 0x16, 1);
    d[0x1E] = 0x85;
    // The mchunk count. It has to agree with the mchunk table's length: a package that
    // declares two while carrying one leaves the console reading a phantom pair out of the
    // record that follows, and it refuses to transfer.
    put16(&mut d, 0x20, mchunks.len() as u16);
    d[0x24] = 0x01;
    d[0x30] = 0x11;
    d[0x38..0x40].fill(0xFF);
    d[0x40..0x40 + content_id.len()].copy_from_slice(content_id.as_bytes());
    for (i, (offset, size)) in offsets.iter().zip(sizes).enumerate() {
        put32(&mut d, 0xC0 + i * 8, *offset as u32);
        put32(&mut d, 0xC4 + i * 8, size as u32);
    }

    let mut list_at = 0u32;
    for (k, owned) in chunks.iter().enumerate() {
        let r = offsets[0] + k * 0x20;
        d[r] = 0x80;
        d[r + 2] = 0x03;
        put32(&mut d, r + 4, owned.len() as u32);
        d[r + 8] = 0x11;
        put64(&mut d, r + 0x10, u64::MAX);
        put32(&mut d, r + 0x18, list_at);
        put32(&mut d, r + 0x1C, label_at[k]);
        list_at += owned.len() as u32 * 4;
    }
    for (i, m) in mchunk_list.iter().enumerate() {
        put32(&mut d, offsets[1] + i * 4, *m);
    }
    d[offsets[2]..offsets[2] + chunk_labels.len()].copy_from_slice(&chunk_labels);
    for (i, (offset, size)) in mchunks.iter().enumerate() {
        put64(&mut d, offsets[3] + i * 0x10, *offset);
        put64(&mut d, offsets[3] + i * 0x10 + 8, *size);
    }
    // One scenario: every chunk, the first one initial.
    let s = offsets[4];
    d[s] = 0x21;
    put16(&mut d, s + 0x14, 1);
    put16(&mut d, s + 0x16, n as u16);
    for k in 0..n {
        put16(&mut d, offsets[5] + k * 2, k as u16);
    }
    d[offsets[6]..offsets[6] + scenario_label.len()].copy_from_slice(scenario_label);
    d
}

/// `playgo-hash-table.dat`: a `\x7FFLT` header and the sorted path hashes.
fn hash_table(entries: &[(u64, u16)]) -> Vec<u8> {
    let n = entries.len();
    let mut d = vec![0u8; 0x38 + n * 8];
    put32(&mut d, 0x00, 1);
    put32(&mut d, 0x04, 0x0800_0000);
    put32(&mut d, 0x08, 0x38);
    put32(&mut d, 0x0C, (n * 8) as u32);
    d[0x18..0x1C].copy_from_slice(&[0x7F, b'F', b'L', b'T']);
    put32(&mut d, 0x24, n as u32);
    d[0x28..0x38].copy_from_slice(&flt::HEADER_SEED);
    for (i, (hash, _)) in entries.iter().enumerate() {
        put64(&mut d, 0x38 + i * 8, *hash);
    }
    d
}

/// `playgo-ficm.dat`: a 16-byte header and a `u16` chunk id per hash-table entry.
fn ficm(entries: &[(u64, u16)]) -> Vec<u8> {
    let mut d = vec![0u8; 0x10 + entries.len() * 2];
    put32(&mut d, 0x00, 1);
    put32(&mut d, 0x08, 0x10);
    put32(&mut d, 0x0C, (entries.len() * 2) as u32);
    for (i, (_, chunk)) in entries.iter().enumerate() {
        put16(&mut d, 0x10 + i * 2, *chunk);
    }
    d
}

#[cfg(test)]
mod tests {
    use super::*;

    const ID: &str = "UP0000-PPSA01234_00-TESTGAME00000000";

    /// A game's own chunk table and its Unreal pak chunks each set a floor on the chunk count.
    #[test]
    fn a_package_has_every_chunk_its_game_asks_about() {
        let paths = [
            "eboot.bin",
            "Game/Content/Paks/pakchunk0-ps5.pak",
            "Game/Content/Paks/pakchunk0optional-ps5.utoc",
            "Game/Content/Paks/PakChunk7-PS5.ucas",
            "Game/Content/Paks/pakchunk12-ps5.sig",
            "Game/Content/Movies/pakchunk40.mp4",
        ];
        assert_eq!(unreal_pak_chunk_max(paths), Some(7));
        assert_eq!(unreal_pak_chunk_max(["eboot.bin", "data/a.pak"]), None);
        assert_eq!(chunks_for_game(1, &[], paths), 8);
        assert_eq!(chunks_for_game(1, &[], ["eboot.bin"]), 1);
        assert_eq!(chunks_for_game(10, &[], paths), 10);

        // A table of the game's own (a Publishing Tools package's, 64 chunks) counts too.
        let own = build(ID, &files(), 0x80_0000, 64).unwrap().chunk_dat;
        assert_eq!(source_chunk_count(&own), Some(64));
        assert_eq!(chunks_for_game(1, &own, ["eboot.bin"]), 64);
        assert_eq!(chunks_for_game(1, &own, paths), 64);
        assert_eq!(source_chunk_count(b"nope"), None);
        let one = build(ID, &files(), 0x80_0000, 1).unwrap().chunk_dat;
        assert_eq!(source_chunk_count(&one), Some(1));

        // Never past what the format holds.
        assert_eq!(
            chunks_for_game(1, &[], ["x/pakchunk999-ps5.pak"]),
            MAX_CHUNKS
        );
    }

    /// A game build declares at least 100 chunks (#1122); its own table or Unreal pak chunks
    /// raise that, up to 255, and a named count (an app's 1) is only a floor.
    #[test]
    fn a_game_gets_at_least_a_hundred_chunks() {
        let none: [&str; 0] = [];
        // No chunk table of its own, not Unreal (Uncharted).
        assert_eq!(
            chunks_for_request(AUTO_CHUNKS, b"", ["eboot.bin", "data/a.psarc"]),
            100
        );
        // Unreal with pak chunks up to 50: still 100.
        let paks = [
            "Game/Content/Paks/pakchunk0-ps5.pak",
            "Game/Content/Paks/pakchunk50-ps5.utoc",
        ];
        assert_eq!(chunks_for_request(AUTO_CHUNKS, b"", paks), 100);
        // Unreal with pak chunks up to 130: 131.
        assert_eq!(
            chunks_for_request(AUTO_CHUNKS, b"", ["x/pakchunk130-ps5.pak"]),
            131
        );
        // Its own table asking for 120: 120.
        let mut d = vec![0u8; 0x40];
        d[..4].copy_from_slice(b"plgx");
        d[0x0A..0x0C].copy_from_slice(&120u16.to_le_bytes());
        assert_eq!(chunks_for_request(AUTO_CHUNKS, &d, none), 120);
        // Never past what the format holds.
        assert_eq!(
            chunks_for_request(AUTO_CHUNKS, b"", ["x/pakchunk900-ps5.pak"]),
            MAX_CHUNKS
        );
        // A named count is a floor: an app keeps one chunk, a game still raises it.
        assert_eq!(chunks_for_request(DEFAULT_CHUNKS, b"", ["eboot.bin"]), 1);
        assert_eq!(chunks_for_request(DEFAULT_CHUNKS, b"", paks), 51);
        assert_eq!(chunks_for_request(7, b"", none), 7);
    }

    #[test]
    fn placeholders_are_named_per_chunk_and_language() {
        let p = placeholders(100, &["ja-JP", "en-US"]);
        assert_eq!(p.len(), 99);
        assert_eq!(p[0], "playgo-languages/01-ja-JP.bin");
        assert_eq!(p[1], "playgo-languages/02-en-US.bin");
        assert_eq!(p[2], "playgo-chunks/003.bin");
        assert_eq!(p[98], "playgo-chunks/099.bin");
        assert!(p.iter().all(|x| is_placeholder(x)));
        let k: Vec<u16> = p.iter().map(|x| placeholder_index(x).unwrap()).collect();
        assert_eq!(k, (1..100).collect::<Vec<u16>>());
        assert!(placeholders(1, &["ja-JP"]).is_empty());
        assert!(!is_placeholder("playgo-chunks/a.bin"));
        assert!(!is_placeholder("playgo-chunks/01.bin"));
        assert!(!is_placeholder("data/playgo-chunks/001.bin"));
        assert!(!is_placeholder("playgo-languages/1-ja-JP.bin"));
    }

    /// The game in chunk 0, a placeholder per other chunk on its own 64 KiB units, each
    /// language chunk naming its language, every chunk in the initial set.
    #[test]
    fn placeholders_take_the_official_layout() {
        let langs = ["ja-JP", "en-US"];
        let mut files: Vec<(String, u64, u64)> = vec![
            ("eboot.bin".into(), BLOCK, 5 * BLOCK + 7),
            ("a.pak".into(), 7 * BLOCK, 3),
        ];
        for (i, path) in placeholders(5, &langs).into_iter().enumerate() {
            files.push((path, (8 + i as u64 * 16) * BLOCK, PLACEHOLDER_LEN));
        }
        let cnt = 80 * BLOCK;
        let p = build(ID, &files, cnt, 5).unwrap();
        assert_eq!(p.chunks.len(), 5);
        assert_eq!(p.mchunks[0], (0, 8 * BLOCK));
        assert_eq!(p.mchunks[1], (8 * BLOCK, PLACEHOLDER_LEN));
        assert_eq!(p.mchunks[4], (56 * BLOCK, PLACEHOLDER_LEN));
        assert_eq!(p.mchunks[5], (72 * BLOCK, 8 * BLOCK));
        assert_eq!(p.chunks[0], vec![0, 5]);
        assert_eq!(p.chunk_size(3), PLACEHOLDER_LEN);
        let covered: u64 = p.mchunks.iter().map(|m| m.1).sum();
        assert_eq!(
            covered, cnt,
            "the mchunks tile the image up to the container"
        );
        let d = &p.chunk_dat;
        let word = |at: usize| u64::from_le_bytes(d[at..at + 8].try_into().unwrap());
        assert_eq!(source_chunk_count(d), Some(5));
        assert_eq!(language_mask(d), Some(0xC000_0000_0000_0000));
        assert_eq!(word(0x100 + 0x10), 0xC000_0000_0000_0000);
        assert_eq!(word(0x100 + 0x20 + 0x10), 0x8000_0000_0000_0000);
        assert_eq!(word(0x100 + 0x40 + 0x10), 0x4000_0000_0000_0000);
        assert_eq!(word(0x100 + 0x60 + 0x10), 0xC000_0000_0000_0000);
        // Every chunk initial.
        let s = u32::from_le_bytes(d[0xE0..0xE4].try_into().unwrap()) as usize;
        assert_eq!(u16::from_le_bytes([d[s + 0x14], d[s + 0x15]]), 5);
        assert_eq!(u16::from_le_bytes([d[s + 0x16], d[s + 0x17]]), 5);
        // The file map: the game in chunk 0, each placeholder in its own.
        let mut map: Vec<u16> = p.ficm[0x10..]
            .chunks(2)
            .map(|c| u16::from_le_bytes([c[0], c[1]]))
            .collect();
        map.sort();
        assert_eq!(map, vec![0, 0, 1, 2, 3, 4]);

        // Placeholders that are not after the game's data keep the slices.
        files[0].1 = 200 * BLOCK;
        let p = build(ID, &files, 240 * BLOCK, 5).unwrap();
        assert_eq!(p.chunks[1], vec![1]);
        assert_ne!(p.mchunks[1], (8 * BLOCK, PLACEHOLDER_LEN));
        // So does a package missing one.
        files[0].1 = BLOCK;
        files.pop();
        let p = build(ID, &files, cnt, 5).unwrap();
        assert_ne!(p.mchunks[1], (8 * BLOCK, PLACEHOLDER_LEN));
    }

    fn files() -> Vec<(String, u64, u64)> {
        vec![
            ("eboot.bin".into(), BLOCK, 5 * BLOCK),
            ("data/a.bin".into(), 7 * BLOCK, 30 * BLOCK),
            ("data/b.bin".into(), 40 * BLOCK, 60 * BLOCK),
            ("sce_sys/keystone".into(), 101 * BLOCK, 96),
        ]
    }

    /// The language mask is read from a chunk table and from nothing else. A table written
    /// here still carries every bit, as the packages that install do.
    #[test]
    fn the_language_mask_is_read_from_a_chunk_table() {
        let mut d = build(ID, &files(), 0x20_0000, 1).unwrap().chunk_dat;
        assert_eq!(language_mask(&d), Some(u64::MAX));
        d[0x38..0x40].copy_from_slice(&[0, 0, 0, 0, 0, 0, 0, 0x40]);
        assert_eq!(language_mask(&d), Some(0x4000_0000_0000_0000));
        d[0x38..0x40].copy_from_slice(&[0, 0, 0, 0, 0xFE, 0xFF, 0xFF, 0xFF]);
        assert_eq!(language_mask(&d), Some(0xFFFF_FFFE_0000_0000));
        assert_eq!(language_mask(&d[..0x3C]), None);
        assert_eq!(language_mask(b""), None);
        d[0] = b'x';
        assert_eq!(language_mask(&d), None);
    }

    /// One chunk is byte for byte the shape the installing packages carry: 400 bytes, one
    /// mchunk over the whole image, empty labels.
    #[test]
    fn one_chunk_keeps_the_installing_shape() {
        let p = build(ID, &files(), 0x20_0000, 1).unwrap();
        let d = &p.chunk_dat;
        assert_eq!(d.len(), 0x190);
        assert_eq!(&d[0..4], b"plgx");
        assert_eq!(d[0x20], 1);
        let table: Vec<(u32, u32)> = (0..7)
            .map(|i| {
                let at = 0xC0 + i * 8;
                (
                    u32::from_le_bytes(d[at..at + 4].try_into().unwrap()),
                    u32::from_le_bytes(d[at + 4..at + 8].try_into().unwrap()),
                )
            })
            .collect();
        assert_eq!(
            table,
            [
                (0x100, 0x20),
                (0x120, 4),
                (0x130, 1),
                (0x140, 0x10),
                (0x150, 0x20),
                (0x170, 2),
                (0x180, 1)
            ]
        );
        assert_eq!(&d[0x148..0x150], &0x20_0000u64.to_le_bytes());
        assert_eq!(p.mchunks, [(0, 0x20_0000)]);
        assert!(p.ficm[0x10..].iter().all(|b| *b == 0));
    }

    #[test]
    fn many_chunks_slice_the_data_and_chunk_zero_takes_the_tail() {
        let cnt = 120 * BLOCK;
        let p = build(ID, &files(), cnt, 4).unwrap();
        // Data ends at block 102 (keystone's tail rounded up): 102 units over 4 chunks.
        let sizes: Vec<u64> = p.mchunks.iter().map(|m| m.1 / BLOCK).collect();
        assert_eq!(sizes, [26, 26, 25, 25, 18]);
        assert_eq!(p.chunks[0], [0, 4]);
        assert_eq!(p.chunks[3], [3]);
        let covered: u64 = p.mchunks.iter().map(|m| m.1).sum();
        assert_eq!(
            covered, cnt,
            "the mchunks tile the image up to the container"
        );
        // Each file's chunk is where its data starts, listed in hash order.
        let mut want: Vec<(u64, u16)> = files()
            .iter()
            .map(|(path, at, _)| {
                let unit = at / BLOCK;
                let chunk = match unit {
                    0..=25 => 0,
                    26..=51 => 1,
                    52..=76 => 2,
                    _ => 3,
                };
                (flt::hash_path(path), chunk)
            })
            .collect();
        want.sort();
        for (i, (hash, chunk)) in want.iter().enumerate() {
            let at = 0x38 + i * 8;
            assert_eq!(&p.hash_table[at..at + 8], &hash.to_le_bytes());
            let at = 0x10 + i * 2;
            assert_eq!(&p.ficm[at..at + 2], &chunk.to_le_bytes());
        }
        assert_eq!(p.chunk_size(0), 26 * BLOCK + 18 * BLOCK);
    }

    #[test]
    fn a_small_image_gets_fewer_chunks() {
        let p = build(ID, &[("eboot.bin".into(), 0, 3 * BLOCK)], 10 * BLOCK, 100).unwrap();
        assert_eq!(p.chunks.len(), 3);
        assert!(build(ID, &files(), BLOCK, 0).is_err());
        assert!(build(ID, &files(), BLOCK, 256).is_err());
    }

    #[test]
    fn one_chunk_matches_the_installing_samples() {
        // The third-party profile: one chunk, one mchunk spanning the whole mount image,
        // and the container's own offset as its size (crimson: 0x80000 against a 0x80000
        // container).
        let chunk = build(
            "IV9999-WEBB00002_00-XXXXXXXXXXXXXXXX",
            &[("eboot.bin".into(), BLOCK, 5)],
            0xC0000,
            1,
        )
        .unwrap()
        .chunk_dat;
        assert_eq!(chunk.len(), 400);
        assert_eq!(&chunk[..4], b"plgx");
        assert_eq!(&chunk[0x40..0x64], b"IV9999-WEBB00002_00-XXXXXXXXXXXXXXXX");
        assert_eq!(
            u32::from_le_bytes(chunk[0x10..0x14].try_into().unwrap()),
            400
        );
        // One mchunk: {offset 0, size}, and chunk #0 references mchunk #0. The header's
        // mchunk count must match the single pair the attrs record carries.
        assert_eq!(u32::from_le_bytes(chunk[0x20..0x24].try_into().unwrap()), 1);
        assert_eq!(
            u32::from_le_bytes(chunk[0xDC..0xE0].try_into().unwrap()),
            0x10,
            "one 16-byte mchunk pair"
        );
        assert_eq!(
            u32::from_le_bytes(chunk[0x104..0x108].try_into().unwrap()),
            1
        );
        assert_eq!(
            u64::from_le_bytes(chunk[0x140..0x148].try_into().unwrap()),
            0
        );
        assert_eq!(
            u64::from_le_bytes(chunk[0x148..0x150].try_into().unwrap()),
            0xC0000
        );
        assert_eq!(
            u32::from_le_bytes(chunk[0x120..0x124].try_into().unwrap()),
            0
        );
    }

    /// The Publishing Tools package's own `playgo-chunk.dat`, regenerated from its content id
    /// and its data span alone. Skips when the sample is absent.
    #[test]
    fn reproduces_a_publishing_tools_chunk_table() {
        let Ok(dir) = std::env::var("PS5UPLOAD_PLAYGO_SAMPLE") else {
            eprintln!(
                "skip: set PS5UPLOAD_PLAYGO_SAMPLE to a folder with a 64-chunk playgo-chunk.dat"
            );
            return;
        };
        let want = std::fs::read(std::path::Path::new(&dir).join("playgo-chunk.dat")).unwrap();
        let id = std::str::from_utf8(&want[0x40..0x64]).unwrap();
        // Recover the data span and container offset from the sample's own mchunk table.
        let n = u16::from_le_bytes(want[0x0A..0x0C].try_into().unwrap()) as usize;
        let at = u32::from_le_bytes(want[0xD8..0xDC].try_into().unwrap()) as usize;
        let span = |i: usize| {
            let r = at + i * 16;
            (
                u64::from_le_bytes(want[r..r + 8].try_into().unwrap()),
                u64::from_le_bytes(want[r + 8..r + 16].try_into().unwrap()),
            )
        };
        let (tail_at, tail_len) = span(n);
        let files = vec![("data".to_string(), 0u64, tail_at)];
        let got = build(id, &files, tail_at + tail_len, n as u16).unwrap();
        assert_eq!(got.chunk_dat, want);
    }
}
