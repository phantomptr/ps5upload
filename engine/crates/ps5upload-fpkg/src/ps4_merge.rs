//! A PS4 game with an update merged in: one source tree, for an image or folder that starts at
//! the update's version.
//!
//! An installed PS4 update is a second image the console lays over the game's at launch, and
//! holds only the files that changed or were added (see [`crate::ps4_pkg`]). A game that runs
//! from a folder or an image has no such layer: ShadowMount+ mounts one image or folder per
//! title, and its own pages count "updates merged into the base package" as part of the game
//! (drakmor/ShadowMountPlus docs/api.md), while separate update packages are installed through
//! the console's installer like any package. So an update goes into a game's image or folder
//! by merging it over the game, as merged backups are made: the game's files, each one the
//! update carries replaced by its copy, the files it adds added, and the update's `param.sfo`
//! (its version, title and changes) with CATEGORY `gp` made `gd`, a game again.
//!
//! Checked first: the game is a PS4 game (CATEGORY `gd`), the update is an update (`gp`) for
//! the same title ID, and its `APP_VER` is newer than the game's.
//!
//! Left out: an update's `target-deltainfo.dat` and `origin-deltainfo.dat` (they describe the
//! update against the version under it, which the merged game no longer has), and a
//! `sce_sys/param.json` the game had and the update hasn't (an image or folder of ours carries
//! one made from the old `param.sfo`; the build makes it again from the merged one).

use std::collections::HashMap;

use ps5upload_pkg::kind::version_cmp;
use ps5upload_pkg::sfo_params;

use crate::ps4_pkg::{sfo_text, Ps4Kind};
use crate::source::{SourceFile, SourceTree};
use crate::{format_err, Result};

const PARAM_SFO: &str = "sce_sys/param.sfo";
const PARAM_JSON: &str = "sce_sys/param.json";
/// Files an update carries that describe it against the version under it.
const UPDATE_ONLY: [&str; 2] = [
    "sce_sys/target-deltainfo.dat",
    "sce_sys/origin-deltainfo.dat",
];

#[derive(Clone, Copy, PartialEq, Eq)]
enum Side {
    Game,
    Update,
}

/// What a merge is: for the screen and the log.
#[derive(Debug, Clone, serde::Serialize)]
pub struct MergeInfo {
    pub title_id: String,
    pub title: Option<String>,
    /// The game's `APP_VER` and the update's.
    pub game_version: String,
    pub update_version: String,
    /// Files of the game the update replaces, and files it adds.
    pub replaced: usize,
    pub added: usize,
    /// Trophy files the update carries that are no trophy file (encrypted, as some update dumps
    /// have them): the game's own are kept instead (#1222).
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub kept_game_trophies: Vec<String>,
}

/// See the module docs.
pub struct Ps4Merged {
    game: Box<dyn SourceTree>,
    update: Box<dyn SourceTree>,
    files: Vec<SourceFile>,
    /// A listed path -> the side it is read from and its path there.
    from: HashMap<String, (Side, String)>,
    /// The merged `param.sfo` and its listed path.
    sfo: (String, Vec<u8>),
    empty_dirs: Vec<String>,
    info: MergeInfo,
}

fn find<'a>(files: &'a [SourceFile], path: &str) -> Option<&'a SourceFile> {
    files.iter().find(|f| f.path.eq_ignore_ascii_case(path))
}

type Params = Vec<(String, ps5upload_pkg::SfoValue)>;

/// A tree's `param.sfo`: its listed path, bytes and values, or why it has none.
fn params_of(tree: &mut dyn SourceTree, what: &str) -> Result<(String, Vec<u8>, Params)> {
    let Some(path) = find(tree.files(), PARAM_SFO).map(|f| f.path.clone()) else {
        return format_err(format!(
            "the {what} has no sce_sys/param.sfo, so it isn't a PS4 {what}"
        ));
    };
    let bytes = crate::source::read_small(tree, &path, crate::source::MAX_PARAM_BYTES)?;
    let params = sfo_params(&bytes).map_err(|e| {
        crate::Error::Format(format!("the {what}'s sce_sys/param.sfo can't be read: {e}"))
    })?;
    Ok((path, bytes, params))
}

