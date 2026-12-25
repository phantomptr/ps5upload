//! A zip archive as an AVA1 source. Entry reads inflate on demand.
use std::collections::{BTreeMap, BTreeSet};
use std::io::{self, BufReader, Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

use crate::gen;
use ava1::manifest::{self, Entry, Manifest};
use ava1::source::{ReadAt, Source, SourceMeta};

/// Where one entry's bytes live in the archive file, found once at open.
#[derive(Clone, Copy)]
struct Located {
    stored: bool,
    /// Compressed with zstd (method 93) rather than deflate; decoded by `tar_archive::ZstdReader`.
    zstd: bool,
    data_start: u64,
    compressed: u64,
    /// The central directory's CRC-32 of the decompressed bytes.
    crc: u32,
}

/// An entry's decompressed bytes do not match its stored CRC-32 (or the stream is
/// damaged or short). Carried inside an `InvalidData` `io::Error`; the upload turns
/// it into the terminal reason `ava1_zip_corrupt`.
#[derive(Debug, thiserror::Error)]
#[error("{0}")]
pub struct ZipCorrupt(pub String);

fn corrupt(msg: String) -> io::Error {
    io::Error::new(io::ErrorKind::InvalidData, ZipCorrupt(msg))
}

/// Whether `e` (or anything it wraps) is a [`ZipCorrupt`].
pub fn is_zip_corrupt(e: &(dyn std::error::Error + 'static)) -> bool {
    let mut cur: Option<&(dyn std::error::Error + 'static)> = Some(e);
    while let Some(c) = cur {
        if c.is::<ZipCorrupt>() {
            return true;
        }
        if let Some(io) = c.downcast_ref::<io::Error>() {
            if io.get_ref().is_some_and(|i| i.is::<ZipCorrupt>()) {
                return true;
            }
        }
        cur = c.source();
    }
    false
}

pub struct ZipSource {
    path: PathBuf,
    files: BTreeMap<String, (Located, SourceMeta)>,
    dirs: BTreeSet<String>,
    /// Stored entries (by where their data starts) whose CRC-32 was checked over all of them.
    /// A block that arrived damaged is read through a new reader once its file is finished:
    /// that reader must not check a 200 GB entry again for 1 MiB of it.
    checked: Arc<Mutex<BTreeSet<u64>>>,
    /// See [`quick_to_reread`].
    can_reread: bool,
}

/// The largest compressed entry a damaged block of is read again on its own. Getting back to a block
/// means unpacking from the entry's start with nothing to send meanwhile, and the console ends a job
/// that sends nothing for 36 s: this much passes in time at 60 MB/s. With a larger entry in the
/// archive a damaged file is sent again from its start instead, which sends all the while.
const REREAD_COMPRESSED_MAX: u64 = 2 << 30;

fn quick_to_reread(stored: bool, size: u64) -> bool {
    stored || size <= REREAD_COMPRESSED_MAX
}

impl ZipSource {
    pub fn open(path: &Path, excludes: &[String]) -> io::Result<(Manifest, Self)> {
        let f = std::fs::File::open(path)?;
        let mut zip = zip::ZipArchive::new(f).map_err(invalid_zip)?;
        let mut files = BTreeMap::new();
        let mut dirs = BTreeSet::new();
        for i in 0..zip.len() {
            let entry = zip.by_index_raw(i).map_err(invalid_zip)?;
            // The name as the plan preview spelt it (UTF-8 when it is, else CP437) and the
            // same normalisation: a name the preview refuses is refused here, not sent as a
            // flat file with a literal backslash, and `./x` or `a//b` is sent as the preview
            // listed it.
            let decoded = entry
                .name()
                .map(|n| n.into_owned())
                .unwrap_or_else(|_| String::from_utf8_lossy(entry.name_raw()).into_owned());
            let full = ps5upload_core::transfer::zip_entry_name(entry.name_raw(), &decoded);
            // A folder entry that names only the root (`/`, `./`, `.`) carries nothing; the
            // preview skips folder entries too, so it must not fail the upload here.
            if full.split('/').all(|seg| seg.is_empty() || seg == ".") {
                continue;
            }
            let Some(name) = ps5upload_core::transfer::sanitize_zip_entry(&full) else {
                return Err(io::Error::new(
                    io::ErrorKind::InvalidData,
                    format!("{full}: unsafe or invalid zip entry path"),
                ));
            };
            let name = name.as_str();
            manifest::check_path(name)
                .map_err(|e| io::Error::new(io::ErrorKind::InvalidData, format!("{name}: {e}")))?;
            if ps5upload_core::excludes::is_excluded_strings(Path::new(name), excludes) {
                continue;
            }
            let parts: Vec<_> = name.split('/').collect();
            let mut parent = String::new();
            for component in &parts[..parts.len() - 1] {
                if !parent.is_empty() {
                    parent.push('/');
                }
                parent.push_str(component);
                dirs.insert(parent.clone());
            }
            if entry.is_dir() {
                dirs.insert(name.to_owned());
            } else {
                let (stored, zstd) = match entry.compression() {
                    zip::CompressionMethod::Stored => (true, false),
                    zip::CompressionMethod::Deflated => (false, false),
                    // The zip crate is built without its zstd feature: tar_archive decodes the raw stream.
                    m if m == zip::CompressionMethod::ZSTD => (false, true),
                    other => {
                        return Err(io::Error::new(
                            io::ErrorKind::InvalidData,
                            format!("{name}: unsupported zip compression {other:?}"),
                        ))
                    }
                };
                if entry.encrypted() {
                    return Err(io::Error::new(
                        io::ErrorKind::InvalidData,
                        format!("{name}: encrypted zip entries are not supported"),
                    ));
                }
                let data_start = entry.data_start().ok_or_else(|| {
                    io::Error::new(
                        io::ErrorKind::InvalidData,
                        format!("{name}: no data offset"),
                    )
                })?;
                // Two entries that normalise to one path (`x/y.txt` and `x/./y.txt`) cannot
                // both land: one job is a manifest of unique paths, so the archive is refused
                // whole rather than one silently replacing the other.
                if files.contains_key(name) {
                    return Err(io::Error::new(
                        io::ErrorKind::InvalidData,
                        format!("{name}: two zip entries name the same file"),
                    ));
                }
                files.insert(
                    name.to_owned(),
                    (
                        Located {
                            stored,
                            zstd,
                            data_start,
                            compressed: entry.compressed_size(),
                            crc: entry.crc32(),
                        },
                        SourceMeta {
                            size: entry.size(),
                            mtime: entry
                                .last_modified()
                                .map(|t| {
                                    crate::archive_time::civil_to_unix(
                                        t.year().into(),
                                        t.month().into(),
                                        t.day().into(),
                                        t.hour().into(),
                                        t.minute().into(),
                                        t.second().into(),
                                    )
                                })
                                .unwrap_or(0),
                            mode: entry.unix_mode().unwrap_or(0o644) & 0o7777,
                            is_dir: false,
                        },
                    ),
                );
            }
        }
        if files.keys().any(|p| dirs.contains(p)) {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                "zip path is both file and directory",
            ));
        }
        let mut entries = Vec::with_capacity(files.len() + dirs.len());
        for d in &dirs {
            entries.push(Entry {
                kind: gen::ENTRY_DIR,
                mode: 0o755,
                size: 0,
                mtime: 0,
                path: d.clone(),
                root: None,
            });
        }
        for (p, (_, m)) in &files {
            entries.push(Entry {
                kind: gen::ENTRY_FILE,
                mode: m.mode,
                size: m.size,
                mtime: m.mtime,
                path: p.clone(),
                root: None,
            });
        }
        // Match manifest::walk's depth-first component ordering.
        entries.sort_by(|a, b| a.path.split('/').cmp(b.path.split('/')));
        let can_reread = files
            .values()
            .all(|(at, m)| quick_to_reread(at.stored, m.size));
        Ok((
            Manifest { entries },
            Self {
                can_reread,
                path: path.to_owned(),
                files,
                dirs,
                checked: Arc::default(),
            },
        ))
    }
}

/// A damaged deflate or zstd stream is corruption; any other read failure is an ordinary I/O
/// error. A zstd window over this computer's cap is terminal like corruption (retrying cannot
/// help) and keeps its own words.
fn inflate_error(e: io::Error) -> io::Error {
    use ps5upload_core::tar_archive::{tar_fault_of, TarFault};
    if let Some(TarFault::TooMuchMemory(m)) = tar_fault_of(&e) {
        return corrupt(m.clone());
    }
    if e.kind() == io::ErrorKind::InvalidData {
        corrupt(format!("zip entry is damaged: {e}"))
    } else {
        e
    }
}

/// A zip library error as an `io::Error`: its own I/O errors keep their kind (so a read that
/// failed is not mistaken for a bad archive); everything else is a format problem.
fn invalid_zip(e: zip::result::ZipError) -> io::Error {
    match e {
        zip::result::ZipError::Io(io) => io,
        other => io::Error::new(io::ErrorKind::InvalidData, other),
    }
}

/// A part of the archive, read at its own place: a cloned file handle shares the original's
/// position, and two inflaters read one entry at the same time.
struct Placed {
    file: std::fs::File,
    at: u64,
    left: u64,
}

impl Read for Placed {
    fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        let n = crate::step(self.left, buf.len());
        if n == 0 {
            return Ok(0);
        }
        #[cfg(unix)]
        let got = std::os::unix::fs::FileExt::read_at(&self.file, &mut buf[..n], self.at)?;
        #[cfg(windows)]
        let got = std::os::windows::fs::FileExt::seek_read(&self.file, &mut buf[..n], self.at)?;
        self.at += got as u64;
        self.left -= got as u64;
        Ok(got)
    }
}

