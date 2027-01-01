//! A PS5 game's trophies, to look at: names, grades, pictures and what each user has earned.
//! Reads three plain files through the helper's file reads and changes nothing on the console.
//!
//! - `GET /api/ps5/trophies?addr=&title_id=[&user=][&lang=]`
//! - `GET /api/ps5/trophies/earned?addr=&from=[&to=][&lang=]`
//! - `GET /api/ps5/trophies/icon?addr=&set=&id=`
//!
//! Where things are (each checked on a PS5 Pro on 13.60 against all 21 of its sets):
//!
//! * `/system_data/priv/appmeta/<title id>/trophy2/npbind.dat` names the game's sets (`NPWR…_00`).
//! * `/user/trophy2/nobackup/conf/<set>/TROPHY.UCP`: a big-endian archive (magic `B228C60A`, entry
//!   count at 0x10, entry size at 0x14, table at 0x60: name\[32\], offset u64, size u64) holding
//!   `tropconf.json` (grades), `tropmeta_<language>.json` (names) and `trop<id>.png`.
//! * `/user/home/<user>/trophy2/nobackup/data/<set>/TRPTITLE.DAT`: the progress. `T2PD` blocks
//!   (payload/include/trophy_fix.h) whose data, joined, is a `T2TD` stream: table count at 8,
//!   directory at 0x30 (tag, record size, version, count: u32 each; offset u64). Table 0x800 has one
//!   record per trophy, each after a 16-byte header: id at 0x10, flags at 0x14 (bit 0: earned), the
//!   time at 0x20 in microseconds since the year 1.
//!
//! The progress file also holds the account, user and device ids. They are never returned or
//! logged. PS4 games keep their progress encrypted, so they have no list here.

use std::collections::BTreeMap;

use axum::extract::Query;
use axum::http::{header, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::Json;
use ps5upload_core::fs_ops;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use crate::{json_err, missing_console_addr, required_console_addr};

const CONF: &str = "/user/trophy2/nobackup/conf";
const HOME: &str = "/user/home";
/// Seen: 40 to 170 entries, 100 KB of names, 60 KB of progress, icons of 270 KB.
const MAX_ENTRIES: usize = 4096;
const MAX_JSON: u64 = 4 << 20;
const MAX_ICON: u64 = 4 << 20;
const MAX_PROGRESS: u64 = 4 << 20;
/// Seconds from 0001-01-01 to 1970-01-01.
const YEAR_ONE_TO_UNIX: u64 = 62_135_596_800;

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub(crate) struct Trophy {
    pub id: String,
    /// `platinum`, `gold`, `silver`, `bronze`, or what the file says for anything else.
    pub grade: String,
    pub hidden: bool,
    pub name: String,
    pub detail: String,
    pub earned: bool,
    /// When it was earned (Unix seconds); `null` when the console kept no time.
    pub earned_at: Option<u64>,
}

#[derive(Debug, Clone, Serialize)]
pub(crate) struct TrophySet {
    pub set: String,
    pub name: String,
    pub trophies: Vec<Trophy>,
    pub earned: usize,
    /// `false`: the user's progress could not be read, so nothing counts as earned or not.
    pub progress_known: bool,
}

#[derive(Debug, Clone, Serialize)]
pub(crate) struct TrophyView {
    pub sets: Vec<TrophySet>,
    /// The users with progress in this game, as the console names their folders (8 hex digits).
    pub users: Vec<String>,
    /// Whose progress this is.
    pub user: Option<String>,
}

/// How the console's files are read; a map of made-up ones in the tests.
trait Files {
    /// `len` bytes at `at`, fewer at the file's end; `None` when there is no such file.
    fn read(&self, path: &str, at: u64, len: u64) -> Result<Option<Vec<u8>>, String>;
    fn folders(&self, path: &str) -> Result<Vec<String>, String>;
}

struct Console<'a>(&'a str);

impl Files for Console<'_> {
    fn read(&self, path: &str, at: u64, len: u64) -> Result<Option<Vec<u8>>, String> {
        // `npbind.dat` is on a system partition: read only, and only when asked for on purpose.
        let system = path.starts_with("/system_data/");
        match fs_ops::fs_read_with_timeout(self.0, path, at, len, None, system) {
            Ok(b) => Ok(Some(b)),
            Err(e) if fs_ops::is_not_found(&format!("{e:#}")) => Ok(None),
            Err(e) => Err(format!("{e:#}")),
        }
    }

    fn folders(&self, path: &str) -> Result<Vec<String>, String> {
        match fs_ops::list_dir(self.0, path, fs_ops::ListDirOptions::default()) {
            Ok(l) => Ok(l
                .entries
                .into_iter()
                .filter(|e| e.kind == "dir")
                .map(|e| e.name)
                .collect()),
            Err(e) if fs_ops::is_not_found(&format!("{e:#}")) => Ok(Vec::new()),
            Err(e) => Err(format!("{e:#}")),
        }
    }
}

fn be32(b: &[u8], at: usize) -> Option<u32> {
    Some(u32::from_be_bytes(
        b.get(at..at.checked_add(4)?)?.try_into().ok()?,
    ))
}

