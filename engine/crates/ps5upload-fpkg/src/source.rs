//! The source of the game: a folder, or a mount image the same tree is read out of.

use std::path::{Path, PathBuf};

use crate::{format_err, Error, Result};

/// One file of the source tree: path relative to the user root, `/`-separated.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SourceFile {
    pub path: String,
    pub size: u64,
}

/// The most a `param.json` or `param.sfo` may be to be read whole. Real ones are a few KiB.
pub const MAX_PARAM_BYTES: u64 = 4 << 20;
/// The most one piece of artwork or sound the container carries (`icon0.png`, `pic0.png`,
/// `snd0.at9`, …) or a runtime module may be to be read whole. Real ones are a few MiB.
pub const MAX_ARTWORK_BYTES: u64 = 256 << 20;
/// The most an asset index or pack manifest may be to be read whole. A quarter of a million
/// files make one of a few tens of MiB.
pub const MAX_INDEX_BYTES: u64 = 512 << 20;

/// The whole of a file that is known to be small, refused when the tree lists it as larger than
/// `cap`. A tree's sizes are the image's own claims: a crafted image that lists a terabyte
/// `param.json` is an error here, not an allocation of that size.
pub fn read_small(tree: &mut dyn SourceTree, path: &str, cap: u64) -> Result<Vec<u8>> {
    let too_large = |size: u64| {
        Error::Format(format!(
            "{path} is {size} bytes, more than the {cap} this kind of file may be"
        ))
    };
    if let Some(size) = tree.files().iter().find(|f| f.path == path).map(|f| f.size) {
        if size > cap {
            return Err(too_large(size));
        }
    }
    let bytes = tree.read(path)?;
    if bytes.len() as u64 > cap {
        return Err(too_large(bytes.len() as u64));
    }
    Ok(bytes)
}

/// The game files to convert, whatever they live in. Sizes are known up front, so the
/// plan fixes every offset before the first byte is read. Images seek, so reading takes
/// `&mut self`.
///
/// `Send`, so an opened tree (a `Box<dyn SourceTree>` from [`open`]) can move to the worker
/// thread that builds from it. Every tree here already is: a folder, and images read through
/// [`crate::ReadSeek`], which is `Send`.
pub trait SourceTree: Send {
    fn files(&self) -> &[SourceFile];

    /// The whole file at `path`.
    fn read(&mut self, path: &str) -> Result<Vec<u8>>;

    /// Up to `len` bytes at `offset`. Sources override this so a four-byte module magic
    /// check does not read a 100 MB `eboot.bin` into memory.
    fn read_range(&mut self, path: &str, offset: u64, len: usize) -> Result<Vec<u8>> {
        let all = self.read(path)?;
        let start = usize::try_from(offset).unwrap_or(usize::MAX).min(all.len());
        let end = start.saturating_add(len).min(all.len());
        Ok(all[start..end].to_vec())
    }

    /// Directories with nothing in them, which a file list cannot express. The image keeps
    /// them: a game may look for one (Minecraft's `data/shaders`) and PSVIETHOA keeps them too.
    fn empty_dirs(&self) -> &[String] {
        &[]
    }

    /// The first `len` bytes of each file in `paths`, in the same order. `progress` is told
    /// how many are done now and then and returns `false` to stop, which ends in
    /// [`Error::Cancelled`]. One after another by default; a folder reads several at once.
    fn read_heads(
        &mut self,
        paths: &[String],
        len: usize,
        progress: &mut dyn FnMut(usize) -> bool,
    ) -> Result<Vec<Vec<u8>>> {
        let mut out = Vec::with_capacity(paths.len());
        let mut last = std::time::Instant::now();
        for (i, path) in paths.iter().enumerate() {
            if last.elapsed() >= HEADS_REPORT_EVERY {
                last = std::time::Instant::now();
                if !progress(i) {
                    return Err(Error::Cancelled);
                }
            }
            out.push(self.read_range(path, 0, len)?);
        }
        Ok(out)
    }

    /// One line for logs: what the source is and where it came from.
    fn describe(&self) -> String;

    /// What a user should know about this source before using it as a game: a patch package
    /// says which files it leaves to the base game. Nothing for most sources.
    fn notes(&self) -> Vec<String> {
        Vec::new()
    }

    /// Lets go of what reading holds beyond the listing (an archive's decoder and the files it
    /// kept on the way), before the same source is opened again: a read-back then never holds
    /// two decoders. A read after it starts over. Nothing for most sources; a tree that wraps
    /// another passes it on.
    fn release(&mut self) {}
}

/// How often [`SourceTree::read_heads`] reports progress (and can be stopped).
const HEADS_REPORT_EVERY: std::time::Duration = std::time::Duration::from_millis(250);

/// How many files a folder opens at once in [`SourceTree::read_heads`]. Opening a file costs
/// far more than reading its first bytes, most of all on Windows, where an antivirus scans
/// each open: a 156 GiB game took ~14 minutes at Check source one file at a time. A handful
/// of opens in flight hides that latency without flooding a hard disk or a network share.
const FOLDER_HEAD_READERS: usize = 8;

/// `len` bytes of `root/path` from `offset`, fewer at the end of the file. Reads until `len` or
/// the end: a network or FUSE mount may answer short of either, and a short read is not the
/// end of the file.
fn read_folder_range(root: &Path, path: &str, offset: u64, len: usize) -> Result<Vec<u8>> {
    use std::io::{Read, Seek, SeekFrom};
    let io = |e: std::io::Error| Error::Io(std::io::Error::new(e.kind(), format!("{path}: {e}")));
    let mut file = std::fs::File::open(root.join(path)).map_err(io)?;
    if offset > 0 {
        file.seek(SeekFrom::Start(offset)).map_err(io)?;
    }
    let mut buf = vec![0u8; len];
    let mut filled = 0;
    while filled < len {
        match file.read(&mut buf[filled..]) {
            Ok(0) => break,
            Ok(n) => filled += n,
            Err(e) if e.kind() == std::io::ErrorKind::Interrupted => {}
            Err(e) => return Err(io(e)),
        }
    }
    buf.truncate(filled);
    Ok(buf)
}

/// A game folder on the filesystem.
pub struct FolderSource {
    root: PathBuf,
    files: Vec<SourceFile>,
    empty_dirs: Vec<String>,
}

impl FolderSource {
    pub fn open(root: &Path) -> Result<Self> {
        let (files, empty_dirs) = scan_tree(root)?;
        Ok(Self {
            root: root.to_path_buf(),
            files,
            empty_dirs,
        })
    }
}

impl SourceTree for FolderSource {
    fn files(&self) -> &[SourceFile] {
        &self.files
    }

    fn empty_dirs(&self) -> &[String] {
        &self.empty_dirs
    }

    fn read(&mut self, path: &str) -> Result<Vec<u8>> {
        std::fs::read(self.root.join(path))
            .map_err(|e| Error::Io(std::io::Error::new(e.kind(), format!("{path}: {e}"))))
    }

    fn read_range(&mut self, path: &str, offset: u64, len: usize) -> Result<Vec<u8>> {
        read_folder_range(&self.root, path, offset, len)
    }

    fn read_heads(
        &mut self,
        paths: &[String],
        len: usize,
        progress: &mut dyn FnMut(usize) -> bool,
    ) -> Result<Vec<Vec<u8>>> {
        use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
        use std::sync::Mutex;
        if paths.len() < 2 {
            let mut out = Vec::with_capacity(paths.len());
            for path in paths {
                out.push(read_folder_range(&self.root, path, 0, len)?);
            }
            return Ok(out);
        }
        let next = AtomicUsize::new(0);
        let done = AtomicUsize::new(0);
        let stop = AtomicBool::new(false);
        let results: Mutex<Vec<Option<Result<Vec<u8>>>>> =
            Mutex::new((0..paths.len()).map(|_| None).collect());
        let root = self.root.as_path();
        let workers = FOLDER_HEAD_READERS.min(paths.len());
        let lane = crate::workshop::Lane::current();
        let cancelled = std::thread::scope(|scope| {
            for _ in 0..workers {
                scope.spawn(|| loop {
                    lane.enter();
                    if stop.load(Ordering::Relaxed) {
                        break;
                    }
                    let i = next.fetch_add(1, Ordering::Relaxed);
                    let Some(path) = paths.get(i) else { break };
                    let head = read_folder_range(root, path, 0, len);
                    let failed = head.is_err();
                    if let Ok(mut r) = results.lock() {
                        r[i] = Some(head);
                    }
                    done.fetch_add(1, Ordering::Relaxed);
                    if failed {
                        // The first error is what the build reports; the rest is wasted work.
                        stop.store(true, Ordering::Relaxed);
                        break;
                    }
                });
            }
            // This thread only reports, so a stop is seen within a tick.
            loop {
                let n = done.load(Ordering::Relaxed);
                if n >= paths.len() || stop.load(Ordering::Relaxed) {
                    return false;
                }
                std::thread::sleep(std::time::Duration::from_millis(50));
                if !progress(done.load(Ordering::Relaxed)) {
                    stop.store(true, Ordering::Relaxed);
                    return true;
                }
            }
        });
        if cancelled {
            return Err(Error::Cancelled);
        }
        let results = results
            .into_inner()
            .map_err(|_| crate::Error::Format("a header reader panicked".into()))?;
        // In path order, so the error reported is the first failing file's, as one at a time.
        let mut out = Vec::with_capacity(paths.len());
        for (i, r) in results.into_iter().enumerate() {
            match r {
                Some(head) => out.push(head?),
                None => {
                    // Not read: a reader stopped at an earlier failure.
                    out.push(read_folder_range(root, &paths[i], 0, len)?);
                }
            }
        }
        Ok(out)
    }

    fn describe(&self) -> String {
        format!("folder {}", self.root.display())
    }
}

/// Open whatever `path` names as a source tree.
pub fn open(path: &Path) -> Result<Box<dyn SourceTree>> {
    if crate::remote_source::is_remote(path) {
        return crate::remote_source::open_path(path);
    }
    if path.is_dir() {
        return Ok(Box::new(FolderSource::open(path)?));
    }
    let ext = path
        .extension()
        .and_then(|e| e.to_str())
        .unwrap_or_default()
        .to_ascii_lowercase();
    match ext.as_str() {
        "exfat" => Ok(Box::new(crate::exfat::ExFatSource::open(path)?)),
        "ffpkg" | "ufs2" => Ok(Box::new(crate::ufs2_source::Ufs2Source::open(path)?)),
        "ffpfsc" => open_ffpfsc(path),
        "ffpfs" => crate::pfs_source::open(
            Box::new(std::fs::File::open(path)?),
            format!("ffpfs {}", path.display()),
        ),
        "pkg" => {
            let mut magic = [0u8; 4];
            let mut file = std::fs::File::open(path)?;
            let ps4 = std::io::Read::read_exact(&mut file, &mut magic).is_ok()
                && crate::ps4_pkg::is_ps4_magic(&magic);
            if ps4 {
                let len = file.metadata()?.len();
                return Ok(Box::new(crate::ps4_pkg::Ps4Package::open(
                    Box::new(file),
                    len,
                    crate::crypto::DEFAULT_PASSCODE,
                    format!("pkg {}", path.display()),
                )?));
            }
            Ok(Box::new(crate::pkg_source::open(
                path,
                crate::crypto::DEFAULT_PASSCODE,
            )?))
        }
        _ => format_err(format!(
            "{} is neither a folder nor a supported image (.exfat, .ffpkg, .ffpfs, .ffpfsc) or debug package (.pkg)",
            path.display()
        )),
    }
}

/// The image inside a `.ffpfsc`, read through its container.
fn open_ffpfsc(path: &Path) -> Result<Box<dyn SourceTree>> {
    let open = || -> Result<Box<dyn crate::ReadSeek>> { Ok(Box::new(std::fs::File::open(path)?)) };
    ffpfsc_tree(&open, &format!("ffpfsc {}", path.display()))
}

/// The image inside a `.ffpfsc` whose bytes `open` gives (each call a fresh reader). The inner
/// file's name says which filesystem it holds; an unnamed one is tried as exFAT, then UFS2.
pub(crate) fn ffpfsc_tree(
    open: &dyn Fn() -> Result<Box<dyn crate::ReadSeek>>,
    label: &str,
) -> Result<Box<dyn SourceTree>> {
    ffpfsc_tree_of(open, label).map(|(tree, _)| tree)
}