/// How often one entry reader starts over to read something a second time. The sender walks a
/// file front to back and goes back only for a block that arrived damaged; each start inflates
/// from the entry's beginning, so an unbounded number of them would loop over a large entry
/// for hours.
pub const MAX_BACKWARD_RESTARTS: u32 = 256;

/// One open entry. Reads are sequential in practice (`run_upload` walks a file front
/// to back), so the inflater is kept between calls: total work is O(entry), not
/// O(entry x reads). A read behind it (a block that arrived damaged is sent again) goes
/// through a second inflater, so the first one keeps its place and its running CRC.
pub struct ZipEntryReader {
    file: BufReader<std::fs::File>,
    at: Located,
    size: u64,
    /// Deflate or zstd, over the entry's compressed bytes.
    inflater: Option<Box<dyn Read + Send>>,
    /// Uncompressed offset the inflater is at.
    pos: u64,
    /// The second inflater and the uncompressed offset it is at: for reads before `pos`.
    again: Option<(Box<dyn Read + Send>, u64)>,
    restarts: u32,
    /// Starts of the second inflater.
    backward: u32,
    /// CRC-32 of the decompressed stream from offset 0 up to `pos`; meaningful only
    /// while `tracking` (the reader has seen every byte since the last restart).
    crc: flate2::Crc,
    tracking: bool,
    /// A stored entry's CRC-32 has been checked over all of it.
    verified: bool,
    /// The source's list of checked entries (see there).
    checked: Arc<Mutex<BTreeSet<u64>>>,
}

