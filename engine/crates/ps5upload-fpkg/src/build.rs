//! The build pipeline: a source folder to a verified `.pkg`.
//!
//! One sequential pass over the source bytes: sizes come from `stat`, the plan fixes every
//! offset before the first read, and each file is read once while its image is filled. The
//! output lands as `<name>.pkg.partial`, is verified by this crate's own reader, and is
//! only then renamed.

use std::path::{Path, PathBuf};

use crate::cnt_write::{self, CntParams};
use crate::crypto::sha3;
use crate::fih_write::{self, FihParams};
use crate::inner;
use crate::naps;
use crate::outer_write;
use crate::package_limit;
use crate::pfsimage;
use crate::plan::{self, Plan};
use crate::sdk_rules;
use crate::self_repair;
use crate::si_write;
use crate::source::{self, SourceFile};
use crate::stream;
use crate::verify;
use crate::{format_err, Result, BLOCK};

/// What to build and where.
#[derive(Debug, Clone)]
pub struct BuildRequest {
    pub source: PathBuf,
    pub output_dir: PathBuf,
    /// Overrides `param.json`'s content id when set.
    pub content_id: Option<String>,
    /// Output file stem; the content id by default.
    pub file_name: Option<String>,
    pub passcode: String,
    /// Build timestamp; the current time when absent.
    pub time: Option<(i64, u32)>,
    /// The outer PFS seed. Only an `ImageMode::Native` build has one, and it is random when
    /// absent; a plaintext build's seed slot carries [`crate::PLAINTEXT_MARKER`] instead.
    pub seed: Option<[u8; 16]>,
    /// How the inner image's metadata region is stored. `PS5UPLOAD_FPKG_META_CODEC` (`stored` or
    /// `zlib`) overrides it, which is how a stored control package is built without a code change.
    pub metadata_codec: inner::MetaCodec,
    /// How the outer image's blocks are stored. `PS5UPLOAD_FPKG_IMAGE_MODE` (`native`) overrides
    /// it, which is how a native control package is built without a code change.
    pub image_mode: crate::ImageMode,
    /// Rewrites `requiredSystemSoftwareVersion` in the packaged `param.json`, which is what the
    /// console compares against its own firmware at install time. `PS5UPLOAD_FPKG_FW` (a BCD hex
    /// word) overrides the source's value; absent, the source's own value is carried through.
    pub firmware: Option<String>,
    /// The fewest PlayGo chunks (1 through 255), or [`crate::playgo::AUTO_CHUNKS`] (the default)
    /// for a game's [`crate::playgo::GAME_MIN_CHUNKS`]; the game's own chunk table and Unreal
    /// pak chunks can raise it (see [`crate::playgo::chunks_for_request`]).
    /// `PS5UPLOAD_FPKG_CHUNKS` names the default (`1` keeps the single-chunk shape).
    pub playgo_chunks: u16,
    /// Lay the inner image out as Sony's packages are, block by block, Kraken-compressed (see
    /// [`crate::kraken_image`]). On by default: retail games have played from it on a FW 5.10
    /// console (Spider-Man 2 stored, Minecraft compressed). `PS5UPLOAD_FPKG_KRAKEN_STORE=1`
    /// keeps its blocks uncompressed; `PS5UPLOAD_FPKG_KRAKEN=0` falls back to the older flat
    /// layout.
    pub kraken: bool,
    /// How hard the Kraken encoder works: `PS5UPLOAD_FPKG_LEVEL` (`fast`, `balanced`,
    /// `smallest`, or `stored` for no compression) overrides the default, Balanced.
    pub level: crate::kraken::Level,
    /// Narrows the package's PlayGo languages to this one (`fr-FR`, …), or widens them to all
    /// 31 (`all`, [`cnt_write::ALL_LANGUAGES`]). Absent, the package declares the game's own
    /// languages and no others ([`cnt_write::game_languages`]): only its default language when
    /// the game names none.
    pub language: Option<String>,
    /// Read the game through this instead of as it is on disk: the engine's "unpack the asset
    /// packs" hands back a packed game's files as plain files, decoded as the package is
    /// written. Everything after it (the checks, the `ampr_emu.index` made from the files
    /// packaged, the plan) sees only what it gives.
    pub reader: Option<SourceReader>,
    /// The firmware the package's size is checked against before any work (see
    /// [`crate::package_limit::check`]): a package the console can't open is refused.
    pub size_target: crate::package_limit::SizeTarget,
    /// Languages whose files stay out of the package (`fr`, `pt-BR`, …, as
    /// [`crate::languages::find`] names them; #1221). Empty, the default: every file goes in,
    /// and nothing looks at languages at all.
    pub leave_out_languages: Vec<String>,
}

/// The game as the build reads it, made from the source as it was opened, or why it can't be.
pub type ReadSource = dyn Fn(Box<dyn source::SourceTree>) -> std::result::Result<Box<dyn source::SourceTree>, String>
    + Send
    + Sync;

/// A game as the package build reads it, made from the source as it was opened: see
/// [`BuildRequest::reader`].
#[derive(Clone)]
pub struct SourceReader(pub std::sync::Arc<ReadSource>);

impl std::fmt::Debug for SourceReader {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("SourceReader")
    }
}

impl BuildRequest {
    pub fn new(source: impl Into<PathBuf>, output_dir: impl Into<PathBuf>) -> Self {
        Self {
            source: source.into(),
            output_dir: output_dir.into(),
            content_id: None,
            file_name: None,
            passcode: crate::crypto::DEFAULT_PASSCODE.to_string(),
            time: None,
            seed: None,
            metadata_codec: codec_from_env(),
            image_mode: image_mode_from_env(),
            firmware: firmware_from_env(),
            playgo_chunks: chunks_from_env(),
            kraken: !matches!(
                std::env::var("PS5UPLOAD_FPKG_KRAKEN").as_deref(),
                Ok("0") | Ok("false")
            ),
            level: std::env::var("PS5UPLOAD_FPKG_LEVEL")
                .ok()
                .and_then(|v| v.parse().ok())
                .unwrap_or_default(),
            language: None,
            reader: None,
            size_target: Default::default(),
            leave_out_languages: Vec::new(),
        }
    }
}

/// Where a compressed build spools its image: in the package itself, or in
/// `PS5UPLOAD_FPKG_SPOOL_DIR` when set (a separate file, copied in once the image is done).
fn spool_for(partial: &Path) -> stream::KrakenSpool {
    match std::env::var_os("PS5UPLOAD_FPKG_SPOOL_DIR") {
        Some(dir) if !dir.is_empty() => stream::KrakenSpool::File(spool_path(&dir, partial)),
        _ => stream::KrakenSpool::InPlace,
    }
}

/// A spool file in the shared `dir` that no other build uses: two builds of the same content
/// id into different output folders have the same `.partial` name, so the name also carries
/// this process and a per-process count.
fn spool_path(dir: &std::ffi::OsStr, partial: &Path) -> PathBuf {
    static NEXT: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
    let n = NEXT.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
    let name = format!(
        "{}.{}-{n}.kraken",
        partial
            .file_name()
            .map_or_else(Default::default, |n| n.to_string_lossy()),
        std::process::id()
    );
    PathBuf::from(dir).join(name)
}

/// A file a build made, removed when this is dropped — on an error, a cancel or a panic —
/// unless [`Leftover::keep`] was called once the file is done with.
struct Leftover(Option<PathBuf>);

impl Leftover {
    fn keep(&mut self) {
        self.0 = None;
    }
}

impl Drop for Leftover {
    fn drop(&mut self) {
        if let Some(path) = self.0.take() {
            std::fs::remove_file(path).ok();
        }
    }
}

/// The AMPR file index a libSceAmpr title reads from the image root.
const AMPR_INDEX: &str = "ampr_emu.index";

/// A file in a backport's `fakelib/` folder, or in `fakelib2/` (ShadowMountPlus 1.7's
/// exclusive variant), which is packaged byte for byte.
fn is_fakelib(path: &str) -> bool {
    path.split('/').next().is_some_and(|top| {
        top.eq_ignore_ascii_case("fakelib") || top.eq_ignore_ascii_case("fakelib2")
    })
}

fn chunks_from_env() -> u16 {
    std::env::var("PS5UPLOAD_FPKG_CHUNKS")
        .ok()
        .and_then(|v| v.trim().parse().ok())
        .unwrap_or(crate::playgo::AUTO_CHUNKS)
}

fn firmware_from_env() -> Option<String> {
    match std::env::var("PS5UPLOAD_FPKG_FW") {
        Ok(v) if !v.trim().is_empty() => Some(v.trim().to_string()),
        _ => None,
    }
}

/// `stored` is the default: it declares `compType = 2` (Kraken), the value carried by both
/// packages whose descriptors we can read — including the only one seen to mount — while the
/// `zlib` shape's `compType = 1` is the code the console rejects at `ppfs_create_cmpc_for_naps()`
/// with `EOPNOTSUPP` before a mount can finish. `zlib` stays reachable for the A/B that
/// established this.
fn codec_from_env() -> inner::MetaCodec {
    match std::env::var("PS5UPLOAD_FPKG_META_CODEC").as_deref() {
        Ok("zlib") => inner::MetaCodec::Zlib,
        _ => inner::MetaCodec::Stored,
    }
}

fn image_mode_from_env() -> crate::ImageMode {
    match std::env::var("PS5UPLOAD_FPKG_IMAGE_MODE").as_deref() {
        Ok("native") => crate::ImageMode::Native,
        _ => crate::ImageMode::PlaintextNoAuth,
    }
}

pub struct BuildReport {
    pub path: PathBuf,
    pub size: u64,
    pub content_id: String,
    /// Every verification check this crate knows, run on the finished package.
    pub verify: crate::verify::Report,
    /// Readiness findings that did not stop the build.
    pub warnings: Vec<String>,
    /// `naps_pkg_layout.dat`'s length, which the header records as `napsMetadataSize` and the
    /// console allocates whole to mount the package (see [`crate::package_limit`]).
    pub layout_index: u64,
    /// What [`BuildRequest::leave_out_languages`] left out, in one line; `None` when nothing
    /// was asked.
    pub left_out_languages: Option<String>,
}

/// The stages a build goes through, in order: what a caller shows as a stage list.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Stage {
    /// Reading the source and its readiness checks.
    Check,
    /// Laying out the package.
    Plan,
    /// Compressing the image (a flat or stored build passes straight through).
    Compress,
    /// Writing the package file.
    Write,
    /// Reading the package back and checking it.
    Verify,
}

/// How many [`Stage`]s a build has.
pub const STAGE_COUNT: u32 = 5;

impl Stage {
    pub fn id(self) -> &'static str {
        match self {
            Stage::Check => "check",
            Stage::Plan => "plan",
            Stage::Compress => "compress",
            Stage::Write => "write",
            Stage::Verify => "verify",
        }
    }

    pub fn index(self) -> u32 {
        self as u32
    }
}

fn enter(control: &mut BuildControl, stage: Stage) {
    if let Some(f) = control.stage.as_deref_mut() {
        f(stage);
    }
}