/// [`ffpfsc_tree`], with the filesystem the image inside turned out to be.
pub(crate) fn ffpfsc_tree_of(
    open: &dyn Fn() -> Result<Box<dyn crate::ReadSeek>>,
    label: &str,
) -> Result<(Box<dyn SourceTree>, crate::browse::Filesystem)> {
    use crate::browse::Filesystem;
    use crate::pfsc_reader::PfscReader;
    type Tree = (Box<dyn SourceTree>, Filesystem);
    let pfsc = |r: Box<dyn crate::ReadSeek>| {
        PfscReader::new(r).map_err(|e| crate::Error::Format(format!("{label}: {e}")))
    };
    let reader = pfsc(open()?)?;
    let inner = reader.inner_name().to_ascii_lowercase();
    let label = format!("{label} ({})", reader.inner_name());
    let exfat = |r: PfscReader<Box<dyn crate::ReadSeek>>| -> Result<Tree> {
        let len = r.len();
        crate::remote_source::exfat_tree(Box::new(r), len, label.clone())
            .map(|t| (t, Filesystem::Exfat))
    };
    let ufs2 = |r: PfscReader<Box<dyn crate::ReadSeek>>| -> Result<Tree> {
        let tree = crate::ufs2_source::Ufs2Source::from_reader(Box::new(r), label.clone())?;
        Ok((Box::new(tree), Filesystem::Ufs2))
    };
    // A nested PFS image (a `pfs_image.dat` inside a `.ffpfsc`) is a third kind of image.
    let mut reader = reader;
    if crate::pfs_source::is_pfs_image(&mut reader) {
        return crate::pfs_source::open(Box::new(reader), label).map(|t| (t, Filesystem::Pfs));
    }
    if inner.ends_with(".exfat") {
        return exfat(reader);
    }
    if inner.ends_with(".ffpkg") || inner.ends_with(".ufs2") {
        return ufs2(reader);
    }
    match exfat(reader) {
        Ok(tree) => Ok(tree),
        Err(first) => ufs2(pfsc(open()?)?).map_err(|_| {
            crate::Error::Format(format!(
                "{label}: the image inside is not exFAT, UFS2 or PFS ({first})"
            ))
        }),
    }
}

/// Junk no package wants, skipped by name at any depth.
pub(crate) fn is_junk(name: &str) -> bool {
    let lower = name.to_ascii_lowercase();
    lower == ".ds_store"
        || lower == "thumbs.db"
        || lower == "desktop.ini"
        || lower == "system volume information"
        || lower == ".fseventsd"
        || lower == ".spotlight-v100"
        || lower == ".trashes"
        || name.starts_with("._")
        // What an unfinished dump has got so far (payload/src/app_dump_journal.c).
        || name.starts_with(".ps5u-dump-journal")
}

/// How errors name the directory a walk is in, from its `prefix` (its path and a `/`, or
/// nothing at the root).
pub(crate) fn dir_label(prefix: &str) -> String {
    match prefix.strip_suffix('/') {
        Some(dir) => format!("directory {dir}"),
        None => "the root directory".into(),
    }
}

/// Walk `root` (a game folder) into its file list, sizes from the filesystem only.
pub fn scan(root: &Path) -> Result<Vec<SourceFile>> {
    Ok(scan_tree(root)?.0)
}

/// [`scan`], plus the directories left with nothing in them once junk is skipped.
pub fn scan_tree(root: &Path) -> Result<(Vec<SourceFile>, Vec<String>)> {
    let mut out = Vec::new();
    let mut empty = Vec::new();
    walk(root, root, &mut out, &mut empty)?;
    out.sort_by(|a, b| a.path.cmp(&b.path));
    empty.sort();
    Ok((out, empty))
}

/// Walks one directory; returns whether anything under it was kept.
fn walk(
    root: &Path,
    dir: &Path,
    out: &mut Vec<SourceFile>,
    empty: &mut Vec<String>,
) -> Result<bool> {
    let rel = |path: &Path| -> Result<String> {
        Ok(path
            .strip_prefix(root)
            .map_err(|_| Error::Format(format!("{} escaped the source root", path.display())))?
            .to_string_lossy()
            .replace('\\', "/"))
    };
    let mut kept = false;
    let entries = std::fs::read_dir(dir).map_err(|e| {
        Error::Io(std::io::Error::new(
            e.kind(),
            format!("{}: {e}", dir.display()),
        ))
    })?;
    for entry in entries {
        let entry = entry?;
        let path = entry.path();
        // A name is stored as it is: one that is not UTF-8 would be renamed by a lossy
        // read, and a backslash in one is a separator in the image's path (and in `rel`),
        // so both are refused here, naming the file, instead of failing with "not found"
        // part-way through the build.
        let Some(name) = entry.file_name().to_str().map(str::to_owned) else {
            return format_err(format!(
                "{}: the file name is not valid UTF-8",
                path.display()
            ));
        };
        if name.contains('\\') {
            return format_err(format!(
                "{}: a backslash in a file name cannot be stored in the image",
                path.display()
            ));
        }
        if is_junk(&name) {
            continue;
        }
        let with_path = |e: std::io::Error| {
            Error::Io(std::io::Error::new(
                e.kind(),
                format!("{}: {e}", path.display()),
            ))
        };
        // A symbolic link counts as what it points at, so a build can be staged as a folder of
        // links (to add or leave out a file) without copying or touching the game's own folder.
        // A dangling one is an error that names it.
        let meta = if entry.file_type().map_err(with_path)?.is_symlink() {
            std::fs::metadata(&path).map_err(with_path)?
        } else {
            entry.metadata().map_err(with_path)?
        };
        if meta.is_dir() {
            if !walk(root, &path, out, empty)? {
                empty.push(rel(&path)?);
            }
            kept = true;
        } else if meta.is_file() {
            out.push(SourceFile {
                path: rel(&path)?,
                size: meta.len(),
            });
            kept = true;
        }
    }
    Ok(kept)
}

/// One readiness finding: what was checked, whether it holds, and what was seen.
#[derive(Debug, Clone, serde::Serialize)]
pub struct Check {
    pub name: String,
    pub ok: bool,
    pub detail: String,
    /// Set on a finding about a file of the source that not everything made from it carries:
    /// which outputs the finding matters for ([`applies`]). Absent: it matters whatever is
    /// made.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub applies_to: Option<&'static str>,
}

/// The outputs a finding about the source's own `ampr_emu.index` matters for
/// ([`Check::applies_to`]). The source is checked before anyone has said what to make of it,
/// and most of what is made gets a fresh index; a warning about the old one is then about a
/// file that never ships.
pub mod applies {
    /// Only an output that keeps the game's asset packs (a package, image or folder with the
    /// packs as they are): it carries the source's index byte for byte. Unpacking the packs or
    /// making new ones writes a fresh index.
    pub const PACKS_KEPT: &str = "packs_kept";
    /// Only the source used as it is (uploaded or mounted): a game that is not in packs gets a
    /// fresh index in every package, image and folder made from it.
    pub const SOURCE_AS_IS: &str = "source_as_is";

    /// Whether a finding marked `applies_to` matters for an output whose game is still in the
    /// packs the source has it in (`packs_kept`; `false` too for a game in no packs).
    pub fn to_output(applies_to: Option<&str>, packs_kept: bool) -> bool {
        match applies_to {
            Some(PACKS_KEPT) => packs_kept,
            Some(SOURCE_AS_IS) => false,
            _ => true,
        }
    }
}

#[derive(Debug, Default)]
pub struct Readiness {
    pub checks: Vec<Check>,
}

impl Readiness {
    /// True when every check holds. Warnings are checks with `ok = false`.
    pub fn ok(&self) -> bool {
        self.checks.iter().all(|c| c.ok)
    }

    pub fn warnings(&self) -> impl Iterator<Item = &Check> {
        self.checks.iter().filter(|c| !c.ok)
    }

    fn push(&mut self, name: &str, ok: bool, detail: impl Into<String>) {
        self.checks.push(Check {
            name: name.to_string(),
            ok,
            detail: detail.into(),
            applies_to: None,
        });
    }
}

/// The module magics a launchable title may carry. As the payload's own note says
/// (`payload/include/elf_param.h`), a SELF magic means the module is *wrapped*, not that it
/// is encrypted — which console family the wrapper is for is what the magic distinguishes.
/// Measured: 17 of the 27 real game mounts carry the PS5 magic, 10 the PS4 one.
pub mod magic {
    pub const RAW_ELF: [u8; 4] = [0x7F, b'E', b'L', b'F'];
    pub const SELF_PS5: [u8; 4] = [0x54, 0x14, 0xF5, 0xEE];
    pub const SELF_PS4: [u8; 4] = [0x4F, 0x15, 0x3D, 0x1D];
    /// A genuine (Sony-signed) SELF.
    pub const SIGNED_SELF: [u8; 4] = [0x53, 0x43, 0x45, 0x00];
}

/// A `param.json`'s bytes, parsed (it may carry a BOM).
pub(crate) fn parse_param_json(bytes: &[u8]) -> Option<serde_json::Value> {
    let text = String::from_utf8_lossy(bytes);
    serde_json::from_str(text.trim_start_matches('\u{feff}')).ok()
}

/// The content id a `param.json` declares, if any.
pub fn content_id(param_json: &[u8]) -> Option<String> {
    let json = parse_param_json(param_json)?;
    let id = json.get("contentId")?.as_str()?;
    Some(id.to_string())
}

/// The DRM value a debug package must carry. A `"free"` (or `"upgradable"`) source makes
/// the console show a lock and refuse to start the title, so the value is rewritten in the
/// package — the user's own file is never touched.
pub const STANDARD_DRM: &str = "standard";

/// The byte span of the *inside* of the string value of the first `key` a `param.json`
/// carries, so a rewrite can replace one value and leave the file's formatting alone.
fn string_value_span(text: &str, key: &str) -> Option<(usize, usize)> {
    let at = text.find(key)?;
    let rest = &text[at + key.len()..];
    let colon = rest.find(':')?;
    let after = &rest[colon + 1..];
    let open = after.find('\"')?;
    let start = at + key.len() + colon + 1 + open + 1;
    let close = text[start..].find('\"')?;
    Some((start, start + close))
}

/// `param.json` with the first `key`'s string value replaced by `value`.
fn set_string_value(param_json: &[u8], key: &str, value: &str) -> Option<Vec<u8>> {
    let text = String::from_utf8_lossy(param_json);
    let (start, end) = string_value_span(&text, key)?;
    // The span is an offset into `text`, so `text` is what gets cut: the two are the same
    // bytes for every real param.json, but a file with bytes that are not UTF-8 decodes
    // longer than it is, and its offsets cut the file itself in the wrong place or past its
    // end (a panic the fuzzer found). Such a file comes out as the text it was read as.
    let bytes = text.as_bytes();
    let mut out = Vec::with_capacity(bytes.len() + value.len());
    out.extend_from_slice(&bytes[..start]);
    out.extend_from_slice(value.as_bytes());
    out.extend_from_slice(&bytes[end..]);
    Some(out)
}

/// `param.json` with a `"name": "value"` field added after its opening brace, carrying the
/// file's own newline and indentation so an already-formatted file stays readable.
fn insert_field(param_json: &[u8], name: &str, value: &str) -> Option<Vec<u8>> {
    insert_raw_field(param_json, name, &format!("\"{value}\""))
}

/// [`insert_field`] for a value already written as JSON (a number, say).
pub(crate) fn insert_raw_field(param_json: &[u8], name: &str, raw: &str) -> Option<Vec<u8>> {
    let text = String::from_utf8_lossy(param_json);
    let open = text.find('{')?;
    let at = open + 1;
    // The file's own line ending: Sony's tools write CRLF, most others LF.
    let nl = if text[at..].starts_with("\r\n") {
        "\r\n"
    } else if text[at..].starts_with('\n') {
        "\n"
    } else {
        ""
    };
    // The indentation the file already uses for its first key, so the inserted field lines up.
    let pad: String = text[at..]
        .chars()
        .skip_while(|c| *c != '\n')
        .skip(1)
        .take_while(|c| c.is_whitespace())
        .collect();
    let sep = if nl.is_empty() { ":" } else { ": " };
    let mut out = Vec::with_capacity(param_json.len() + name.len() + raw.len() + 8);
    out.extend_from_slice(text[..at].as_bytes());
    out.extend_from_slice(format!("{nl}{pad}\"{name}\"{sep}{raw},").as_bytes());
    out.extend_from_slice(text[at..].as_bytes());
    Some(out)
}