impl ZipEntryReader {
    /// How many times the inflater was started (1 for a front-to-back read).
    pub fn restarts(&self) -> u32 {
        self.restarts
    }

    /// A new inflater at the entry's start.
    fn inflate(&mut self) -> io::Result<Box<dyn Read + Send>> {
        let raw = BufReader::with_capacity(
            256 << 10,
            Placed {
                file: self.file.get_ref().try_clone()?,
                at: self.at.data_start,
                left: self.at.compressed,
            },
        );
        self.restarts += 1;
        Ok(if self.at.zstd {
            Box::new(ps5upload_core::tar_archive::ZstdReader::new(
                BufReader::new(raw),
            ))
        } else {
            Box::new(flate2::read::DeflateDecoder::new(raw))
        })
    }

    fn start(&mut self) -> io::Result<()> {
        self.inflater = Some(self.inflate()?);
        self.pos = 0;
        self.crc = flate2::Crc::new();
        self.tracking = true;
        Ok(())
    }

    /// Reads bytes the entry's pass is already past, leaving that pass where it is.
    fn read_behind(&mut self, off: u64, buf: &mut [u8]) -> io::Result<usize> {
        let (mut dec, mut at) = match self.again.take() {
            Some((dec, at)) if at <= off => (dec, at),
            _ => {
                self.backward += 1;
                if self.backward > MAX_BACKWARD_RESTARTS {
                    return Err(io::Error::other(format!(
                        "zip entry was re-read too often ({} backward reads); the archive may be damaged or too slow to seek",
                        self.backward
                    )));
                }
                (self.inflate()?, 0)
            }
        };
        let mut scratch = [0u8; 16 << 10];
        while at < off {
            let n = crate::step(off - at, scratch.len());
            let got = dec.read(&mut scratch[..n]).map_err(inflate_error)?;
            if got == 0 {
                return Err(corrupt("zip entry ends before its declared size".into()));
            }
            at += got as u64;
        }
        let want = (buf.len() as u64).min(self.size - off) as usize;
        dec.read_exact(&mut buf[..want])
            .map_err(|e| match e.kind() {
                io::ErrorKind::UnexpectedEof => {
                    corrupt("zip entry ends before its declared size".into())
                }
                _ => inflate_error(e),
            })?;
        self.again = Some((dec, at + want as u64));
        Ok(want)
    }
}

