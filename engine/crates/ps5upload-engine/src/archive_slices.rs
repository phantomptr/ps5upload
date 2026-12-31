//! Where a file lies inside an archive that only stores it, so it can be read in place.
//!
//! A package that is stored (not compressed) in a ZIP or RAR5 is there byte for byte, in one piece or
//! cut over the archive's volumes. Served from there it needs neither unpacking on this computer nor
//! a second copy on the PS5. Anything else (compressed, encrypted, solid, RAR4, 7z, a volume that is
//! missing) is `None`: the archive is unpacked as before.
//!
//! Unpacking would notice a damaged archive; reading in place does not by itself. So the whole file is
//! compared with the checksum the archive has for it ([`Slices::is_whole`]) before it is used, and one
//! without a checksum is left to the unpacker.
//!
//! Archives come from strangers: every offset is checked against the file it points into, and what
//! the pieces add up to against the size the archive gives.

use std::fs::File;
use std::io::{Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};

/// One piece of a stored file: `len` bytes at `at` of `file`.
#[derive(Clone, Debug, PartialEq, Eq)]
struct Piece {
    file: PathBuf,
    at: u64,
    len: u64,
}

/// A file stored in an archive, read where it is.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Slices {
    pieces: Vec<Piece>,
    size: u64,
    /// CRC32 of the whole file, as the archive has it.
    crc: u32,
}

/// Volumes followed at most (a 250 GB game in 100 MB volumes has 2500).
const VOLUMES_MAX: usize = 10_000;
/// Headers read of one volume at most, and the longest one taken.
const HEADERS_MAX: usize = 200_000;
const HEADER_LEN_MAX: u64 = 2 << 20;

impl Slices {
    pub fn size(&self) -> u64 {
        self.size
    }

    /// The bytes `start..=end`, as [`crate::pkg_install::RemotePkg::read_range`] asks for them.
    pub fn read_range(&self, start: u64, end: u64) -> std::io::Result<Vec<u8>> {
        self.read_range_keeping(start, end, &mut None)
    }

    /// [`Self::read_range`] for a caller that reads one range after another (a response body, a
    /// megabyte at a time): the volume it read last stays open in `open`, with its place among
    /// the pieces. Opened anew for every megabyte, a 100 GB package cost a hundred thousand
    /// opens, each of which a virus scanner on Windows looks at. Every reader has its own
    /// `open`, so two that read at once never share a file's position.
    pub fn read_range_keeping(
        &self,
        start: u64,
        end: u64,
        open: &mut Option<(usize, File)>,
    ) -> std::io::Result<Vec<u8>> {
        let bad = |m: &str| std::io::Error::new(std::io::ErrorKind::InvalidInput, m.to_string());
        if start > end || end >= self.size {
            return Err(bad("outside the file in the archive"));
        }
        let want = end - start + 1;
        let mut out =
            Vec::with_capacity(usize::try_from(want).map_err(|_| bad("too much at once"))?);
        let mut before = 0u64;
        for (i, p) in self.pieces.iter().enumerate() {
            let (from, to) = (start.max(before), (end + 1).min(before + p.len));
            if from < to {
                // Taken out while it is read: a read that fails leaves none behind.
                let mut f = match open.take() {
                    Some((piece, f)) if piece == i => f,
                    _ => open_volume(&p.file)?,
                };
                f.seek(SeekFrom::Start(p.at + (from - before)))?;
                let got = Read::by_ref(&mut f).take(to - from).read_to_end(&mut out)?;
                if got as u64 != to - from {
                    return Err(std::io::ErrorKind::UnexpectedEof.into());
                }
                *open = Some((i, f));
            }
            before += p.len;
            if before > end {
                break;
            }
        }
        Ok(out)
    }

    /// The archive's volumes it is read from.
    pub fn files(&self) -> impl Iterator<Item = &Path> {
        self.pieces.iter().map(|p| p.file.as_path())
    }

