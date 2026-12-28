//! What one item says about itself. Never the filename when the item can say: a package, an
//! image and a game folder each carry their own identity.

use std::io::{Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};

use ps5upload_pkg::kind::{
    classify, classify_category, newer_version, normalize_version, region_of_content_id, Kind,
};

use super::PkgInfo;
use crate::inspect::GameInspection;

/// Why an item has no identity when it could not be opened or read at all: a dropped connection
/// says nothing about the file, so this answer is not kept.
pub const READ_FAILED: &str = "could not be read";

/// What the index records for a later part of a split set: not an item, and not a package.
pub const SPLIT_PART: &str = "part of a split package";

/// Why a package whose file is shorter than its own header says is not whole.
pub fn cut_short_reason(have: u64, need: u64) -> String {
    format!(
        "the file is shorter than the package says it is ({have} of at least {need} bytes): \
         still being copied or downloaded, or cut short"
    )
}

/// How long the package in `f` (`size` bytes) has to be by its own header, when the file (every part
/// of a split set: `whole` bytes) is shorter than that. `None` for a whole file, and for one whose
/// header declares nothing or can't be read.
pub fn cut_short(f: &mut (impl Read + Seek), size: u64, whole: Option<u64>) -> Option<(u64, u64)> {
    let have = whole.unwrap_or(size);
    let need = ps5upload_pkg::declared_size_from(f, size)?;
    (have < need).then_some((have, need))
}

fn failed(why: impl Into<String>) -> PkgInfo {
    PkgInfo {
        error: Some(why.into()),
        complete: true,
        ..PkgInfo::default()
    }
}

/// [`failed`] for a folder or an image. On a server a failed read is as likely the connection as
/// the game, and its readers do not tell the two apart: not kept, so it is read again next scan.
/// Kept, a game folder whose listing failed once stayed unnamed for good (#1093).
fn failed_at(path: &Path, why: impl Into<String>) -> PkgInfo {
    if ps5upload_fpkg::remote_source::is_remote(path) {
        return failed(READ_FAILED);
    }
    failed(why)
}

/// The version a source delivers. A PS4 PARAM.SFO raises APP_VER in a patch but leaves
/// VERSION at the release, while some base games do the opposite, so the higher of the two;
/// a PS5 param.json says `contentVersion`.
fn version_of(g: &GameInspection) -> String {
    let v = if g.identity.platform.eq_ignore_ascii_case("ps4") {
        newer_version(
            &g.specs.app_ver,
            g.specs.master_ver.as_deref().unwrap_or(""),
        )
    } else {
        g.specs.app_ver.clone()
    };
    normalize_version(&v)
}

/// Save data a save tool exported (Apollo's `<user>_CUSA08004_<save>` folders): a folder with a
/// PARAM.SFO of its own, whose CATEGORY is `sd`. No game, as on the PS5 page (#1165). Told by the
/// reason kept with it, so one read before this was known is left out without reading it again.
pub fn is_save_data(p: &PkgInfo) -> bool {
    p.kind_reason == classify_category("sd").2
}

fn from_inspection(g: &GameInspection) -> PkgInfo {
    let (kind, confident, reason) = classify_category(&g.identity.category);
    PkgInfo {
        platform: g.identity.platform.to_ascii_uppercase(),
        app: g.identity.app || crate::inspect::is_app_sfo(&g.identity.category),
        title: g.identity.title.clone(),
        title_id: g.identity.title_id.to_ascii_uppercase(),
        content_id: g.identity.content_id.clone(),
        version: version_of(g),
        region: g.identity.region.clone().unwrap_or_default(),
        kind: kind.as_str().to_string(),
        kind_confident: confident,
        kind_reason: reason,
        complete: true,
        min_fw: g.specs.min_fw.clone().unwrap_or_default(),
        launch_risk: g.launch_risk.clone(),
        addon_id_risk: g.addon_id_risk.clone(),
        error: None,
    }
}

/// A `.pkg`: PS3 from its own header; PS4/PS5 from the container header (kind) and its PARAM
/// (title, version).
/// The file's bytes and size: this computer's disk, or a saved server (`remote://`) through
/// the same opener Convert and the package viewer use.
fn open_any(path: &Path) -> Option<(Box<dyn ps5upload_fpkg::ReadSeek>, u64)> {
    if ps5upload_fpkg::remote_source::is_remote(path) {
        return ps5upload_fpkg::remote_source::open_file(path).ok();
    }
    let f = std::fs::File::open(path).ok()?;
    let size = f.metadata().ok()?.len();
    Some((Box::new(f), size))
}

/// Path, where it starts in the package, length, and the file once open.
type SetFile = (PathBuf, u64, u64, Option<Box<dyn ps5upload_fpkg::ReadSeek>>);

/// The files of a split set read as one, each opened when its bytes are asked for.
struct SetReader {
    files: Vec<SetFile>,
    size: u64,
    pos: u64,
}

impl Read for SetReader {
    fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
        let pos = self.pos;
        let Some((path, at, len, f)) = self
            .files
            .iter_mut()
            .find(|(_, at, len, _)| pos >= *at && pos - *at < *len)
        else {
            return Ok(0);
        };
        if f.is_none() {
            *f = open_any(path).map(|(f, _)| f);
        }
        let f = f
            .as_mut()
            .ok_or_else(|| std::io::Error::other(READ_FAILED))?;
        let within = pos - *at;
        let want = (buf.len() as u64).min(*len - within) as usize;
        f.seek(SeekFrom::Start(within))?;
        let n = f.read(&mut buf[..want])?;
        self.pos += n as u64;
        Ok(n)
    }
}

impl Seek for SetReader {
    fn seek(&mut self, to: SeekFrom) -> std::io::Result<u64> {
        let at = match to {
            SeekFrom::Start(n) => Some(n),
            SeekFrom::End(d) => self.size.checked_add_signed(d),
            SeekFrom::Current(d) => self.pos.checked_add_signed(d),
        };
        self.pos = at.ok_or(std::io::ErrorKind::InvalidInput)?;
        Ok(self.pos)
    }
}