/// `param.json` with `requiredSystemSoftwareVersion` replaced by `version` (a BCD hex word
/// such as `0x0510000000000000` for 5.10), or `None` when the source does not declare one.
///
/// The console refuses a package whose declared minimum is above its own firmware —
/// measured on the Phat at 5.10 with a title declaring 12.60: `state=9 error=0x80a3000d`.
/// The value goes into the install metadata, so a title whose minimum is above the console
/// can be made installable; whether it then *runs* is a separate question that the
/// executable's own SDK version decides.
/// A firmware version as `param.json`'s `requiredSystemSoftwareVersion` word: `5.10` becomes
/// `0x0510000000000000` (major and minor in BCD, the top two bytes). A word already in that
/// form is returned as it is. `None` for anything else.
pub fn firmware_word(version: &str) -> Option<String> {
    let v = version.trim();
    if let Some(hex) = v.strip_prefix("0x").or_else(|| v.strip_prefix("0X")) {
        return (hex.len() == 16 && hex.bytes().all(|b| b.is_ascii_hexdigit()))
            .then(|| format!("0x{}", hex.to_ascii_uppercase()));
    }
    let (major, minor) = v.split_once('.')?;
    let digits = |s: &str| !s.is_empty() && s.len() <= 2 && s.bytes().all(|b| b.is_ascii_digit());
    if !digits(major) || !digits(minor) {
        return None;
    }
    // "9.6" is 9.60: firmware minors are always two digits.
    let minor = if minor.len() == 1 {
        format!("{minor}0")
    } else {
        minor.to_string()
    };
    let bcd = |s: &str| u64::from_str_radix(s, 16).ok();
    let word = (bcd(major)? << 56) | (bcd(&minor)? << 48);
    Some(format!("0x{word:016X}"))
}

pub fn firmware_rewrite(param_json: &[u8], version: &str) -> Option<Vec<u8>> {
    set_string_value(param_json, "\"requiredSystemSoftwareVersion\"", version)
}

/// `param.json` with `applicationDrmType` set to `standard`, or `None` when it already is
/// (or does not say). Only the value's bytes change, so the file's formatting survives.
pub fn drm_rewrite(param_json: &[u8]) -> Option<Vec<u8>> {
    let text = String::from_utf8_lossy(param_json);
    let (start, end) = string_value_span(&text, "\"applicationDrmType\"")?;
    if text[start..end].eq_ignore_ascii_case(STANDARD_DRM) {
        return None;
    }
    set_string_value(param_json, "\"applicationDrmType\"", STANDARD_DRM)
}

/// `param.json` made safe to launch from a debug package, as PSVIETHOA's builder does in a
/// package that runs where ours showed a black screen (same Minecraft folder, FW 5.10):
///
/// - `versionFileUri` cleared: the game otherwise checks Sony's update server at start;
/// - `originContentVersion` / `targetContentVersion` removed: they mark a patch applied over a
///   base, which a standalone package is not;
/// - each `addcont.serviceIdForSharing` id blanked to spaces of the same length.
///
/// Only those bytes change. `None` when there is nothing to do.
pub fn launch_rewrite(param_json: &[u8]) -> Option<Vec<u8>> {
    let mut out = param_json.to_vec();
    let mut changed = false;
    let text = String::from_utf8_lossy(&out).into_owned();
    if let Some((start, end)) = string_value_span(&text, "\"versionFileUri\"") {
        if start < end {
            out = set_string_value(&out, "\"versionFileUri\"", "")?;
            changed = true;
        }
    }
    for key in ["\"originContentVersion\"", "\"targetContentVersion\""] {
        if let Some(next) = remove_string_field(&out, key) {
            out = next;
            changed = true;
        }
    }
    if let Some(next) = blank_string_array(&out, "\"serviceIdForSharing\"") {
        out = next;
        changed = true;
    }
    changed.then_some(out)
}

/// `param.json` without the first `key` and its string value, plus the comma that separated
/// it from its neighbour; `None` when the key is absent.
fn remove_string_field(param_json: &[u8], key: &str) -> Option<Vec<u8>> {
    let text = String::from_utf8_lossy(param_json);
    let key_at = text.find(key)?;
    let (_, value_end) = string_value_span(&text, key)?;
    let mut end = value_end + 1; // past the closing quote
                                 // Take the following comma, or if this was the last field, the preceding one.
    let after = &text[end..];
    let start;
    if let Some(comma) = after.find(',').filter(|&c| after[..c].trim().is_empty()) {
        end += comma + 1;
        // Also the line break and indentation up to the next key, so no blank line is left.
        let rest = &text[end..];
        let ws = rest.len() - rest.trim_start().len();
        end += ws;
        let before = &text[..key_at];
        let lead = before.len() - before.trim_end_matches([' ', '\t']).len();
        start = key_at - lead;
        // Keep the indentation of the removed line for the next key.
        let indent = &text[start..key_at];
        // Cut from `text`, which the offsets index (see `set_string_value`).
        let mut out = text.as_bytes()[..start].to_vec();
        out.extend_from_slice(indent.as_bytes());
        out.extend_from_slice(&text.as_bytes()[end..]);
        return Some(out);
    }
    let before = &text[..key_at];
    let comma = before.rfind(',')?;
    if !before[comma + 1..].trim().is_empty() {
        return None;
    }
    start = comma;
    let mut out = text.as_bytes()[..start].to_vec();
    out.extend_from_slice(&text.as_bytes()[end..]);
    Some(out)
}

/// `param.json` with every string inside the first `key`'s array replaced by spaces of the same
/// length; `None` when the key is absent or already blank.
fn blank_string_array(param_json: &[u8], key: &str) -> Option<Vec<u8>> {
    let text = String::from_utf8_lossy(param_json);
    let at = text.find(key)? + key.len();
    let open = at + text[at..].find('[')?;
    let close = open + text[open..].find(']')?;
    // The bytes the offsets index (see `set_string_value`).
    let mut out = text.as_bytes().to_vec();
    let mut changed = false;
    let mut in_str = false;
    for byte in &mut out[open + 1..close] {
        match *byte {
            b'"' => in_str = !in_str,
            b' ' => {}
            _ if in_str => {
                *byte = b' ';
                changed = true;
            }
            _ => {}
        }
    }
    changed.then_some(out)
}

/// The title id `content_id` belongs to: the part between its first `-` and its first `_`
/// (`UP4433-PPSA17221_00-…` → `PPSA17221`).
pub fn title_id_from_content_id(content_id: &str) -> Option<&str> {
    let rest = content_id.split_once('-')?.1;
    let id = rest.split_once('_')?.0;
    (!id.is_empty()).then_some(id)
}

/// `param.json` as the package must carry it: `contentId` set to the id the package is being
/// built under, and `titleId` set to match it.
///
/// Both fields have to agree with the transfer's own id. A package whose copy disagrees is
/// refused before a byte of it is committed — `content_id disagree pkg:… param.sfo:…`,
/// `CheckContentIdAgreement() ret = 80a3000f` — and a copy with no `titleId` at all fails
/// earlier still (`Invalid TitleId : [] strLength = 0`). A source named differently from the
/// package it is built into is the ordinary case, so the copy is rewritten rather than read.
/// The user's own file is untouched: the rewritten bytes are what the package carries.
pub fn content_id_rewrite(param_json: &[u8], content_id: &str) -> Option<Vec<u8>> {
    let json = parse_param_json(param_json)?;
    let title_id = title_id_from_content_id(content_id)?;
    let mut out = param_json.to_vec();
    for (name, value) in [("contentId", content_id), ("titleId", title_id)] {
        let key = format!("\"{name}\"");
        out = match json.get(name).and_then(|v| v.as_str()) {
            Some(current) if current == value => continue,
            Some(_) => set_string_value(&out, &key, value)?,
            None => insert_field(&out, name, value)?,
        };
    }
    Some(out)
}

/// The content version (`MM.mmm.ppp`) a `param.json` declares, packed as the 2-3-3 BCD
/// word the finalized-image header echoes at `0x9C`.
pub fn content_version_word(param_json: &[u8]) -> Option<u32> {
    let json = parse_param_json(param_json)?;
    let version = json.get("contentVersion")?.as_str()?;
    let digits: Vec<u8> = version
        .chars()
        .filter(|c| c.is_ascii_digit())
        .map(|c| c as u8 - b'0')
        .collect();
    if digits.len() != 8 || digits.iter().any(|d| *d > 9) {
        return None;
    }
    let byte = |a: u8, b: u8| (a << 4) | b;
    Some(u32::from_be_bytes([
        byte(digits[0], digits[1]),
        byte(digits[2], digits[3]),
        byte(digits[4], digits[5]),
        byte(digits[6], digits[7]),
    ]))
}

fn module_magic(tree: &mut dyn SourceTree, rel: &str) -> Option<[u8; 4]> {
    let head = tree.read_range(rel, 0, 4).ok()?;
    head.try_into().ok()
}

/// Bytes read per window while looking for an import name. Bounded so a 100 MB `eboot.bin`
/// costs a megabyte of buffer, not its whole size.
const AMPR_SCAN_WINDOW: usize = 1024 * 1024;
/// How far into a module the head scan looks, and the most read of the segment holding the
/// module's import names.
const AMPR_SCAN_LIMIT: u64 = 16 * 1024 * 1024;
const AMPR_SEGMENT_LIMIT: u64 = 64 * 1024 * 1024;
/// The import whose presence means the title needs `ampr_emu` on the console.
const AMPR_LIB: &[u8] = b"libSceAmpr";

/// Is `tree` an LZ4-packed game: a root `ampr_assets.index` that starts with `AMPRPAK4`? Its
/// `ampr_emu.index` also lists the files inside the packs, and `ampr_emu` checks each one it opens
/// against the pack's list (id = record order, path, size), so that index is carried as it is. A
/// list that can't be read is an error, never "not packed": that answer would drop those records.
pub fn lz4_packed(tree: &mut dyn SourceTree) -> Result<bool> {
    let listed = tree
        .files()
        .iter()
        .any(|f| f.path == "ampr_assets.index" && f.size >= 8);
    Ok(listed && tree.read_range("ampr_assets.index", 0, 8)? == b"AMPRPAK4")
}

/// Which packs `tree` holds its game files in, if any: `"lz4"` (a root `ampr_assets.index` that
/// starts with `AMPRPAK4`) or `"zstd"` (a root `ampr_zstd.index` that starts with `AMPRZPK1`).
/// Such a game's files are only there for a console that runs the packs' emulator from a
/// ShadowMount+ mount; a plain mount shows the packs and the game does not start.
pub fn packed_kind(tree: &mut dyn SourceTree) -> Result<Option<&'static str>> {
    for (name, magic, kind) in [
        ("ampr_assets.index", b"AMPRPAK4", "lz4"),
        ("ampr_zstd.index", b"AMPRZPK1", "zstd"),
    ] {
        // Any spelling of the name, as the zstd runtime check reads it (ng::is_zstd_packed).
        let listed = tree
            .files()
            .iter()
            .find(|f| f.path.eq_ignore_ascii_case(name) && f.size >= 8)
            .map(|f| f.path.clone());
        if let Some(path) = listed {
            if tree.read_range(&path, 0, 8)? == magic {
                return Ok(Some(kind));
            }
        }
    }
    Ok(None)
}