fn be64(b: &[u8], at: usize) -> Option<u64> {
    Some(u64::from_be_bytes(
        b.get(at..at.checked_add(8)?)?.try_into().ok()?,
    ))
}

/// A set's name, `NPWR12345_00`. It becomes part of a path.
fn is_set_id(s: &str) -> bool {
    let b = s.as_bytes();
    b.len() == 12
        && b.starts_with(b"NPWR")
        && b[4..9].iter().all(u8::is_ascii_digit)
        && b[9] == b'_'
        && b[10..].iter().all(u8::is_ascii_digit)
}

fn is_title_id(s: &str) -> bool {
    let b = s.as_bytes();
    b.len() == 9
        && b[..4].iter().all(u8::is_ascii_uppercase)
        && b[4..].iter().all(u8::is_ascii_digit)
}

fn is_user(s: &str) -> bool {
    s.len() == 8 && s.bytes().all(|b| b.is_ascii_hexdigit())
}

/// The sets `npbind.dat` names, in its order, each once.
fn sets_in(npbind: &[u8]) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    for w in npbind.windows(12) {
        if let Some(s) = std::str::from_utf8(w).ok().filter(|s| is_set_id(s)) {
            if !out.iter().any(|o| o == s) {
                out.push(s.to_string());
            }
        }
    }
    out
}

/// The files in a `TROPHY.UCP`: name to (offset, size).
type Toc = BTreeMap<String, (u64, u64)>;

fn toc_of(files: &dyn Files, path: &str) -> Result<Option<Toc>, String> {
    let bad = || format!("{path}: not a trophy file this version knows");
    let Some(head) = files.read(path, 0, 0x60)? else {
        return Ok(None);
    };
    if head.get(..4) != Some(&[0xB2, 0x28, 0xC6, 0x0A]) {
        return Err(bad());
    }
    let count = be32(&head, 0x10).ok_or_else(bad)? as usize;
    let size = be32(&head, 0x14).ok_or_else(bad)? as usize;
    if count > MAX_ENTRIES || !(0x30..=0x400).contains(&size) {
        return Err(bad());
    }
    let table = files
        .read(path, 0x60, (count * size) as u64)?
        .ok_or_else(bad)?;
    let mut toc = Toc::new();
    for e in table.chunks_exact(size) {
        let name = e[..32].split(|b| *b == 0).next().unwrap_or_default();
        let (Ok(name), Some(at), Some(len)) =
            (std::str::from_utf8(name), be64(e, 0x20), be64(e, 0x28))
        else {
            return Err(bad());
        };
        toc.insert(name.to_string(), (at, len));
    }
    if toc.len() < count {
        return Err(bad());
    }
    Ok(Some(toc))
}

fn member(
    files: &dyn Files,
    path: &str,
    toc: &Toc,
    name: &str,
    max: u64,
) -> Result<Option<Vec<u8>>, String> {
    let Some(&(at, len)) = toc.get(name) else {
        return Ok(None);
    };
    if len > max {
        return Err(format!("{path}: {name} is too large ({len} bytes)"));
    }
    let mut out: Vec<u8> = Vec::new();
    // The helper answers at most 2 MiB at once.
    while (out.len() as u64) < len {
        let have = out.len() as u64;
        let piece = files
            .read(path, at.saturating_add(have), (len - have).min(1 << 20))?
            .unwrap_or_default();
        if piece.is_empty() {
            return Err(format!("{path}: {name} is cut off"));
        }
        out.extend_from_slice(&piece[..piece.len().min((len - have) as usize)]);
    }
    Ok(Some(out))
}

/// The console's language names for the app's. Chinese is named by its script there.
fn names_file(toc: &Toc, lang: &str, default: &str) -> Option<String> {
    let has = |l: &str| {
        let f = format!("tropmeta_{l}.json");
        toc.contains_key(&f).then_some(f)
    };
    let wanted = match lang {
        "zh-CN" => "zh-Hans",
        "zh-TW" => "zh-Hant",
        "es" => "es-ES",
        "fr" => "fr-FR",
        "en" => "en-US",
        l => l,
    };
    let family = wanted.split('-').next().unwrap_or(wanted);
    has(wanted)
        .or_else(|| {
            // Any variety of the language, but never the other Chinese script.
            (family != "zh" && !family.is_empty())
                .then(|| {
                    let start = format!("tropmeta_{family}-");
                    toc.keys()
                        .find(|k| k.starts_with(&start) && k.ends_with(".json"))
                        .cloned()
                })
                .flatten()
        })
        .or_else(|| has(default))
        .or_else(|| has("en-US"))
        .or_else(|| {
            toc.keys()
                .find(|k| k.starts_with("tropmeta_") && k.ends_with(".json"))
                .cloned()
        })
}

#[derive(Deserialize)]
struct Conf {
    #[serde(rename = "defaultLanguage", default)]
    default_language: String,
    trophies: Vec<ConfTrophy>,
}

#[derive(Deserialize)]
struct ConfTrophy {
    id: String,
    #[serde(default)]
    grade: String,
    #[serde(default)]
    hidden: bool,
}