/// The package that starts at `lead` and goes on in `later` (each with its size), for reading what
/// names it: the first file alone, or all of them as one when its header puts its container, where
/// a PS5 package keeps that, in a later file.
pub fn open_set(
    lead: &Path,
    later: &[(PathBuf, u64)],
) -> Option<(Box<dyn ps5upload_fpkg::ReadSeek>, u64)> {
    let (mut f, size) = open_any(lead)?;
    let further = ps5upload_pkg::container_at(&mut f, size).is_some_and(|at| at >= size);
    f.seek(SeekFrom::Start(0)).ok()?;
    if later.is_empty() || !further {
        return Some((f, size));
    }
    let mut files = vec![(lead.to_path_buf(), 0, size, Some(f))];
    let mut end = size;
    for (path, len) in later {
        files.push((path.clone(), end, *len, None));
        end = end.saturating_add(*len);
    }
    let all = SetReader {
        files,
        size: end,
        pos: 0,
    };
    Some((Box::new(all), end))
}

/// A reader that notes when a read failed or stopped before the end of the file. A package's
/// readers fold a failed read into "this has no PARAM.SFO" or "header parse", and a header read
/// whole with its PARAM lost to a dropped connection names the wrong kind (a PS4 add-on whose
/// header only says "game" is a game without its CATEGORY): what was read that way is not an
/// answer, so it is not kept (#1093).
struct Noted<R> {
    inner: R,
    size: u64,
    pos: u64,
    dropped: bool,
}

impl<R: Read + Seek> Noted<R> {
    fn new(inner: R, size: u64) -> Self {
        Self {
            inner,
            size,
            pos: 0,
            dropped: false,
        }
    }
}

impl<R: Read> Read for Noted<R> {
    fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
        match self.inner.read(buf) {
            Ok(0) if !buf.is_empty() && self.pos < self.size => {
                self.dropped = true;
                Ok(0)
            }
            Ok(n) => {
                self.pos += n as u64;
                Ok(n)
            }
            Err(e) => {
                if e.kind() != std::io::ErrorKind::Interrupted {
                    self.dropped = true;
                }
                Err(e)
            }
        }
    }
}

impl<R: Seek> Seek for Noted<R> {
    fn seek(&mut self, to: SeekFrom) -> std::io::Result<u64> {
        let r = self.inner.seek(to);
        match &r {
            Ok(at) => self.pos = *at,
            Err(_) => self.dropped = true,
        }
        r
    }
}

/// A content ID (`UP0102-PPSA02530_00-PRAGMATA00000000`) in a file name, upper case.
fn content_id_in(name: &str) -> Option<String> {
    let b = name.as_bytes();
    (0..b.len().saturating_sub(35)).find_map(|i| {
        let w = &b[i..i + 36];
        let ok = w[..2].iter().all(u8::is_ascii_alphabetic)
            && w[2..6].iter().all(u8::is_ascii_digit)
            && w[6] == b'-'
            && w[7..11].iter().all(u8::is_ascii_alphabetic)
            && w[11..16].iter().all(u8::is_ascii_digit)
            && w[16] == b'_'
            && w[17..19].iter().all(u8::is_ascii_digit)
            && w[19] == b'-'
            && w[20..36].iter().all(u8::is_ascii_alphanumeric)
            && (i == 0 || !b[i - 1].is_ascii_alphanumeric());
        ok.then(|| String::from_utf8_lossy(w).to_ascii_uppercase())
    })
}

/// A PS5 patch package (`\x7FLIH`): an update by its format alone. The param.json it carries
/// is the patched game's, `applicationCategoryType` 0 like any game's, and it has no container
/// header at its start to say otherwise: it was named a game, so a second copy of it (#1093).
fn patch_package(path: &Path) -> PkgInfo {
    let why = "a PS5 patch package (\\x7FLIH): an update by its format".to_string();
    // What it names is read by reading the whole package (every block it stores is hashed). On
    // a server that is minutes for a backport of a few hundred MB, and the scan sat on it
    // (#1093): there, its name says which game it is.
    if ps5upload_fpkg::remote_source::is_remote(path) {
        let name = path
            .file_name()
            .map(|n| n.to_string_lossy().into_owned())
            .unwrap_or_default();
        let content_id = content_id_in(&name).unwrap_or_default();
        let title_id = if content_id.is_empty() {
            super::game_id_in(&name).unwrap_or_default()
        } else {
            ps5upload_pkg::kind::title_id_of_content_id(&content_id)
        };
        return PkgInfo {
            platform: "PS5".into(),
            region: region_of_content_id(&content_id),
            title_id,
            content_id,
            kind: Kind::Patch.as_str().into(),
            kind_confident: true,
            kind_reason: format!("{why}; on a server, named by its file name"),
            complete: true,
            ..PkgInfo::default()
        };
    }
    let mut info = match crate::inspect::inspect_local(path) {
        Ok(g) => from_inspection(&g),
        // Reading what it names failed: still an update. Over a connection, read it again next
        // scan; on this computer's disk the reason holds.
        Err(e) => PkgInfo {
            error: Some(if ps5upload_fpkg::remote_source::is_remote(path) {
                READ_FAILED.to_string()
            } else {
                format!("{e:#}")
            }),
            complete: true,
            ..PkgInfo::default()
        },
    };
    info.platform = "PS5".into();
    info.kind = Kind::Patch.as_str().into();
    info.kind_confident = true;
    info.kind_reason = why;
    info
}

fn package(path: &Path, set_size: Option<u64>) -> PkgInfo {
    let Some((f, size)) = open_any(path) else {
        return failed(READ_FAILED);
    };
    package_from(path, f, size, set_size)
}