/// Does `rel` import `libSceAmpr`?
///
/// A title built against AMPR installs normally and then fails to start unless `ampr_emu` is
/// loaded, which presents as a black screen with nothing in the package to explain it. The
/// name is looked for as a literal in the module's own bytes: fake-SELF and raw-ELF modules —
/// the two kinds that can launch here — keep their import names in clear text.
///
/// Small modules keep their import names near the front; a large one keeps them in the load
/// segment that holds its dynamic section, which in Spider-Man 2's 179 MB `eboot.bin` starts
/// 153 MB in. So the front is scanned, then that segment, found through the module's headers
/// (or, when they cannot be read, the module's last [`AMPR_SEGMENT_LIMIT`] bytes).
pub fn imports_ampr(tree: &mut dyn SourceTree, rel: &str) -> bool {
    if scan_for(tree, rel, 0, AMPR_SCAN_LIMIT, AMPR_LIB) {
        return true;
    }
    let (start, len) = match dynamic_segment(tree, rel) {
        Some(range) => range,
        None => {
            let Some(size) = tree.files().iter().find(|f| f.path == rel).map(|f| f.size) else {
                return false;
            };
            if size <= AMPR_SCAN_LIMIT {
                return false;
            }
            let from = size.saturating_sub(AMPR_SEGMENT_LIMIT).max(AMPR_SCAN_LIMIT);
            (from, size - from)
        }
    };
    scan_for(tree, rel, start, len.min(AMPR_SEGMENT_LIMIT), AMPR_LIB)
}

/// Where a module's dynamic section's load segment lies in the file, as `(offset, length)`: in
/// a fake SELF, through the SELF segment table that places each ELF segment in the file; in a
/// raw ELF, where the program header says.
pub(crate) fn dynamic_segment(tree: &mut dyn SourceTree, rel: &str) -> Option<(u64, u64)> {
    const PT_LOAD: u32 = 1;
    const PT_DYNAMIC: u32 = 2;
    let head = tree.read_range(rel, 0, 0x1_0000).ok()?;
    // Every offset below comes from the file, so none is added to without a check: a module
    // whose program header offset is near the top of the range is not a module, and must read
    // as one we cannot place, not overflow (a panic in a debug build, found by the fuzzer).
    let bytes = |at: usize, n: usize| head.get(at..at.checked_add(n)?);
    let u16_at = |at: usize| Some(u16::from_le_bytes(bytes(at, 2)?.try_into().ok()?));
    let u32_at = |at: usize| Some(u32::from_le_bytes(bytes(at, 4)?.try_into().ok()?));
    let u64_at = |at: usize| Some(u64::from_le_bytes(bytes(at, 8)?.try_into().ok()?));
    let magic = head.get(..4)?;
    let (elf, self_segments) = if magic == magic::SELF_PS5 || magic == magic::SELF_PS4 {
        let n = usize::from(u16_at(0x18)?);
        (0x20 + n * 0x20, n)
    } else if magic == magic::RAW_ELF {
        (0, 0)
    } else {
        return None;
    };
    if head.get(elf..elf + 4)? != magic::RAW_ELF {
        return None;
    }
    let phoff = usize::try_from(u64_at(elf + 0x20)?).ok()?;
    let phentsize = usize::from(u16_at(elf + 0x36)?);
    let phnum = usize::from(u16_at(elf + 0x38)?);
    let ph = |i: usize| {
        elf.checked_add(phoff)?
            .checked_add(i.checked_mul(phentsize)?)
    };
    // (type, file offset, file size) per program header. Once its type is read, the header
    // lies inside `head`, so the two fields after it are plain additions.
    let headers: Vec<(u32, u64, u64)> = (0..phnum)
        .map(|i| {
            let at = ph(i)?;
            Some((u32_at(at)?, u64_at(at + 8)?, u64_at(at + 0x20)?))
        })
        .collect::<Option<_>>()?;
    let (_, dyn_off, _) = *headers.iter().find(|h| h.0 == PT_DYNAMIC)?;
    let load = headers.iter().position(|&(t, off, size)| {
        t == PT_LOAD && off <= dyn_off && off.checked_add(size).is_some_and(|end| dyn_off < end)
    })?;
    if self_segments == 0 {
        return Some((headers[load].1, headers[load].2));
    }
    // A SELF segment entry `{props, offset, file size, memory size}` holds ELF segment
    // `props >> 20 & 0xFFF`; its data (not its block table) has the ELF segment's size.
    (0..self_segments).find_map(|k| {
        let at = 0x20 + k * 0x20;
        let props = u64_at(at)?;
        let size = u64_at(at + 0x10)?;
        ((props >> 20) as usize & 0xFFF == load && size == headers[load].2)
            .then(|| Some((u64_at(at + 8)?, size)))?
    })
}

/// Does `rel[start..start + len]` contain `needle`? Read in windows that overlap by the name's
/// length, so a match lying across a boundary is still found; without that, detection would
/// depend on where in the file the string happened to land.
fn scan_for(tree: &mut dyn SourceTree, rel: &str, start: u64, len: u64, needle: &[u8]) -> bool {
    // `start` may be a module's own claim of where its segment lies.
    let end = start.saturating_add(len);
    let mut offset = start;
    let mut carry: Vec<u8> = Vec::new();
    while offset < end {
        let want = AMPR_SCAN_WINDOW.min((end - offset) as usize);
        let Ok(chunk) = tree.read_range(rel, offset, want) else {
            return false;
        };
        if chunk.is_empty() {
            return false;
        }
        let read = chunk.len() as u64;
        // Prepend the tail of the previous window so a straddling name is contiguous here.
        let mut window = carry;
        window.extend_from_slice(&chunk);
        if window.windows(needle.len()).any(|w| w == needle) {
            return true;
        }
        let keep = window.len().saturating_sub(needle.len() - 1);
        carry = window.split_off(keep);
        offset += read;
        if read < want as u64 {
            return false; // short read: end of file
        }
    }
    false
}

/// Does the folder's own `ampr_emu.index` describe the folder? `ampr_emu` trusts its sizes, so
/// a stale one is worth saying, even though a package always carries a freshly generated one.
/// A finding that does not hold says which outputs it matters for ([`applies`]): the index of
/// a game in packs ships only in an output that keeps the packs, and anyone else's ships in
/// nothing made from the game.
fn ampr_index_check(tree: &mut dyn SourceTree) -> (bool, String, Option<&'static str>) {
    let packs = packed_kind(tree).ok().flatten();
    let (ok, detail) = ampr_index_verdict(tree, packs);
    let applies_to = (!ok).then_some(match packs {
        Some(_) => applies::PACKS_KEPT,
        None => applies::SOURCE_AS_IS,
    });
    (ok, detail, applies_to)
}

fn ampr_index_verdict(tree: &mut dyn SourceTree, packs: Option<&'static str>) -> (bool, String) {
    let name = crate::ampr_index::NAME;
    let Some(at) = tree
        .files()
        .iter()
        .find(|f| f.path.eq_ignore_ascii_case(name))
        .map(|f| f.path.clone())
    else {
        if packs.is_some() {
            return (
                false,
                format!(
                    "the game is in {} asset packs and has no {name}: the AMPR runtime finds a \
                     packed file only through its record there, so none would be served from \
                     anything that keeps the packs",
                    packs.unwrap_or_default()
                ),
            );
        }
        return (
            true,
            format!(
                "eboot.bin imports libSceAmpr; the package or image will carry an {name} \
                 generated from its files (the folder has none)"
            ),
        );
    };
    // A packed game's index goes as it is into whatever keeps the packs; anyone else's is made
    // again in everything made from the game.
    let regenerated = match packs {
        Some("zstd") => {
            "it goes as it is into a package, image or folder that keeps the packs; unpacking \
             the asset packs or making new zstd packs writes a fresh one, and so does Rebuild \
             AMPR index"
        }
        Some(_) => {
            "it goes as it is into a package, image or folder that keeps the packs; unpacking \
             the asset packs writes a fresh one"
        }
        None => "a package, image or folder made from it carries one generated from its files",
    };
    let Ok(bytes) = read_small(tree, &at, MAX_INDEX_BYTES) else {
        return (
            false,
            format!("the folder's {name} could not be read: {regenerated}"),
        );
    };
    // The runtime's own checks first: one bad record and it refuses the whole file, and the
    // finding says which (adapted from PS5 Dump Forge, its #62: a damaged index names why).
    if let Err(why) = crate::ampr_index::check(&bytes) {
        return (false, format!("{why}; {regenerated}"));
    }
    let Some(listed) = crate::ampr_index::parse(&bytes) else {
        return (
            false,
            format!("the folder's {name} is not a readable AMPRIDX3 index: {regenerated}"),
        );
    };
    let joined = match packs {
        Some("zstd") => crate::ampr_index::zstd_packed(tree).and_then(|packed| {
            crate::ampr_index::check_zstd(&bytes, packed.iter().map(|(p, s)| (p.as_str(), *s)))?;
            Ok(Some(crate::ampr_index::zstd_listing_of(
                tree.files(),
                packed,
            )))
        }),
        Some(_) => read_small(tree, "ampr_assets.index", MAX_INDEX_BYTES)
            .map_err(|e| e.to_string())
            .and_then(|m| crate::ampr_pack::format::Manifest::parse(&m).map_err(|e| e.to_string()))
            .and_then(|m| crate::ampr_index::check_lz4(&bytes, &m.files))
            .map(|()| None),
        None => Ok(Some(crate::ampr_index::listing(tree.files()))),
    };
    let expected = match joined {
        Err(why) => return (false, format!("{why}; {regenerated}")),
        // The LZ4 manifest matched record by record: nothing more to compare.
        Ok(None) => {
            return (
                true,
                format!(
                    "the game's {name} matches its LZ4 packs record by record ({} files)",
                    listed.len()
                ),
            )
        }
        Ok(Some(expected)) => expected,
    };
    let on_disk: std::collections::HashMap<String, u64> = expected
        .into_iter()
        .filter(|(p, _)| !p.eq_ignore_ascii_case(name) && read_through_ampr(p))
        .map(|(p, s)| (p.to_ascii_lowercase(), s))
        .collect();
    let mut first: Option<String> = None;
    let (mut gone, mut resized) = (0usize, 0usize);
    let mut seen = std::collections::HashSet::new();
    for e in listed.iter().filter(|e| read_through_ampr(&e.path)) {
        let key = e.path.to_ascii_lowercase();
        match on_disk.get(&key) {
            None => {
                gone += 1;
                first.get_or_insert_with(|| format!("{} is listed but missing", e.path));
            }
            Some(&size) if size != e.size => {
                resized += 1;
                first.get_or_insert_with(|| {
                    format!("{} is listed at {} bytes, {size} on disk", e.path, e.size)
                });
            }
            Some(_) => {}
        }
        seen.insert(key);
    }
    let unlisted: Vec<&String> = on_disk.keys().filter(|k| !seen.contains(*k)).collect();
    if let Some(p) = unlisted.first() {
        first.get_or_insert_with(|| format!("{p} is not listed"));
    }
    match first {
        None => (
            true,
            format!(
                "eboot.bin imports libSceAmpr and the folder's {name} matches its {} files",
                listed.len()
            ),
        ),
        Some(example) => (
            false,
            format!(
                "the folder's {name} is stale ({gone} listed missing, {} unlisted, {resized} \
                 sizes differ; {example}): {regenerated}",
                unlisted.len()
            ),
        ),
    }
}

/// Whether the AMPR runtime reads `path` through its `ampr_emu.index` record. The system loads
/// the executables (eboot.bin, the .sprx/.prx modules) and reads `sce_sys/` itself, and a run's
/// own logs are no game files: a dump's index lists these as they were in the dump, before the
/// executables were signed, param.json rewritten and the icons moved into the container, so
/// their records differ in every converted game and say nothing about whether it plays (a
/// zstd .ffpkg warned "7 listed missing, 10 sizes differ" and played). The logs are any `.log`
/// at the game's root, where the emulators write theirs as the game runs (ampr_emu.log, and a
/// folder that played listed `playlgo.log` at 641 bytes with 770 on disk); a `.log` deeper in the
/// game is the game's own and still counts.
fn read_through_ampr(path: &str) -> bool {
    let p = path.to_ascii_lowercase();
    let suffix = |s: &str| p.ends_with(s);
    let root_log = !p.contains('/') && suffix(".log");
    !(p == "eboot.bin"
        || root_log
        || p.starts_with("sce_sys/")
        || p.starts_with("sce_module/")
        || suffix(".sprx")
        || suffix(".prx")
        || suffix(".self")
        || suffix(".elf")
        || p == "ampr_commands.bin")
}