#[derive(Deserialize)]
struct Names {
    metadata: NamesIn,
}

#[derive(Deserialize)]
struct NamesIn {
    #[serde(rename = "titleMetadata", default)]
    title: NameOf,
    #[serde(rename = "trophyMetadata", default)]
    trophies: Vec<NameOf>,
}

#[derive(Deserialize, Default)]
struct NameOf {
    #[serde(default)]
    id: String,
    #[serde(default)]
    name: String,
    #[serde(default)]
    detail: String,
}

fn grade_word(g: &str) -> &str {
    match g {
        "P" => "platinum",
        "G" => "gold",
        "S" => "silver",
        "B" => "bronze",
        other => other,
    }
}

/// What a user earned: trophy number to the time, for the earned ones only.
type Progress = BTreeMap<u32, Option<u64>>;

/// Reads a `TRPTITLE.DAT`. `None` for anything that isn't one, or whose blocks don't match their
/// checksums (the console may be writing it just now).
fn progress_of(file: &[u8]) -> Option<Progress> {
    const HEAD: usize = 0x40;
    const DATA: usize = 0x400;
    const STRIDE: usize = 0x420;
    if file.get(..4)? != b"T2PD" || be64(file, 8)? != STRIDE as u64 {
        return None;
    }
    let blocks = usize::try_from(be64(file, 0x20)?).ok()?;
    if blocks > file.len() / STRIDE {
        return None;
    }
    let mut s = Vec::with_capacity(blocks * DATA);
    for b in file
        .get(HEAD..)?
        .as_chunks::<STRIDE>()
        .0
        .iter()
        .take(blocks)
    {
        let (data, sum) = b.split_at(DATA);
        let unused = sum.iter().all(|b| *b == 0) && data.iter().all(|b| *b == 0);
        if !unused && Sha256::digest(data)[..] != sum[..32] {
            return None;
        }
        s.extend_from_slice(data);
    }
    if s.len() != blocks * DATA || s.get(..4)? != b"T2TD" {
        return None;
    }
    let tables = be32(&s, 8)? as usize;
    for t in 0..tables.min(64) {
        let e = 0x30 + t * 32;
        if be32(&s, e)? != 0x800 {
            continue;
        }
        let size = be32(&s, e + 4)? as usize;
        let count = be32(&s, e + 12)? as usize;
        let at = usize::try_from(be64(&s, e + 16)?).ok()?;
        if size < 0x18 || count > MAX_ENTRIES {
            return None;
        }
        let mut out = Progress::new();
        for i in 0..count {
            let r = at.checked_add(i.checked_mul(size.checked_add(16)?)?)?;
            let (id, flags, time) = (
                be32(&s, r.checked_add(0x10)?)?,
                be32(&s, r.checked_add(0x14)?)?,
                be64(&s, r.checked_add(0x20)?)?,
            );
            if flags & 1 == 1 {
                out.insert(id, (time / 1_000_000).checked_sub(YEAR_ONE_TO_UNIX));
            }
        }
        return Some(out);
    }
    None
}

fn progress_path(user: &str, set: &str) -> String {
    format!("{HOME}/{user}/trophy2/nobackup/data/{set}/TRPTITLE.DAT")
}

/// `Ok(None)`: this user has no progress in the set.
fn read_progress(
    files: &dyn Files,
    user: &str,
    set: &str,
) -> Result<Option<Option<Progress>>, String> {
    let path = progress_path(user, set);
    // Twice: a file the console was writing just now is whole a moment later.
    for last in [false, true] {
        let Some(b) = files.read(&path, 0, MAX_PROGRESS)? else {
            return Ok(None);
        };
        let p = progress_of(&b);
        if p.is_some() || last {
            return Ok(Some(p));
        }
        std::thread::sleep(std::time::Duration::from_millis(150));
    }
    Ok(None)
}

fn read_set(
    files: &dyn Files,
    set: &str,
    lang: &str,
    progress: Option<&Progress>,
) -> Result<Option<TrophySet>, String> {
    let path = format!("{CONF}/{set}/TROPHY.UCP");
    let Some(toc) = toc_of(files, &path)? else {
        return Ok(None);
    };
    let json = |name: &str| {
        member(files, &path, &toc, name, MAX_JSON)?.ok_or_else(|| format!("{path}: no {name}"))
    };
    let conf: Conf =
        serde_json::from_slice(&json("tropconf.json")?).map_err(|e| format!("{path}: {e}"))?;
    let names: Option<Names> = match names_file(&toc, lang, &conf.default_language) {
        Some(f) => Some(serde_json::from_slice(&json(&f)?).map_err(|e| format!("{path}: {e}"))?),
        None => None,
    };
    let (title, mut by_id) = names.map_or_else(Default::default, |n| {
        let m: BTreeMap<String, NameOf> = n
            .metadata
            .trophies
            .into_iter()
            .map(|t| (t.id.clone(), t))
            .collect();
        (n.metadata.title.name, m)
    });
    let trophies: Vec<Trophy> = conf
        .trophies
        .into_iter()
        .map(|t| {
            let n = by_id.remove(&t.id).unwrap_or_default();
            let got =
                t.id.parse()
                    .ok()
                    .and_then(|id: u32| progress.and_then(|p| p.get(&id)));
            Trophy {
                grade: grade_word(&t.grade).to_string(),
                hidden: t.hidden,
                name: n.name,
                detail: n.detail,
                earned: got.is_some(),
                earned_at: got.copied().flatten(),
                id: t.id,
            }
        })
        .collect();
    Ok(Some(TrophySet {
        set: set.to_string(),
        name: title,
        earned: trophies.iter().filter(|t| t.earned).count(),
        trophies,
        progress_known: progress.is_some(),
    }))
}