/// `sfo` with its CATEGORY set to `category`, written in place: same layout, same length. Add-on
/// IDs that would crash a PS5 are made empty ([`ps5upload_pkg::addon_ids`], #1382).
pub fn with_category(sfo: &[u8], category: &str) -> Result<Vec<u8>> {
    let bad = || crate::Error::Format("param.sfo has no CATEGORY that can be rewritten".into());
    let le16 = |at: usize| {
        sfo.get(at..at + 2)
            .map(|b| u16::from_le_bytes([b[0], b[1]]))
    };
    let le32 = |at: usize| {
        sfo.get(at..at + 4)
            .map(|b| u32::from_le_bytes([b[0], b[1], b[2], b[3]]) as usize)
    };
    if sfo.get(..4) != Some(b"\0PSF".as_slice()) {
        return Err(bad());
    }
    let (keys, data, count) = (
        le32(8).ok_or_else(bad)?,
        le32(12).ok_or_else(bad)?,
        le32(16),
    );
    for i in 0..count.ok_or_else(bad)?.min(256) {
        let row = 0x14 + i * 16;
        let (Some(key_at), Some(fmt), Some(max), Some(at)) =
            (le16(row), le16(row + 2), le32(row + 8), le32(row + 12))
        else {
            return Err(bad());
        };
        let key_start = keys + key_at as usize;
        let key = sfo
            .get(key_start..)
            .and_then(|k| k.split(|b| *b == 0).next())
            .ok_or_else(bad)?;
        if key != b"CATEGORY" {
            continue;
        }
        let start = data + at;
        if fmt != 0x0204 || category.len() + 1 > max || start + max > sfo.len() {
            return Err(bad());
        }
        let mut out = sfo.to_vec();
        out[row + 4..row + 8].copy_from_slice(&(category.len() as u32 + 1).to_le_bytes());
        out[start..start + max].fill(0);
        out[start..start + category.len()].copy_from_slice(category.as_bytes());
        return Ok(ps5upload_pkg::addon_ids::without_short_ones(out));
    }
    Err(bad())
}

/// A PS4 trophy file's start (`DC A2 4D 00`).
pub const TRP_MAGIC: [u8; 4] = [0xDC, 0xA2, 0x4D, 0x00];

/// `sce_sys/trophy/trophyNN.trp`, in any letter case.
pub fn is_trophy_file(path: &str) -> bool {
    let low = path.to_ascii_lowercase();
    low.strip_prefix("sce_sys/trophy/trophy")
        .and_then(|r| r.strip_suffix(".trp"))
        .is_some_and(|n| !n.is_empty() && n.bytes().all(|b| b.is_ascii_digit()))
}

/// Whether `path` in `tree` starts as a trophy file does.
pub fn is_trp(tree: &mut dyn SourceTree, path: &str) -> bool {
    tree.read_range(path, 0, 4)
        .is_ok_and(|head| head.as_slice() == TRP_MAGIC)
}