/// Report readiness for a source tree. Never blocks: the caller decides which findings
/// matter for the build it is about to run.
pub fn readiness(tree: &mut dyn SourceTree) -> Readiness {
    let mut r = Readiness::default();
    let files = tree.files().to_vec();
    let has = |path: &str| files.iter().any(|f| f.path == path);

    let bytes: u64 = files.iter().map(|f| f.size).sum();
    r.push(
        "source",
        true,
        format!(
            "{}: {} files, {:.1} GiB",
            tree.describe(),
            files.len(),
            bytes as f64 / (1u64 << 30) as f64
        ),
    );

    // What a dump made by the helper says about itself (#1380, #1385).
    if has("dump-incomplete.txt") {
        r.push(
            "dump finished",
            false,
            "this dump was cut off before its end (dump-incomplete.txt), so files are missing or \
             cut short: dump the game again",
        );
    }
    if has("dump-missing.txt") {
        let list = read_small(tree, "dump-missing.txt", MAX_PARAM_BYTES).unwrap_or_default();
        let n = list
            .split(|b| *b == b'\n')
            .filter(|l| !l.is_empty())
            .count();
        r.push(
            "files the dump left out",
            true,
            format!(
                "{n} files were not on the PS5 the game was dumped from: parts for the other PS5 \
                 model or another language, or a download that hadn't finished. dump-missing.txt \
                 names them"
            ),
        );
    }

    r.push(
        "eboot.bin present",
        has("eboot.bin"),
        "the title module is the package root's eboot.bin",
    );
    r.push(
        "param.json present",
        has("sce_sys/param.json"),
        "a PS5 title uses param.json, not param.sfo",
    );
    r.push(
        "no param.sfo",
        !has("sce_sys/param.sfo"),
        "a param.sfo makes the launch path treat the title as PS4",
    );
    let param = read_small(tree, "sce_sys/param.json", MAX_PARAM_BYTES).unwrap_or_default();
    match content_id(&param) {
        Some(id) => r.push(
            "content id",
            id.len() == 36 && id.is_ascii(),
            format!("{id} ({} chars)", id.len()),
        ),
        None => r.push("content id", false, "no contentId in sce_sys/param.json"),
    }
    if drm_rewrite(&param).is_some() {
        r.push(
            "drm",
            true,
            "applicationDrmType is rewritten to \"standard\" in the package; a free or \
             upgradable value makes the console lock the title",
        );
    }
    r.push(
        "icon0.png and icon0.dds present",
        has("sce_sys/icon0.png") && has("sce_sys/icon0.dds"),
        "both are carried as container entries",
    );
    r.push(
        "sce_sys/about/right.sprx present",
        has("sce_sys/about/right.sprx"),
        "the rights module a debug package ships",
    );
    // AMPR titles install fine and then will not start without ampr_emu loaded, which looks
    // like a broken package rather than a missing dependency. Say so before the build.
    // Spider-Man 2 built without `ampr_emu.index` exited at startup ("returned from main",
    // CE-108255-1); the same build with the index at the folder root played (FW 5.10).
    // A game in packs is read through its index whatever its eboot imports.
    if imports_ampr(tree, "eboot.bin") || packed_kind(tree).ok().flatten().is_some() {
        let (ok, detail, applies_to) = ampr_index_check(tree);
        r.checks.push(Check {
            name: "ampr_emu.index for a libSceAmpr title".to_string(),
            ok,
            detail,
            applies_to,
        });
    }

    // A module named in another letter case than the path eboot.bin loads: fine in an exFAT
    // or PFS image, fatal (a crash a second in) in a folder on /data or a .ffpkg.
    let renames = crate::module_case::tree_fixes(tree);
    if !renames.is_empty() {
        r.push(
            "module names match eboot.bin",
            true,
            format!(
                "eboot.bin loads these in another letter case; a game folder or .ffpkg built \
                 here takes the eboot's spelling, the source is left as it is: {}",
                crate::module_case::describe(&renames)
            ),
        );
    }

    if let Some(m) = module_magic(tree, "eboot.bin") {
        let (kind, launchable) = match m {
            magic::RAW_ELF => ("raw ELF", true),
            magic::SELF_PS5 => ("PS5 SELF wrapper", true),
            magic::SELF_PS4 => ("PS4 SELF wrapper", true),
            magic::SIGNED_SELF => ("genuine SELF", false),
            _ => ("unknown", false),
        };
        r.push(
            "eboot.bin module magic",
            launchable,
            format!("{kind} ({m:02x?})"),
        );
    }
    r
}

#[cfg(test)]
mod tests {
    use super::SourceTree;

    #[test]
    fn packed_kind_reads_the_pack_index_magic() {
        let base = crate::test_tmp::temp_path(format!("fpkg-packed-kind-{}", std::process::id()));
        std::fs::remove_dir_all(&base).ok();
        let kind = |name: &str, files: &[(&str, &[u8])]| {
            let dir = base.join(name);
            std::fs::create_dir_all(&dir).unwrap();
            std::fs::write(dir.join("eboot.bin"), b"x").unwrap();
            for (f, body) in files {
                std::fs::write(dir.join(f), body).unwrap();
            }
            let mut tree = super::FolderSource::open(&dir).unwrap();
            super::packed_kind(&mut tree).unwrap()
        };
        assert_eq!(kind("plain", &[]), None);
        assert_eq!(
            kind("lz4", &[("ampr_assets.index", b"AMPRPAK4\x01\x00")]),
            Some("lz4")
        );
        assert_eq!(
            kind("zstd", &[("ampr_zstd.index", b"AMPRZPK1\x01\x00")]),
            Some("zstd")
        );
        // The name alone is not a pack: a short file, or other bytes.
        assert_eq!(kind("short", &[("ampr_assets.index", b"AMPR")]), None);
        assert_eq!(kind("other", &[("ampr_zstd.index", b"notapack!")]), None);
        std::fs::remove_dir_all(&base).ok();
    }