/// [`package`] over the bytes `f` (`size` long) of the file at `path`.
fn package_from(
    path: &Path,
    f: Box<dyn ps5upload_fpkg::ReadSeek>,
    size: u64,
    set_size: Option<u64>,
) -> PkgInfo {
    let mut magic = [0u8; 4];
    let mut f = Noted::new(f, size);
    if f.read_exact(&mut magic).is_err() {
        return failed(READ_FAILED);
    }
    if &magic == ps5upload_fpkg::lih::MAGIC {
        return patch_package(path);
    }
    if magic == ps5upload_pkg::ps3::PS3_MAGIC {
        // "Complete" is the whole set's length against what the header declares.
        let parsed = ps5upload_pkg::ps3::parse_ps3(&mut f, set_size.unwrap_or(size));
        if f.dropped {
            return failed(READ_FAILED);
        }
        return match parsed {
            Ok(p) => PkgInfo {
                platform: "PS3".into(),
                app: false,
                title: p.title,
                title_id: p.title_id,
                content_id: p.content_id,
                version: p.version,
                region: p.region,
                kind: p.kind.as_str().into(),
                kind_confident: p.kind_confident,
                kind_reason: p.kind_reason,
                complete: p.complete,
                min_fw: String::new(),
                launch_risk: None,
                addon_id_risk: None,
                error: None,
            },
            Err(e) => failed(e),
        };
    }
    // A package shorter than its header declares is still being copied, or was cut short. Its
    // header can read perfectly well (a PS4 package's sits at the start), so this is asked of
    // the sizes, never of how the parse went.
    let whole = set_size.unwrap_or(size);
    let short = ps5upload_pkg::declared_size_from(&mut f, size)
        .filter(|need| whole < *need)
        .map(|need| cut_short_reason(whole, need));
    if std::io::Seek::seek(&mut f, std::io::SeekFrom::Start(0)).is_err() {
        return failed(READ_FAILED);
    }
    let parsed = ps5upload_pkg::parse_pkg_from(&mut f, size, path);
    // Part of the header or its PARAM could not be fetched: whatever it seemed to say is not
    // what the package is, so nothing is decided (or kept) until it reads whole.
    if f.dropped {
        return failed(READ_FAILED);
    }
    let head = match parsed {
        Ok(h) => h,
        // A PS5 package keeps what names it at its end: cut short, it cannot be read at all.
        // That is a file not yet whole, not one that is no package.
        Err(e) => {
            return match short {
                Some(why) => PkgInfo {
                    complete: false,
                    kind_reason: why,
                    ..PkgInfo::default()
                },
                None => failed(e.to_string()),
            }
        }
    };
    let mut info = match crate::inspect::inspect_local(path) {
        Ok(g) => from_inspection(&g),
        Err(_) => PkgInfo {
            title: head.title.clone(),
            title_id: head.title_id.clone(),
            content_id: head.content_id.clone(),
            version: normalize_version(&head.app_ver),
            region: region_of_content_id(&head.content_id),
            complete: true,
            ..PkgInfo::default()
        },
    };
    if head.content_type != 0 {
        // Only a PS4 package carries a PARAM.SFO CATEGORY to cross-check; for a PS5 package
        // the reader fills one in from the same header bits, which would check nothing. Every
        // PS4 type gets it, a DLC-only licence (0x1C) and a type not known yet included: the
        // CATEGORY is what tells an unknown type's DLC from its game (#638).
        let category = if head.platform.eq_ignore_ascii_case("ps5")
            || ps5upload_pkg::kind::content_type_platform(head.content_type) == Some("PS5")
        {
            ""
        } else {
            head.category.as_str()
        };
        let (kind, confident, reason) = classify(head.content_type, head.content_flags, category);
        info.kind = kind.as_str().into();
        info.kind_confident = confident;
        info.kind_reason = reason;
        if let Some(p) = ps5upload_pkg::kind::content_type_platform(head.content_type) {
            info.platform = p.into();
        }
    }
    if info.platform.is_empty() {
        info.platform = head.platform.to_ascii_uppercase();
    }
    if info.content_id.is_empty() {
        info.content_id = head.content_id.clone();
    }
    if info.title_id.is_empty() {
        info.title_id = if head.title_id.is_empty() {
            ps5upload_pkg::kind::title_id_of_content_id(&head.content_id)
        } else {
            head.title_id.clone()
        };
    }
    if short.is_none() && info.platform == "PS4" {
        // Not in the container header: read from the image (cached with the rest).
        info.launch_risk = crate::inspect::ps4_launch_risk(path);
    }
    info.addon_id_risk = ps5upload_pkg::addon_ids::warning(&head.short_addon_ids);
    if let Some(why) = short {
        info.complete = false;
        info.kind_reason = why;
    }
    info
}

/// A `.ffpfs` image: PS5 games keep `sce_sys/param.json`.
fn pfs_image(path: &Path) -> PkgInfo {
    use ps5upload_fpkg::source::{read_small, MAX_PARAM_BYTES};
    let Some((reader, _)) = open_any(path) else {
        return failed(READ_FAILED);
    };
    let mut tree =
        match ps5_dump_forge_pfs::PfsSource::from_reader(reader, path.display().to_string()) {
            Ok(t) => t,
            Err(e) => return failed_at(path, e.to_string()),
        };
    // Never more than a param.json may be, whatever size the image gives it.
    let Ok(bytes) = read_small(&mut tree, "sce_sys/param.json", MAX_PARAM_BYTES) else {
        return failed_at(path, "no sce_sys/param.json in this image");
    };
    let Ok(v) = serde_json::from_slice::<serde_json::Value>(&bytes) else {
        return failed("sce_sys/param.json is not JSON");
    };
    let mut g = GameInspection::default();
    crate::inspect::apply_param_json(&mut g, &v);
    crate::inspect::finish(&mut g);
    from_inspection(&g)
}

/// What the item at `path` (of discovery type `kind`) says about itself. `None` for an archive,
/// which is identified by the Game ID in its name.
pub fn identify(path: &Path, kind: &str) -> Option<PkgInfo> {
    let mut info = identify_raw(path, kind)?;
    // The source app's region: the content ID's prefix by name ("Americas", "Europe", …), or
    // the prefix itself ("IV") when it names no region. Exports and consumers expect it.
    if !info.content_id.is_empty() {
        info.region = region_of_content_id(&info.content_id);
    }
    Some(info)
}