fn view(
    files: &dyn Files,
    title_id: &str,
    user: Option<&str>,
    lang: &str,
) -> Result<TrophyView, String> {
    let bind = format!("/system_data/priv/appmeta/{title_id}/trophy2/npbind.dat");
    let sets = files
        .read(&bind, 0, 64 * 1024)?
        .map(|b| sets_in(&b))
        .unwrap_or_default();
    let mut progress: BTreeMap<String, BTreeMap<String, Option<Progress>>> = BTreeMap::new();
    if !sets.is_empty() {
        for u in files.folders(HOME)?.into_iter().filter(|u| is_user(u)) {
            for s in &sets {
                if let Some(p) = read_progress(files, &u, s)? {
                    progress.entry(u.clone()).or_default().insert(s.clone(), p);
                }
            }
        }
    }
    // The one asked for, else whoever earned something last, else the first.
    let latest = |sets: &BTreeMap<String, Option<Progress>>| {
        sets.values()
            .flatten()
            .flat_map(|p| p.values().flatten().copied())
            .max()
    };
    let chosen = user
        .filter(|u| progress.contains_key(*u))
        .map(str::to_string)
        .or_else(|| {
            progress
                .iter()
                .rev()
                .max_by_key(|(_, s)| latest(s))
                .map(|(u, _)| u.clone())
        });
    let none = Progress::new();
    let mut out = Vec::new();
    for s in &sets {
        // A user who never earned anything has no file: that is known, not unreadable.
        let p = match chosen.as_ref().and_then(|u| progress[u].get(s)) {
            Some(p) => p.as_ref(),
            None => Some(&none),
        };
        out.extend(read_set(files, s, lang, p)?);
    }
    Ok(TrophyView {
        sets: out,
        users: progress.into_keys().collect(),
        user: chosen,
    })
}