impl Ps4Merged {
    /// `update` merged over `game`, after the checks in the module docs.
    pub fn new(mut game: Box<dyn SourceTree>, mut update: Box<dyn SourceTree>) -> Result<Self> {
        let (_, _, game_params) = params_of(&mut *game, "game")?;
        let (update_sfo_path, update_sfo, update_params) = params_of(&mut *update, "update")?;
        let category = |p: &[(String, ps5upload_pkg::SfoValue)]| {
            let c = sfo_text(p, "CATEGORY").unwrap_or_default();
            (Ps4Kind::of_category(&c), c)
        };
        match category(&game_params) {
            (Some(Ps4Kind::Game), _) => {}
            (Some(Ps4Kind::Patch), _) => {
                return format_err("the game chosen to merge into is itself an update")
            }
            (_, c) => {
                return format_err(format!(
                    "the game chosen to merge into isn't a PS4 game (its CATEGORY is {c:?})"
                ))
            }
        }
        if category(&update_params).0 != Some(Ps4Kind::Patch) {
            return format_err(format!(
                "the update chosen isn't a PS4 update (its CATEGORY is {:?}, not \"gp\")",
                category(&update_params).1
            ));
        }
        let title_of = |p: &[(String, ps5upload_pkg::SfoValue)]| {
            sfo_text(p, "TITLE_ID")
                .or_else(|| {
                    sfo_text(p, "CONTENT_ID")
                        .map(|c| ps5upload_pkg::kind::title_id_of_content_id(&c))
                })
                .unwrap_or_default()
                .to_ascii_uppercase()
        };
        let (game_id, update_id) = (title_of(&game_params), title_of(&update_params));
        if game_id.is_empty() || game_id != update_id {
            return format_err(format!(
                "the update is for {update_id}, and the game is {game_id}: they don't go together"
            ));
        }
        let game_version = sfo_text(&game_params, "APP_VER").unwrap_or_default();
        let update_version = sfo_text(&update_params, "APP_VER").unwrap_or_default();
        // No version is not a newer version: said as what it is.
        if update_version.trim().is_empty() {
            return format_err(
                "the update doesn't say its version (it has no APP_VER), so it can't be told \
                 to be newer than the game",
            );
        }
        if version_cmp(&update_version, &game_version) != std::cmp::Ordering::Greater {
            return format_err(format!(
                "the update ({update_version}) isn't newer than the game ({game_version}): \
                 the game already has it, or a later one"
            ));
        }

        // The game's files, then the update's over them, by name in any letter case.
        let mut files: Vec<SourceFile> = Vec::new();
        let mut from = HashMap::new();
        let mut index: HashMap<String, usize> = HashMap::new();
        let update_has_json = find(update.files(), PARAM_JSON).is_some();
        for f in game.files() {
            if f.path.eq_ignore_ascii_case(PARAM_JSON) && !update_has_json {
                continue;
            }
            index.insert(f.path.to_ascii_lowercase(), files.len());
            from.insert(f.path.clone(), (Side::Game, f.path.clone()));
            files.push(f.clone());
        }
        let (mut replaced, mut added) = (0, 0);
        let mut kept_game_trophies = Vec::new();
        let update_files = update.files().to_vec();
        for f in &update_files {
            if UPDATE_ONLY.iter().any(|p| f.path.eq_ignore_ascii_case(p)) {
                continue;
            }
            match index.get(&f.path.to_ascii_lowercase()) {
                // A trophy file the update carries encrypted would replace the game's good one,
                // and the console then refuses to start the game ("The data is corrupted",
                // 0x80551616 in its log): the game's is kept (#1222).
                Some(&i)
                    if is_trophy_file(&f.path)
                        && !is_trp(&mut *update, &f.path)
                        && is_trp(&mut *game, &files[i].path) =>
                {
                    kept_game_trophies.push(f.path.clone());
                    continue;
                }
                Some(&i) => {
                    from.remove(&files[i].path);
                    files[i] = f.clone();
                    replaced += 1;
                }
                None => {
                    index.insert(f.path.to_ascii_lowercase(), files.len());
                    files.push(f.clone());
                    added += 1;
                }
            }
            from.insert(f.path.clone(), (Side::Update, f.path.clone()));
        }

        let sfo = with_category(&update_sfo, "gd")?;
        if let Some(f) = files.iter_mut().find(|f| f.path == update_sfo_path) {
            f.size = sfo.len() as u64;
        }
        files.sort_by(|a, b| a.path.cmp(&b.path));
        let mut empty: Vec<String> = game.empty_dirs().to_vec();
        for d in update.empty_dirs() {
            if !empty.iter().any(|e| e.eq_ignore_ascii_case(d)) {
                empty.push(d.clone());
            }
        }
        let empty_dirs = crate::ps4_pkg::still_empty(&empty, &files);
        let info = MergeInfo {
            title_id: game_id,
            title: sfo_text(&update_params, "TITLE").or_else(|| sfo_text(&game_params, "TITLE")),
            game_version,
            update_version,
            replaced,
            added,
            kept_game_trophies,
        };
        Ok(Self {
            game,
            update,
            files,
            from,
            sfo: (update_sfo_path, sfo),
            empty_dirs,
            info,
        })
    }