/// Optional controls an asynchronous caller supplies: byte progress, stages and cancellation.
#[derive(Default)]
pub struct BuildControl<'a> {
    /// Bytes written of the mount image, reported as the write proceeds.
    pub bytes: Option<&'a mut dyn FnMut(u64, u64)>,
    /// Set to abort: the partial file is removed and the error says so.
    pub cancel: Option<&'a std::sync::atomic::AtomicBool>,
    /// Called as each [`Stage`] begins.
    pub stage: Option<&'a mut dyn FnMut(Stage)>,
    /// Seed for a fast self-check, which sweeps a sample of the data blocks instead of all of
    /// them (see [`verify::verify_streaming_sampled`]); `None` sweeps every block.
    pub sample: Option<u64>,
}

/// Whether `id` is a content id's characters only (`UP0000-PPSA00000_00-0123456789ABCDEF`:
/// letters, digits, `-`, `_`), so it can name the package file. The id comes from the game's own
/// param.json or param.sfo: one like `../../../../tmp/AAAA…` put the package outside the
/// folder chosen for it.
pub fn content_id_is_plain(id: &str) -> bool {
    !id.is_empty()
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
}

/// Build the package. `progress` receives short phase lines.
pub fn build(request: &BuildRequest, progress: &mut dyn FnMut(&str)) -> Result<BuildReport> {
    build_controlled(request, progress, &mut BuildControl::default())
}

/// The build an asynchronous caller drives: same pipeline, with byte progress and a way
/// to stop it.
pub fn build_controlled(
    request: &BuildRequest,
    progress: &mut dyn FnMut(&str),
    control: &mut BuildControl,
) -> Result<BuildReport> {
    build_mode(request, progress, control, Mode::Streaming)
}