impl ReadAt for ZipEntryReader {
    fn read_at(&mut self, off: u64, buf: &mut [u8]) -> io::Result<usize> {
        let r = self.read_at_inner(off, buf);
        if r.is_err() {
            // A failed read leaves the decoder mid-stream at an unknown spot: a retry
            // must start over, never continue from there.
            self.inflater = None;
            self.again = None;
        }
        r
    }
}

impl ZipEntryReader {
    fn read_at_inner(&mut self, off: u64, buf: &mut [u8]) -> io::Result<usize> {
        if buf.is_empty() || off >= self.size {
            return Ok(0);
        }
        if self.at.stored {
            // A stored entry's bytes are exactly its size, and no read passes them.
            let want = (buf.len() as u64).min(self.size - off) as usize;
            if !self.verified {
                let behind = self.tracking && off + want as u64 <= self.pos;
                if off == 0 && !behind {
                    self.crc = flate2::Crc::new();
                    self.pos = 0;
                    self.tracking = true;
                }
                if behind {
                    // Read before, and in the running CRC already: a block that arrived
                    // damaged is sent again, and the pass goes on where it was.
                    return self.read_stored(off, &mut buf[..want]);
                }
                if !(self.tracking && off == self.pos) {
                    // A read that is not the next piece of a front-to-back pass (a resume
                    // sends only the groups the console lacks): the running CRC cannot vouch
                    // for this entry, so check all of it once before any byte of it is sent.
                    self.verify_whole_stored()?;
                }
            }
            self.read_stored(off, &mut buf[..want])?;
            if !self.verified {
                self.crc.update(&buf[..want]);
                self.pos += want as u64;
                self.verify_at_end()?;
            }
            return Ok(want);
        }
        if self.inflater.is_some() && off < self.pos {
            return self.read_behind(off, buf);
        }
        if self.inflater.is_none() {
            self.start()?;
        }
        let dec = self.inflater.as_mut().expect("started above");
        let mut scratch = [0u8; 16 << 10];
        while self.pos < off {
            let n = crate::step(off - self.pos, scratch.len());
            let got = dec.read(&mut scratch[..n]).map_err(inflate_error)?;
            if got == 0 {
                return Err(corrupt("zip entry ends before its declared size".into()));
            }
            self.crc.update(&scratch[..got]);
            self.pos += got as u64;
        }
        // Fill the buffer: a deflate stream yields short reads, and callers treat a
        // short read as the end of the file.
        let want = (buf.len() as u64).min(self.size - off) as usize;
        let mut filled = 0;
        while filled < want {
            let got = dec.read(&mut buf[filled..want]).map_err(inflate_error)?;
            if got == 0 {
                return Err(corrupt("zip entry ends before its declared size".into()));
            }
            self.crc.update(&buf[filled..filled + got]);
            filled += got;
        }
        self.pos += filled as u64;
        self.verify_at_end()?;
        Ok(filled)
    }