    /// Reads it all and compares it with the archive's checksum. `on` is told what was read so far
    /// and stops it with `false`. Blocking.
    pub fn is_whole(&self, on: &mut dyn FnMut(u64) -> bool) -> std::io::Result<bool> {
        let mut crc = flate2::Crc::new();
        let mut buf = vec![0u8; 4 << 20];
        let mut done = 0u64;
        for p in &self.pieces {
            let mut f = File::open(&p.file)?;
            f.seek(SeekFrom::Start(p.at))?;
            let mut left = p.len;
            while left > 0 {
                let n = usize::try_from(left).unwrap_or(usize::MAX).min(buf.len());
                f.read_exact(&mut buf[..n])?;
                crc.update(&buf[..n]);
                left -= n as u64;
                done += n as u64;
                if !on(done) {
                    return Err(std::io::ErrorKind::Interrupted.into());
                }
            }
        }
        Ok(crc.sum() == self.crc)
    }

    /// `pieces`, when each lies inside its file and together they are `size` bytes.
    fn checked(pieces: Vec<Piece>, size: u64, crc: u32) -> Option<Self> {
        let mut sum = 0u64;
        for p in &pieces {
            if p.at.checked_add(p.len)? > std::fs::metadata(&p.file).ok()?.len() {
                return None;
            }
            sum = sum.checked_add(p.len)?;
        }
        (size > 0 && sum == size).then_some(Self { pieces, size, crc })
    }
}

#[cfg(test)]
thread_local! {
    /// How often this thread opened a volume to read a range from it.
    pub(crate) static OPENS: std::cell::Cell<u64> = const { std::cell::Cell::new(0) };
}

fn open_volume(path: &Path) -> std::io::Result<File> {
    #[cfg(test)]
    OPENS.with(|n| n.set(n.get() + 1));
    File::open(path)
}

/// Where `entry` (its path as the archive's listing spells it) lies in `archive` (its first volume).
/// Blocking.
pub fn find(archive: &Path, entry: &str) -> Option<Slices> {
    locate(archive, entry).ok()
}

/// Why a file can't be read where it lies in its archive: a word or two for the log, never a name.
pub type Why = &'static str;

/// [`find`], or why the file has to be unpacked.
pub fn locate(archive: &Path, entry: &str) -> Result<Slices, Why> {
    let mut magic = [0u8; 8];
    let read = File::open(archive).and_then(|mut f| f.read_exact(&mut magic));
    if read.is_err() {
        return Err("the archive cannot be read");
    }
    if magic == *RAR5 {
        return in_rar5(archive, entry);
    }
    if magic.starts_with(b"PK\x03\x04") {
        return in_zip(archive, entry);
    }
    Err(if magic.starts_with(b"Rar!\x1a\x07\x00") {
        "RAR4"
    } else if magic.starts_with(b"7z\xbc\xaf\x27\x1c") {
        "7z"
    } else {
        "no ZIP and no RAR5"
    })
}

const NO_PLACE: Why = "its place in the archive does not add up";
const BAD_HEADER: Why = "a damaged header";

/// `a\b` and `a/b` are one path; nothing else is made equal.
fn same_path(a: &str, b: &str) -> bool {
    a.replace('\\', "/") == b.replace('\\', "/")
}

fn in_zip(archive: &Path, entry: &str) -> Result<Slices, Why> {
    const UNREAD: Why = "the ZIP cannot be read";
    let opened = File::open(archive).ok();
    let mut zip = opened
        .and_then(|f| zip::ZipArchive::new(f).ok())
        .ok_or(UNREAD)?;
    // Two entries of one name: which one the unpacker takes is its business.
    let hits: Vec<usize> = (0..zip.len())
        .filter(|&i| matches!(zip.name_for_index(i), Some(Ok(n)) if same_path(&n, entry)))
        .take(2)
        .collect();
    let &[index] = hits.as_slice() else {
        return Err(if hits.is_empty() {
            "not in the archive"
        } else {
            "in the archive twice"
        });
    };
    let f = zip.by_index_raw(index).map_err(|_| UNREAD)?;
    if f.encrypted() {
        return Err("encrypted");
    }
    if f.compression() != zip::CompressionMethod::Stored || !f.is_file() {
        return Err("compressed");
    }
    if f.compressed_size() != f.size() {
        return Err(NO_PLACE);
    }
    let (at, size, crc) = (f.data_start().ok_or(UNREAD)?, f.size(), f.crc32());
    drop(f);
    let file = archive.to_path_buf();
    let piece = Piece {
        file,
        at,
        len: size,
    };
    Slices::checked(vec![piece], size, crc).ok_or(NO_PLACE)
}