    /// #1385: the Workshop's check says that a dump was cut off, and what a whole one left out.
    #[test]
    fn a_dump_says_what_is_missing_from_it() {
        let dir = crate::test_tmp::temp_path(format!("fpkg-dump-marks-{}", std::process::id()));
        std::fs::remove_dir_all(&dir).ok();
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("eboot.bin"), b"x").unwrap();
        let finding = |name: &str| {
            let mut tree = super::FolderSource::open(&dir).unwrap();
            super::readiness(&mut tree)
                .checks
                .into_iter()
                .find(|c| c.name == name)
                .map(|c| (c.ok, c.detail))
        };
        assert_eq!(finding("dump finished"), None);
        assert_eq!(finding("files the dump left out"), None);
        std::fs::write(dir.join("dump-missing.txt"), "a/b.rpf\na/c.rpf\n").unwrap();
        let (ok, text) = finding("files the dump left out").unwrap();
        assert!(ok && text.starts_with("2 files "), "{text}");
        std::fs::write(dir.join("dump-incomplete.txt"), "cut off").unwrap();
        let (ok, text) = finding("dump finished").unwrap();
        assert!(!ok && text.contains("dump the game again"), "{text}");
        std::fs::remove_dir_all(&dir).ok();
    }

    /// A folder's `ampr_emu.index` that doesn't read: the finding says why, not only that.
    #[test]
    fn a_damaged_index_finding_names_the_reason() {
        let dir = crate::test_tmp::temp_path(format!("fpkg-index-why-{}", std::process::id()));
        std::fs::remove_dir_all(&dir).ok();
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("eboot.bin"), b"x").unwrap();
        let good = crate::ampr_index::build(&[("eboot.bin".to_string(), 1)], 0).expect("an index");
        let verdict = |index: &[u8]| {
            std::fs::write(dir.join(crate::ampr_index::NAME), index).unwrap();
            let mut tree = super::FolderSource::open(&dir).unwrap();
            super::ampr_index_verdict(&mut tree, None)
        };
        // Another header: named as such.
        let mut magic = good.clone();
        magic[0] = b'X';
        let (ok, detail) = verdict(&magic);
        assert!(!ok && detail.contains("no AMPRIDX3 header"), "{detail}");
        // A record whose path runs past the path blob: named as such.
        let mut path = good.clone();
        path[0x30 + 4..0x30 + 8].copy_from_slice(&0xFFFFu32.to_le_bytes());
        let (ok, detail) = verdict(&path);
        assert!(!ok && detail.contains("out of bounds"), "{detail}");
        std::fs::remove_dir_all(&dir).ok();
    }

    /// A folder's headers come back in the order asked, the same as one file at a time, and
    /// the progress callback sees the count climb to the total.
    #[test]
    fn folder_heads_match_one_at_a_time_and_keep_order() {
        let dir = crate::test_tmp::temp_path(format!("fpkg-heads-{}", std::process::id()));
        std::fs::remove_dir_all(&dir).ok();
        std::fs::create_dir_all(dir.join("sub")).unwrap();
        let mut paths = Vec::new();
        for i in 0..300u32 {
            let name = format!("sub/f{i:03}.bin");
            let body: Vec<u8> = (0..(i % 50) as u8).map(|b| b ^ (i as u8)).collect();
            std::fs::write(dir.join(&name), &body).unwrap();
            paths.push(name);
        }
        let mut tree = super::FolderSource::open(&dir).unwrap();
        let mut seen = 0usize;
        let heads = tree
            .read_heads(&paths, 0x20, &mut |n| {
                seen = seen.max(n);
                true
            })
            .unwrap();
        let one_by_one: Vec<Vec<u8>> = paths
            .iter()
            .map(|p| tree.read_range(p, 0, 0x20).unwrap())
            .collect();
        std::fs::remove_dir_all(&dir).ok();
        assert_eq!(heads, one_by_one);
        assert!(seen <= paths.len());
    }

    /// A file that cannot be opened fails the read with its own name, as before.
    #[test]
    fn folder_heads_name_the_missing_file() {
        let dir = crate::test_tmp::temp_path(format!("fpkg-heads-miss-{}", std::process::id()));
        std::fs::remove_dir_all(&dir).ok();
        std::fs::create_dir_all(&dir).unwrap();
        for i in 0..40 {
            std::fs::write(
                dir.join(format!("f{i}.bin")),
                b"0123456789abcdef0123456789abcdef",
            )
            .unwrap();
        }
        let mut tree = super::FolderSource::open(&dir).unwrap();
        let mut paths: Vec<String> = (0..40).map(|i| format!("f{i}.bin")).collect();
        paths.insert(20, "gone.bin".into());
        let err = tree.read_heads(&paths, 0x20, &mut |_| true).unwrap_err();
        std::fs::remove_dir_all(&dir).ok();
        assert!(err.to_string().contains("gone.bin"), "{err}");
    }

    /// Stop while the headers are read ends the walk as cancelled.
    #[test]
    fn folder_heads_stop_when_asked() {
        let dir = crate::test_tmp::temp_path(format!("fpkg-heads-stop-{}", std::process::id()));
        std::fs::remove_dir_all(&dir).ok();
        std::fs::create_dir_all(&dir).unwrap();
        let paths: Vec<String> = (0..2000).map(|i| format!("f{i}.bin")).collect();
        for p in &paths {
            std::fs::write(dir.join(p), [7u8; 64]).unwrap();
        }
        let mut tree = super::FolderSource::open(&dir).unwrap();
        let r = tree.read_heads(&paths, 0x20, &mut |_| false);
        std::fs::remove_dir_all(&dir).ok();
        // A fast disk may finish before the first progress tick; otherwise it is cancelled.
        match r {
            Ok(heads) => assert_eq!(heads.len(), paths.len()),
            Err(e) => assert!(matches!(e, crate::Error::Cancelled), "{e}"),
        }
    }

    #[cfg(unix)]
    #[test]
    fn symlinks_count_as_their_targets() {
        let base = crate::test_tmp::temp_path(format!("fpkg-symlink-{}", std::process::id()));
        let (real, staged) = (base.join("real"), base.join("staged"));
        std::fs::remove_dir_all(&base).ok();
        std::fs::create_dir_all(real.join("sub")).unwrap();
        std::fs::create_dir_all(&staged).unwrap();
        std::fs::write(real.join("sub/a.bin"), b"abc").unwrap();
        std::fs::write(real.join("eboot.bin"), b"12345").unwrap();
        std::os::unix::fs::symlink(real.join("sub"), staged.join("sub")).unwrap();
        std::os::unix::fs::symlink(real.join("eboot.bin"), staged.join("eboot.bin")).unwrap();
        let (files, empty) = super::scan_tree(&staged).unwrap();
        std::fs::remove_dir_all(&base).ok();
        let got: Vec<(String, u64)> = files.into_iter().map(|f| (f.path, f.size)).collect();
        assert_eq!(got, vec![("eboot.bin".into(), 5), ("sub/a.bin".into(), 3)]);
        assert!(empty.is_empty());
    }

    /// A dangling link and a name the image cannot hold are refused up front, naming the file,
    /// rather than failing as "not found" part-way through a build.
    #[cfg(unix)]
    #[test]
    fn a_dangling_link_and_a_backslash_name_are_refused_by_name() {
        let base = crate::test_tmp::temp_path(format!("fpkg-badname-{}", std::process::id()));
        std::fs::remove_dir_all(&base).ok();
        std::fs::create_dir_all(&base).unwrap();
        std::fs::write(base.join("eboot.bin"), b"12345").unwrap();
        std::os::unix::fs::symlink(base.join("missing.bin"), base.join("gone.bin")).unwrap();
        let err = super::scan_tree(&base).unwrap_err().to_string();
        assert!(err.contains("gone.bin"), "{err}");
        std::fs::remove_file(base.join("gone.bin")).unwrap();
        std::fs::write(base.join("a\\b.bin"), b"x").unwrap();
        let err = super::scan_tree(&base).unwrap_err().to_string();
        std::fs::remove_dir_all(&base).ok();
        assert!(
            err.contains("a\\b.bin") && err.contains("backslash"),
            "{err}"
        );
    }

    /// The launch rewrite leaves valid JSON with only the three launch fields changed.
    #[test]
    fn launch_rewrite_clears_update_and_patch_fields() {
        let src = b"{\r\n  \"addcont\": {\r\n    \"serviceIdForSharing\": [\"UP4433-CUSA00744_00\", \"UP4433-PPSA19634_00\"]\r\n  },\r\n  \"contentId\": \"UP4433-PPSA17221_00-MINECRAFTPS50000\",\r\n  \"originContentVersion\": \"01.000.000\",\r\n  \"targetContentVersion\": \"01.043.000\",\r\n  \"versionFileUri\": \"https://example/version.xml\"\r\n}\r\n";
        let out = launch_rewrite(src).unwrap();
        let v = parse_param_json(&out).expect("still valid JSON");
        assert_eq!(v["versionFileUri"], "");
        assert!(v.get("originContentVersion").is_none());
        assert!(v.get("targetContentVersion").is_none());
        assert_eq!(v["contentId"], "UP4433-PPSA17221_00-MINECRAFTPS50000");
        let ids = v["addcont"]["serviceIdForSharing"].as_array().unwrap();
        assert!(ids.iter().all(|s| s.as_str().unwrap().trim().is_empty()));
        assert_eq!(ids[0].as_str().unwrap().len(), 19);
        assert!(
            launch_rewrite(&out).is_none(),
            "a second pass has nothing to do"
        );
    }

    /// Found by the `param` and `game_checks` fuzz targets: a `param.json` holding bytes that
    /// are not UTF-8 ahead of the value to rewrite. The value's place was worked out in the
    /// decoded text, where each such byte is three, and then cut from the file itself: past
    /// its end (a panic that ended the build), or in range and through the wrong bytes.
    #[test]
    fn a_param_json_with_bytes_that_are_not_utf8_is_rewritten_without_panicking() {
        let with_junk = |rest: &str| {
            let mut v = b"{\"junk\":\"".to_vec();
            v.extend_from_slice(&[0xFF; 40]);
            v.extend_from_slice(rest.as_bytes());
            v
        };
        let drm = drm_rewrite(&with_junk("\",\"applicationDrmType\":\"free\"}")).unwrap();
        assert_eq!(
            parse_param_json(&drm).unwrap()["applicationDrmType"],
            "standard"
        );

        let fw = with_junk("\",\"requiredSystemSoftwareVersion\":\"0x1260000000000000\"}");
        let fw = firmware_rewrite(&fw, "0x0510000000000000").unwrap();
        assert_eq!(
            parse_param_json(&fw).unwrap()["requiredSystemSoftwareVersion"],
            "0x0510000000000000"
        );

        let id = "UP0000-PPSA01234_00-0000000000000000";
        let ids =
            with_junk("\",\"contentId\":\"UP0000-PPSA09999_00-X\",\"titleId\":\"PPSA09999\"}");
        let v = parse_param_json(&content_id_rewrite(&ids, id).unwrap()).unwrap();
        assert_eq!(
            (v["contentId"].as_str(), v["titleId"].as_str()),
            (Some(id), Some("PPSA01234"))
        );

        let launch = with_junk(
            "\",\"originContentVersion\":\"01.000.000\",\"versionFileUri\":\"https://x/v.xml\",\
             \"addcont\":{\"serviceIdForSharing\":[\"UP4433-CUSA00744_00\"]}}",
        );
        let v = parse_param_json(&launch_rewrite(&launch).unwrap()).unwrap();
        assert_eq!(v["versionFileUri"], "");
        assert!(v.get("originContentVersion").is_none());
        assert_eq!(
            v["addcont"]["serviceIdForSharing"][0]
                .as_str()
                .unwrap()
                .trim(),
            ""
        );
    }

    use super::*;

    /// A tree held in memory, so a readiness check can be exercised without touching disk.
    struct MemTree(Vec<(String, Vec<u8>)>);

    impl SourceTree for MemTree {
        fn files(&self) -> &[SourceFile] {
            // Readiness only asks `files()` for names and sizes; the checks under test read
            // bytes instead, so an empty slice keeps this helper to the point.
            &[]
        }
        fn read(&mut self, path: &str) -> Result<Vec<u8>> {
            self.0
                .iter()
                .find(|(p, _)| p == path)
                .map(|(_, b)| b.clone())
                .ok_or_else(|| crate::Error::Format(format!("no {path}")))
        }
        fn describe(&self) -> String {
            "mem".to_string()
        }
    }

    /// A title that imports libSceAmpr will install and then fail to start unless ampr_emu is
    /// loaded on the console. Detecting it at build time is the difference between a known
    /// requirement and an unexplained black screen.
    #[test]
    fn an_ampr_import_is_detected_in_the_module() {
        let mut eboot = vec![0u8; 4096];
        eboot[0..4].copy_from_slice(&magic::RAW_ELF);
        eboot[2048..2048 + b"libSceAmpr.prx".len()].copy_from_slice(b"libSceAmpr.prx");
        let mut tree = MemTree(vec![("eboot.bin".to_string(), eboot)]);
        assert!(imports_ampr(&mut tree, "eboot.bin"));
    }

    #[test]
    fn a_module_without_the_import_is_not_flagged() {
        let mut eboot = vec![0u8; 4096];
        eboot[0..4].copy_from_slice(&magic::RAW_ELF);
        eboot[2048..2048 + b"libSceGnmDriver".len()].copy_from_slice(b"libSceGnmDriver");
        let mut tree = MemTree(vec![("eboot.bin".to_string(), eboot)]);
        assert!(!imports_ampr(&mut tree, "eboot.bin"));
        // A module that is not there at all is not a reason to claim an AMPR dependency.
        assert!(!imports_ampr(&mut tree, "nope.bin"));
    }

    /// The scan reads in windows, so a name lying across a window boundary must still be
    /// found — otherwise detection would depend on where in the file the string happens to sit.
    #[test]
    fn an_import_spanning_a_scan_window_is_still_found() {
        let name = b"libSceAmpr";
        let mut eboot = vec![0u8; AMPR_SCAN_WINDOW * 2];
        eboot[0..4].copy_from_slice(&magic::RAW_ELF);
        let at = AMPR_SCAN_WINDOW - (name.len() / 2);
        eboot[at..at + name.len()].copy_from_slice(name);
        let mut tree = MemTree(vec![("eboot.bin".to_string(), eboot)]);
        assert!(imports_ampr(&mut tree, "eboot.bin"));
    }

    /// A large module keeps its import names in the load segment holding its dynamic section,
    /// far past the front: Spider-Man 2's 179 MB `eboot.bin` carries `libSceAmpr` 153 MB in.
    /// The segment is found through the fake SELF's segment table, not by reading everything.
    #[test]
    fn an_import_deep_in_a_large_self_is_found_through_its_headers() {
        let size = 40 * 1024 * 1024;
        let mut eboot = vec![0u8; size];
        eboot[0..4].copy_from_slice(&magic::SELF_PS5);
        // Two SELF segment entries: ELF segment 0 at 0x1000, ELF segment 1 at 30 MiB.
        let seg1_at: u64 = 30 * 1024 * 1024;
        let seg1_size: u64 = 4 * 1024 * 1024;
        eboot[0x18..0x1A].copy_from_slice(&2u16.to_le_bytes());
        let entry = |e: &mut Vec<u8>, k: usize, idx: u64, off: u64, len: u64| {
            let at = 0x20 + k * 0x20;
            e[at..at + 8].copy_from_slice(&((idx << 20) | 0x2804).to_le_bytes());
            e[at + 8..at + 16].copy_from_slice(&off.to_le_bytes());
            e[at + 16..at + 24].copy_from_slice(&len.to_le_bytes());
            e[at + 24..at + 32].copy_from_slice(&len.to_le_bytes());
        };
        entry(&mut eboot, 0, 0, 0x1000, 0x1000);
        entry(&mut eboot, 1, 1, seg1_at, seg1_size);
        // The ELF header after the SELF table, three program headers: LOAD, LOAD, DYNAMIC.
        let elf = 0x20 + 2 * 0x20;
        eboot[elf..elf + 4].copy_from_slice(&magic::RAW_ELF);
        eboot[elf + 0x20..elf + 0x28].copy_from_slice(&0x40u64.to_le_bytes());
        eboot[elf + 0x36..elf + 0x38].copy_from_slice(&56u16.to_le_bytes());
        eboot[elf + 0x38..elf + 0x3A].copy_from_slice(&3u16.to_le_bytes());
        let phdr = |e: &mut Vec<u8>, i: usize, t: u32, off: u64, len: u64| {
            let at = elf + 0x40 + i * 56;
            e[at..at + 4].copy_from_slice(&t.to_le_bytes());
            e[at + 8..at + 16].copy_from_slice(&off.to_le_bytes());
            e[at + 0x20..at + 0x28].copy_from_slice(&len.to_le_bytes());
        };
        phdr(&mut eboot, 0, 1, 0x4000, 0x1000);
        phdr(&mut eboot, 1, 1, 0x10_0000, seg1_size);
        phdr(&mut eboot, 2, 2, 0x10_0000 + seg1_size - 0x100, 0x80);
        let name_at = (seg1_at + 0x3FE0) as usize;
        eboot[name_at..name_at + 14].copy_from_slice(b"libSceAmpr.prx");
        let mut tree = MemTree(vec![("eboot.bin".to_string(), eboot.clone())]);
        assert_eq!(
            dynamic_segment(&mut tree, "eboot.bin"),
            Some((seg1_at, seg1_size))
        );
        assert!(imports_ampr(&mut tree, "eboot.bin"));

        // Without the name, the same module is not flagged.
        eboot[name_at..name_at + 14].fill(0);
        let mut tree = MemTree(vec![("eboot.bin".to_string(), eboot)]);
        assert!(!imports_ampr(&mut tree, "eboot.bin"));
    }

    /// Found by the `game_checks` fuzz target: a module whose program headers claim to lie at
    /// the top of the address range. The offsets were added up unchecked, which panics where
    /// overflow is checked (tests, a debug build) and wraps elsewhere.
    #[test]
    fn a_module_with_offsets_that_overflow_is_one_we_cannot_place() {
        let module = |phoff: u64, load: (u64, u64), dynamic: u64| {
            let mut m = vec![0u8; 0x200];
            m[..4].copy_from_slice(&magic::RAW_ELF);
            m[0x20..0x28].copy_from_slice(&phoff.to_le_bytes());
            m[0x36..0x38].copy_from_slice(&56u16.to_le_bytes());
            m[0x38..0x3A].copy_from_slice(&2u16.to_le_bytes());
            // Two program headers at 0x40, read when `phoff` says so: PT_LOAD, PT_DYNAMIC.
            for (i, (kind, off, size)) in [(1u32, load.0, load.1), (2, dynamic, 0x80)]
                .into_iter()
                .enumerate()
            {
                let at = 0x40 + i * 56;
                m[at..at + 4].copy_from_slice(&kind.to_le_bytes());
                m[at + 8..at + 16].copy_from_slice(&off.to_le_bytes());
                m[at + 0x20..at + 0x28].copy_from_slice(&size.to_le_bytes());
            }
            MemTree(vec![("eboot.bin".to_string(), m)])
        };
        // The program headers' own offset overflows.
        for phoff in [u64::MAX, u64::MAX - 3, u64::MAX / 56 + 1] {
            let mut tree = module(phoff, (0, 0x100), 0x10);
            assert_eq!(dynamic_segment(&mut tree, "eboot.bin"), None);
            assert!(!imports_ampr(&mut tree, "eboot.bin"));
        }
        // A load segment whose end overflows holds nothing.
        let mut tree = module(0x40, (u64::MAX - 8, 0x100), u64::MAX - 4);
        assert_eq!(dynamic_segment(&mut tree, "eboot.bin"), None);
        // One at the very top that does not overflow is placed, and scanning it finds nothing.
        let mut tree = module(0x40, (u64::MAX - 0x100, 0x100), u64::MAX - 4);
        assert_eq!(
            dynamic_segment(&mut tree, "eboot.bin"),
            Some((u64::MAX - 0x100, 0x100))
        );
        assert!(!imports_ampr(&mut tree, "eboot.bin"));
    }

    #[test]
    fn firmware_versions_become_the_param_word() {
        assert_eq!(firmware_word("5.10").as_deref(), Some("0x0510000000000000"));
        assert_eq!(
            firmware_word("10.20").as_deref(),
            Some("0x1020000000000000")
        );
        assert_eq!(firmware_word("9.6").as_deref(), Some("0x0960000000000000"));
        assert_eq!(
            firmware_word(" 4.03 ").as_deref(),
            Some("0x0403000000000000")
        );
        assert_eq!(
            firmware_word("0x0510000000000000").as_deref(),
            Some("0x0510000000000000")
        );
        for bad in ["", "5", "5.100", "x.10", "0x0510", "five"] {
            assert_eq!(firmware_word(bad), None, "{bad:?}");
        }
    }

    #[test]
    fn the_packaged_param_json_names_the_id_it_is_built_under() {
        // The console's GetRawContentInfo needs the packaged copy to carry `titleId`: a
        // package without one fails the install with `Invalid TitleId : [] strLength = 0`.
        let bare = br#"{"contentId":"UP4433-PPSA17221_00-MINECRAFTPS50000","contentVersion":"01.044.000"}"#;
        let out = content_id_rewrite(bare, "UP4433-PPSA17221_00-MINECRAFTPS50000")
            .expect("a title id is injected");
        let text = String::from_utf8(out).unwrap();
        assert!(text.contains(r#""titleId":"PPSA17221""#), "{text}");
        assert!(text.contains(r#""contentId":"UP4433-PPSA17221_00-MINECRAFTPS50000""#));

        // A rename rewrites both fields: leaving `contentId` behind makes the console refuse
        // the transfer (`content_id disagree pkg:… param.sfo:…` → 0x80a3000f).
        let renamed = content_id_rewrite(bare, "UP0000-PPSA99012_00-MINIFI8TURE00013").unwrap();
        let text = String::from_utf8(renamed).unwrap();
        assert!(
            text.contains(r#""contentId":"UP0000-PPSA99012_00-MINIFI8TURE00013""#),
            "{text}"
        );
        assert!(text.contains(r#""titleId":"PPSA99012""#), "{text}");

        // An indented file keeps its shape rather than being collapsed onto one line.
        let pretty = b"{\n  \"contentId\": \"UP0000-PPSA99003_00-MINIFI8TURE00003\"\n}";
        let out = String::from_utf8(
            content_id_rewrite(pretty, "UP0000-PPSA99011_00-MINIFI8TURE00011").unwrap(),
        )
        .unwrap();
        assert!(out.contains("\n  \"titleId\": \"PPSA99011\","), "{out}");
        assert!(out.contains("\n}"), "{out}");

        // A source that names neither field gets both: the console compares the packaged copy
        // against the transfer's own id, so an unnamed copy is refused like a mismatched one.
        let out = content_id_rewrite(br#"{"titleName":"x"}"#, "UP0000-PPSA99011_00-X").unwrap();
        let text = String::from_utf8(out).unwrap();
        assert!(
            text.contains(r#""contentId":"UP0000-PPSA99011_00-X""#),
            "{text}"
        );
        assert!(text.contains(r#""titleId":"PPSA99011""#), "{text}");

        // Nothing to change, or nothing we can read: the source bytes are handed back.
        let same = br#"{"contentId":"UP0000-PPSA99011_00-X","titleId":"PPSA99011"}"#;
        assert_eq!(
            content_id_rewrite(same, "UP0000-PPSA99011_00-X").unwrap(),
            same
        );
        assert!(content_id_rewrite(b"not json", "UP0000-PPSA99011_00-X").is_none());
    }

    #[test]
    fn the_firmware_requirement_can_be_lowered_for_an_older_console() {
        // The console compares this value against its own firmware and refuses the package
        // when it is newer: measured on a 5.10 console against a title declaring 12.60,
        // `state=9 error=0x80a3000d`. Only the value's bytes change.
        let json = br#"{"contentId":"UP1004-PPSA30528_00-REDEMPTION000001","requiredSystemSoftwareVersion":"0x1260000000000000"}"#;
        let out = firmware_rewrite(json, "0x0510000000000000").unwrap();
        let text = String::from_utf8(out).unwrap();
        assert!(
            text.contains(r#""requiredSystemSoftwareVersion":"0x0510000000000000""#),
            "{text}"
        );
        assert!(text.contains(r#""contentId":"UP1004-PPSA30528_00-REDEMPTION000001""#));

        // A source that declares none is left alone rather than gaining a field: the console
        // treats an absent minimum as no minimum.
        assert!(firmware_rewrite(br#"{"titleName":"x"}"#, "0x0510000000000000").is_none());
    }

    #[test]
    fn junk_is_skipped_and_sizes_are_recorded() {
        let dir = crate::test_tmp::temp_path(format!("fpkg-scan-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(dir.join("sce_sys/about")).unwrap();
        std::fs::write(dir.join("eboot.bin"), [0u8; 10]).unwrap();
        std::fs::write(dir.join("sce_sys/about/right.sprx"), [0u8; 5]).unwrap();
        std::fs::write(dir.join(".DS_Store"), [0u8; 3]).unwrap();
        std::fs::write(dir.join("._eboot.bin"), [0u8; 3]).unwrap();
        std::fs::write(dir.join(".ps5u-dump-journal"), [0u8; 3]).unwrap();
        std::fs::write(dir.join(".ps5u-dump-journal.ps5u-part"), [0u8; 3]).unwrap();
        std::fs::create_dir_all(dir.join(".Spotlight-V100")).unwrap();
        std::fs::write(dir.join(".Spotlight-V100/x"), [0u8; 3]).unwrap();
        std::fs::create_dir_all(dir.join(".Trashes/501")).unwrap();
        std::fs::write(dir.join(".Trashes/501/x"), [0u8; 3]).unwrap();
        let files = scan(&dir).unwrap();
        std::fs::remove_dir_all(&dir).ok();
        assert_eq!(
            files,
            vec![
                SourceFile {
                    path: "eboot.bin".into(),
                    size: 10
                },
                SourceFile {
                    path: "sce_sys/about/right.sprx".into(),
                    size: 5
                },
            ]
        );
    }

    #[test]
    fn content_version_packs_as_bcd() {
        let dir = crate::test_tmp::temp_path(format!("fpkg-ver-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(dir.join("sce_sys")).unwrap();
        std::fs::write(
            dir.join("sce_sys/param.json"),
            br#"{"contentId":"UP0000-PPSA01234_00-TESTGAME00000000","contentVersion":"01.001.000"}"#,
        )
        .unwrap();
        let param = std::fs::read(dir.join("sce_sys/param.json")).unwrap();
        let word = content_version_word(&param);
        let id = content_id(&param);
        std::fs::remove_dir_all(&dir).ok();
        assert_eq!(word, Some(0x0100_1000));
        assert_eq!(id.as_deref(), Some("UP0000-PPSA01234_00-TESTGAME00000000"));
    }

    #[test]
    fn a_folder_source_reads_ranges_and_reports_itself() {
        let dir = crate::test_tmp::temp_path(format!("fpkg-tree-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("eboot.bin"), b"0123456789").unwrap();
        let mut tree = open(&dir).unwrap();
        assert_eq!(tree.read_range("eboot.bin", 2, 3).unwrap(), b"234");
        assert_eq!(tree.read_range("eboot.bin", 8, 99).unwrap(), b"89");
        assert_eq!(tree.read_range("eboot.bin", 99, 4).unwrap(), b"");
        assert_eq!(tree.read("eboot.bin").unwrap(), b"0123456789");
        assert!(tree.describe().starts_with("folder "));
        assert_eq!(tree.files().len(), 1);
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn a_non_standard_drm_is_rewritten_in_place() {
        let free =
            br#"{"contentId":"X","applicationDrmType":"free","contentVersion":"01.000.000"}"#;
        let fixed = drm_rewrite(free).expect("free is rewritten");
        assert!(String::from_utf8_lossy(&fixed).contains("\"applicationDrmType\":\"standard\""));
        assert!(!String::from_utf8_lossy(&fixed).contains("free"));
        // Everything else survives, and the length grows only by the value's difference.
        assert_eq!(fixed.len(), free.len() + "standard".len() - "free".len());
        assert!(String::from_utf8_lossy(&fixed).starts_with(r#"{"contentId":"X","#));

        // Already standard (any case), or absent: nothing to do.
        assert!(drm_rewrite(br#"{"applicationDrmType":"Standard"}"#).is_none());
        assert!(drm_rewrite(br#"{"contentId":"X"}"#).is_none());
        assert!(drm_rewrite(b"not json at all").is_none());
    }

    /// The finding has to reach the report a user actually sees — a detector that works but
    /// is never called would be invisible, which is the failure this guards.
    #[test]
    fn readiness_reports_an_ampr_dependency() {
        let dir = crate::test_tmp::temp_path(format!(
            "fpkg-ready-{}-{:?}",
            std::process::id(),
            std::thread::current().id()
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(dir.join("sce_sys")).unwrap();
        let mut eboot = vec![0u8; 8192];
        eboot[0..4].copy_from_slice(&magic::RAW_ELF);
        eboot[4096..4096 + b"libSceAmpr.prx".len()].copy_from_slice(b"libSceAmpr.prx");
        std::fs::write(dir.join("eboot.bin"), &eboot).unwrap();
        std::fs::write(
            dir.join("sce_sys/param.json"),
            br#"{"contentId":"UP0000-PPSA99011_00-X","requiredSystemSoftwareVersion":"0x1160000000000000"}"#,
        )
        .unwrap();

        let mut tree = open(&dir).unwrap();
        let without_index = readiness(tree.as_mut());

        // The build generates the index, so the finding is reported as handled: it says the
        // package will carry a generated one rather than warning of a startup failure.
        let ampr = without_index
            .checks
            .iter()
            .find(|c| c.name == "ampr_emu.index for a libSceAmpr title")
            .expect("the ampr check");
        assert!(ampr.ok, "{}", ampr.detail);
        assert!(ampr.detail.contains("generated"), "{}", ampr.detail);

        let check = |dir: &std::path::Path| {
            let mut tree = open(dir).unwrap();
            readiness(tree.as_mut())
                .checks
                .into_iter()
                .find(|c| c.name == "ampr_emu.index for a libSceAmpr title")
                .expect("the ampr check")
        };

        // An index that describes the folder passes.
        let listed = vec![
            ("eboot.bin".to_string(), 8192),
            (
                "sce_sys/param.json".to_string(),
                std::fs::metadata(dir.join("sce_sys/param.json"))
                    .unwrap()
                    .len(),
            ),
        ];
        let index = crate::ampr_index::build(&listed, 0).unwrap();
        std::fs::write(dir.join("ampr_emu.index"), &index).unwrap();
        let ampr = check(&dir);
        assert!(ampr.ok, "{}", ampr.detail);
        assert!(ampr.detail.contains("matches"), "{}", ampr.detail);
        // A finding that holds matters whatever is made.
        assert_eq!(ampr.applies_to, None);

        // The records of what the system loads or reads itself (the executables, sce_sys) are
        // never served by ampr_emu, and differ in every converted dump (signed executables, a
        // rewritten param.json, icons in the container): no finding.
        std::fs::write(dir.join("eboot.bin"), [eboot.clone(), vec![0; 16]].concat()).unwrap();
        let mut dumped = listed.clone();
        dumped.push(("sce_sys/icon0.png".to_string(), 40_000));
        dumped.push(("sce_module/libc.prx".to_string(), 1234));
        std::fs::write(
            dir.join("ampr_emu.index"),
            crate::ampr_index::build(&dumped, 0).unwrap(),
        )
        .unwrap();
        let ampr = check(&dir);
        assert!(ampr.ok, "{}", ampr.detail);

        // Logs the emulators write at the game's root as it runs (Discord: `playlgo.log` listed
        // at 641 bytes, 770 on disk, beside two unlisted ones) are no game files either.
        std::fs::write(dir.join("playlgo.log"), [b'x'; 770]).unwrap();
        std::fs::write(dir.join("ampr_emu.log"), [b'x'; 10]).unwrap();
        std::fs::write(dir.join("PlayGo.LOG"), [b'x'; 3]).unwrap();
        let mut logged = dumped.clone();
        logged.push(("playlgo.log".to_string(), 641));
        std::fs::write(
            dir.join("ampr_emu.index"),
            crate::ampr_index::build(&logged, 0).unwrap(),
        )
        .unwrap();
        let ampr = check(&dir);
        assert!(ampr.ok, "{}", ampr.detail);
        // A .log inside the game's own folders is still one of its files.
        std::fs::create_dir_all(dir.join("data")).unwrap();
        std::fs::write(dir.join("data/story.log"), [1u8; 9]).unwrap();
        logged.push(("data/story.log".to_string(), 8));
        std::fs::write(
            dir.join("ampr_emu.index"),
            crate::ampr_index::build(&logged, 0).unwrap(),
        )
        .unwrap();
        let ampr = check(&dir);
        assert!(!ampr.ok, "{}", ampr.detail);
        assert!(ampr.detail.contains("data/story.log"), "{}", ampr.detail);
        std::fs::remove_dir_all(dir.join("data")).unwrap();
        for f in ["playlgo.log", "ampr_emu.log", "PlayGo.LOG"] {
            std::fs::remove_file(dir.join(f)).unwrap();
        }

        // A stale one (a game file listed and gone, or resized) is reported, never passed
        // unchecked.
        std::fs::create_dir_all(dir.join("data")).unwrap();
        std::fs::write(dir.join("data/table.bin"), [1u8; 32]).unwrap();
        dumped.push(("data/table.bin".to_string(), 16));
        dumped.push(("data/gone.bin".to_string(), 5));
        std::fs::write(
            dir.join("ampr_emu.index"),
            crate::ampr_index::build(&dumped, 0).unwrap(),
        )
        .unwrap();
        let ampr = check(&dir);
        assert!(!ampr.ok, "{}", ampr.detail);
        assert!(
            ampr.detail
                .contains("is stale (1 listed missing, 0 unlisted, 1 sizes differ;"),
            "{}",
            ampr.detail
        );
        std::fs::remove_dir_all(dir.join("data")).unwrap();
        // The game is in no packs: everything made from it gets a fresh index, so the finding
        // is about this folder used as it is and no warning for a package, image or folder.
        assert_eq!(ampr.applies_to, Some(applies::SOURCE_AS_IS));
        assert!(!applies::to_output(ampr.applies_to, false));
        assert!(
            ampr.detail.contains("carries one generated from its files"),
            "{}",
            ampr.detail
        );

        // So is one that is not an index at all.
        std::fs::write(dir.join("ampr_emu.index"), b"AMPRIDX3").unwrap();
        let ampr = check(&dir);
        assert!(!ampr.ok, "{}", ampr.detail);

        // And one that reads but that the AMPR runtime would refuse whole (a slot that holds
        // another hash), even though it lists the folder.
        std::fs::write(dir.join("eboot.bin"), &eboot).unwrap();
        let mut refused = index.clone();
        let slots_at = u64::from_le_bytes(refused[0x20..0x28].try_into().unwrap()) as usize;
        let used = (0..4)
            .find(|s| refused[slots_at + s * 16 + 8] != 0)
            .unwrap();
        refused[slots_at + used * 16] ^= 1;
        std::fs::write(dir.join("ampr_emu.index"), &refused).unwrap();
        let ampr = check(&dir);
        assert!(!ampr.ok, "{}", ampr.detail);
        assert!(
            ampr.detail.contains("AMPR runtime accepts"),
            "{}",
            ampr.detail
        );

        // A game in zstd packs: its index lists the packed files, which are not on disk, at
        // the sizes ampr_zstd.index gives them; another size is the runtime refusing the packs.
        let packed = [("data/big.bin", 1_000_000u64)];
        std::fs::write(
            dir.join("ampr_zstd.index"),
            crate::ampr_index::tests::zstd_index(&packed),
        )
        .unwrap();
        std::fs::write(dir.join("ampr_zstd-000.pak"), [0u8; 64]).unwrap();
        let with = |size: u64| {
            let mut l = listed.clone();
            l.push(("data/big.bin".to_string(), size));
            crate::ampr_index::build(&l, 0).unwrap()
        };
        std::fs::write(dir.join("ampr_emu.index"), with(1_000_000)).unwrap();
        let ampr = check(&dir);
        assert!(ampr.ok, "{}", ampr.detail);
        // A zstd .ffpkg made from a dump: its index lists the dump's executables and sce_sys
        // as they were (eboot.bin since signed, icons gone into the container). The runtime
        // serves the packed files and plays it: no warning for a package that keeps the packs.
        let mut l = listed.clone();
        l[0].1 = 4096;
        l.push(("sce_sys/pic0.png".to_string(), 9));
        l.push(("data/big.bin".to_string(), 1_000_000));
        std::fs::write(
            dir.join("ampr_emu.index"),
            crate::ampr_index::build(&l, 0).unwrap(),
        )
        .unwrap();
        let ampr = check(&dir);
        assert!(ampr.ok, "{}", ampr.detail);
        std::fs::write(dir.join("ampr_emu.index"), with(999)).unwrap();
        let ampr = check(&dir);
        assert!(!ampr.ok, "{}", ampr.detail);
        assert!(
            ampr.detail.contains("serves no packed file"),
            "{}",
            ampr.detail
        );
        // A packed game's index ships in whatever keeps the packs, and only there.
        assert_eq!(ampr.applies_to, Some(applies::PACKS_KEPT));
        assert!(applies::to_output(ampr.applies_to, true));
        assert!(!applies::to_output(ampr.applies_to, false));
        assert!(
            ampr.detail.contains("unpacking the asset packs"),
            "{}",
            ampr.detail
        );
        // Without the packed file listed, it is never served.
        std::fs::write(dir.join("ampr_emu.index"), &index).unwrap();
        let ampr = check(&dir);
        assert!(!ampr.ok, "{}", ampr.detail);
        assert!(
            ampr.detail.contains("not in ampr_emu.index"),
            "{}",
            ampr.detail
        );

        let _ = std::fs::remove_dir_all(&dir);
    }

    /// A finding with no scope matters for every output; one about the source's own index
    /// only where that index ships.
    #[test]
    fn a_finding_matters_only_where_its_file_ships() {
        for packs_kept in [false, true] {
            assert!(applies::to_output(None, packs_kept));
            assert!(applies::to_output(Some("something new"), packs_kept));
            assert!(!applies::to_output(Some(applies::SOURCE_AS_IS), packs_kept));
            assert_eq!(
                applies::to_output(Some(applies::PACKS_KEPT), packs_kept),
                packs_kept
            );
        }
        // On the wire only when set, so a reader that knows nothing of it sees what it did.
        let plain = Check {
            name: "x".into(),
            ok: true,
            detail: "y".into(),
            applies_to: None,
        };
        assert_eq!(
            serde_json::to_string(&plain).unwrap(),
            r#"{"name":"x","ok":true,"detail":"y"}"#
        );
        let scoped = Check {
            ok: false,
            applies_to: Some(applies::PACKS_KEPT),
            ..plain
        };
        assert_eq!(
            serde_json::to_string(&scoped).unwrap(),
            r#"{"name":"x","ok":false,"detail":"y","applies_to":"packs_kept"}"#
        );
    }

    #[test]
    fn readiness_names_the_source_and_its_size() {
        let dir = crate::test_tmp::temp_path(format!("fpkg-named-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(dir.join("sce_sys")).unwrap();
        std::fs::write(dir.join("eboot.bin"), [0u8; 1024]).unwrap();
        std::fs::write(
            dir.join("sce_sys/param.json"),
            br#"{"applicationDrmType":"free"}"#,
        )
        .unwrap();
        let mut tree = open(&dir).unwrap();
        let readiness = readiness(tree.as_mut());
        let line = readiness
            .checks
            .iter()
            .find(|c| c.name == "source")
            .expect("a source line");
        assert!(line.ok);
        assert!(line.detail.contains("folder"), "{}", line.detail);
        assert!(line.detail.contains("2 files"), "{}", line.detail);
        // A non-standard DRM is reported, because the package will differ from the source.
        assert!(
            readiness.checks.iter().any(|c| c.name == "drm" && c.ok),
            "{:?}",
            readiness.checks
        );
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn an_unknown_source_kind_is_an_error() {
        let dir = crate::test_tmp::temp_path(format!("fpkg-kind-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let img = dir.join("game.iso");
        std::fs::write(&img, [0u8; 8]).unwrap();
        let Err(err) = open(&img) else {
            panic!("a .iso must not open as a source");
        };
        let err = err.to_string();
        assert!(err.contains(".exfat"), "{err}");
        assert!(err.contains(".ffpkg"), "{err}");
        std::fs::remove_dir_all(&dir).ok();
    }

    /// Every tree, and the box `open` returns, moves to a worker thread.
    #[test]
    fn trees_are_send() {
        fn send<T: Send + ?Sized>() {}
        send::<FolderSource>();
        send::<crate::exfat::ExFatSource>();
        send::<crate::ufs2_source::Ufs2Source>();
        send::<Box<dyn SourceTree>>();

        let dir = crate::test_tmp::temp_path(format!("fpkg-send-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("eboot.bin"), b"moved").unwrap();
        let mut tree = open(&dir).unwrap();
        let read = std::thread::spawn(move || tree.read("eboot.bin").unwrap())
            .join()
            .unwrap();
        assert_eq!(read, b"moved");
        std::fs::remove_dir_all(&dir).ok();
    }

    /// A tree that lists sizes it never has to back: reading a file it lists as huge panics.
    struct Liar(Vec<SourceFile>);
    impl SourceTree for Liar {
        fn files(&self) -> &[SourceFile] {
            &self.0
        }
        fn read(&mut self, path: &str) -> Result<Vec<u8>> {
            let Some(f) = self.0.iter().find(|f| f.path == path) else {
                return Err(Error::Format(format!("no {path}")));
            };
            assert!(
                f.size <= 1 << 20,
                "{path} must be refused by its size, not read"
            );
            Ok(vec![b'{'; f.size as usize])
        }
        fn describe(&self) -> String {
            "liar".into()
        }
    }

    #[test]
    fn a_small_file_listed_as_huge_is_refused_unread() {
        let mut tree = Liar(vec![
            SourceFile {
                path: "sce_sys/param.json".into(),
                size: 1 << 45,
            },
            SourceFile {
                path: "sce_sys/icon0.png".into(),
                size: 100,
            },
        ]);
        let e = read_small(&mut tree, "sce_sys/param.json", MAX_PARAM_BYTES)
            .unwrap_err()
            .to_string();
        assert!(e.contains("more than"), "{e}");
        assert_eq!(
            read_small(&mut tree, "sce_sys/icon0.png", MAX_ARTWORK_BYTES)
                .unwrap()
                .len(),
            100
        );
        // Under the cap by its listing, over it by what came back.
        assert!(read_small(&mut tree, "sce_sys/icon0.png", 99).is_err());
        // The readiness check reads param.json through the cap: no panic, a failed check.
        let r = readiness(&mut tree);
        assert!(r.checks.iter().any(|c| c.name == "content id" && !c.ok));
    }
}