    fn read_stored(&mut self, off: u64, buf: &mut [u8]) -> io::Result<usize> {
        self.file.seek(SeekFrom::Start(self.at.data_start + off))?;
        self.file.read_exact(buf).map_err(|e| match e.kind() {
            io::ErrorKind::UnexpectedEof => {
                corrupt("zip entry ends before its declared size".into())
            }
            _ => e,
        })?;
        Ok(buf.len())
    }

    /// Notes for the source's later readers that all of this stored entry was checked.
    fn note_checked(&mut self) {
        self.verified = true;
        if self.at.stored {
            self.checked
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .insert(self.at.data_start);
        }
    }

    /// Once a full pass has been read, its CRC must equal the directory's.
    fn verify_at_end(&mut self) -> io::Result<()> {
        if self.tracking && self.pos == self.size {
            let got = self.crc.sum();
            if got != self.at.crc {
                return Err(corrupt(format!(
                    "zip entry CRC-32 mismatch (stored {:08x}, computed {got:08x})",
                    self.at.crc
                )));
            }
            self.note_checked();
        }
        Ok(())
    }

    /// Reads a stored entry once, front to back, and checks its CRC-32 against the directory's.
    /// Leaves the entry marked verified, so it happens once however the reads then come.
    fn verify_whole_stored(&mut self) -> io::Result<()> {
        let known = self
            .checked
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .contains(&self.at.data_start);
        if known {
            self.verified = true;
            self.tracking = false;
            return Ok(());
        }
        let mut f = self.file.get_ref().try_clone()?;
        f.seek(SeekFrom::Start(self.at.data_start))?;
        let mut f = f.take(self.size);
        let mut crc = flate2::Crc::new();
        let mut chunk = vec![0u8; 256 << 10];
        let mut left = self.size;
        while left > 0 {
            let n = f.read(&mut chunk)?;
            if n == 0 {
                return Err(corrupt("zip entry ends before its declared size".into()));
            }
            crc.update(&chunk[..n]);
            left -= n as u64;
        }
        if crc.sum() != self.at.crc {
            return Err(corrupt(format!(
                "zip entry CRC-32 mismatch (stored {:08x}, computed {:08x})",
                self.at.crc,
                crc.sum()
            )));
        }
        self.note_checked();
        self.tracking = false;
        Ok(())
    }
}

impl ZipSource {
    /// `Source::open` with the concrete reader (its `restarts` is a test seam).
    pub fn open_entry(&self, rel: &str) -> io::Result<ZipEntryReader> {
        let (at, meta) = self
            .files
            .get(rel)
            .ok_or_else(|| io::Error::new(io::ErrorKind::NotFound, rel.to_owned()))?;
        if at.stored && at.compressed != meta.size {
            return Err(corrupt(format!(
                "{rel}: a stored entry of {} bytes is {} bytes in the archive",
                meta.size, at.compressed
            )));
        }
        Ok(ZipEntryReader {
            file: BufReader::with_capacity(256 << 10, std::fs::File::open(&self.path)?),
            at: *at,
            size: meta.size,
            inflater: None,
            pos: 0,
            again: None,
            restarts: 0,
            backward: 0,
            crc: flate2::Crc::new(),
            tracking: true,
            verified: false,
            checked: self.checked.clone(),
        })
    }
}

impl Source for ZipSource {
    fn can_reread(&self) -> bool {
        self.can_reread
    }