const RAR5: &[u8; 8] = b"Rar!\x1a\x07\x01\x00";

/// One header of a RAR5 volume.
struct Block {
    kind: u64,
    flags: u64,
    extra: Vec<u8>,
    body: Vec<u8>,
    data_at: u64,
    data_len: u64,
}

fn vint(b: &mut &[u8]) -> Option<u64> {
    let mut v = 0u64;
    for i in 0..10 {
        let (first, rest) = b.split_first()?;
        *b = rest;
        let part = u64::from(first & 0x7f);
        if i == 9 && part > 1 {
            return None;
        }
        v |= part << (7 * i);
        if first & 0x80 == 0 {
            return Some(v);
        }
    }
    None
}

fn take<'a>(b: &mut &'a [u8], n: usize) -> Option<&'a [u8]> {
    if b.len() < n {
        return None;
    }
    let (a, rest) = b.split_at(n);
    *b = rest;
    Some(a)
}

/// The header at `at`, with its checksum looked at.
fn block(f: &mut File, at: u64) -> Option<Block> {
    f.seek(SeekFrom::Start(at)).ok()?;
    let mut start = Vec::with_capacity(16);
    Read::by_ref(f).take(4 + 10).read_to_end(&mut start).ok()?;
    let mut b = start.get(4..)?;
    let before = b.len();
    let len = vint(&mut b)?;
    let size_len = before - b.len();
    if len == 0 || len > HEADER_LEN_MAX {
        return None;
    }
    f.seek(SeekFrom::Start(at + 4)).ok()?;
    let mut head = vec![0u8; size_len + len as usize];
    f.read_exact(&mut head).ok()?;
    let mut crc = flate2::Crc::new();
    crc.update(&head);
    if crc.sum() != u32::from_le_bytes(start[..4].try_into().ok()?) {
        return None;
    }
    let mut b = &head[size_len..];
    let (kind, flags) = (vint(&mut b)?, vint(&mut b)?);
    let extra_len = if flags & 1 != 0 { vint(&mut b)? } else { 0 };
    let data_len = if flags & 2 != 0 { vint(&mut b)? } else { 0 };
    let body_len = b.len().checked_sub(usize::try_from(extra_len).ok()?)?;
    let (body, extra) = b.split_at(body_len);
    Some(Block {
        kind,
        flags,
        extra: extra.to_vec(),
        body: body.to_vec(),
        data_at: at + 4 + head.len() as u64,
        data_len,
    })
}

/// A file header: its name, its size, its CRC32 when it has one, and whether it is only stored
/// (or why it is not).
type FileHeader = (String, u64, Option<u32>, Result<(), Why>);

/// The file header in `b`; `None` when it does not read as one.
fn file_header(b: &Block) -> Option<FileHeader> {
    let mut p = b.body.as_slice();
    let flags = vint(&mut p)?;
    let size = vint(&mut p)?;
    let _attributes = vint(&mut p)?;
    if flags & 2 != 0 {
        take(&mut p, 4)?;
    }
    let crc = if flags & 4 != 0 {
        Some(u32::from_le_bytes(take(&mut p, 4)?.try_into().ok()?))
    } else {
        None
    };
    let packing = vint(&mut p)?;
    let _os = vint(&mut p)?;
    let n = usize::try_from(vint(&mut p)?).ok()?;
    let name = String::from_utf8(take(&mut p, n)?.to_vec()).ok()?;
    // A record of type 1 in the extra area: the file is encrypted. One that can't be read is taken
    // for that.
    let mut extra = b.extra.as_slice();
    let mut plain = true;
    while !extra.is_empty() {
        let record = vint(&mut extra).and_then(|n| take(&mut extra, usize::try_from(n).ok()?));
        let kind = record.and_then(|mut r| vint(&mut r));
        if matches!(kind, None | Some(1)) {
            plain = false;
            break;
        }
    }
    // 0x08: the size is not known; 0x01: a folder. Of `packing`, bits 7 to 9 are the method (0:
    // stored) and bit 6 says the archive is solid.
    let stored = if !plain {
        Err("encrypted")
    } else if flags & 0x09 != 0 {
        Err("no file of a known size")
    } else if (packing >> 7) & 7 != 0 {
        Err(if packing & 0x40 != 0 {
            "compressed, solid"
        } else {
            "compressed"
        })
    } else {
        Ok(())
    };
    Some((name, size, crc, stored))
}