/// What one user earned in a time.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub(crate) struct EarnedBy {
    /// The user's folder on the console, 8 hex digits.
    pub user: String,
    /// The latest first.
    pub trophies: Vec<EarnedTrophy>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub(crate) struct EarnedTrophy {
    /// The game's name as its trophies have it; empty when they have none.
    pub game: String,
    pub name: String,
    pub grade: String,
    /// Unix seconds.
    pub earned_at: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub(crate) struct EarnedView {
    pub users: Vec<EarnedBy>,
    /// Everything there is was read. `false`: a file could not be, or there are more than are read.
    pub whole: bool,
}

/// Progress files read for one answer at most (60 KB each): 21 sets was the most seen.
const MAX_READ: usize = 300;

/// Every trophy earned from `from` and before `to` (Unix seconds), of every user and every game
/// with progress on the console, installed or not. One the console kept no time of is in no time.
/// `busy`: something else runs on the console now; what was read until then is the answer.
fn earned_in(
    files: &dyn Files,
    from: u64,
    to: u64,
    lang: &str,
    busy: &dyn Fn() -> bool,
) -> Result<EarnedView, String> {
    let mut out = EarnedView {
        users: Vec::new(),
        whole: true,
    };
    let mut read = 0;
    // A set two users have is opened once.
    let mut opened: BTreeMap<String, Option<TrophySet>> = BTreeMap::new();
    for user in files.folders(HOME)?.into_iter().filter(|u| is_user(u)) {
        let sets = files.folders(&format!("{HOME}/{user}/trophy2/nobackup/data"))?;
        let mut trophies = Vec::new();
        for set in sets.into_iter().filter(|s| is_set_id(s)) {
            if read >= MAX_READ || busy() {
                out.whole = false;
                break;
            }
            read += 1;
            let progress = match read_progress(files, &user, &set)? {
                None => continue,
                Some(Some(p)) => p,
                Some(None) => {
                    out.whole = false;
                    continue;
                }
            };
            let then: BTreeMap<u32, u64> = progress
                .into_iter()
                .filter_map(|(id, at)| Some((id, at.filter(|t| (from..to).contains(t))?)))
                .collect();
            if then.is_empty() {
                continue;
            }
            // Grades and names: a set that cannot be read leaves its trophies out, and says so.
            if !opened.contains_key(&set) {
                let found = read_set(files, &set, lang, None).ok().flatten();
                opened.insert(set.clone(), found);
            }
            let Some(known) = &opened[&set] else {
                out.whole = false;
                continue;
            };
            for t in &known.trophies {
                if let Some(at) = t.id.parse().ok().and_then(|id: u32| then.get(&id)) {
                    trophies.push(EarnedTrophy {
                        game: known.name.clone(),
                        name: t.name.clone(),
                        grade: t.grade.clone(),
                        earned_at: *at,
                    });
                }
            }
        }
        if !trophies.is_empty() {
            trophies.sort_by_key(|t| std::cmp::Reverse(t.earned_at));
            out.users.push(EarnedBy { user, trophies });
        }
    }
    Ok(out)
}

#[derive(Deserialize)]
pub(crate) struct EarnedQuery {
    #[serde(alias = "console", alias = "host")]
    addr: Option<String>,
    /// The start of the time asked about (Unix seconds).
    from: u64,
    /// Its end; left out: until now.
    #[serde(default)]
    to: Option<u64>,
    /// The app's language (`de`, `pt-BR`); left out, or not in a game: the game's own.
    #[serde(default)]
    lang: Option<String>,
}

/// GET /api/ps5/trophies/earned?addr=&from=[&to=][&lang=]
///
/// The trophies every user of the console earned in a time: `{users: [{user, trophies: [{game,
/// name, grade, earned_at}]}], whole}`. PS5 games only, a deleted one included while the console
/// has its trophies. Only reads, one such question at a time; 503 while a transfer, an install or
/// a file operation runs on the console.
pub(crate) async fn earned_handler(Query(q): Query<EarnedQuery>) -> Response {
    static ONE: std::sync::Mutex<()> = std::sync::Mutex::new(());
    let Some(addr) = required_console_addr(q.addr) else {
        return missing_console_addr();
    };
    let run = move || {
        let _one = ONE.lock().unwrap_or_else(|e| e.into_inner());
        if crate::folder_sizes::console_busy(&addr) {
            return Ok(None);
        }
        earned_in(
            &Console(&addr),
            q.from,
            q.to.unwrap_or(u64::MAX),
            q.lang.as_deref().unwrap_or_default(),
            &|| crate::folder_sizes::console_busy(&addr),
        )
        .map(Some)
    };
    match tokio::task::spawn_blocking(run).await {
        Ok(Ok(Some(v))) => Json(v).into_response(),
        Ok(Ok(None)) => json_err(
            StatusCode::SERVICE_UNAVAILABLE,
            "the console is busy with a transfer",
        )
        .into_response(),
        Ok(Err(e)) => json_err(StatusCode::BAD_GATEWAY, e).into_response(),
        Err(e) => json_err(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()).into_response(),
    }
}

#[derive(Deserialize)]
pub(crate) struct TrophiesQuery {
    #[serde(alias = "console", alias = "host")]
    addr: Option<String>,
    title_id: String,
    /// A user's folder on the console, 8 hex digits; left out: whoever earned a trophy last.
    #[serde(default)]
    user: Option<String>,
    /// The app's language (`de`, `pt-BR`); left out, or not in the game: the game's own.
    #[serde(default)]
    lang: Option<String>,
}

/// GET /api/ps5/trophies?addr=&title_id=[&user=][&lang=]
///
/// A PS5 game's trophies and what a user earned: `{sets, users, user}`. `sets` is empty for a game
/// without trophies, one the console hasn't set up yet, and a PS4 game (its progress is
/// encrypted). Only reads.
pub(crate) async fn trophies_handler(Query(q): Query<TrophiesQuery>) -> Response {
    if !is_title_id(&q.title_id) {
        return json_err(StatusCode::BAD_REQUEST, "title_id is not a Game ID").into_response();
    }
    if q.user.as_deref().is_some_and(|u| !is_user(u)) {
        return json_err(StatusCode::BAD_REQUEST, "user is not a user folder").into_response();
    }
    let Some(addr) = required_console_addr(q.addr) else {
        return missing_console_addr();
    };
    let run = move || {
        view(
            &Console(&addr),
            &q.title_id,
            q.user.as_deref(),
            q.lang.as_deref().unwrap_or_default(),
        )
    };
    match tokio::task::spawn_blocking(run).await {
        Ok(Ok(v)) => Json(v).into_response(),
        Ok(Err(e)) => json_err(StatusCode::BAD_GATEWAY, e).into_response(),
        Err(e) => json_err(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()).into_response(),
    }
}

#[derive(Deserialize)]
pub(crate) struct IconQuery {
    #[serde(alias = "console", alias = "host")]
    addr: Option<String>,
    set: String,
    id: String,
}

/// GET /api/ps5/trophies/icon?addr=&set=&id=
///
/// One trophy's picture (PNG). The browser keeps it: a set's pictures don't change.
pub(crate) async fn icon_handler(Query(q): Query<IconQuery>) -> Response {
    if !is_set_id(&q.set) || q.id.len() != 4 || !q.id.bytes().all(|b| b.is_ascii_digit()) {
        return json_err(StatusCode::BAD_REQUEST, "no such trophy").into_response();
    }
    let Some(addr) = required_console_addr(q.addr) else {
        return missing_console_addr();
    };
    let run = move || {
        let files = Console(&addr);
        let path = format!("{CONF}/{}/TROPHY.UCP", q.set);
        let Some(toc) = toc_of(&files, &path)? else {
            return Ok(None);
        };
        member(&files, &path, &toc, &format!("trop{}.png", q.id), MAX_ICON)
    };
    match tokio::task::spawn_blocking(run).await {
        Ok(Ok(Some(png))) if png.starts_with(b"\x89PNG") => (
            [
                (header::CONTENT_TYPE, "image/png"),
                (header::CACHE_CONTROL, "private, max-age=604800"),
            ],
            png,
        )
            .into_response(),
        Ok(Ok(_)) => json_err(StatusCode::NOT_FOUND, "no picture for this trophy").into_response(),
        Ok(Err(e)) => json_err(StatusCode::BAD_GATEWAY, e).into_response(),
        Err(e) => json_err(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()).into_response(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const SET: &str = "NPWR41319_00";
    const GAME: &str = "PPSA01234";

    #[derive(Default)]
    struct Fake(BTreeMap<String, Vec<u8>>);

    impl Files for Fake {
        fn read(&self, path: &str, at: u64, len: u64) -> Result<Option<Vec<u8>>, String> {
            Ok(self.0.get(path).map(|b| {
                let at = (at as usize).min(b.len());
                b[at..b.len().min(at.saturating_add(len as usize))].to_vec()
            }))
        }
        fn folders(&self, path: &str) -> Result<Vec<String>, String> {
            let start = format!("{path}/");
            let mut v: Vec<String> = self
                .0
                .keys()
                .filter_map(|k| k.strip_prefix(&start)?.split_once('/'))
                .map(|(d, _)| d.to_string())
                .collect();
            v.dedup();
            Ok(v)
        }
    }

    fn ucp(members: &[(&str, &[u8])]) -> Vec<u8> {
        let mut head = vec![0u8; 0x60];
        head[..4].copy_from_slice(&[0xB2, 0x28, 0xC6, 0x0A]);
        head[0x10..0x14].copy_from_slice(&(members.len() as u32).to_be_bytes());
        head[0x14..0x18].copy_from_slice(&0x40u32.to_be_bytes());
        let mut at = 0x60 + members.len() * 0x40;
        let mut body = Vec::new();
        for (name, b) in members {
            let mut e = vec![0u8; 0x40];
            e[..name.len()].copy_from_slice(name.as_bytes());
            e[0x20..0x28].copy_from_slice(&(at as u64).to_be_bytes());
            e[0x28..0x30].copy_from_slice(&(b.len() as u64).to_be_bytes());
            head.extend(e);
            body.extend_from_slice(b);
            at += b.len();
        }
        head.extend(body);
        head
    }

    /// A progress file: `(id, flags, unix time)` per trophy.
    fn progress(rows: &[(u32, u32, u64)]) -> Vec<u8> {
        let mut s = vec![0u8; 0x30 + 2 * 32];
        s[..4].copy_from_slice(b"T2TD");
        s[8..12].copy_from_slice(&2u32.to_be_bytes());
        let at = s.len() as u64;
        // Another table first, then the one that counts.
        for (i, (tag, size, n)) in [(0x700u32, 0x20u32, 0u32), (0x800, 0x50, rows.len() as u32)]
            .iter()
            .enumerate()
        {
            let e = 0x30 + i * 32;
            s[e..e + 4].copy_from_slice(&tag.to_be_bytes());
            s[e + 4..e + 8].copy_from_slice(&size.to_be_bytes());
            s[e + 12..e + 16].copy_from_slice(&n.to_be_bytes());
            s[e + 16..e + 24].copy_from_slice(&at.to_be_bytes());
        }
        for (id, flags, unix) in rows {
            let mut r = [0u8; 0x60];
            r[0x10..0x14].copy_from_slice(&id.to_be_bytes());
            r[0x14..0x18].copy_from_slice(&flags.to_be_bytes());
            if *unix > 0 {
                let t = (unix + YEAR_ONE_TO_UNIX) * 1_000_000;
                r[0x20..0x28].copy_from_slice(&t.to_be_bytes());
            }
            s.extend(r);
        }
        s.resize(s.len().next_multiple_of(0x400), 0);
        let mut f = vec![0u8; 0x40];
        f[..4].copy_from_slice(b"T2PD");
        f[8..16].copy_from_slice(&0x420u64.to_be_bytes());
        f[0x20..0x28].copy_from_slice(&((s.len() / 0x400) as u64).to_be_bytes());
        for b in s.chunks(0x400) {
            f.extend_from_slice(b);
            f.extend_from_slice(&Sha256::digest(b));
        }
        f
    }

    fn console() -> Fake {
        let conf = br#"{"defaultLanguage":"en-US","trophies":[
            {"id":"0000","hidden":false,"grade":"P"},
            {"id":"0001","hidden":true,"grade":"B","platinumTrophyId":"0000"}]}"#;
        let en = br#"{"metadata":{"titleMetadata":{"name":"A Game"},"trophyMetadata":[
            {"id":"0000","name":"All","detail":"Everything"},{"id":"0001","name":"First","detail":"Start"}]}}"#;
        let de = br#"{"metadata":{"titleMetadata":{"name":"Ein Spiel"},"trophyMetadata":[
            {"id":"0000","name":"Alles","detail":"Alles"},{"id":"0001","name":"Erste","detail":"Start"}]}}"#;
        let hant = br#"{"metadata":{"titleMetadata":{"name":"T"}}}"#;
        let mut bind = vec![0xD2, 0x94, 0xA0, 0x18];
        bind.extend([0u8; 0x80]);
        bind.extend(SET.bytes());
        bind.extend([0u8; 8]);
        bind.extend(SET.bytes());
        let mut f = Fake::default();
        f.0.insert(
            format!("/system_data/priv/appmeta/{GAME}/trophy2/npbind.dat"),
            bind,
        );
        f.0.insert(
            format!("{CONF}/{SET}/TROPHY.UCP"),
            ucp(&[
                ("tropconf.json", conf),
                ("tropmeta_en-US.json", en),
                ("tropmeta_de-DE.json", de),
                ("tropmeta_zh-Hant.json", hant),
                ("trop0001.png", b"\x89PNG..."),
            ]),
        );
        f
    }

    #[test]
    fn a_set_with_what_a_user_earned() {
        let mut f = console();
        f.0.insert(
            progress_path("1234abcd", SET),
            progress(&[(0, 0, 0), (1, 0x11, 1_750_000_000)]),
        );
        let v = view(&f, GAME, None, "de").unwrap();
        assert_eq!(v.users, ["1234abcd"]);
        let s = &v.sets[0];
        assert_eq!(
            (s.name.as_str(), s.earned, s.progress_known),
            ("Ein Spiel", 1, true)
        );
        assert_eq!(s.trophies[0].grade, "platinum");
        assert!(!s.trophies[0].earned && !s.trophies[0].hidden);
        assert_eq!(s.trophies[1].name, "Erste");
        assert!(s.trophies[1].hidden);
        assert_eq!(s.trophies[1].earned_at, Some(1_750_000_000));
    }

    #[test]
    fn only_bit_0_means_earned() {
        // 0x10 is on trophies in progress: seen on 7 of 38 in a game with none earned.
        let p = progress_of(&progress(&[(0, 0x10, 1_750_000_000), (1, 1, 0)])).unwrap();
        assert_eq!(p.into_iter().collect::<Vec<_>>(), [(1, None)]);
    }

    #[test]
    fn whoever_earned_last_is_shown_unless_someone_is_asked_for() {
        let mut f = console();
        f.0.insert(progress_path("aaaaaaaa", SET), progress(&[(0, 1, 100)]));
        f.0.insert(progress_path("bbbbbbbb", SET), progress(&[(0, 1, 900)]));
        f.0.insert(progress_path("cccccccc", SET), progress(&[(0, 0, 0)]));
        let user = |u: Option<&str>| view(&f, GAME, u, "en").unwrap().user.unwrap();
        assert_eq!(user(None), "bbbbbbbb");
        assert_eq!(user(Some("cccccccc")), "cccccccc");
        assert_eq!(user(Some("dddddddd")), "bbbbbbbb");
    }

    #[test]
    fn what_each_user_earned_in_a_time() {
        let mut f = console();
        f.0.insert(
            progress_path("aaaaaaaa", SET),
            progress(&[(0, 1, 999), (1, 1, 100)]),
        );
        // Earned at the very end, which is the next time's; and one without a time.
        f.0.insert(
            progress_path("bbbbbbbb", SET),
            progress(&[(0, 1, 1000), (1, 1, 0)]),
        );
        // Their trophies are gone from the console: said, and not counted.
        f.0.insert(
            progress_path("cccccccc", "NPWR00001_00"),
            progress(&[(0, 1, 500)]),
        );
        let v = earned_in(&f, 100, 1000, "de", &|| false).unwrap();
        assert!(!v.whole);
        assert_eq!(v.users.len(), 1);
        assert_eq!(v.users[0].user, "aaaaaaaa");
        let of: Vec<_> = (v.users[0].trophies.iter())
            .map(|t| {
                (
                    t.game.as_str(),
                    t.name.as_str(),
                    t.grade.as_str(),
                    t.earned_at,
                )
            })
            .collect();
        assert_eq!(
            of,
            [
                ("Ein Spiel", "Alles", "platinum", 999),
                ("Ein Spiel", "Erste", "bronze", 100)
            ]
        );
        let v = earned_in(&f, 1000, u64::MAX, "en", &|| false).unwrap();
        assert!(v.whole);
        assert_eq!(v.users[0].user, "bbbbbbbb");
        assert_eq!(v.users[0].trophies.len(), 1);
        // A transfer begins: nothing more is read, and the answer says it is not all.
        let v = earned_in(&f, 0, u64::MAX, "en", &|| true).unwrap();
        assert!(v.users.is_empty() && !v.whole);
    }

    #[test]
    fn a_damaged_progress_file_is_unknown_and_not_zero_earned() {
        let mut f = console();
        let mut p = progress(&[(0, 1, 100)]);
        p[0x90] ^= 1;
        f.0.insert(progress_path("aaaaaaaa", SET), p);
        let v = view(&f, GAME, None, "en").unwrap();
        assert!(!v.sets[0].progress_known);
        assert_eq!(v.sets[0].earned, 0);
    }

    #[test]
    fn nobody_played_yet_is_known() {
        let v = view(&console(), GAME, None, "en").unwrap();
        assert!(v.user.is_none() && v.sets[0].progress_known);
        assert_eq!(v.sets[0].trophies.len(), 2);
    }

    #[test]
    fn a_game_without_trophies_has_none() {
        assert!(view(&console(), "PPSA99999", None, "en")
            .unwrap()
            .sets
            .is_empty());
        // Named by the game, but the console hasn't set it up yet.
        let mut f = console();
        f.0.remove(&format!("{CONF}/{SET}/TROPHY.UCP"));
        assert!(view(&f, GAME, None, "en").unwrap().sets.is_empty());
    }

    #[test]
    fn the_language_or_the_nearest_one() {
        let toc: Toc = ["en-US", "en-GB", "es-419", "pt-PT", "zh-Hant", "de-DE"]
            .iter()
            .map(|l| (format!("tropmeta_{l}.json"), (0, 0)))
            .collect();
        let l = |lang| names_file(&toc, lang, "de-DE").unwrap();
        assert_eq!(l("en"), "tropmeta_en-US.json");
        assert_eq!(l("es"), "tropmeta_es-419.json");
        assert_eq!(l("pt-BR"), "tropmeta_pt-PT.json");
        assert_eq!(l("zh-TW"), "tropmeta_zh-Hant.json");
        assert_eq!(l("zh-CN"), "tropmeta_de-DE.json", "not the other script");
        assert_eq!(l("hu"), "tropmeta_de-DE.json");
        assert_eq!(l(""), "tropmeta_de-DE.json");
    }

    #[test]
    fn broken_files_are_errors_and_never_panics() {
        let whole = progress(&[(0, 1, 100), (1, 1, 200)]);
        for n in 0..whole.len() {
            let _ = progress_of(&whole[..n]);
        }
        let mut f = console();
        let path = format!("{CONF}/{SET}/TROPHY.UCP");
        let ok = f.0[&path].clone();
        // Everything an English list needs ends with its names; what comes after isn't read.
        let (at, len) = toc_of(&f, &path).unwrap().unwrap()["tropmeta_en-US.json"];
        let needed = (at + len) as usize;
        for n in 0..ok.len() {
            f.0.insert(path.clone(), ok[..n].to_vec());
            assert_eq!(view(&f, GAME, None, "en").is_err(), n < needed, "{n}");
        }
        let mut many = ok.clone();
        many[0x10..0x14].copy_from_slice(&u32::MAX.to_be_bytes());
        f.0.insert(path.clone(), many);
        assert!(view(&f, GAME, None, "en").is_err());
        let mut far = ok;
        far[0x80..0x88].copy_from_slice(&u64::MAX.to_be_bytes());
        f.0.insert(path, far);
        assert!(view(&f, GAME, None, "en").is_err());
    }

    /// Files copied from a console, `<folder>/<set>/{TROPHY.UCP,TRPTITLE.DAT}`:
    /// `TROPHY_FILES=<folder> cargo nextest run --run-ignored only real_files --no-capture`.
    #[test]
    #[ignore = "needs files from a console"]
    fn real_files() {
        let dir = std::env::var("TROPHY_FILES").unwrap();
        for e in std::fs::read_dir(dir).unwrap() {
            let e = e.unwrap();
            let set = e.file_name().into_string().unwrap();
            let read = |n: &str| std::fs::read(e.path().join(n)).unwrap();
            let mut f = Fake::default();
            f.0.insert(format!("{CONF}/{set}/TROPHY.UCP"), read("TROPHY.UCP"));
            let p = progress_of(&read("TRPTITLE.DAT")).expect("progress");
            for lang in ["en", "de", "zh-CN", "ja", ""] {
                let s = read_set(&f, &set, lang, Some(&p)).unwrap().unwrap();
                assert_eq!(s.earned, p.len(), "{set}");
                assert!(
                    s.trophies.iter().all(|t| !t.name.is_empty()),
                    "{set} {lang}"
                );
                assert!(s.trophies.iter().filter(|t| t.grade == "platinum").count() <= 1);
                if lang == "de" {
                    println!("{}: {} of {}", s.name, s.earned, s.trophies.len());
                }
            }
        }
    }

    #[test]
    fn only_real_ids_become_paths() {
        assert!(is_set_id(SET) && is_title_id(GAME) && is_user("1234abcd"));
        for bad in ["NPWR41319_0", "NPWR4131../..", "npwr41319_00", ""] {
            assert!(!is_set_id(bad), "{bad}");
        }
        for bad in ["PPSA0123", "PPSA/../1", "ppsa01234"] {
            assert!(!is_title_id(bad), "{bad}");
        }
        assert!(!is_user("../../ab"));
    }
}