    pub fn info(&self) -> &MergeInfo {
        &self.info
    }

    fn side(&mut self, path: &str) -> Result<(&mut dyn SourceTree, String)> {
        match self.from.get(path) {
            Some((Side::Game, p)) => Ok((&mut *self.game, p.clone())),
            Some((Side::Update, p)) => Ok((&mut *self.update, p.clone())),
            None => format_err(format!("{path} is not in the merged game")),
        }
    }
}

impl SourceTree for Ps4Merged {
    fn release(&mut self) {
        self.game.release();
        self.update.release();
    }

    fn files(&self) -> &[SourceFile] {
        &self.files
    }
    fn empty_dirs(&self) -> &[String] {
        &self.empty_dirs
    }
    fn read(&mut self, path: &str) -> Result<Vec<u8>> {
        if path == self.sfo.0 {
            return Ok(self.sfo.1.clone());
        }
        let (tree, at) = self.side(path)?;
        tree.read(&at)
    }
    fn read_range(&mut self, path: &str, offset: u64, len: usize) -> Result<Vec<u8>> {
        if path == self.sfo.0 {
            let b = &self.sfo.1;
            let start = usize::try_from(offset).unwrap_or(usize::MAX).min(b.len());
            let end = start.saturating_add(len).min(b.len());
            return Ok(b[start..end].to_vec());
        }
        let (tree, at) = self.side(path)?;
        tree.read_range(&at, offset, len)
    }
    fn describe(&self) -> String {
        format!(
            "{} with its update {} merged in ({} -> {}): {}",
            self.game.describe(),
            self.update.describe(),
            self.info.game_version,
            self.info.update_version,
            self.info.title_id
        )
    }
}

/// The game at `game` with the update at `update` merged in: each opened as
/// [`crate::source::open`] opens it (a package, image or folder, here or on a server).
pub fn open(game: &std::path::Path, update: &std::path::Path) -> Result<Ps4Merged> {
    Ps4Merged::new(crate::source::open(game)?, crate::source::open(update)?)
}

/// A whole PS4 game whose `param.sfo` says it is an update (CATEGORY `gp`): a game dumped with
/// its update installed, where the update's `sce_sys` was copied over the game's. The user says
/// it is the whole game (an update on its own is much smaller); it reads as the game at the
/// update's version, its `param.sfo` with CATEGORY `gd` and nothing else changed.
pub struct Ps4WholeGame {
    inner: Box<dyn SourceTree>,
    /// The rewritten `param.sfo` and its listed path.
    sfo: (String, Vec<u8>),
    files: Vec<SourceFile>,
}

impl Ps4WholeGame {
    /// `inner` as a game. Refused when its `param.sfo` doesn't say `gp`: a game needs nothing
    /// changed, and anything else isn't a PS4 game or update.
    pub fn new(mut inner: Box<dyn SourceTree>) -> Result<Self> {
        let (path, bytes, params) = params_of(&mut *inner, "game")?;
        let category = sfo_text(&params, "CATEGORY").unwrap_or_default();
        if Ps4Kind::of_category(&category) != Some(Ps4Kind::Patch) {
            return format_err(format!(
                "\"the whole game, dumped with its update installed\" is for a PS4 source whose \
                 param.sfo says it is an update (CATEGORY \"gp\"); this one's CATEGORY is \
                 {category:?}"
            ));
        }
        let sfo = with_category(&bytes, "gd")?;
        let mut files = inner.files().to_vec();
        if let Some(f) = files.iter_mut().find(|f| f.path == path) {
            f.size = sfo.len() as u64;
        }
        Ok(Self {
            inner,
            sfo: (path, sfo),
            files,
        })
    }
}