/// The volume after `v`: `Game.part01.rar` -> `Game.part02.rar`, the digits as wide as they were.
fn next_volume(v: &Path) -> Option<PathBuf> {
    let name = v.file_name()?.to_str()?;
    let lower = name.to_ascii_lowercase();
    let stem = lower.strip_suffix(".rar")?;
    let at = stem.rfind(".part")? + 5;
    let digits = &stem[at..];
    if digits.is_empty() || !digits.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    let n = digits.parse::<u32>().ok()?.checked_add(1)?;
    let next = format!(
        "{}{n:0w$}{}",
        &name[..at],
        &name[stem.len()..],
        w = digits.len()
    );
    Some(v.with_file_name(next))
}

fn in_rar5(first: &Path, entry: &str) -> Result<Slices, Why> {
    const MISSING: Why = "a missing volume";
    let mut pieces = Vec::new();
    let mut size = None;
    let mut volume = first.to_path_buf();
    for _ in 0..VOLUMES_MAX {
        let mut f = File::open(&volume).map_err(|_| MISSING)?;
        let end = f.metadata().map_err(|_| MISSING)?.len();
        let mut magic = [0u8; 8];
        if f.read_exact(&mut magic).is_err() || magic != *RAR5 {
            return Err("a volume that is no RAR5");
        }
        let mut at = 8u64;
        let mut more = false;
        for _ in 0..HEADERS_MAX {
            if at >= end {
                break;
            }
            let b = block(&mut f, at).ok_or(BAD_HEADER)?;
            at = b.data_at.checked_add(b.data_len).ok_or(BAD_HEADER)?;
            match b.kind {
                // The archive's end; bit 0 of its own flags: another volume follows.
                5 => {
                    more = vint(&mut b.body.as_slice()).ok_or(BAD_HEADER)? & 1 != 0;
                    break;
                }
                // Encrypted headers: nothing after this can be read.
                4 => return Err("encrypted names"),
                2 => {
                    let (name, whole, crc, stored) = file_header(&b).ok_or(BAD_HEADER)?;
                    if !same_path(&name, entry) {
                        continue;
                    }
                    stored?;
                    let goes_on_from_before = b.flags & 0x08 != 0;
                    if goes_on_from_before == pieces.is_empty() {
                        return Err("its pieces do not follow each other");
                    }
                    if *size.get_or_insert(whole) != whole {
                        return Err("its pieces disagree on its size");
                    }
                    pieces.push(Piece {
                        file: volume.clone(),
                        at: b.data_at,
                        len: b.data_len,
                    });
                    if b.flags & 0x10 == 0 {
                        // The last volume has the whole file's checksum, the ones before their part's.
                        let crc = crc.ok_or("no checksum")?;
                        return Slices::checked(pieces, whole, crc).ok_or(NO_PLACE);
                    }
                    more = true;
                    break;
                }
                _ => {}
            }
        }
        if !more {
            return Err(if pieces.is_empty() {
                "not in the archive"
            } else {
                MISSING
            });
        }
        volume = next_volume(&volume).ok_or("volumes that are not named .partN.rar")?;
    }
    Err("too many volumes")
}

/// The connection an archive on this computer goes by where a saved server's file is meant: no saved
/// server can have this id.
pub const CONNECTION: &str = "@archive";

/// `entry` of `archive` as the path of a file on [`CONNECTION`].
pub fn remote_path(archive: &str, entry: &str) -> String {
    use crate::mcp::encode_component as enc;
    format!("{}/{}", enc(archive), enc(entry))
}

/// The archive and the entry in `remote://@archive/...`; `None` for any other address.
pub fn parse_remote(address: &str) -> Option<(PathBuf, String)> {
    let path = address.strip_prefix("remote://@archive/")?;
    let (archive, entry) = path.split_once('/')?;
    let plain = crate::mcp::resources::percent_decode;
    Some((PathBuf::from(plain(archive)?), plain(entry)?))
}