    fn open(&self, rel: &str) -> io::Result<Box<dyn ReadAt>> {
        Ok(Box::new(self.open_entry(rel)?))
    }

    fn list(&self, rel: &str) -> io::Result<Vec<(String, SourceMeta)>> {
        if !rel.is_empty() && !self.dirs.contains(rel) {
            return Err(io::Error::new(io::ErrorKind::NotFound, rel.to_owned()));
        }
        let prefix = if rel.is_empty() {
            String::new()
        } else {
            format!("{rel}/")
        };
        let mut out = BTreeMap::new();
        for d in &self.dirs {
            if let Some(rest) = d.strip_prefix(&prefix) {
                if !rest.contains('/') {
                    out.insert(
                        rest.to_owned(),
                        SourceMeta {
                            is_dir: true,
                            mode: 0o755,
                            ..SourceMeta::default()
                        },
                    );
                }
            }
        }
        for (p, (_, meta)) in &self.files {
            if let Some(rest) = p.strip_prefix(&prefix) {
                if !rest.contains('/') {
                    out.insert(rest.to_owned(), *meta);
                }
            }
        }
        Ok(out.into_iter().collect())
    }

    fn stat(&self, rel: &str) -> io::Result<SourceMeta> {
        if let Some((_, meta)) = self.files.get(rel) {
            return Ok(*meta);
        }
        if rel.is_empty() || self.dirs.contains(rel) {
            return Ok(SourceMeta {
                is_dir: true,
                mode: 0o755,
                ..SourceMeta::default()
            });
        }
        Err(io::Error::new(io::ErrorKind::NotFound, rel.to_owned()))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;

    fn body(n: usize, k: u8) -> Vec<u8> {
        (0..n)
            .map(|i| (i as u8).wrapping_mul(7).wrapping_add(k))
            .collect()
    }

    /// A stored archive of `a` then `b`; returns its path and where `a`'s data starts.
    fn stored_zip(tag: &str, a: &[u8], b: &[u8]) -> (PathBuf, u64) {
        let p = crate::test_tmp::temp_path(format!("p5a-zs-{tag}-{}.zip", std::process::id()));
        let mut z = zip::ZipWriter::new(std::fs::File::create(&p).unwrap());
        let o = zip::write::SimpleFileOptions::default()
            .compression_method(zip::CompressionMethod::Stored);
        z.start_file("a.bin", o).unwrap();
        z.write_all(a).unwrap();
        z.start_file("b.bin", o).unwrap();
        z.write_all(b).unwrap();
        z.finish().unwrap();
        let (_, s) = ZipSource::open(&p, &[]).unwrap();
        let start = s.files["a.bin"].0.data_start;
        (p, start)
    }

    /// The first block again, while the pass is further on: the pass keeps its place. It used to
    /// start over there, and the whole entry was then checked with nothing sent meanwhile.
    #[test]
    fn the_first_block_of_a_stored_entry_can_be_read_again_mid_pass() {
        let want = body(3000, 1);
        let (p, _) = stored_zip("again0", &want, b"b");
        let (_, s) = ZipSource::open(&p, &[]).unwrap();
        let mut r = s.open_entry("a.bin").unwrap();
        let mut b = vec![0u8; 1000];
        for off in [0u64, 1000, 0, 2000] {
            assert_eq!(r.read_at(off, &mut b).unwrap(), 1000);
            assert_eq!(b, want[off as usize..off as usize + 1000]);
            if off < 2000 {
                assert!(r.tracking && !r.verified, "at {off}: the pass goes on");
            }
        }
        assert!(r.verified, "checked by the pass itself, at its end");
        let _ = std::fs::remove_file(p);
    }

    #[test]
    fn a_block_of_a_very_large_compressed_entry_is_not_read_again_on_its_own() {
        assert!(quick_to_reread(false, 2 << 30));
        assert!(!quick_to_reread(false, (2 << 30) + 1));
        assert!(quick_to_reread(true, 200 << 30));
        let (p, _) = stored_zip("reread", b"a", b"b");
        assert!(ZipSource::open(&p, &[]).unwrap().1.can_reread());
        let _ = std::fs::remove_file(p);
    }

    /// A PowerShell 5.1 archive names its entries with backslashes. The plan preview refuses
    /// such a name and so does the source: never a flat file called `dir\a.bin`. A name the
    /// preview normalises (`./sub/b.bin`) is sent the way the preview lists it.
    #[test]
    fn entry_names_follow_the_preview_rule() {
        let p = crate::test_tmp::temp_path(format!("p5a-zs-names-{}.zip", std::process::id()));
        let o = zip::write::SimpleFileOptions::default()
            .compression_method(zip::CompressionMethod::Stored);
        let mut z = zip::ZipWriter::new(std::fs::File::create(&p).unwrap());
        z.start_file("dir\\a.bin", o).unwrap();
        z.write_all(b"abc").unwrap();
        z.finish().unwrap();
        let Err(e) = ZipSource::open(&p, &[]) else {
            panic!("a backslash name must be refused");
        };
        assert_eq!(e.kind(), io::ErrorKind::InvalidData);
        assert!(e.to_string().contains("dir\\a.bin"), "{e}");

        let mut z = zip::ZipWriter::new(std::fs::File::create(&p).unwrap());
        z.start_file("./sub/b.bin", o).unwrap();
        z.write_all(b"abc").unwrap();
        z.finish().unwrap();
        let (m, s) = ZipSource::open(&p, &[]).unwrap();
        std::fs::remove_file(&p).ok();
        assert!(s.files.contains_key("sub/b.bin"), "{:?}", m.entries);
        assert!(m.entries.iter().any(|e| e.path == "sub/b.bin"));
    }

    #[test]
    fn a_corrupt_stored_entry_is_caught_by_a_resume_that_reads_only_its_tail() {
        let (a, b) = (body(300_000, 1), body(1000, 2));
        let (p, start) = stored_zip("tail", &a, &b);
        let mut bytes = std::fs::read(&p).unwrap();
        bytes[(start + 5) as usize] ^= 0xff; // bit rot far from the part that gets read
        std::fs::write(&p, &bytes).unwrap();
        let (_, s) = ZipSource::open(&p, &[]).unwrap();
        let mut r = s.open_entry("a.bin").unwrap();
        let mut buf = vec![0u8; 100_000];
        // The resume sends only the last group: nothing before it is ever read.
        let e = r.read_at(200_000, &mut buf).unwrap_err();
        assert!(is_zip_corrupt(&e), "{e}");
        // A clean entry passes the same resume.
        let (p2, _) = stored_zip("tail-ok", &a, &b);
        let (_, s2) = ZipSource::open(&p2, &[]).unwrap();
        let mut r2 = s2.open_entry("a.bin").unwrap();
        assert_eq!(r2.read_at(200_000, &mut buf).unwrap(), 100_000);
        assert_eq!(&buf[..], &a[200_000..]);
        let _ = std::fs::remove_file(p);
        let _ = std::fs::remove_file(p2);
    }

    #[test]
    fn a_stored_read_never_crosses_into_the_next_entry_and_sizes_must_agree() {
        let (a, b) = (body(5000, 1), body(5000, 2));
        let (p, _) = stored_zip("bound", &a, &b);
        let (_, s) = ZipSource::open(&p, &[]).unwrap();
        let mut r = s.open_entry("a.bin").unwrap();
        let mut buf = vec![0u8; 8000];
        assert_eq!(r.read_at(4000, &mut buf).unwrap(), 1000);
        assert_eq!(&buf[..1000], &a[4000..]);
        // An entry whose uncompressed size disagrees with its stored length is corrupt.
        let mut s2 = ZipSource::open(&p, &[]).unwrap().1;
        s2.files.get_mut("a.bin").unwrap().1.size = 6000;
        let e = s2.open_entry("a.bin").err().expect("must refuse");
        assert!(is_zip_corrupt(&e), "{e}");
        let _ = std::fs::remove_file(p);
    }
}