impl SourceTree for Ps4WholeGame {
    fn release(&mut self) {
        self.inner.release();
    }
    fn files(&self) -> &[SourceFile] {
        &self.files
    }
    fn empty_dirs(&self) -> &[String] {
        self.inner.empty_dirs()
    }
    fn read(&mut self, path: &str) -> Result<Vec<u8>> {
        if path == self.sfo.0 {
            return Ok(self.sfo.1.clone());
        }
        self.inner.read(path)
    }
    fn read_range(&mut self, path: &str, offset: u64, len: usize) -> Result<Vec<u8>> {
        if path == self.sfo.0 {
            let b = &self.sfo.1;
            let start = usize::try_from(offset).unwrap_or(usize::MAX).min(b.len());
            let end = start.saturating_add(len).min(b.len());
            return Ok(b[start..end].to_vec());
        }
        self.inner.read_range(path, offset, len)
    }
    fn notes(&self) -> Vec<String> {
        self.inner.notes()
    }
    fn describe(&self) -> String {
        format!(
            "{}, the whole game with its update installed (param.sfo CATEGORY gp made gd)",
            self.inner.describe()
        )
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A tree of files in memory.
    struct Mem {
        files: Vec<SourceFile>,
        data: HashMap<String, Vec<u8>>,
        empty: Vec<String>,
    }

    impl Mem {
        fn tree(entries: &[(&str, &[u8])], empty: &[&str]) -> Box<dyn SourceTree> {
            Box::new(Mem {
                files: entries
                    .iter()
                    .map(|(p, b)| SourceFile {
                        path: p.to_string(),
                        size: b.len() as u64,
                    })
                    .collect(),
                data: entries
                    .iter()
                    .map(|(p, b)| (p.to_string(), b.to_vec()))
                    .collect(),
                empty: empty.iter().map(|s| s.to_string()).collect(),
            })
        }
    }

    impl SourceTree for Mem {
        fn files(&self) -> &[SourceFile] {
            &self.files
        }
        fn empty_dirs(&self) -> &[String] {
            &self.empty
        }
        fn read(&mut self, path: &str) -> Result<Vec<u8>> {
            Ok(self.data[path].clone())
        }
        fn describe(&self) -> String {
            "memory".into()
        }
    }

    /// A PSF as LibOrbisPkg and Alembic write one: (key, text) values, each padded to 8.
    fn sfo(values: &[(&str, &str)]) -> Vec<u8> {
        let (mut rows, mut keys, mut data) = (Vec::new(), Vec::new(), Vec::new());
        for (k, v) in values {
            let raw = format!("{v}\0").into_bytes();
            let max = raw.len().div_ceil(8) * 8;
            rows.extend_from_slice(&(keys.len() as u16).to_le_bytes());
            rows.extend_from_slice(&0x0204u16.to_le_bytes());
            rows.extend_from_slice(&(raw.len() as u32).to_le_bytes());
            rows.extend_from_slice(&(max as u32).to_le_bytes());
            rows.extend_from_slice(&(data.len() as u32).to_le_bytes());
            keys.extend_from_slice(k.as_bytes());
            keys.push(0);
            data.extend_from_slice(&raw);
            data.resize(data.len() + max - raw.len(), 0);
        }
        while (0x14 + rows.len() + keys.len()) % 4 != 0 {
            keys.push(0);
        }
        let mut out = b"\0PSF".to_vec();
        out.extend_from_slice(&0x101u32.to_le_bytes());
        out.extend_from_slice(&((0x14 + rows.len()) as u32).to_le_bytes());
        out.extend_from_slice(&((0x14 + rows.len() + keys.len()) as u32).to_le_bytes());
        out.extend_from_slice(&(values.len() as u32).to_le_bytes());
        out.extend(rows);
        out.extend(keys);
        out.extend(data);
        out
    }

    fn text(sfo: &[u8], key: &str) -> String {
        sfo_text(&sfo_params(sfo).unwrap(), key).unwrap_or_default()
    }

    fn game() -> Box<dyn SourceTree> {
        Mem::tree(
            &[
                ("eboot.bin", b"old eboot"),
                ("data/a.bin", b"a"),
                ("Data/Keep.bin", b"kept"),
                (
                    "sce_sys/param.sfo",
                    &sfo(&[
                        ("CATEGORY", "gd"),
                        ("APP_VER", "01.00"),
                        ("TITLE_ID", "CUSA99990"),
                        ("TITLE", "Old"),
                    ]),
                ),
                ("sce_sys/param.json", b"{}"),
            ],
            &["data/empty", "sce_sys/changeinfo"],
        )
    }

    fn update(version: &str, title: &str) -> Box<dyn SourceTree> {
        Mem::tree(
            &[
                ("eboot.bin", b"new eboot"),
                ("data/A.bin", b"A from the update"),
                ("data/new.bin", b"new"),
                ("sce_sys/changeinfo/changeinfo.xml", b"<x/>"),
                ("sce_sys/target-deltainfo.dat", b"delta"),
                (
                    "sce_sys/param.sfo",
                    &sfo(&[
                        ("CATEGORY", "gp"),
                        ("APP_VER", version),
                        ("TITLE_ID", title),
                        ("TITLE", "New"),
                    ]),
                ),
            ],
            &[],
        )
    }

    #[test]
    fn the_update_wins_and_the_game_fills_in() {
        let mut m = Ps4Merged::new(game(), update("01.05", "CUSA99990")).unwrap();
        let names: Vec<&str> = m.files().iter().map(|f| f.path.as_str()).collect();
        assert_eq!(
            names,
            [
                "Data/Keep.bin",
                "data/A.bin",
                "data/new.bin",
                "eboot.bin",
                "sce_sys/changeinfo/changeinfo.xml",
                "sce_sys/param.sfo",
            ]
        );
        assert_eq!(m.read("eboot.bin").unwrap(), b"new eboot");
        assert_eq!(m.read("data/A.bin").unwrap(), b"A from the update");
        assert_eq!(m.read("Data/Keep.bin").unwrap(), b"kept");
        assert_eq!(m.read_range("data/new.bin", 1, 5).unwrap(), b"ew");
        let sfo = m.read("sce_sys/param.sfo").unwrap();
        assert_eq!(text(&sfo, "CATEGORY"), "gd");
        assert_eq!(text(&sfo, "APP_VER"), "01.05");
        assert_eq!(text(&sfo, "TITLE"), "New");
        let listed = m.files().iter().find(|f| f.path == "sce_sys/param.sfo");
        assert_eq!(listed.unwrap().size, sfo.len() as u64);
        // The folder the update filled is no longer empty.
        assert_eq!(m.empty_dirs(), ["data/empty"]);
        let info = m.info();
        assert_eq!((info.replaced, info.added), (3, 2));
        assert_eq!(info.title_id, "CUSA99990");
    }

    /// #1222: an update dump carried its trophy file encrypted; merged over the game it replaced
    /// the game's good one, and the console refused to start the game ("The data is corrupted").
    #[test]
    fn an_encrypted_trophy_file_in_the_update_keeps_the_games() {
        let good: &[u8] = &[0xDC, 0xA2, 0x4D, 0x00, 1, 2, 3, 4];
        let sealed: &[u8] = &[0x9E, 0x11, 0x42, 0x07, 5, 6, 7, 8];
        let game_sfo = sfo(&[
            ("CATEGORY", "gd"),
            ("APP_VER", "01.00"),
            ("TITLE_ID", "CUSA03979"),
        ]);
        let update_sfo = sfo(&[
            ("CATEGORY", "gp"),
            ("APP_VER", "01.03"),
            ("TITLE_ID", "CUSA03979"),
        ]);
        let game = |trp: &[u8]| {
            Mem::tree(
                &[
                    ("eboot.bin", b"e"),
                    ("sce_sys/param.sfo", &game_sfo),
                    ("sce_sys/trophy/trophy00.trp", trp),
                ],
                &[],
            )
        };
        let update = |trp: &[u8]| {
            Mem::tree(
                &[
                    ("sce_sys/param.sfo", &update_sfo),
                    ("sce_sys/trophy/trophy00.trp", trp),
                ],
                &[],
            )
        };
        let mut m = Ps4Merged::new(game(good), update(sealed)).unwrap();
        assert_eq!(m.read("sce_sys/trophy/trophy00.trp").unwrap(), good);
        assert_eq!(m.info().kept_game_trophies, ["sce_sys/trophy/trophy00.trp"]);
        assert!(is_trp(&mut m, "sce_sys/trophy/trophy00.trp"));
        // A good one in the update still wins, as every other file of it does.
        let newer: &[u8] = &[0xDC, 0xA2, 0x4D, 0x00, 9, 9, 9, 9];
        let mut m = Ps4Merged::new(game(good), update(newer)).unwrap();
        assert_eq!(m.read("sce_sys/trophy/trophy00.trp").unwrap(), newer);
        assert!(m.info().kept_game_trophies.is_empty());
        // Neither readable: nothing better to keep, and the build's check says so.
        let mut m = Ps4Merged::new(game(sealed), update(sealed)).unwrap();
        assert!(!is_trp(&mut m, "sce_sys/trophy/trophy00.trp"));
        assert!(is_trophy_file("sce_sys/Trophy/TROPHY01.TRP"));
        assert!(!is_trophy_file("sce_sys/trophy/trophy.trp"));
        assert!(!is_trophy_file("sce_sys/trophy/trophy00.trp.bak"));
    }

    #[test]
    fn a_wrong_pair_is_refused_in_words() {
        let err = |g, u| Ps4Merged::new(g, u).err().expect("refused").to_string();
        let e = err(game(), update("01.05", "CUSA11111"));
        assert!(e.contains("is for CUSA11111"), "{e}");
        let e = err(game(), update("01.00", "CUSA99990"));
        assert!(e.contains("isn't newer"), "{e}");
        // An update that names no version used to count as newer than any game.
        let e = err(game(), update("", "CUSA99990"));
        assert!(e.contains("doesn't say its version"), "{e}");
        let e = err(update("01.05", "CUSA99990"), update("01.06", "CUSA99990"));
        assert!(e.contains("itself an update"), "{e}");
        let e = err(game(), game());
        assert!(e.contains("isn't a PS4 update"), "{e}");
        let e = err(
            Mem::tree(&[("eboot.bin", b"x")], &[]),
            update("01.05", "CUSA99990"),
        );
        assert!(e.contains("no sce_sys/param.sfo"), "{e}");
    }

    /// The update LibOrbisPkg wrote (tests/fixtures/ps4/make_extras.py) over the game Alembic
    /// wrote: the merged game has every file of both, the update's where both have one.
    #[test]
    fn a_real_update_merges_over_its_game() {
        use crate::ps4_pkg::tests::{asset, open_fixture};
        let game = open_fixture("synthetic").unwrap();
        let update = open_fixture("update").unwrap();
        let mut m = Ps4Merged::new(Box::new(game), Box::new(update)).unwrap();
        let names: Vec<&str> = m.files().iter().map(|f| f.path.as_str()).collect();
        for want in [
            "eboot.bin",
            "data/empty.bin",
            "data/added.bin",
            "data/sub/asset.bin",
            "sce_sys/changeinfo/changeinfo.xml",
            "sce_sys/icon0.png",
            "sce_sys/param.sfo",
        ] {
            assert!(names.contains(&want), "{want} in {names:?}");
        }
        assert_eq!(m.read("eboot.bin").unwrap(), b"\x7fELF patched eboot 01.05");
        assert_eq!(
            m.read("data/sub/asset.bin").unwrap(),
            asset("patched", 9000)
        );
        assert_eq!(m.read("data/empty.bin").unwrap(), b"");
        assert_eq!(m.read("data/added.bin").unwrap(), b"added by the update");
        assert_eq!(
            m.read("sce_sys/icon0.png").unwrap(),
            b"\x89PNG\r\n\x1a\nnew icon"
        );
        let sfo = m.read("sce_sys/param.sfo").unwrap();
        assert_eq!(text(&sfo, "CATEGORY"), "gd");
        assert_eq!(text(&sfo, "APP_VER"), "01.05");
        let info = m.info();
        assert_eq!(
            (info.game_version.as_str(), info.update_version.as_str()),
            ("01.00", "01.05")
        );
        // A PS4 game again: it gets the param.json ShadowMount+ reads.
        let with = crate::ps4_param::Ps4Params::wrap(&mut m).unwrap();
        assert!(with.is_some_and(|w| w.files().iter().any(|f| f.path == "sce_sys/param.json")));
    }

    #[test]
    fn the_category_is_rewritten_in_place() {
        let before = sfo(&[("APP_VER", "01.05"), ("CATEGORY", "gp"), ("TITLE", "T")]);
        let after = with_category(&before, "gd").unwrap();
        assert_eq!(before.len(), after.len());
        assert_eq!(text(&after, "CATEGORY"), "gd");
        assert_eq!(text(&after, "TITLE"), "T");
        assert!(with_category(b"not a psf", "gd").is_err());
        // #1382: an update's broken add-on IDs crash the PS5 from the merged game too.
        let id = "EP0002-CUSA14876_00";
        let before = sfo(&[
            ("CATEGORY", "gp"),
            ("SERVICE_ID_ADDCONT_ADD_1", id),
            ("SERVICE_ID_ADDCONT_ADD_2", "\r\n  "),
        ]);
        let after = with_category(&before, "gd").unwrap();
        assert_eq!(before.len(), after.len());
        assert_eq!(text(&after, "SERVICE_ID_ADDCONT_ADD_1"), id);
        assert_eq!(text(&after, "SERVICE_ID_ADDCONT_ADD_2"), "");
        assert!(with_category(&sfo(&[("TITLE", "T")]), "gd").is_err());
    }

    /// A game dumped with its update installed says gp; as the whole game it reads as a game at
    /// the update's version, every other file as it is. A source that is a game already, or an
    /// add-on, is refused.
    #[test]
    fn a_whole_game_that_says_update_reads_as_a_game() {
        let mut w = Ps4WholeGame::new(update("01.09", "CUSA00207")).unwrap();
        let sfo_bytes = w.read("sce_sys/param.sfo").unwrap();
        assert_eq!(text(&sfo_bytes, "CATEGORY"), "gd");
        assert_eq!(text(&sfo_bytes, "APP_VER"), "01.09");
        assert_eq!(text(&sfo_bytes, "TITLE_ID"), "CUSA00207");
        let listed = w.files().iter().find(|f| f.path == "sce_sys/param.sfo");
        assert_eq!(listed.unwrap().size, sfo_bytes.len() as u64);
        assert_eq!(w.read_range("sce_sys/param.sfo", 0, 4).unwrap(), b"\0PSF");
        assert_eq!(w.read("eboot.bin").unwrap(), b"new eboot");
        assert_eq!(w.files().len(), 6);
        assert!(w.describe().contains("gp made gd"));
        // A game as far as a PS4 package is concerned (this one only lacks a CONTENT_ID).
        let why = crate::ps4_pkg_write::refusal(&mut w).unwrap_or_default();
        assert!(!why.contains("PS4 update"), "{why}");

        let err = Ps4WholeGame::new(game()).err().unwrap().to_string();
        assert!(err.contains("\"gd\""), "{err}");
    }
}