/// What a split package says about itself: its first part names it; whether it is whole is the
/// set's (`total` bytes, and `gap` when a part is missing from the run).
/// `later`: its other files in order, with their sizes.
pub fn identify_set(lead: &Path, later: &[(PathBuf, u64)], total: u64, gap: bool) -> PkgInfo {
    let mut info = match open_set(lead, later) {
        Some((f, size)) => package_from(lead, f, size, Some(total)),
        None => failed(READ_FAILED),
    };
    if !info.content_id.is_empty() {
        info.region = region_of_content_id(&info.content_id);
    }
    if gap {
        info.complete = false;
        info.kind_reason = "a part of this split package is missing".into();
        // What it says of itself is in the part that is not whole: that is no damage.
        if later
            .last()
            .is_some_and(|(p, _)| super::split::container_stem(&p.to_string_lossy()).is_some())
            && info.error.as_deref() != Some(READ_FAILED)
        {
            info.error = None;
            info.kind_reason = "a part of this split package is missing or not whole".into();
        }
    }
    info
}

/// A `Game_sc.pkg` that is only a PS5 package's container (#1391): no package by itself, although it
/// reads like one.
fn is_container_only(path: &Path) -> bool {
    let named = path
        .file_name()
        .is_some_and(|n| super::split::container_stem(&n.to_string_lossy()).is_some());
    named
        && open_any(path)
            .and_then(|(mut f, _)| super::split::start_of(&mut f))
            .is_some_and(|start| super::split::is_ps5_container(&start))
}

fn identify_raw(path: &Path, kind: &str) -> Option<PkgInfo> {
    match kind {
        "pkg" => {
            let mut info = package(path, None);
            if info.error.is_none() && is_container_only(path) {
                info.complete = false;
                info.kind_reason = "the last file of a package in parts (_sc.pkg), without a \
                                    first part here that it belongs to"
                    .into();
            }
            Some(info)
        }
        "mount.ffpfs" => Some(pfs_image(path)),
        "folder" | "mount.exfat" | "mount.ffpkg" | "mount.ffpfsc" => {
            Some(match crate::inspect::inspect_identity(path) {
                Ok(g) if g.partial && g.identity.title_id.is_empty() => {
                    failed_at(path, "no readable sce_sys/param.json or param.sfo")
                }
                Ok(g) => from_inspection(&g),
                Err(e) => failed_at(path, format!("{e:#}")),
            })
        }
        _ => None,
    }
}