/// The writer that holds the whole image in memory. Gate G2 verified this one, and
/// `tests/scale.rs` still compares the streaming writer against it byte for byte.
///
/// It writes the flat layout only. A request for the block (Kraken) layout, the default, goes
/// to the streaming writer, the only one that has it: planning a block layout and then writing
/// it flat would give a package whose layout descriptor does not match its image.
pub fn build_in_memory(
    request: &BuildRequest,
    progress: &mut dyn FnMut(&str),
) -> Result<BuildReport> {
    let mode = if request.kraken {
        Mode::Streaming
    } else {
        Mode::InMemory
    };
    build_mode(request, progress, &mut BuildControl::default(), mode)
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Mode {
    Streaming,
    InMemory,
}

fn build_mode(
    request: &BuildRequest,
    progress: &mut dyn FnMut(&str),
    control: &mut BuildControl,
    mode: Mode,
) -> Result<BuildReport> {
    enter(control, Stage::Check);
    let opened = source::open(&request.source)?;
    let opened = match &request.reader {
        Some(reader) => (reader.0)(opened).map_err(crate::Error::Format)?,
        None => opened,
    };
    let mut opened = opened;
    // An unsigned executable would install and then never start: it goes in fake-signed, its
    // NPDRM block naming the content id the package is built under (checked again below).
    let signing_id = request.content_id.clone().or_else(|| {
        source::read_small(
            opened.as_mut(),
            "sce_sys/param.json",
            source::MAX_PARAM_BYTES,
        )
        .ok()
        .and_then(|p| source::content_id(&p))
    });
    let signing_id = signing_id.filter(|id| id.len() == 36 && content_id_is_plain(id));
    let (mut tree, signing) = crate::fself::wrap_with(opened, signing_id.as_deref());
    if let Some(line) = signing.describe() {
        progress(&line);
    }
    let mut files: Vec<SourceFile> = tree.files().to_vec();
    if files.is_empty() {
        return format_err(format!("{} has no files", tree.describe()));
    }
    // Leftovers of an earlier build stay out of this one (see `sdk_rules`). In an Unreal game,
    // what a run left in its `Saved` folders stays out too, empty folders included.
    let unreal = sdk_rules::is_unreal_game(files.iter().map(|f| f.path.as_str()));
    let empty_dirs: Vec<String> = tree
        .empty_dirs()
        .iter()
        .filter(|d| {
            let why = if unreal {
                sdk_rules::unreal_saved(d)
            } else {
                None
            };
            if let Some(why) = why {
                progress(&format!("leaving out {d}/ ({why})"));
            }
            why.is_none()
        })
        .cloned()
        .collect();
    let before = files.len();
    files.retain(|f| {
        match sdk_rules::excluded(&f.path).or_else(|| {
            if unreal {
                sdk_rules::unreal_saved(&f.path)
            } else {
                None
            }
        }) {
            Some(why) => {
                progress(&format!("leaving out {} ({why})", f.path));
                false
            }
            None => true,
        }
    });
    if files.len() != before {
        progress(&format!(
            "left out {} generated or stale file(s)",
            before - files.len()
        ));
    }
    let left_out_languages =
        leave_out_languages(&mut files, &request.leave_out_languages, progress)?;
    // A package the console can't open for its size is refused here, before the walk below
    // reads a byte of the game (on a large game that walk alone takes minutes).
    let early_param =
        source::read_small(tree.as_mut(), "sce_sys/param.json", source::MAX_PARAM_BYTES)
            .unwrap_or_default();
    let param_sizes = package_limit::param_sizes(&early_param);
    let required_fw = source::parse_param_json(&early_param)
        .as_ref()
        .and_then(firmware_version)
        .and_then(|v| package_limit::Firmware::parse(&v));
    let fit_of = |package: u64, estimated: bool| {
        package_limit::check(
            package,
            estimated,
            request.size_target.target,
            request.size_target.console,
            required_fw,
            &param_sizes,
        )
    };
    let compressing = request.kraken
        && request.level != crate::kraken::Level::Stored
        && std::env::var("PS5UPLOAD_FPKG_KRAKEN_STORE").as_deref() != Ok("1");
    let mut notes: Vec<String> = Vec::new();
    {
        let early = plan::build_tree(&files, &empty_dirs, request.kraken)?;
        let stored = estimate_size(&early)?;
        let stored = stored + package_limit::container_allowance(stored / BLOCK);
        let fit = fit_of(stored, false);
        if let Some(refusal) = fit.refusal {
            if !compressing {
                return format_err(refusal);
            }
            // Compressed, it may yet fit: a sample of its blocks says how far it shrinks. Only
            // a clear miss is refused now; the size once compressed is checked again exactly.
            progress("sampling how far the game compresses, for the size check");
            let ratio = sampled_ratio(tree.as_mut(), &files, request.level)?;
            let estimate = (stored as f64 * ratio) as u64;
            let fit = fit_of(estimate, true);
            if let (Some(refusal), Some(limit)) = (fit.refusal, fit.limit) {
                if estimate as f64 > limit.max_package as f64 * 1.03 {
                    return format_err(refusal);
                }
            }
        }
        // A package that fits gets its notes (older firmware) once its size is exact, below.
        if let Some(limit) = fit.limit {
            progress(&format!(
                "size check: {} GiB uncompressed, {} GiB the most PS5 firmware {} opens",
                package_limit::gib(stored),
                package_limit::gib(limit.max_package),
                limit.band.describe(),
            ));
        }
    }
    let readiness = source::readiness(tree.as_mut());
    // Only what this package will carry: `tree` is the game as it is packaged, so a game still
    // in packs here keeps its own `ampr_emu.index`, and any other gets one generated below. A
    // stale index that is about to be replaced is no warning.
    let packs_kept = source::packed_kind(tree.as_mut()).ok().flatten().is_some();
    let mut warnings: Vec<String> = readiness
        .warnings()
        .filter(|c| source::applies::to_output(c.applies_to, packs_kept))
        .map(|c| format!("{}: {}", c.name, c.detail))
        .collect();
    let param_json =
        source::read_small(tree.as_mut(), "sce_sys/param.json", source::MAX_PARAM_BYTES)
            .unwrap_or_default();
    // A "free" or "upgradable" DRM value makes the console show a lock and refuse to start
    // the title, so the package carries "standard". The user's file is untouched: the
    // rewritten bytes are served in its place, and the file list's size for it is adjusted
    // so the plan lays out what the package will actually carry.
    let param_json = source::drm_rewrite(&param_json).unwrap_or(param_json);
    let param_json = source::launch_rewrite(&param_json).unwrap_or(param_json);
    let content_id = match &request.content_id {
        Some(id) => id.clone(),
        None => source::content_id(&param_json).ok_or_else(|| {
            crate::Error::Format(format!(
                "{} has no content id in sce_sys/param.json; pass one explicitly",
                tree.describe()
            ))
        })?,
    };
    if content_id.len() != 36 {
        return format_err(format!(
            "content id {content_id:?} is {} characters, not 36",
            content_id.len()
        ));
    }
    if !content_id_is_plain(&content_id) {
        return format_err(format!(
            "content id {content_id:?} has characters a content id never has \
             (only letters, digits, - and _)"
        ));
    }
    // The packaged copy has to name the id the package is built under, both in `contentId`
    // (the console checks it against the transfer's own) and in `titleId` (which it reads at
    // GetRawContentInfo). A source that says something else is the ordinary case for a rename.
    let param_json = source::content_id_rewrite(&param_json, &content_id).unwrap_or(param_json);
    // Written into the install metadata, where the console compares it against its own
    // firmware and refuses the package when the console is older (0x80a3000d).
    let param_json = match request.firmware.as_deref() {
        Some(version) => {
            let word = source::firmware_word(version).ok_or_else(|| {
                crate::Error::Format(format!(
                    "{version:?} is not a firmware version: use one like 5.10 or \
                     0x0510000000000000"
                ))
            })?;
            source::firmware_rewrite(&param_json, &word).unwrap_or(param_json)
        }
        None => param_json,
    };
    // Executables some dumpers leave malformed are served repaired (see `self_repair`).
    let mut repairs: std::collections::HashMap<String, (self_repair::SelfRepair, u64)> =
        std::collections::HashMap::new();
    // This walk opens every file of the game; on a big title on Windows (where each open is
    // slow) it took ~14 minutes with the stage showing nothing (a 156 GiB Ghost of Yotei
    // report read as "stuck at Check source"). Report how far it got, as the share of the
    // game's bytes walked, the unit the stage row already shows; a folder reads the headers
    // several files at a time (`read_heads`), which hides most of the per-open cost.
    let walk_total: u64 = files.iter().map(|f| f.size).sum();
    // A backport's `fakelib/` holds newer system libraries the game loads in place of the
    // console's own; working releases ship some with the PS4 signature, and every one of
    // them is used exactly as shipped. Rewriting them is not a repair.
    let checked: Vec<usize> = (0..files.len())
        .filter(|&i| files[i].size >= 0x20 && !is_fakelib(&files[i].path))
        .collect();
    let checked_paths: Vec<String> = checked.iter().map(|&i| files[i].path.clone()).collect();
    // Bytes walked once the first `n` checked files are read (plus the skipped ones before
    // them), so the bar moves the way the old one-by-one walk did.
    let mut walked_upto: Vec<u64> = Vec::with_capacity(checked.len() + 1);
    {
        let mut acc = 0u64;
        let mut next = 0usize;
        walked_upto.push(0);
        for &i in &checked {
            while next <= i {
                acc = acc.saturating_add(files[next].size);
                next += 1;
            }
            walked_upto.push(acc);
        }
    }
    let heads = {
        let mut last_report = std::time::Instant::now();
        let bytes_cb = &mut control.bytes;
        let cancel = control.cancel;
        let mut on_progress = |n: usize| -> bool {
            if last_report.elapsed() >= std::time::Duration::from_millis(250) {
                last_report = std::time::Instant::now();
                if let Some(cb) = bytes_cb.as_deref_mut() {
                    cb(walked_upto[n.min(checked.len())], walk_total);
                }
            }
            !crate::workshop::checkpoint_opt(cancel)
        };
        tree.read_heads(&checked_paths, 0x20, &mut on_progress)?
    };
    for (&i, header) in checked.iter().zip(heads.iter()) {
        let f = &mut files[i];
        let path = f.path.clone();
        let mut read = |offset: u64, len: usize| tree.read_range(&path, offset, len);
        if let Some(repair) = self_repair::plan(header, f.size, &mut read) {
            progress(&format!("repairing {}: {}", f.path, repair.describe()));
            repairs.insert(f.path.clone(), (repair, f.size));
            f.size = repair.new_size(f.size);
        }
    }
    // The declared size class, from everything but `param.json` itself.
    let unpacked: u64 = files
        .iter()
        .filter(|f| f.path != "sce_sys/param.json")
        .map(|f| f.size)
        .sum();
    let param_json = match sdk_rules::size_class_rewrite(&param_json, unpacked, files.len() as u64)
    {
        Ok(Some((rewritten, what))) => {
            progress(&format!("size class: {what}"));
            rewritten
        }
        Ok(None) => param_json,
        Err(e) => return format_err(e),
    };
    // `PS5UPLOAD_FPKG_PARAM_FILE` packages that exact param.json instead, e.g. one taken from a
    // known-good release of the same title, whose edits (sdkVersion, userDefinedParam*) the
    // game may depend on. Its content id must still match the package's.
    let param_json = match std::env::var_os("PS5UPLOAD_FPKG_PARAM_FILE") {
        Some(p) if !p.is_empty() => {
            let replaced = std::fs::read(&p)?;
            if source::content_id(&replaced).as_deref() != Some(content_id.as_str()) {
                return format_err(format!(
                    "{} names a different content id than {content_id}",
                    std::path::Path::new(&p).display()
                ));
            }
            progress(&format!(
                "param.json taken from {}",
                std::path::Path::new(&p).display()
            ));
            replaced
        }
        _ => param_json,
    };
    if let Some(entry) = files.iter_mut().find(|f| f.path == "sce_sys/param.json") {
        entry.size = param_json.len() as u64;
    }
    if !files.iter().any(|f| f.path == "eboot.bin") {
        return format_err("the source has no eboot.bin");
    }
    let content_version = source::content_version_word(&param_json).unwrap_or(0);
    // The container's payloads, read once: the streaming arm hands them to the writer,
    // and reading them here keeps the source free for the range reader below.
    let mut small = |path: &str| source::read_small(tree.as_mut(), path, source::MAX_ARTWORK_BYTES);
    let icon_png = small("sce_sys/icon0.png").unwrap_or_default();
    let icon_dds = small("sce_sys/icon0.dds").unwrap_or_default();
    // Only files still in the package: an excluded one must not reappear in the container.
    let mut extras = cnt_write::presentation_extras(&mut |path| {
        sizes_of(&files, path).and_then(|_| small(path).ok())
    });
    // The dump's own title and NP binding files, as protected entries (see `PROTECTED`). They
    // stay in the image too; the container copy is what the console's launch checks read.
    extras.extend(cnt_write::protected_extras(&mut |path| {
        sizes_of(&files, path).and_then(|_| small(path).ok())
    }));
    // The debug license the console's launch checks need (see `license`), generated for this
    // content id. A dump's own license files are never used: they belong to another console.
    extras.extend(cnt_write::license_extras(&content_id));
    // The game's own languages. Its dump's PlayGo scenario and chunk table are left out of the
    // image above, but what they say about languages is the game's (and, for a game with more
    // than one play mode, its scenarios and chunks: see `own_layout` below). Packages used to declare
    // all 31 languages for a game that has neither file, and the console then listed a language
    // pack for each one (#939).
    let mut own = |name: &str| {
        source::read_small(tree.as_mut(), name, source::MAX_PARAM_BYTES).unwrap_or_default()
    };
    let own_scenario = own("sce_sys/playgo-scenario.json");
    let own_chunks = own("sce_sys/playgo-chunk.dat");
    let game_languages = cnt_write::game_languages(&own_scenario, &own_chunks, &param_json);
    progress(&languages_line(
        request.language.as_deref(),
        &game_languages,
    ));
    // A game with more than one play mode keeps its own scenarios and chunks (see
    // `playgo::OwnLayout`): with the one scenario the generated layout declares, its second
    // mode black-screens or closes (#1122).
    let own_layout = match crate::playgo::own_play_modes(
        &own_scenario,
        &own_chunks,
        files.iter().map(|f| f.path.as_str()),
    ) {
        Ok(Some(mut own)) => {
            if request.language.is_some() {
                let (declared, _) =
                    cnt_write::declared_languages(request.language.as_deref(), &game_languages);
                own.declare_languages(&declared);
            }
            progress(&format!(
                "PlayGo: keeping the game's own {} play modes and {} chunks",
                own.scenarios.len(),
                own.chunk_count()
            ));
            Some(own)
        }
        Ok(None) => None,
        Err(why) => {
            progress(&format!("PlayGo: {why}; packaging one play mode"));
            None
        }
    };
    extras.push(match &own_layout {
        Some(_) => cnt_write::own_scenario_extra(
            &own_scenario,
            request.language.as_deref(),
            &game_languages,
        ),
        None => cnt_write::playgo_scenario_extra(request.language.as_deref(), &game_languages),
    });
    // Every PlayGo chunk the game may ask about has to exist (see `playgo::chunks_for_game`), and
    // a game declares at least `playgo::GAME_MIN_CHUNKS` (#1122). A game keeping its own layout
    // declares exactly its own chunks: every chunk its play modes name is one of them.
    let playgo_chunks = match &own_layout {
        Some(own) => own.chunk_count(),
        None => crate::playgo::chunks_for_request(
            request.playgo_chunks,
            &own_chunks,
            files.iter().map(|f| f.path.as_str()),
        ),
    };
    // A 1 MiB placeholder of zeros per chunk past 0 (see `playgo::placeholders`): the console
    // treats a chunk with no data as not installed. Their bytes are generated, never read from
    // the source; a source's own files of those names (an earlier build's) give way to them.
    let mut placeholder_paths: std::collections::HashSet<String> = std::collections::HashSet::new();
    if playgo_chunks > 1 {
        // The game's own chunks carry their own languages; the placeholders then name none.
        let (declared, _) = match &own_layout {
            Some(_) => (Vec::new(), ""),
            None => cnt_write::declared_languages(request.language.as_deref(), &game_languages),
        };
        let before = files.len();
        files.retain(|f| !crate::playgo::is_placeholder(&f.path));
        if files.len() != before {
            progress(&format!(
                "replacing {} PlayGo placeholder file(s) of an earlier build",
                before - files.len()
            ));
        }
        for path in crate::playgo::placeholders(playgo_chunks, &declared) {
            files.push(SourceFile {
                path: path.clone(),
                size: crate::playgo::PLACEHOLDER_LEN,
            });
            placeholder_paths.insert(path);
        }
        progress(&format!(
            "PlayGo: {playgo_chunks} chunks, each past the first holding a 1 MiB placeholder"
        ));
    }
    // What the container now carries, the image leaves out (see `CONTAINER_ONLY`).
    let mut carried: std::collections::HashSet<&str> = cnt_write::PRESENTATION
        .iter()
        .filter(|(id, _, _)| extras.iter().any(|e| e.id == *id))
        .map(|(_, path, _)| *path)
        .collect();
    if !icon_png.is_empty() {
        carried.insert("sce_sys/icon0.png");
    }
    if !icon_dds.is_empty() {
        carried.insert("sce_sys/icon0.dds");
    }
    files.retain(|f| {
        !(cnt_write::CONTAINER_ONLY.contains(&f.path.as_str()) && carried.contains(f.path.as_str()))
    });
    let time = request.time.unwrap_or_else(now);
    // A libSceAmpr title looks its files up through `ampr_emu.index` at the image root (see
    // `ampr_index`), and `ampr_emu` trusts its sizes. It is always generated from exactly the
    // files packaged: a dump's own copy lists the folder as it was, before the param.json
    // rewrite, executable repairs, left-out files and the icons the container carries. An
    // packed source's is the exception (`source::packed_kind`, LZ4 or zstd packs): it lists the
    // files inside the packs, which are not on disk to list, so it goes in byte for byte.
    let mut generated: std::collections::HashMap<String, Vec<u8>> =
        std::collections::HashMap::new();
    let dump_index = files
        .iter()
        .any(|f| f.path.eq_ignore_ascii_case(AMPR_INDEX));
    if let Some(packs) = source::packed_kind(tree.as_mut())? {
        let at = files
            .iter()
            .find(|f| f.path.eq_ignore_ascii_case(AMPR_INDEX))
            .map(|f| f.path.clone());
        let readable = match at {
            Some(path) => crate::ampr_index::parse(&source::read_small(
                tree.as_mut(),
                &path,
                source::MAX_INDEX_BYTES,
            )?)
            .is_some(),
            None => false,
        };
        if !readable {
            return format_err(format!(
                "{} holds {packs} packs but no readable {AMPR_INDEX}, the one list of the \
                 files inside them, so a package can't be made from it",
                tree.describe()
            ));
        }
        progress(&format!(
            "keeping the {packs}-packed game's {AMPR_INDEX}: it has to match the packs"
        ));
    } else if dump_index || source::imports_ampr(tree.as_mut(), "eboot.bin") {
        files.retain(|f| !f.path.eq_ignore_ascii_case(AMPR_INDEX));
        let mut listed: Vec<(String, u64)> =
            files.iter().map(|f| (f.path.clone(), f.size)).collect();
        // The plan adds a keystone when the source has none; it is in the image, so listed.
        if !files.iter().any(|f| f.path == plan::KEYSTONE) {
            listed.push((plan::KEYSTONE.to_string(), plan::KEYSTONE_LEN));
        }
        let index = crate::ampr_index::build(&listed, time.0).map_err(crate::Error::Format)?;
        progress(&format!(
            "{} {AMPR_INDEX} for libSceAmpr ({} files)",
            if dump_index {
                "regenerating"
            } else {
                "generating"
            },
            listed.len()
        ));
        files.push(SourceFile {
            path: AMPR_INDEX.to_string(),
            size: index.len() as u64,
        });
        generated.insert(AMPR_INDEX.to_string(), index);
    }
    // A plaintext package carries the marker where a native one carries its random seed, so the
    // slot and the mode can never disagree and `request.seed` only has meaning in the native mode.
    let seed = match request.image_mode {
        crate::ImageMode::PlaintextNoAuth => crate::PLAINTEXT_MARKER,
        crate::ImageMode::Native => request.seed.unwrap_or_else(random_seed),
    };

    enter(control, Stage::Plan);
    progress(&format!("planning {}", tree.describe()));
    let mut plan = plan::build_tree(&files, &empty_dirs, request.kraken)?;
    plan.mark_modules(|path| {
        tree.read_range(path, 0, 4)
            .is_ok_and(|head| plan::is_module_header(&head))
    });
    // Refuse an over-large source here, before a single byte is read.
    if plan.ndblock > outer_write::max_inner_blocks() {
        return format_err(format!(
            "{} needs an inner image of {} blocks ({:.1} GiB); this writer covers {:.1} GiB \
             until the double-indirect outer slot is verified",
            tree.describe(),
            plan.ndblock,
            (plan.ndblock * BLOCK) as f64 / (1u64 << 30) as f64,
            (outer_write::max_inner_blocks() * BLOCK) as f64 / (1u64 << 30) as f64,
        ));
    }
    let sizes: std::collections::HashMap<&str, u64> =
        files.iter().map(|f| (f.path.as_str(), f.size)).collect();
    let cancelled = || crate::workshop::checkpoint_opt(control.cancel);

    // Refuse before the first write rather than fill the disk and fail halfway: a game
    // package is as large as the game.
    let planned = estimate_size(&plan)?;
    if let Some(free) = free_bytes(&request.output_dir) {
        if let Some(message) = shortfall(free, planned + planned / 100) {
            return format_err(format!("{}: {message}", request.output_dir.display()));
        }
    }
    let stem = request
        .file_name
        .clone()
        .unwrap_or_else(|| content_id.clone());
    std::fs::create_dir_all(&request.output_dir)
        .map_err(|e| crate::Error::Format(crate::finish::write_error(&request.output_dir, &e)))?;
    let final_path = request.output_dir.join(format!("{stem}.pkg"));
    let partial = request.output_dir.join(format!("{stem}.pkg.partial"));
    if final_path.exists() || partial.exists() {
        return format_err(format!(
            "output already exists: {} or {}; choose another output folder or name",
            final_path.display(),
            partial.display()
        ));
    }
    // The `.partial` goes on every way out but success: a write or verify error, a failed
    // rename, a cancel, a panic. It is armed only once this build has created it.
    let mut leftover = Leftover(None);

    let written = match mode {
        Mode::Streaming => {
            // Read too: a compressed image is written in place and read back for its digests.
            let mut file = std::fs::OpenOptions::new()
                .read(true)
                .write(true)
                .create_new(true)
                .open(&partial)
                .map_err(|e| crate::Error::Format(crate::finish::write_error(&partial, &e)))?;
            leftover.0 = Some(partial.clone());
            let mut read_range = |path: &str, offset: u64, len: usize| -> Result<Vec<u8>> {
                if !sizes.contains_key(path) {
                    return format_err(format!(
                        "the plan asked for {path}, which is not in the source"
                    ));
                }
                if len == 0 {
                    return Ok(Vec::new());
                }
                if path == "sce_sys/param.json" {
                    let at = (offset as usize).min(param_json.len());
                    return Ok(param_json[at..(at + len).min(param_json.len())].to_vec());
                }
                if placeholder_paths.contains(path) {
                    let left = crate::playgo::PLACEHOLDER_LEN.saturating_sub(offset);
                    return Ok(vec![0u8; (len as u64).min(left) as usize]);
                }
                if let Some(bytes) = generated.get(path) {
                    let at = (offset as usize).min(bytes.len());
                    return Ok(bytes[at..(at + len).min(bytes.len())].to_vec());
                }
                if let Some((repair, original)) = repairs.get(path) {
                    let mut read = |o: u64, l: usize| tree.read_range(path, o, l);
                    return repair.read(*original, offset, len, &mut read);
                }
                tree.read_range(path, offset, len)
            };
            let mut bytes = |done: u64, total: u64| {
                if let Some(f) = control.bytes.as_deref_mut() {
                    f(done, total);
                }
            };
            let mut stage = |s: Stage| {
                if let Some(f) = control.stage.as_deref_mut() {
                    f(s);
                }
            };
            let mut p = stream::Progress {
                phase: progress,
                bytes: &mut bytes,
                stage: &mut stage,
            };
            let idle = std::sync::atomic::AtomicBool::new(false);
            let cancel = control.cancel.unwrap_or(&idle);
            // The package's size once compressed, exactly: the last word on whether it fits.
            let found = std::cell::RefCell::new(Vec::<String>::new());
            let size_check = |package: u64, index: u64| -> Result<()> {
                let fit = fit_of(package, false);
                if let Some(refusal) = fit.refusal {
                    return format_err(refusal);
                }
                found.borrow_mut().extend(fit.note);
                found.borrow_mut().extend(package_limit::index_note(index));
                Ok(())
            };
            let stream_request = stream::StreamRequest {
                plan: &plan,
                passcode: &request.passcode,
                seed,
                image_mode: request.image_mode,
                time,
                content_id: &content_id,
                content_version,
                // The range reader keeps a borrow of it for the file's bytes.
                param_json: param_json.clone(),
                icon_png,
                icon_dds,
                extras,
                playgo_chunks,
                playgo_own: own_layout.clone(),
                kraken_spool: request.kraken.then(|| spool_for(&partial)),
                level: request.level,
                metadata_codec: request.metadata_codec,
                size_check: Some(&size_check),
            };
            // A separate spool is only ever scratch, whatever happens to the build.
            let _spool = Leftover(match &stream_request.kraken_spool {
                Some(stream::KrakenSpool::File(spool)) => Some(spool.clone()),
                _ => None,
            });
            let streamed =
                stream::write_package(&mut file, &stream_request, &mut read_range, &mut p, cancel)?;
            notes.extend(found.into_inner());
            (streamed.size, streamed.layout_index)
        }
        Mode::InMemory => {
            if cancelled() {
                return format_err("the build was cancelled");
            }
            let mut read = |path: &str| -> Result<Vec<u8>> {
                match sizes.get(path) {
                    Some(0) => Ok(Vec::new()),
                    Some(_) if path == "sce_sys/param.json" => Ok(param_json.clone()),
                    Some(_) if generated.contains_key(path) => Ok(generated[path].clone()),
                    Some(&size) if placeholder_paths.contains(path) => Ok(vec![0u8; size as usize]),
                    Some(&size) => match repairs.get(path) {
                        Some((repair, original)) => {
                            let mut read = |o: u64, l: usize| tree.read_range(path, o, l);
                            repair.read(*original, 0, size as usize, &mut read)
                        }
                        None => tree.read(path),
                    },
                    None => format_err(format!(
                        "the plan asked for {path}, which is not in the source"
                    )),
                }
            };
            enter(control, Stage::Compress);
            enter(control, Stage::Write);
            progress("writing the inner image");
            let inner = inner::write_with(
                &plan,
                &request.passcode,
                &mut read,
                crate::stream::image_time(request.image_mode, time),
                request.metadata_codec,
            )?;
            progress("writing the layout");
            let inner_blocks = inner.disk_blocks();
            let naps = naps::build_with_meta(
                inner.image.len() as u64,
                plan.ndblock,
                &inner.afid_files,
                plan.data_end,
                plan.meta_base,
                &inner.metadata.blocks,
                request.metadata_codec.compression_type(),
            )?;
            progress("writing the outer image");
            let outer = outer_write::write(
                &inner.image,
                &naps,
                seed,
                request.image_mode,
                &content_id,
                &request.passcode,
                crate::stream::image_time(request.image_mode, time),
            )?;
            let game_digest = outer.plaintext_digests[outer.superblock_block as usize];
            let cnt_offset = BLOCK + outer.image.len() as u64;
            // `0xA0` carries the mount's size; `0x90` the stored image's, which the outer PFS and
            // the container both follow.
            let inner_size = plan.ndblock * BLOCK;
            let fih = fih_write::write(&FihParams {
                outer_size: outer.image.len() as u64,
                superblock_block: outer.superblock_block,
                game_digest,
                cnt_offset,
                naps: &naps,
                inner_size,
                meta_base: plan.meta_base,
                inner_blocks: inner_blocks as u32,
                content_inodes: plan.content_inodes,
                content_version,
                app_file_count: plan.app_file_count,
                flt_count: u32::from(!plan.flt_apr.is_empty()) + 1,
            });

            progress("writing the container");
            let outer_size = outer.image.len() as u64;
            let playgo = crate::playgo::build_with(
                &content_id,
                &plan.mount_files(),
                cnt_offset,
                playgo_chunks,
                own_layout.as_ref(),
            )?;
            let cnt = cnt_write::write(&CntParams {
                content_id: &content_id,
                param_json: &param_json,
                icon_png: &icon_png,
                icon_dds: &icon_dds,
                extras: &extras,
                playgo_chunk: &playgo.chunk_dat,
                playgo_hash_table: &playgo.hash_table,
                playgo_ficm: &playgo.ficm,
                imagedigs: &outer.plaintext_digests,
                game_digest,
                fih_block: &fih,
                outer_size,
                cnt_offset,
                seed,
                passcode: &request.passcode,
                content_type: cnt_write::content_class(&param_json, plan.has_eboot()).0,
                drm_type: crate::cnt_write::drm_type_override()
                    .unwrap_or(crate::cnt_write::LICENSED_DRM_TYPE),
                content_flags: cnt_write::content_class(&param_json, plan.has_eboot()).1,
                inner_size,
            })?;

            progress("writing the install metadata");
            let mut mount_image =
                Vec::with_capacity((cnt_offset + cnt.bytes.len() as u64) as usize);
            mount_image.extend_from_slice(&fih);
            mount_image.extend_from_slice(&outer.image);
            mount_image.extend_from_slice(&cnt.bytes);
            let crc = si_write::chunk_crc(&mount_image);
            let inner_files = plan.inner_files();
            let meta_18 = si_write::naps_meta_18(
                inner_size,
                &si_write::InnerDigests::of_image(&inner.image, &inner.afid_files),
                // The metric blob describes the metadata region's logical bytes, not the container
                // the image stores there.
                &inner.metadata.plain,
                &inner_files,
                plan.data_end,
                plan.meta_base,
                &game_digest,
            )?;
            let meta_300 = si_write::naps_meta_300(inner_size);
            let outer_layout = outer_write::layout(inner_blocks, naps.len() as u64)?;
            let sb_at = outer.superblock_block as usize * BLOCK as usize;
            let manifest = pfsimage::build(&pfsimage::ManifestParams {
                facts: &cnt.facts,
                content_id: &content_id,
                content_type: cnt_write::content_class(&param_json, plan.has_eboot()).0,
                param_json: &param_json,
                content_version,
                cnt_offset,
                si_offset: cnt_offset + cnt.facts.container_size,
                outer_size,
                inner_size,
                seed,
                game_digest,
                icv: outer_write::superblock_icv(&outer.image[sb_at..sb_at + BLOCK as usize]),
                playgo: &playgo,
                outer: &outer_layout,
                naps_len: naps.len() as u64,
                plan: &plan,
            });
            let members = vec![
                ("common/etc/naps_meta_18.dat".to_string(), meta_18),
                ("common/etc/naps_meta_300.dat".to_string(), meta_300.clone()),
                ("common/etc/naps_meta_301.dat".to_string(), meta_300.clone()),
                ("common/etc/naps_meta_302.dat".to_string(), meta_300.clone()),
                ("common/etc/naps_meta_308.dat".to_string(), meta_300),
                ("common/etc/pfsimage.xml".to_string(), manifest),
                (
                    "common/etc/playgo-chunk.dat".to_string(),
                    playgo.chunk_dat.clone(),
                ),
                (format!("config/{content_id}/playgo-chunk.crc"), crc),
            ];
            let si = si_write::zip(&members, time);

            progress("writing the package");
            {
                use std::io::Write;
                let mut out = std::fs::OpenOptions::new()
                    .write(true)
                    .create_new(true)
                    .open(&partial)
                    .map_err(|e| crate::Error::Format(crate::finish::write_error(&partial, &e)))?;
                leftover.0 = Some(partial.clone());
                out.write_all(&fih)?;
                out.write_all(&outer.image)?;
                out.write_all(&cnt.bytes)?;
                out.write_all(&si)?;
                ps5upload_pkg::durable::sync_all(&out)?;
            }
            let total = cnt_offset + cnt.bytes.len() as u64 + si.len() as u64;
            notes.extend(fit_of(total, false).note);
            notes.extend(package_limit::index_note(naps.len() as u64));
            (total, naps.len() as u64)
        }
    };
    let (written, layout_index) = written;
    for note in notes {
        progress(&format!("warning: {note}"));
        warnings.push(note);
    }

    enter(control, Stage::Verify);
    match control.sample {
        Some(seed) => progress(&format!(
            "verifying (fast: sampled blocks, seed {seed}, policy {})",
            crate::sample::POLICY
        )),
        None => progress("verifying"),
    }
    // The streaming verifier reads the package block by block, so the self-check of a
    // 155 GB package does not need 155 GB of memory.
    let mut verify_bytes = |done: u64, total: u64| {
        if let Some(f) = control.bytes.as_deref_mut() {
            f(done, total);
        }
    };
    // Stop ends the read-back as it does the write (a 155 GB package takes minutes to check).
    let report = match verify::verify_streaming_controlled(
        &partial,
        &request.passcode,
        control.sample,
        control.cancel,
        &mut verify_bytes,
    ) {
        Ok(report) => report,
        Err(e) => {
            // Stopped by the user: the package goes, as it does when the write is stopped. A
            // read-back that could not run (a read error, say) proves nothing against a package
            // that took hours to write: it is kept, to be checked again (#1002).
            let stopped = control
                .cancel
                .is_some_and(|c| c.load(std::sync::atomic::Ordering::Relaxed));
            if !stopped && verify::written_in_full(&partial) {
                leftover.keep();
                return format_err(format!(
                    "the package was written but could not be checked ({e}). It is kept as {}: \
                     check it again on the Convert screen",
                    partial.display()
                ));
            }
            return Err(e);
        }
    };
    if !report.ok() {
        return format_err(format!("the built package failed verification:\n{report}"));
    }
    // Written and verified: from here the `.partial` is never removed. A rename that still
    // fails after its retries leaves it for the user to rename, and so does a file that took
    // the name while the package was being made (hours of work are not thrown away for it).
    leftover.keep();
    if final_path.exists() {
        return format_err(crate::finish::kept_message(
            &partial,
            &final_path,
            &"a file with that name appeared during the conversion",
        ));
    }
    if let Err(e) = crate::finish::rename(&partial, &final_path) {
        return format_err(crate::finish::kept_message(&partial, &final_path, &e));
    }
    let size = std::fs::metadata(&final_path)?.len();
    debug_assert_eq!(size, written);
    progress("done");
    Ok(BuildReport {
        path: final_path,
        size,
        content_id,
        verify: report,
        warnings,
        layout_index,
        left_out_languages,
    })
}

/// Drops the files of the languages `asked` names from `files`, with a line per language and
/// a total; the total is returned for the report. Nothing asked, nothing is looked at.
fn leave_out_languages(
    files: &mut Vec<SourceFile>,
    asked: &[String],
    progress: &mut dyn FnMut(&str),
) -> Result<Option<String>> {
    if asked.is_empty() {
        return Ok(None);
    }
    let codes = crate::languages::known_codes(asked).map_err(crate::Error::Format)?;
    if codes.is_empty() {
        return Ok(None);
    }
    for code in &codes {
        let one = crate::languages::matching(files, std::slice::from_ref(code));
        let bytes: u64 = one.iter().map(|f| f.size).sum();
        progress(&format!(
            "leaving out {}: {} file(s), {}",
            crate::languages::name_of(code).unwrap_or(code),
            one.len(),
            crate::languages::human(bytes)
        ));
    }
    let left = crate::languages::matching(files, &codes);
    let line = crate::languages::summary(&left, &codes);
    files.retain(|f| !crate::languages::is_left_out(&f.path, &codes));
    if files.is_empty() {
        return format_err("leaving out those languages would leave no files");
    }
    progress(&line);
    Ok(Some(line))
}

/// The name a build's `<name>.pkg.partial` gets once it is checked, or `None` for any other
/// file name.
pub fn final_name_of(partial: &Path) -> Option<PathBuf> {
    let name = partial.file_name()?.to_str()?;
    let cut = name.len().checked_sub(".partial".len())?;
    let (stem, tail) = (name.get(..cut)?, name.get(cut..)?);
    (tail.eq_ignore_ascii_case(".partial") && stem.to_ascii_lowercase().ends_with(".pkg"))
        .then(|| partial.with_file_name(stem))
}

/// The last step of a build on its own: reads back a package that was written to its end but
/// never checked (the build stopped during its read-back, #1002), and gives it its name. The
/// file is never removed here, whatever the check finds: writing it again takes hours, and
/// deleting it is the user's choice.
pub fn finish_written(
    partial: &Path,
    passcode: &str,
    sample: Option<u64>,
    cancel: Option<&std::sync::atomic::AtomicBool>,
    bytes: &mut dyn FnMut(u64, u64),
) -> Result<BuildReport> {
    let Some(final_path) = final_name_of(partial) else {
        return format_err(format!(
            "{} is not an unfinished package of a build",
            partial.display()
        ));
    };
    if !verify::written_in_full(partial) {
        return format_err(format!(
            "{} was not written to its end, so it cannot be checked and finished",
            partial.display()
        ));
    }
    if final_path.exists() {
        return format_err(format!("{} already exists", final_path.display()));
    }
    let report = verify::verify_streaming_controlled(partial, passcode, sample, cancel, bytes)?;
    if !report.ok() {
        return format_err(format!(
            "the package failed verification, and is kept as {}:\n{report}",
            partial.display()
        ));
    }
    if final_path.exists() {
        return format_err(format!("{} already exists", final_path.display()));
    }
    if let Err(e) = crate::finish::rename(partial, &final_path) {
        return format_err(crate::finish::kept_message(partial, &final_path, &e));
    }
    let size = std::fs::metadata(&final_path)?.len();
    Ok(BuildReport {
        path: final_path,
        size,
        content_id: report.content_id.clone(),
        verify: report,
        warnings: Vec::new(),
        layout_index: 0,
        left_out_languages: None,
    })
}

/// The package's size before it is written: the header block, the outer image the layout
/// fixes, and a couple of megabytes for the container and the install metadata.
pub fn estimate_size(plan: &Plan) -> Result<u64> {
    // The descriptor's length is not known until it is built, so the guard allows for the
    // largest one a dinode can point at: an over-estimate only makes the free-space check
    // stricter, which is the safe direction for a build that must not run out of room.
    let outer = outer_write::layout(plan.ndblock, outer_write::DIRECT_SLOTS as u64 * BLOCK)?
        .ndblock
        * BLOCK;
    Ok(BLOCK + outer + 2 * 1024 * 1024)
}

/// Bytes available to this process on the volume holding `path`. `None` where the platform
/// does not say — the build then proceeds and the caller is told nothing about space.
#[cfg(unix)]
pub fn free_bytes(path: &Path) -> Option<u64> {
    use std::os::unix::ffi::OsStrExt;
    // A user may name an output folder that will be created by the build.
    // Check the nearest existing parent so the preflight still catches a full disk.
    let existing = path.ancestors().find(|ancestor| ancestor.exists())?;
    let c = std::ffi::CString::new(existing.as_os_str().as_bytes()).ok()?;
    let mut st: libc::statvfs = unsafe { std::mem::zeroed() };
    if unsafe { libc::statvfs(c.as_ptr(), &mut st) } != 0 {
        return None;
    }
    // `f_bavail`/`f_frsize` are u64 on Linux but u32 on macOS, so the widening cast is
    // necessary on one target and a no-op (which clippy flags) on the other. Keep the
    // cast — it is correct everywhere — and silence the lint on the target where the
    // field is already u64. `saturating_mul` guards the overflow on 32-bit targets.
    #[allow(clippy::unnecessary_cast)]
    Some((st.f_bavail as u64).saturating_mul(st.f_frsize as u64))
}

#[cfg(windows)]
pub fn free_bytes(path: &Path) -> Option<u64> {
    use std::os::windows::ffi::OsStrExt;
    #[link(name = "kernel32")]
    unsafe extern "system" {
        // ULARGE_INTEGER is a u64 in layout.
        fn GetDiskFreeSpaceExW(
            directory: *const u16,
            free_to_caller: *mut u64,
            total: *mut u64,
            total_free: *mut u64,
        ) -> i32;
    }
    let existing = path.ancestors().find(|ancestor| ancestor.exists())?;
    let wide: Vec<u16> = existing.as_os_str().encode_wide().chain(Some(0)).collect();
    let mut free = 0u64;
    // SAFETY: `wide` is NUL-terminated and outlives the call; the null outputs are optional.
    let ok = unsafe {
        GetDiskFreeSpaceExW(
            wide.as_ptr(),
            &mut free,
            std::ptr::null_mut(),
            std::ptr::null_mut(),
        )
    };
    (ok != 0).then_some(free)
}

#[cfg(not(any(unix, windows)))]
pub fn free_bytes(_path: &Path) -> Option<u64> {
    None
}

/// The refusal message a shortfall deserves, or `None` when there is room.
fn shortfall(free: u64, needed: u64) -> Option<String> {
    (free < needed).then(|| {
        format!(
            "only {:.1} GiB free where the package is going, and it needs about {:.1} GiB",
            free as f64 / (1u64 << 30) as f64,
            needed as f64 / (1u64 << 30) as f64,
        )
    })
}

fn sizes_of(files: &[SourceFile], path: &str) -> Option<u64> {
    files.iter().find(|f| f.path == path).map(|f| f.size)
}

fn now() -> (i64, u32) {
    let nanos = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default();
    (nanos.as_secs() as i64, nanos.subsec_nanos())
}

/// The outer PFS seed, from the operating system's randomness.
///
/// This used to read `/dev/urandom`, which does not exist on Windows, so every build there
/// silently took the clock fallback below — two builds started in the same nanosecond window
/// would share a seed. The OS call works on every platform we ship, so the fallback is now
/// genuinely unreachable in practice and remains only so that a build never fails for want of
/// entropy: the seed diversifies the key, it is not itself a secret.
fn random_seed() -> [u8; 16] {
    let mut seed = [0u8; 16];
    if getrandom::fill(&mut seed).is_err() {
        let (secs, nanos) = now();
        seed[..8].copy_from_slice(&secs.to_le_bytes());
        seed[8..].copy_from_slice(&nanos.to_le_bytes());
    }
    seed
}

/// A short summary line for logs.
pub fn summary(report: &BuildReport) -> String {
    format!(
        "{} ({:.1} MiB, {} checks, {})",
        report.path.display(),
        report.size as f64 / (1024.0 * 1024.0),
        report.verify.checks.len(),
        if report.verify.ok() {
            "verified"
        } else {
            "FAILED"
        }
    )
}

/// The end-to-end sanity the caller can rely on: the digest of the finished file.
pub fn package_digest(path: &Path) -> Result<[u8; 32]> {
    Ok(sha3(&std::fs::read(path)?))
}

#[cfg(test)]
mod tests {

    /// Inspect says what a PS4 package is: a game, an update with the game it goes in, an
    /// add-on with or without files; and with an update given, the merged game.
    #[test]
    fn inspect_tells_ps4_kinds_apart() {
        use crate::ps4_pkg::Ps4Kind;
        let dir = crate::test_tmp::temp_path(format!("fpkg-ps4-kinds-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let put = |name: &str| {
            let path = dir.join(format!("{name}.pkg"));
            std::fs::write(&path, crate::ps4_pkg::tests::fixture(name)).unwrap();
            path
        };
        let (game, update, addon, licence) = (
            put("synthetic"),
            put("update"),
            put("addon"),
            put("licence"),
        );

        let g = super::inspect(&game, &dir).unwrap();
        assert_eq!(g.ps4_kind, Some(Ps4Kind::Game));
        assert!(g.ps4_game && g.ps4_merge.is_none());

        let u = super::inspect(&update, &dir).unwrap();
        assert_eq!(u.ps4_kind, Some(Ps4Kind::Patch));
        assert_eq!(u.ps4_title_id.as_deref(), Some("CUSA99990"));
        assert_eq!(u.content_version.as_deref(), Some("01.05"));

        let a = super::inspect(&addon, &dir).unwrap();
        assert_eq!(a.ps4_kind, Some(Ps4Kind::Addon));
        assert_eq!(a.ps4_addon_data, Some(true));
        assert_eq!(a.files, 2);
        assert!(a.ok(), "no game's checks for an add-on: {:?}", a.checks);
        assert_eq!(
            a.content_id.as_deref(),
            Some("UP0000-CUSA99990_00-DLCDATA000000001")
        );
        assert_eq!(a.title.as_deref(), Some("Test Add-on"));

        let l = super::inspect(&licence, &dir).unwrap();
        assert_eq!(l.ps4_addon_data, Some(false));
        assert_eq!(l.files, 0);
        assert!(!l.ok());

        let m = super::inspect_with_update(&game, Some(&update), &dir).unwrap();
        assert_eq!(m.ps4_kind, Some(Ps4Kind::Game));
        assert_eq!(m.content_version.as_deref(), Some("01.05"));
        let merge = m.ps4_merge.expect("merged");
        assert_eq!(merge.game_version, "01.00");
        assert!(super::inspect_with_update(&update, Some(&game), &dir).is_err());
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// A build's `.partial` goes on every way out but success, a panic included; kept, it stays.
    #[test]
    fn a_leftover_is_removed_unless_kept() {
        let dir = crate::test_tmp::temp_path(format!("fpkg-leftover-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let (a, b, c) = (
            dir.join("a.partial"),
            dir.join("b.partial"),
            dir.join("c.partial"),
        );
        for p in [&a, &b, &c] {
            std::fs::write(p, b"x").unwrap();
        }
        drop(super::Leftover(Some(a.clone())));
        assert!(!a.exists());
        let mut kept = super::Leftover(Some(b.clone()));
        kept.keep();
        drop(kept);
        assert!(b.exists());
        let c2 = c.clone();
        let unwound = std::panic::catch_unwind(move || {
            let _guard = super::Leftover(Some(c2));
            panic!("the writer panicked");
        });
        assert!(unwound.is_err());
        assert!(!c.exists(), "removed while unwinding");
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// Two builds of one content id share a `.partial` name; their spools in a shared folder
    /// must not.
    #[test]
    fn spool_names_never_repeat() {
        let partial = std::path::Path::new("/out/UP0000-PPSA01234_00-X.pkg.partial");
        let dir = std::ffi::OsStr::new("/spool");
        let (one, two) = (
            super::spool_path(dir, partial),
            super::spool_path(dir, partial),
        );
        assert_ne!(one, two);
        let name = one.file_name().unwrap().to_string_lossy().into_owned();
        assert!(
            name.starts_with("UP0000-PPSA01234_00-X.pkg.partial."),
            "{name}"
        );
        assert!(name.ends_with(".kraken"), "{name}");
        assert!(one.starts_with("/spool"));
    }

    /// A real Battlefield 6 build (Windows, Balanced): compress 50 min 47 s, write 12 min 11 s,
    /// verify 8 min 31 s — 71 min in all, for 234 GiB into 113.33 GiB. One thread both reads the
    /// source and writes the compressed blocks, so the compress stage costs both in turn (~108 MB/s
    /// of reading plus the package at ~166 MB/s); the encoder, far faster, was never the limit.
    /// The old estimate said 17 min: compression alone, from memory, on every thread at once.
    #[test]
    fn a_build_pays_for_reading_writing_and_every_stage() {
        let gib = |g: f64| (g * 1024.0 * 1024.0 * 1024.0) as u64;
        let secs = build_seconds(gib(234.0), gib(113.33), 234e6, 108e6, 166e6);
        let minutes = secs as f64 / 60.0;
        assert!((68.0..=80.0).contains(&minutes), "{minutes} min");
        // A slow encoder on fast drives: compression is the limit, then the write and verify.
        let (total, package) = (gib(10.0), gib(5.0));
        let cpu_bound = build_seconds(total, package, 20e6, 1e9, 1e9);
        let expect = total as f64 / 20e6 + 2.0 * package as f64 / 1e9;
        assert_eq!(cpu_bound, expect.ceil() as u64);
        // Nothing to do still takes a moment.
        assert_eq!(build_seconds(0, 0, 1.0, 1.0, 1.0), 1);
    }

    #[test]
    fn fakelib_files_are_never_repaired() {
        assert!(super::is_fakelib("fakelib/libSceAmpr.sprx"));
        assert!(super::is_fakelib("FakeLib/libScePlayGo.sprx"));
        assert!(super::is_fakelib("fakelib2/libSceAgc.sprx"));
        assert!(super::is_fakelib("FAKELIB2/libSceAmpr.sprx"));
        assert!(!super::is_fakelib("fakelib3/libSceAgc.sprx"));
        assert!(!super::is_fakelib("data/fakelib2/x.sprx"));
        assert!(!super::is_fakelib("sce_module/libc.prx"));
        assert!(!super::is_fakelib("data/fakelib/x.sprx"));
        assert!(!super::is_fakelib("eboot.bin"));
    }

    /// The seed must come from the OS, not the clock. Reading `/dev/urandom` meant Windows
    /// always took the clock fallback, so two builds in the same nanosecond window shared a
    /// seed. Clock-derived seeds are recognisable: the first eight bytes are a small
    /// little-endian second count, so the high bytes are zero.
    #[test]
    fn the_seed_comes_from_the_os_not_the_clock() {
        let a = super::random_seed();
        let b = super::random_seed();
        assert_ne!(a, [0u8; 16], "an all-zero seed means nothing was written");
        assert_ne!(a, b, "two seeds must differ");
        // A seconds-since-epoch value leaves bytes 5..8 zero for the next few thousand
        // years; real randomness effectively never does across two draws.
        let clocklike = |s: &[u8; 16]| s[5] == 0 && s[6] == 0 && s[7] == 0;
        assert!(
            !(clocklike(&a) && clocklike(&b)),
            "both seeds look clock-derived: {a:02x?} {b:02x?}"
        );
    }

    use super::*;

    /// The seed must come from exactly one read: `fs::read` on `/dev/urandom` never
    /// reaches EOF, which used to grow the buffer until the process was killed.
    #[test]
    fn the_random_seed_is_sixteen_bytes_and_varies() {
        let a = random_seed();
        let b = random_seed();
        assert_eq!(a.len(), 16);
        assert_ne!(a, b, "two seeds from the system must differ");
    }

    #[test]
    fn the_clock_fallback_is_usable() {
        let (secs, nanos) = now();
        assert!(secs > 1_600_000_000);
        let _ = nanos;
    }
}

/// What the package says about languages, for the build's log: the languages declared, the one
/// it starts in, and where they came from.
fn languages_line(language: Option<&str>, game: &cnt_write::GameLanguages) -> String {
    use cnt_write::DeclaredBy;
    let (supported, default) = cnt_write::declared_languages(language, game);
    let chosen = (supported.as_slice(), default) != (game.supported.as_slice(), game.default);
    let listed = if supported.len() == cnt_write::SCENARIO_LANGUAGES.len() {
        "all 31".to_string()
    } else {
        supported.join(", ")
    };
    let why = if chosen {
        "as chosen for this package"
    } else {
        match game.declared_by {
            DeclaredBy::Scenario => "as the game's own playgo-scenario.json declares them",
            DeclaredBy::ChunkTable => "as the game's own playgo-chunk.dat declares them",
            DeclaredBy::ParamDefault | DeclaredBy::Nothing => {
                "the game declares no PlayGo languages, so all of them; choose one under Game language to declare only that one"
            }
        }
    };
    format!("languages: {listed} ({default} by default; {why})")
}

/// The title a `param.json` declares. Real PS5 titles keep it in
/// `localizedParameters` (`{defaultLanguage, "en-US": {titleName}}`), while a bare
/// `titleName` shows up in hand-made ones; the title id is the last resort.
fn title_of(json: &serde_json::Value) -> Option<String> {
    let from = |v: &serde_json::Value| {
        v.get("titleName")
            .and_then(|t| t.as_str())
            .map(str::to_string)
    };
    if let Some(localized) = json.get("localizedParameters").and_then(|v| v.as_object()) {
        let default = localized
            .get("defaultLanguage")
            .and_then(|v| v.as_str())
            .unwrap_or("en-US");
        if let Some(title) = localized.get(default).and_then(from) {
            return Some(title);
        }
        for (key, value) in localized {
            if key != "defaultLanguage" {
                if let Some(title) = from(value) {
                    return Some(title);
                }
            }
        }
    }
    from(json).or_else(|| {
        json.get("titleId")
            .and_then(|v| v.as_str())
            .map(str::to_string)
    })
}

/// `requiredSystemSoftwareVersion` is a BCD hex word: `0x1160000000000000` is 11.60,
/// `0x0960…` is 9.60. Anything that does not parse is passed through as it came.
pub fn firmware_version(json: &serde_json::Value) -> Option<String> {
    let raw = json.get("requiredSystemSoftwareVersion")?.as_str()?;
    // A hand-made param.json may carry a plain version; only the hex word is re-encoded.
    let Ok(value) = u64::from_str_radix(raw.trim_start_matches("0x"), 16) else {
        return Some(raw.to_string());
    };
    let (major, minor) = ((value >> 56) & 0xFF, (value >> 48) & 0xFF);
    if major == 0 && minor == 0 {
        return Some(raw.to_string());
    }
    Some(format!("{major:02x}.{minor:02x}"))
}

/// What a caller learns before deciding to build: what the source is, whether it looks
/// like a launchable title, what the package will cost, and whether there is room.
#[derive(Debug, Clone, serde::Serialize)]
pub struct Inspection {
    pub source: String,
    pub files: usize,
    pub bytes: u64,
    pub content_id: Option<String>,
    pub title: Option<String>,
    pub required_firmware: Option<String>,
    /// The package's estimated size (what the free-space check uses).
    pub planned_size: u64,
    /// Bytes free where the output would go; `None` where the platform does not say.
    pub output_free: Option<u64>,
    /// Every readiness finding, passes and warnings alike.
    pub checks: Vec<source::Check>,
    /// For a libSceAmpr title, whether an image can carry LZ4 asset packs (see
    /// [`crate::ampr_pack::image::readiness`]); `None` for any other title.
    pub ampr_packs: Option<crate::ampr_pack::image::Readiness>,
    /// For a game in zstd asset packs, the runtime it carries and whether it needs a newer one
    /// ([`crate::ampr_pack::ng::zstd_runtime`]); `None` for any other game.
    pub zstd_runtime: Option<crate::ampr_pack::ng::ZstdRuntime>,
    /// Which asset packs the game's files are in: `lz4` or `zstd` ([`source::packed_kind`]);
    /// `None` for a plain game. A packed game can be written out as plain files again.
    pub packs: Option<&'static str>,
    /// How many of its executables are plain ELF files, which a build fake-signs.
    pub unsigned_executables: usize,
    /// A PS4 game, update or add-on: it becomes an image or a folder, not a PS5 package.
    pub ps4_game: bool,
    /// The version it says it is: `contentVersion`, or a PS4 game's `APP_VER`.
    pub content_version: Option<String>,
    /// What a PS4 source is: `game`, `patch` (an update, which goes into its game: see
    /// [`crate::ps4_merge`]) or `addon`. Absent for a PS5 one.
    pub ps4_kind: Option<crate::ps4_pkg::Ps4Kind>,
    /// The PS4 title it is or belongs to (`CUSA…`): an update's or add-on's game.
    pub ps4_title_id: Option<String>,
    /// An add-on: whether it holds files (`false`: a licence, nothing to convert).
    pub ps4_addon_data: Option<bool>,
    /// Inspected with an update merged in: what the merge is.
    pub ps4_merge: Option<crate::ps4_merge::MergeInfo>,
    /// The add-on space (`acSizeInGib`) and size profile (`appSizeInGib`) the game's
    /// `param.json` declares, which the console's size check counts
    /// ([`crate::package_limit`]).
    pub param_sizes: crate::package_limit::ParamSizes,
    /// The package's layout index (`napsMetadataSize`) less its 8 bytes per 64 KiB of stored
    /// image: add those for the package's size to get the whole, an estimate until it is built.
    /// 0 for a source that isn't a PS5 game.
    pub layout_index_fixed: u64,
}

impl Inspection {
    pub fn ok(&self) -> bool {
        self.checks.iter().all(|c| c.ok)
    }

    pub fn warnings(&self) -> impl Iterator<Item = &source::Check> {
        self.checks.iter().filter(|c| !c.ok)
    }
}

/// One compression level's estimated package size and build time.
#[derive(Debug, Clone, Copy, serde::Serialize)]
pub struct Estimate {
    pub bytes: u64,
    pub seconds: u64,
}

/// What each level would cost for one game, for the Convert screen's tiles.
#[derive(Debug, Clone, Copy, serde::Serialize)]
pub struct Estimates {
    pub fast: Estimate,
    pub balanced: Estimate,
    pub smallest: Estimate,
    /// What the times were worked out from, for a bug report when one is far off.
    pub rates: Rates,
}

/// The measured speeds behind an estimate, bytes per second (`read`: the source; `write`: the
/// output drive; the rest: the encoder on every thread at each level).
#[derive(Debug, Clone, Copy, serde::Serialize)]
pub struct Rates {
    pub read: f64,
    pub write: f64,
    pub fast: f64,
    pub balanced: f64,
    pub smallest: f64,
}

/// Blocks sampled for an estimate (at least; more on a machine with many threads).
const ESTIMATE_BLOCKS: usize = 60;
/// How much of the source is read in one run to time the drive (or the network) it is on.
const READ_PROBE: u64 = 128 * 1024 * 1024;
/// How much is written to the output folder to time its drive.
const WRITE_PROBE: usize = 64 * 1024 * 1024;

/// Whole seconds for a build of `total` source bytes into a `package` of that size. The compress
/// stage runs the encoder on a pool while ONE thread reads the source and writes each compressed
/// block (`kraken_image::compress`), so it takes the longer of the encoder's time and that
/// thread's reading plus writing. The write and verify stages then each pass over the package
/// (timed at the output drive's write speed: the same drive, erring long). Rates in bytes/s.
fn build_seconds(
    total: u64,
    package: u64,
    compress_rate: f64,
    read_rate: f64,
    write_rate: f64,
) -> u64 {
    let (total, package) = (total as f64, package as f64);
    let write = write_rate.max(1.0);
    let encode = total / compress_rate.max(1.0);
    let feed = total / read_rate.max(1.0) + package / write;
    let passes = 2.0 * package / write;
    ((encode.max(feed) + passes).ceil() as u64).max(1)
}

/// The source's sequential read speed: one run of up to [`READ_PROBE`] from the middle of its
/// largest file (the middle, so the headers the check just read aren't what gets timed). None
/// when there is too little to time; the encoder is then the only limit that counts.
fn probe_read_rate(tree: &mut dyn source::SourceTree, files: &[SourceFile]) -> Result<Option<f64>> {
    let Some(big) = files.iter().max_by_key(|f| f.size) else {
        return Ok(None);
    };
    let len = big.size.min(READ_PROBE);
    if len < 8 * 1024 * 1024 {
        return Ok(None);
    }
    let started = std::time::Instant::now();
    let mut at = (big.size - len) / 2;
    let end = at + len;
    while at < end {
        let n = (end - at).min(4 * 1024 * 1024) as usize;
        tree.read_range(&big.path, at, n)?;
        at += n as u64;
    }
    Ok(Some(len as f64 / started.elapsed().as_secs_f64().max(1e-6)))
}

/// The output drive's write speed: [`WRITE_PROBE`] bytes written and flushed to disk in a
/// scratch file there, then removed. None when the folder can't take it.
fn probe_write_rate(dir: &Path, fill: &[u8]) -> Option<f64> {
    use std::io::Write;
    std::fs::create_dir_all(dir).ok()?;
    let path = dir.join(format!(".ps5upload-speed-{}.tmp", std::process::id()));
    let result = (|| -> std::io::Result<f64> {
        let mut f = std::fs::File::create(&path)?;
        let chunk: Vec<u8> = fill.iter().copied().cycle().take(1024 * 1024).collect();
        let started = std::time::Instant::now();
        for _ in 0..WRITE_PROBE / chunk.len() {
            f.write_all(&chunk)?;
        }
        ps5upload_pkg::durable::sync_all(&f)?;
        Ok(WRITE_PROBE as f64 / started.elapsed().as_secs_f64().max(1e-6))
    })();
    let _ = std::fs::remove_file(&path);
    result.ok()
}

/// `wanted` blocks of the game (fewer for a small one), spread evenly through its files.
fn sample_blocks(
    tree: &mut dyn source::SourceTree,
    files: &[SourceFile],
    wanted: usize,
) -> Result<Vec<Vec<u8>>> {
    let total: u64 = files.iter().map(|f| f.size).sum();
    let step = (total / wanted.max(1) as u64).max(1);
    let mut blocks = Vec::new();
    let (mut at, mut base) = (0u64, 0u64);
    for f in files.iter().filter(|f| f.size > 0) {
        while at < base + f.size && blocks.len() < wanted {
            let offset = at - base;
            let len = (f.size - offset).min(crate::kraken::BLOCK as u64) as usize;
            blocks.push(tree.read_range(&f.path, offset, len)?);
            at += step;
        }
        base += f.size;
    }
    Ok(blocks)
}

/// How far `level` shrinks the game, stored bytes over raw, from a sample of its blocks
/// compressed on every thread the build gets. 1 when there is nothing to sample.
fn sampled_ratio(
    tree: &mut dyn source::SourceTree,
    files: &[SourceFile],
    level: crate::kraken::Level,
) -> Result<f64> {
    let threads = crate::workshop::workshop_threads().max(1);
    let blocks = sample_blocks(tree, files, ESTIMATE_BLOCKS.max(threads * 4))?;
    let raw: usize = blocks.iter().map(Vec::len).sum();
    if raw == 0 {
        return Ok(1.0);
    }
    let per = blocks.len().div_ceil(threads).max(1);
    let stored: usize = std::thread::scope(|scope| {
        let workers: Vec<_> = blocks
            .chunks(per)
            .map(|chunk| {
                scope.spawn(move || {
                    chunk
                        .iter()
                        .map(|b| {
                            crate::kraken::encode_block_at(b, level)
                                .iter()
                                .map(|h| h.bytes().len())
                                .sum::<usize>()
                        })
                        .sum::<usize>()
                })
            })
            .collect();
        // A worker that died counts as storing its blocks raw: the safe side for a size check.
        workers
            .into_iter()
            .zip(blocks.chunks(per))
            .map(|(w, chunk)| {
                w.join()
                    .unwrap_or_else(|_| chunk.iter().map(Vec::len).sum())
            })
            .sum()
    });
    Ok((stored as f64 / raw as f64).min(1.0))
}

/// Estimated package size and whole build time at each level. The size comes from a sample of
/// the game's blocks, spread evenly through its files, compressed at every level. The time adds
/// every stage: compression, bounded by the slower of the encoder (timed on all threads at
/// once, so shared cores count as what they give) and the source's measured read speed, then
/// the package's write and read-back at the output drive's measured speed (see
/// [`build_seconds`]). Sizes are kept in level order (a slower level never shows larger).
pub fn estimate(source_path: &Path, output_dir: Option<&Path>) -> Result<Estimates> {
    use crate::kraken::{encode_block_at, Level};
    let mut tree = source::open(source_path)?;
    let files: Vec<SourceFile> = tree
        .files()
        .iter()
        .filter(|f| f.size > 0)
        .cloned()
        .collect();
    let total: u64 = files.iter().map(|f| f.size).sum();
    if total == 0 {
        return format_err("the source has no data to estimate");
    }
    // What the build's pool will get, "use less of this computer" included.
    let threads = crate::workshop::workshop_threads();
    let blocks = sample_blocks(tree.as_mut(), &files, ESTIMATE_BLOCKS.max(threads * 4))?;
    let read_rate = probe_read_rate(tree.as_mut(), &files)?.unwrap_or(f64::INFINITY);
    let raw: usize = blocks.iter().map(Vec::len).sum();
    // Every thread at once, timed by the wall clock: what the build's pool actually gets.
    let encode_all = |level: Level| -> (usize, f64) {
        let per = blocks.len().div_ceil(threads).max(1);
        let started = std::time::Instant::now();
        let stored: usize = std::thread::scope(|scope| {
            let workers: Vec<_> = blocks
                .chunks(per)
                .map(|chunk| {
                    scope.spawn(move || {
                        chunk
                            .iter()
                            .map(|b| {
                                encode_block_at(b, level)
                                    .iter()
                                    .map(|h| h.bytes().len())
                                    .sum::<usize>()
                            })
                            .sum::<usize>()
                    })
                })
                .collect();
            workers.into_iter().map(|w| w.join().unwrap_or(0)).sum()
        });
        (
            stored,
            raw as f64 / started.elapsed().as_secs_f64().max(1e-6),
        )
    };
    let fill = blocks.first().map(Vec::as_slice).unwrap_or(&[0u8]);
    let write_rate = output_dir
        .and_then(|d| probe_write_rate(d, fill))
        .unwrap_or(read_rate);
    let measure = |level: Level| {
        let (stored, rate) = encode_all(level);
        let bytes = (total as f64 * stored as f64 / raw.max(1) as f64) as u64;
        let e = Estimate {
            bytes,
            seconds: build_seconds(total, bytes, rate, read_rate, write_rate),
        };
        (e, rate)
    };
    let (fast, fast_rate) = measure(Level::Fast);
    let (mut balanced, balanced_rate) = measure(Level::Balanced);
    let (mut smallest, smallest_rate) = measure(Level::Smallest);
    balanced.bytes = balanced.bytes.min(fast.bytes);
    balanced.seconds = balanced.seconds.max(fast.seconds);
    smallest.bytes = smallest.bytes.min(balanced.bytes);
    smallest.seconds = smallest.seconds.max(balanced.seconds);
    let finite = |r: f64| if r.is_finite() { r } else { 0.0 };
    Ok(Estimates {
        fast,
        balanced,
        smallest,
        rates: Rates {
            read: finite(read_rate),
            write: finite(write_rate),
            fast: fast_rate,
            balanced: balanced_rate,
            smallest: smallest_rate,
        },
    })
}

/// Look at a source without building it: readiness, geometry, cost and room.
pub fn inspect(source_path: &Path, output_dir: &Path) -> Result<Inspection> {
    inspect_with_update(source_path, None, output_dir)
}

/// What an add-on that is only a licence is: nothing to convert, said as a failed check.
fn licence_only(source_path: &Path, info: &crate::ps4_pkg::Ps4Info) -> Inspection {
    Inspection {
        source: format!("PS4 add-on package (a licence) {}", source_path.display()),
        files: 0,
        bytes: 0,
        content_id: Some(info.content_id.clone()),
        title: info.text("TITLE"),
        required_firmware: None,
        planned_size: 0,
        output_free: None,
        checks: vec![source::Check {
            applies_to: None,
            name: "add-on data".into(),
            ok: false,
            detail: crate::ps4_pkg::LICENCE_ONLY.into(),
        }],
        ampr_packs: None,
        zstd_runtime: None,
        packs: None,
        unsigned_executables: 0,
        ps4_game: true,
        content_version: info.text("APP_VER"),
        ps4_kind: Some(crate::ps4_pkg::Ps4Kind::Addon),
        ps4_title_id: Some(info.title_id()),
        ps4_addon_data: Some(false),
        ps4_merge: None,
        param_sizes: Default::default(),
        layout_index_fixed: 0,
    }
}

/// [`inspect`], with the PS4 update at `update` merged into the game at `source_path`
/// ([`crate::ps4_merge`]): the merged game as an image or folder of it would hold it.
pub fn inspect_with_update(
    source_path: &Path,
    update: Option<&Path>,
    output_dir: &Path,
) -> Result<Inspection> {
    use crate::ps4_pkg::Ps4Kind;
    // A PS4 package says what it is in its container, even an add-on with no files.
    let peeked = crate::ps4_pkg::peek_path(source_path).ok().flatten();
    if let Some(info) = &peeked {
        if update.is_none() && info.kind == Ps4Kind::Addon && !info.has_image {
            return Ok(licence_only(source_path, info));
        }
    }
    let (mut tree, merge): (Box<dyn source::SourceTree>, _) = match update {
        Some(update) => {
            let merged = crate::ps4_merge::open(source_path, update)?;
            let info = merged.info().clone();
            (Box::new(merged), Some(info))
        }
        None => (source::open(source_path)?, None),
    };
    let files: Vec<SourceFile> = tree.files().to_vec();
    let mut checks = source::readiness(tree.as_mut()).checks;
    // A source that leaves files out says so (a patch package, a protected container entry
    // that does not decrypt: see `pkg_source`).
    checks.extend(tree.notes().into_iter().map(|detail| source::Check {
        name: "nothing left out".into(),
        ok: false,
        detail,
        applies_to: None,
    }));
    // A PS4 game: param.sfo, no param.json. What a PS5 package needs is no warning for it.
    let has = |name: &str| files.iter().any(|f| f.path.eq_ignore_ascii_case(name));
    let ps4_game = has("sce_sys/param.sfo") && !has("sce_sys/param.json");
    // A trophy file that is no trophy file (an update dump's encrypted one) makes the console
    // refuse to start the game: "The data is corrupted" (#1222).
    if ps4_game {
        for f in files
            .iter()
            .filter(|f| crate::ps4_merge::is_trophy_file(&f.path))
        {
            if !crate::ps4_merge::is_trp(tree.as_mut(), &f.path) {
                checks.push(source::Check {
                    name: "trophy files".into(),
                    ok: false,
                    detail: format!(
                        "{} isn't a readable trophy file (it may be encrypted): the console may \
                         refuse to start the game with \"The data is corrupted\". Put the game's \
                         own trophy file there (from the base game) before building.",
                        f.path
                    ),
                    applies_to: None,
                });
            }
        }
        // Trophy files against the sets npbind.dat names (#1222).
        match crate::ps4_trophy::check(tree.as_mut()) {
            crate::ps4_trophy::TrophyFiles::Match => {}
            crate::ps4_trophy::TrophyFiles::Extra(path) => checks.push(source::Check {
                name: "trophy files".into(),
                ok: true,
                detail: format!(
                    "{path} is a second copy of the game's first trophy file that the dump \
                     added: npbind.dat doesn't list it, so the PS4 package leaves it out (with \
                     it, the console refuses to start the game with \"The data is corrupted\")."
                ),
                applies_to: None,
            }),
            crate::ps4_trophy::TrophyFiles::Mismatch(detail) => checks.push(source::Check {
                name: "trophy files".into(),
                ok: false,
                detail,
                applies_to: None,
            }),
        }
    }
    let sfo = if ps4_game {
        source::read_small(tree.as_mut(), "sce_sys/param.sfo", source::MAX_PARAM_BYTES)
            .ok()
            .and_then(|b| ps5upload_pkg::sfo_params(&b).ok())
            .unwrap_or_default()
    } else {
        // An add-on's param.sfo is in its container, not among its files.
        peeked
            .as_ref()
            .map(|p| p.params.clone())
            .unwrap_or_default()
    };
    let sfo_text = |key: &str| crate::ps4_pkg::sfo_text(&sfo, key);
    let ps4_kind = match (&merge, &peeked) {
        (Some(_), _) => Some(Ps4Kind::Game),
        (None, Some(p)) => Some(p.kind),
        (None, None) if ps4_game => Some(
            Ps4Kind::of_category(&sfo_text("CATEGORY").unwrap_or_default())
                .unwrap_or(Ps4Kind::Game),
        ),
        (None, None) => None,
    };
    let ps4_game = ps4_game || ps4_kind.is_some();
    if ps4_kind == Some(Ps4Kind::Addon) {
        // Its files are what the game reads at its mount point: no game's checks apply.
        checks.retain(|c| c.name == "source");
    }
    if ps4_game {
        const PS5_ONLY: [&str; 5] = [
            "param.json present",
            "no param.sfo",
            "content id",
            "icon0.png and icon0.dds present",
            "sce_sys/about/right.sprx present",
        ];
        checks.retain(|c| !PS5_ONLY.contains(&c.name.as_str()));
    }
    let param = source::read_small(tree.as_mut(), "sce_sys/param.json", source::MAX_PARAM_BYTES)
        .unwrap_or_default();
    let json: Option<serde_json::Value> = serde_json::from_slice(
        std::str::from_utf8(&param)
            .unwrap_or_default()
            .trim_start_matches('\u{feff}')
            .as_bytes(),
    )
    .ok();
    let title = json
        .as_ref()
        .and_then(title_of)
        .or_else(|| sfo_text("TITLE"));
    let required_firmware = json.as_ref().and_then(firmware_version);
    let content_version = json
        .as_ref()
        .and_then(|j| j.get("contentVersion"))
        .and_then(|v| v.as_str())
        .map(str::to_string)
        .or_else(|| sfo_text("APP_VER"));
    let planned_size = if files.is_empty() {
        0
    } else {
        estimate_size(&plan::build(&files)?)?
    };
    // The block layout a package build plans, with no stored image: only the image's own digests
    // are left to add.
    let layout_index_fixed = if files.is_empty() || ps4_game {
        0
    } else {
        crate::package_limit::layout_index_bytes(&plan::build_with(&files, true)?, 0)
    };
    let ps4_title_id = ps4_kind.map(|_| match &peeked {
        Some(p) if merge.is_none() => p.title_id(),
        _ => sfo_text("TITLE_ID").unwrap_or_default(),
    });
    Ok(Inspection {
        source: tree.describe(),
        files: files.len(),
        bytes: files.iter().map(|f| f.size).sum(),
        content_id: source::content_id(&param)
            .or_else(|| sfo_text("CONTENT_ID"))
            .or_else(|| peeked.as_ref().map(|p| p.content_id.clone())),
        title,
        required_firmware,
        planned_size,
        output_free: free_bytes(output_dir),
        checks,
        ampr_packs: crate::ampr_pack::image::readiness(tree.as_mut()),
        zstd_runtime: crate::ampr_pack::ng::zstd_runtime(tree.as_mut()),
        packs: source::packed_kind(tree.as_mut()).ok().flatten(),
        unsigned_executables: crate::fself::unsigned(tree.as_mut()).len(),
        ps4_game,
        content_version,
        ps4_kind,
        ps4_title_id,
        ps4_addon_data: (ps4_kind == Some(Ps4Kind::Addon)).then_some(true),
        ps4_merge: merge,
        param_sizes: crate::package_limit::param_sizes(&param),
        layout_index_fixed,
    })
}