/// The cover (`icon0.png`) of an item, when it has one.
pub fn cover(path: &Path, kind: &str) -> Option<Vec<u8>> {
    match kind {
        "pkg" => crate::inspect::read_image(path, "pkg", "icon0.png").ok(),
        "mount.ffpfs" => {
            use ps5upload_fpkg::source::SourceTree;
            let mut t = ps5_dump_forge_pfs::PfsSource::open(path).ok()?;
            t.read("sce_sys/icon0.png").ok()
        }
        "folder" => crate::inspect::read_image(path, "folder", "icon0.png").ok(),
        k if k.starts_with("mount.") => {
            crate::inspect::read_image(path, k.trim_start_matches("mount."), "icon0.png").ok()
        }
        _ => None,
    }
    .filter(|b| !b.is_empty())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::collection::group::{finish, place, summarize};
    use crate::collection::Location;
    use crate::inspect::test_fixtures::{scratch, sfo};
    use std::collections::BTreeMap;

    const GAME: &str = "EP0700-CUSA12345_00-GAME000000000000";

    /// A whole PS4 game package whose `dlcldr.prx` holds `module` after its SELF magic.
    fn ps4_game_with(dir: &Path, name: &str, module: &[u8]) -> PathBuf {
        use ps5upload_fpkg::ps4_app_pkg::{build, param_sfo, Ps4App};
        use ps5upload_fpkg::source::magic::SELF_PS4;
        let app = dir.join(format!("{name}-app"));
        std::fs::create_dir_all(app.join("sce_sys")).unwrap();
        let param = param_sfo(&Ps4App {
            content_id: "IV0000-FAKE99262_00-PS5UPLOADPLAYPS4",
            title: "Test",
            version: "00.01",
        })
        .unwrap();
        std::fs::write(app.join("sce_sys/param.sfo"), param).unwrap();
        std::fs::write(app.join("sce_sys/icon0.png"), [7u8; 4000]).unwrap();
        for (file, body) in [("eboot.bin", &b"eboot"[..]), ("dlcldr.prx", module)] {
            let mut bytes = SELF_PS4.to_vec();
            bytes.resize(0x800, 0);
            bytes.extend_from_slice(body);
            bytes.resize(9000, 0);
            std::fs::write(app.join(file), bytes).unwrap();
        }
        let out = dir.join(format!("{name}.pkg"));
        build(&app, &out, None).unwrap();
        out
    }

    /// #1336: a PS4 package with the module that crashes a PS5 is marked, in the scan and in
    /// what the package page reads; the same package with another build of it is not.
    #[test]
    fn a_ps4_package_with_the_crashing_module_is_marked() {
        let dir = scratch();
        let bad = ps4_game_with(&dir, "bad", b"OPENORBIS-HOMEBREW");
        let good = ps4_game_with(&dir, "good", b"another build");
        let risk = |p: &Path| identify(p, "pkg").expect("a package").launch_risk;
        let why = risk(&bad).expect("marked");
        assert!(why.contains("dlcldr.prx"), "{why}");
        assert_eq!(risk(&good), None);
        let cache = crate::inspect::InspectCache::new(4);
        assert!(cache.inspect(&bad).unwrap().1.warnings.contains(&why));
        assert!(!cache.inspect(&good).unwrap().1.warnings.contains(&why));
    }

    /// A PS4 `\x7FCNT` package: its header's content ID, `content_type` and `content_flags`,
    /// and a PARAM.SFO with `category` unless that is `None`.
    fn ps4_pkg(
        dir: &Path,
        name: &str,
        cid: &str,
        content_type: u32,
        flags: u32,
        category: Option<&str>,
    ) -> PathBuf {
        let table = 0x100u32;
        let entries: u32 = if category.is_some() { 1 } else { 0 };
        // A package with no PARAM.SFO still has an entry (here an empty one at id 0x0001).
        let data_off = table + 0x20;
        let mut pkg = vec![0u8; data_off as usize];
        pkg[0..4].copy_from_slice(&ps5upload_pkg::PKG_MAGIC.to_be_bytes());
        pkg[0x10..0x14].copy_from_slice(&1u32.to_be_bytes());
        pkg[0x18..0x1C].copy_from_slice(&table.to_be_bytes());
        pkg[0x40..0x40 + cid.len()].copy_from_slice(cid.as_bytes());
        pkg[0x74..0x78].copy_from_slice(&content_type.to_be_bytes());
        pkg[0x78..0x7C].copy_from_slice(&flags.to_be_bytes());
        let e = table as usize;
        let body = match category {
            Some(c) => sfo(&[("CATEGORY", c), ("CONTENT_ID", cid), ("TITLE", "Some Game")]),
            None => vec![0u8; 0x10],
        };
        let id: u32 = if entries == 1 { 0x1000 } else { 0x0001 };
        pkg[e..e + 4].copy_from_slice(&id.to_be_bytes());
        pkg[e + 0x10..e + 0x14].copy_from_slice(&data_off.to_be_bytes());
        pkg[e + 0x14..e + 0x18].copy_from_slice(&(body.len() as u32).to_be_bytes());
        pkg.extend_from_slice(&body);
        pkg.resize(pkg.len().max(0x200), 0);
        let p = dir.join(name);
        std::fs::write(&p, &pkg).unwrap();
        p
    }

    fn kind_of(p: &Path) -> PkgInfo {
        identify(p, "pkg").unwrap()
    }

    #[test]
    fn every_ps4_package_shape_is_named_by_what_it_is() {
        let d = scratch();
        let game = kind_of(&ps4_pkg(&d, "g.pkg", GAME, 0x1A, 0x0A00_0000, Some("gd")));
        assert_eq!((game.kind.as_str(), game.kind_confident), ("base", true));
        assert_eq!(
            (game.title_id.as_str(), game.platform.as_str()),
            ("CUSA12345", "PS4")
        );
        let patch = kind_of(&ps4_pkg(&d, "u.pkg", GAME, 0x1A, 0x6210_0000, Some("gp")));
        assert_eq!((patch.kind.as_str(), patch.kind_confident), ("patch", true));
        let ac = "EP0700-CUSA12345_00-SEASONPASS000001";
        let dlc = kind_of(&ps4_pkg(&d, "d.pkg", ac, 0x1B, 0, Some("ac")));
        assert_eq!((dlc.kind.as_str(), dlc.kind_confident), ("dlc", true));
        // #638: a DLC that is only a licence (AL, 0x1C), with and without a PARAM.SFO.
        let al = "EP0700-CUSA12345_00-UNLOCKKEY0000002";
        let unlock = kind_of(&ps4_pkg(&d, "k.pkg", al, 0x1C, 0, Some("ac")));
        assert_eq!((unlock.kind.as_str(), unlock.kind_confident), ("dlc", true));
        assert_eq!(unlock.platform, "PS4");
        let bare = kind_of(&ps4_pkg(&d, "b.pkg", al, 0x1C, 0, None));
        assert_eq!(
            (bare.kind.as_str(), bare.title_id.as_str()),
            ("dlc", "CUSA12345")
        );
        let bare_ac = kind_of(&ps4_pkg(&d, "b2.pkg", ac, 0x1B, 0, None));
        assert_eq!(bare_ac.kind, "dlc");
        // A header that says "game" while its PARAM.SFO says add-on is an add-on.
        let odd = kind_of(&ps4_pkg(&d, "o.pkg", ac, 0x1A, 0, Some("ac")));
        assert_eq!((odd.kind.as_str(), odd.kind_confident), ("dlc", false));
    }

    /// #1382: an update or a game folder whose add-on IDs crash the PS5's system software is
    /// marked, in the library and in what the package page reads; one with a sound ID is not.
    #[test]
    fn broken_add_on_ids_are_marked_in_packages_and_folders() {
        let d = scratch();
        let with_id = |name: &str, id: &str| {
            let p = ps4_pkg(&d, name, GAME, 0x1A, 0x6210_0000, Some("gp"));
            let mut pkg = std::fs::read(&p).unwrap();
            pkg.truncate(0x120);
            let param = sfo(&[
                ("CATEGORY", "gp"),
                ("CONTENT_ID", GAME),
                ("SERVICE_ID_ADDCONT_ADD_1", id),
            ]);
            pkg[0x114..0x118].copy_from_slice(&(param.len() as u32).to_be_bytes());
            pkg.extend_from_slice(&param);
            std::fs::write(&p, pkg).unwrap();
            p
        };
        let bad = with_id("bad.pkg", "\r\n  ");
        let good = with_id("good.pkg", "EP0002-CUSA14876_00");
        let risk = |p: &Path| identify(p, "pkg").expect("a package").addon_id_risk;
        let why = risk(&bad).expect("marked");
        assert!(why.contains("SERVICE_ID_ADDCONT_ADD_1"), "{why}");
        assert_eq!(risk(&good), None);
        let cache = crate::inspect::InspectCache::new(4);
        assert!(cache.inspect(&bad).unwrap().1.warnings.contains(&why));
        assert!(!cache.inspect(&good).unwrap().1.warnings.contains(&why));

        let folder = d.join("CUSA12345-app");
        std::fs::create_dir_all(folder.join("sce_sys")).unwrap();
        std::fs::write(folder.join("eboot.bin"), b"eboot").unwrap();
        let param = sfo(&[
            ("CATEGORY", "gd"),
            ("CONTENT_ID", GAME),
            ("SERVICE_ID_ADDCONT_ADD_1", "\r\n  "),
        ]);
        std::fs::write(folder.join("sce_sys/param.sfo"), param).unwrap();
        let (_, seen) = cache.inspect(&folder).unwrap();
        assert_eq!(seen.addon_id_risk.as_ref(), Some(&why));
        assert!(seen.warnings.contains(&why));
    }

    #[test]
    fn a_game_with_all_its_dlc_is_one_copy_and_the_game_twice_is_a_duplicate() {
        let d = scratch();
        let shapes = [
            ("game.pkg", GAME, 0x1A, 0x0A00_0000, Some("gd")),
            ("update.pkg", GAME, 0x1A, 0x6210_0000, Some("gp")),
            (
                "dlc1.pkg",
                "EP0700-CUSA12345_00-SEASONPASS000001",
                0x1B,
                0,
                Some("ac"),
            ),
            (
                "dlc2.pkg",
                "EP0700-CUSA12345_00-COSTUMEPACK00002",
                0x1B,
                0,
                None,
            ),
            (
                "dlc3.pkg",
                "EP0700-CUSA12345_00-UNLOCKKEY0000003",
                0x1C,
                0,
                Some("ac"),
            ),
            (
                "dlc4.pkg",
                "EP0700-CUSA12345_00-UNLOCKKEY0000004",
                0x1C,
                0,
                None,
            ),
        ];
        let mut games = BTreeMap::new();
        let add = |games: &mut BTreeMap<_, _>, p: PathBuf| {
            let info = kind_of(&p);
            let loc = Location {
                path: p.display().to_string(),
                kind: "pkg".into(),
                size_bytes: std::fs::metadata(&p).unwrap().len(),
                pkg: Some(info.clone()),
                ..Location::default()
            };
            place(games, &info.title_id, loc);
        };
        for (name, cid, ct, flags, cat) in shapes {
            add(&mut games, ps4_pkg(&d, name, cid, ct, flags, cat));
        }
        finish(games.get_mut("CUSA12345").unwrap());
        let g = &games["CUSA12345"];
        assert_eq!(g.locations.len(), 6);
        assert_eq!((g.copies, g.is_duplicate), (1, false));
        assert_eq!(summarize(&games).duplicates_count, 0);

        // The same game stored a second time is a duplicate.
        add(
            &mut games,
            ps4_pkg(&d, "game-again.pkg", GAME, 0x1A, 0x0A00_0000, Some("gd")),
        );
        finish(games.get_mut("CUSA12345").unwrap());
        let g = &games["CUSA12345"];
        assert_eq!((g.copies, g.is_duplicate), (2, true));
        assert_eq!(summarize(&games).duplicates_count, 1);
    }

    /// A scratch folder removed when the test ends.
    struct Gone(PathBuf);
    impl Drop for Gone {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    /// A PS4 game package whose header declares `total` bytes, in a file of `have`.
    fn ps4_pkg_of(dir: &Path, name: &str, total: u64, have: u64) -> PathBuf {
        let p = ps4_pkg(dir, name, GAME, 0x1A, 0x0A00_0000, Some("gd"));
        let mut bytes = std::fs::read(&p).unwrap();
        assert!(bytes.len() < 0x400 && have >= 0x1000);
        bytes.resize(have as usize, 0);
        bytes[0x430..0x438].copy_from_slice(&total.to_be_bytes());
        std::fs::write(&p, bytes).unwrap();
        p
    }

    /// The audit's case: a PS4 package still being copied. Its header sits at the start and
    /// reads perfectly, so only the size it declares says the file is not all there.
    #[test]
    fn a_package_shorter_than_its_header_says_is_not_whole_and_organize_leaves_it() {
        use crate::collection::organize::{plan_cached, SKIP_INCOMPLETE};
        use crate::collection::organize_fs::LocalTree;
        let d = Gone(scratch());
        let root = d.0.join("lib");
        std::fs::create_dir_all(&root).unwrap();
        let p = ps4_pkg_of(&root, "copying.pkg", 0x9000, 0x1000);
        let info = kind_of(&p);
        assert!(!info.complete, "{info:?}");
        assert_eq!(info.error, None);
        assert_eq!(
            (info.title_id.as_str(), info.kind.as_str()),
            ("CUSA12345", "base")
        );
        assert!(info.kind_reason.contains("still being copied"), "{info:?}");
        let short = || {
            let (mut f, size) = open_any(&p).unwrap();
            cut_short(&mut f, size, None)
        };
        assert_eq!(short(), Some((0x1000, 0x9000)));

        // Organize leaves it where it is, and says why.
        let roots = [(root.clone(), "root".to_string())];
        let plan = plan_cached(&LocalTree, &root, None, &roots);
        assert!(plan.moves.is_empty(), "{:?}", plan.moves);
        let left = plan
            .skipped
            .iter()
            .find(|s| s.path == "copying.pkg")
            .expect("the package is listed as left alone");
        assert_eq!(left.reason, SKIP_INCOMPLETE);
        assert!(
            left.detail.contains("4096 of at least 36864 bytes"),
            "{left:?}"
        );

        // The copy finishes: the same file is whole, and is planned.
        let mut bytes = std::fs::read(&p).unwrap();
        bytes.resize(0x9000, 0);
        std::fs::write(&p, bytes).unwrap();
        assert!(kind_of(&p).complete);
        assert_eq!(short(), None);
        let plan = plan_cached(&LocalTree, &root, None, &roots);
        assert_eq!(plan.moves.len(), 1, "{:?}", plan.skipped);
        assert_eq!(plan.moves[0].from, "copying.pkg");

        // A split set is whole by all its parts together, not by its first file.
        let lead = ps4_pkg_of(&root, "set_0.pkg", 0x9000, 0x1000);
        assert!(identify_set(&lead, &[], 0x9000, false).complete);
        let short = identify_set(&lead, &[], 0x8000, false);
        assert!(!short.complete);
        assert!(
            short.kind_reason.contains("32768 of at least 36864"),
            "{short:?}"
        );
    }

    /// A PS5 package keeps what names it at its end, so one cut short can't be read at all:
    /// it is still told apart from a file that is no package.
    #[test]
    fn a_ps5_package_cut_before_its_container_is_not_whole() {
        use crate::collection::organize::{plan_cached, SKIP_INCOMPLETE};
        use crate::collection::organize_fs::LocalTree;
        let d = Gone(scratch());
        let root = d.0.join("lib");
        std::fs::create_dir_all(&root).unwrap();
        let block = 0x10000usize;
        let mut pkg = vec![0u8; 2 * block];
        pkg[0..4].copy_from_slice(&ps5upload_pkg::PKG_MAGIC_FIH.to_be_bytes());
        pkg[0x06..0x08].copy_from_slice(&3u16.to_le_bytes());
        pkg[0x10..0x18].copy_from_slice(&(block as u64).to_le_bytes());
        pkg[0x18..0x20].copy_from_slice(&(7 * block as u64).to_le_bytes());
        pkg[0x58..0x60].copy_from_slice(&(8 * block as u64).to_le_bytes());
        let p = root.join("PPSA01234.pkg");
        std::fs::write(&p, &pkg).unwrap();
        let info = kind_of(&p);
        assert!(!info.complete, "{info:?}");
        assert_eq!(info.error, None);
        assert!(info.kind_reason.contains("cut short"), "{info:?}");
        let plan = plan_cached(&LocalTree, &root, None, &[(root.clone(), "root".into())]);
        assert!(plan.moves.is_empty());
        assert_eq!(plan.skipped.len(), 1, "{:?}", plan.skipped);
        assert_eq!(plan.skipped[0].reason, SKIP_INCOMPLETE);
    }

    /// A PS5 `\x7FFIH` package: its embedded container's content ID, `content_type` and
    /// `content_flags`, no PARAM entry (the header alone names a PS5 package's kind).
    fn ps5_pkg(dir: &Path, name: &str, cid: &str, content_type: u32, flags: u32) -> PathBuf {
        let mut b = vec![0u8; 0x2000];
        b[0..4].copy_from_slice(&ps5upload_pkg::PKG_MAGIC_FIH.to_be_bytes());
        b[0x06..0x08].copy_from_slice(&3u16.to_le_bytes());
        b[0x58..0x60].copy_from_slice(&0x1000u64.to_le_bytes());
        let c = 0x1000usize;
        b[c..c + 4].copy_from_slice(&ps5upload_pkg::PKG_MAGIC.to_be_bytes());
        b[c + 0x40..c + 0x40 + cid.len()].copy_from_slice(cid.as_bytes());
        b[c + 0x74..c + 0x78].copy_from_slice(&content_type.to_be_bytes());
        b[c + 0x78..c + 0x7C].copy_from_slice(&flags.to_be_bytes());
        b[c + 0x10..c + 0x14].copy_from_slice(&1u32.to_be_bytes());
        b[c + 0x18..c + 0x1C].copy_from_slice(&0x100u32.to_be_bytes());
        let p = dir.join(name);
        std::fs::write(&p, &b).unwrap();
        p
    }

    const PS5_GAME: &str = "UP8103-PPSA25063_00-0363341581108235";
    const PS5_PATCH_JSON: &[u8] = br#"{"contentId":"UP8103-PPSA25063_00-0363341581108235","contentVersion":"01.000.301","titleId":"PPSA25063","applicationCategoryType":0}"#;

    #[test]
    fn every_ps5_package_shape_is_named_by_what_it_is() {
        let d = Gone(scratch());
        let game = kind_of(&ps5_pkg(&d.0, "g.pkg", PS5_GAME, 0x20, 0x0202_0000));
        assert_eq!((game.kind.as_str(), game.kind_confident), ("base", true));
        assert_eq!(
            (game.title_id.as_str(), game.platform.as_str()),
            ("PPSA25063", "PS5")
        );
        for flags in [0x4000_0000, 0x0010_0000, 0x4212_0000] {
            let patch = kind_of(&ps5_pkg(&d.0, "u.pkg", PS5_GAME, 0x20, flags));
            assert_eq!((patch.kind.as_str(), patch.kind_confident), ("patch", true));
        }
        let ac = "UP8103-PPSA25063_00-ADDONPACK0000001";
        let dlc = kind_of(&ps5_pkg(&d.0, "d.pkg", ac, 0x21, 0x0a02_0000));
        assert_eq!((dlc.kind.as_str(), dlc.kind_confident), ("dlc", true));
        let app = kind_of(&ps5_pkg(&d.0, "a.pkg", PS5_GAME, 0x26, 0x0602_0000));
        assert_eq!(app.kind, "base");
    }

    /// #1093: a PS5 patch package (`\x7FLIH`) carries the patched game's param.json, which
    /// reads like any game's (`applicationCategoryType` 0). It was named a game, so the game
    /// looked stored twice. Its format says update.
    #[test]
    fn a_ps5_patch_package_is_an_update_never_the_game() {
        let d = Gone(scratch());
        let p = crate::inspect::test_fixtures::write_lih_patch(&d.0, PS5_PATCH_JSON);
        let info = kind_of(&p);
        assert_eq!((info.kind.as_str(), info.kind_confident), ("patch", true));
        assert!(info.kind_reason.contains("patch package"), "{info:?}");
        assert_eq!(
            (
                info.title_id.as_str(),
                info.content_id.as_str(),
                info.version.as_str(),
                info.platform.as_str(),
            ),
            ("PPSA25063", PS5_GAME, "1.0.301", "PS5")
        );
        assert_eq!(info.error, None);

        // Beside the game it is an add-on: one copy, no duplicate, nothing to reclaim.
        let mut games = BTreeMap::new();
        let base = ps5_pkg(&d.0, "game.pkg", PS5_GAME, 0x20, 0x0202_0000);
        for path in [base, p] {
            let info = kind_of(&path);
            let loc = Location {
                path: path.display().to_string(),
                kind: "pkg".into(),
                size_bytes: std::fs::metadata(&path).unwrap().len(),
                pkg: Some(info),
                ..Location::default()
            };
            place(&mut games, "PPSA25063", loc);
        }
        finish(games.get_mut("PPSA25063").unwrap());
        let g = &games["PPSA25063"];
        assert_eq!((g.copies, g.is_duplicate), (1, false));
        assert_eq!(summarize(&games).reclaimable_bytes, 0);
    }

    /// Bytes that stop after `ok` bytes, as a server whose connection dropped: an error, or
    /// a read that ends early (`eof`).
    struct Drops {
        bytes: std::io::Cursor<Vec<u8>>,
        ok: u64,
        eof: bool,
    }

    impl std::io::Read for Drops {
        fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
            let at = self.bytes.position();
            if at >= self.ok {
                return if self.eof {
                    Ok(0)
                } else {
                    Err(std::io::Error::new(
                        std::io::ErrorKind::ConnectionAborted,
                        "Software caused connection abort",
                    ))
                };
            }
            let room = (self.ok - at) as usize;
            let n = buf.len().min(room);
            self.bytes.read(&mut buf[..n])
        }
    }

    impl std::io::Seek for Drops {
        fn seek(&mut self, to: SeekFrom) -> std::io::Result<u64> {
            self.bytes.seek(to)
        }
    }

    /// #1093: over a share whose connection drops part-way, a package whose header was read
    /// but whose PARAM was not must not be named from the header alone: a PS4 add-on whose
    /// header only says "game" (#638) was a game, kept as one until the file changed. It is
    /// "could not be read" instead, which is read again next scan and is no copy.
    #[test]
    fn a_package_read_part_way_over_a_dropped_connection_is_not_named() {
        let d = Gone(scratch());
        let ac = "EP0700-CUSA12345_00-SEASONPASS000001";
        let whole = std::fs::read(ps4_pkg(&d.0, "o.pkg", ac, 0x1A, 0, Some("ac"))).unwrap();
        let path = Path::new("remote://nas-1/games/o.pkg");
        let read = |ok: u64, eof: bool| {
            let size = whole.len() as u64;
            let f = Drops {
                bytes: std::io::Cursor::new(whole.clone()),
                ok,
                eof,
            };
            package_from(path, Box::new(f), size, None)
        };
        // Read whole, it is the add-on.
        assert_eq!(read(u64::MAX, false).kind, "dlc");
        // The connection drops after the header (0x120: its entry table too), before PARAM.SFO.
        for eof in [false, true] {
            let info = read(0x120, eof);
            assert_eq!(info.error.as_deref(), Some(READ_FAILED), "{info:?}");
            assert_eq!(info.kind, "");
            let loc = Location {
                kind: "pkg".into(),
                pkg: Some(info),
                ..Location::default()
            };
            assert!(!loc.is_copy());
        }
        // Dropped before the header is whole: not read either.
        assert_eq!(read(0x40, false).error.as_deref(), Some(READ_FAILED));

        // A PS5 package cut by a drop inside its container header is not read, never a game.
        let whole5 = std::fs::read(ps5_pkg(&d.0, "u.pkg", PS5_GAME, 0x20, 0x4000_0000)).unwrap();
        let f = Drops {
            bytes: std::io::Cursor::new(whole5.clone()),
            ok: 0x1040,
            eof: false,
        };
        let info = package_from(path, Box::new(f), whole5.len() as u64, None);
        assert_eq!(info.error.as_deref(), Some(READ_FAILED), "{info:?}");
    }

    #[test]
    fn a_content_id_is_found_in_a_file_name() {
        assert_eq!(
            content_id_in("backport/UP8103-PPSA25063_00-0363341581108235-4xx.pkg").as_deref(),
            Some("UP8103-PPSA25063_00-0363341581108235")
        );
        assert_eq!(
            content_id_in("up0102-ppsa02530_00-pragmata00000000.pkg").as_deref(),
            Some("UP0102-PPSA02530_00-PRAGMATA00000000")
        );
        assert_eq!(content_id_in("PPSA02530-patch.pkg"), None);
        assert_eq!(
            content_id_in("XUP0102-PPSA02530_00-PRAGMATA00000000.pkg"),
            None
        );
    }

    /// The same packages read from a saved server, in place: the same kinds as from this
    /// computer's disk, a patch package included.
    #[tokio::test(flavor = "multi_thread")]
    async fn packages_on_a_server_are_named_as_on_this_computer() {
        let d = Gone(scratch());
        let patch = std::fs::read(crate::inspect::test_fixtures::write_lih_patch(
            &d.0,
            PS5_PATCH_JSON,
        ))
        .unwrap();
        let game = std::fs::read(ps5_pkg(&d.0, "g.pkg", PS5_GAME, 0x20, 0x0202_0000)).unwrap();
        let update = std::fs::read(ps5_pkg(&d.0, "u.pkg", PS5_GAME, 0x20, 0x4000_0000)).unwrap();
        let dlc_cid = "UP8103-PPSA25063_00-ADDONPACK0000001";
        let dlc = std::fs::read(ps5_pkg(&d.0, "d.pkg", dlc_cid, 0x21, 0x0a02_0000)).unwrap();
        let ac = "EP0700-CUSA12345_00-SEASONPASS000001";
        let ps4_dlc = std::fs::read(ps4_pkg(&d.0, "o.pkg", ac, 0x1A, 0, Some("ac"))).unwrap();
        let ps4_patch =
            std::fs::read(ps4_pkg(&d.0, "p.pkg", GAME, 0x1A, 0x6210_0000, Some("gp"))).unwrap();
        let r = crate::remote::pool::testing::install_global(&[
            (
                "/k1093/backport (4.xx to 6.xx)/UP8103-PPSA25063_00-0363341581108235-4xx.pkg",
                &patch,
            ),
            ("/k1093/UP8103-PPSA25063_00-0363341581108235.pkg", &game),
            ("/k1093/update.pkg", &update),
            ("/k1093/dlc.pkg", &dlc),
            ("/k1093/ps4-dlc.pkg", &ps4_dlc),
            ("/k1093/ps4-patch.pkg", &ps4_patch),
        ]);
        let id = r
            .store
            .add(
                crate::remote::store::conn("NAS", crate::remote::store::Protocol::Nfs),
                crate::remote::store::Secret::None,
            )
            .unwrap()
            .conn
            .id;
        crate::convert_source::register();
        let kinds = tokio::task::spawn_blocking(move || {
            [
                "backport (4.xx to 6.xx)/UP8103-PPSA25063_00-0363341581108235-4xx.pkg",
                "UP8103-PPSA25063_00-0363341581108235.pkg",
                "update.pkg",
                "dlc.pkg",
                "ps4-dlc.pkg",
                "ps4-patch.pkg",
            ]
            .map(|name| {
                let info = kind_of(Path::new(&format!("remote://{id}/k1093/{name}")));
                assert_eq!(info.error, None, "{name}: {info:?}");
                info.kind
            })
        })
        .await
        .unwrap();
        assert_eq!(kinds, ["patch", "base", "patch", "dlc", "dlc", "patch"]);
    }
}
