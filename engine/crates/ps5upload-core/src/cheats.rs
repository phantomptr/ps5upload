//! Cheat engine proxy: list titles, list mods, toggle, delete, reload,
//! status, and enable/disable the engine master flag.
//!
//! Also includes a community cheat download system that fetches cheat
//! files from GitHub repositories (etaHEN/PS5_Cheats, GoldHEN, etc.)
//! and installs them to the PS5 filesystem.

use anyhow::Result;
use serde::{Deserialize, Serialize};

use crate::mgmt::{self, m, Method};

use std::io::Read;
use std::sync::Arc;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CheatTitle {
    #[serde(default)]
    pub title_id: String,
    #[serde(default)]
    pub name: String,
    /// Game version the on-console cheat targets, parsed from its filename
    /// by the payload. Without this field serde dropped it and the client
    /// never saw it.
    #[serde(default)]
    pub version: String,
    /// Formats present on the console for this title (`json`, `shn`, `mc4`).
    #[serde(default)]
    pub formats: Vec<String>,
    /// How many of its cheats are switched on (saved state).
    #[serde(default)]
    pub enabled: i32,
    #[serde(default)]
    pub running: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CheatsListResponse {
    #[serde(default)]
    pub titles: Vec<CheatTitle>,
    #[serde(default)]
    pub game_running: bool,
    #[serde(default)]
    pub game_title_id: String,
    /// The console stopped adding titles at its reply ceiling: the list is valid but partial.
    #[serde(default)]
    pub truncated: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CheatMod {
    #[serde(default)]
    pub index: i32,
    #[serde(default)]
    pub name: String,
    #[serde(default)]
    pub desc: String,
    #[serde(default)]
    pub r#type: String,
    #[serde(default)]
    pub on: bool,
    /// "xml" for an XML game patch entry; absent for the other formats.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub format: Option<String>,
    /// An XML game patch entry made for another game version than the installed one.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub other_version: bool,
    /// Its cheat file says `"_version_lock": true` and names another game version than the
    /// installed one (#1175): nothing of it is applied, and switching it on is refused.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub version_locked: bool,
    /// With `version_locked`: the game version the file is made for ("" when it names none).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub made_for: Option<String>,
    /// With `version_locked`: the installed game's version ("" when it cannot be read).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub game_version: Option<String>,
    /// What happened to this switched-on cheat in the running game (#627): "applied",
    /// "waiting" (the game is not ready yet), "failed" or "changed" (the game changed it, so it
    /// was left alone). Absent when the game is not running or the cheat is off, and from helpers
    /// before 10.7.2.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub applied: Option<String>,
    /// Why, for "waiting", "failed" and "changed".
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub applied_reason: Option<String>,
    /// For "applied" by the helper on its own: how many ms after the game started it landed.
    /// Absent when the helper did not see the game start, when it was switched on by hand, and
    /// from helpers before 10.7.6.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub applied_after_ms: Option<u64>,
    /// It landed late (more than ~3 s after the game started, or the start was not seen): a patch
    /// the game only reads at start may have come too late, and the game has to be restarted with
    /// it on (#627).
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub applied_late: bool,
}

/// One of the cheat files a title's cheats come from (#1453).
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CheatFile {
    pub name: String,
    /// How many of the title's cheats are in this file: the files' cheats follow each other in
    /// `mods`, in this order. 0 for a file that could not be read.
    #[serde(default)]
    pub cheats: u32,
    /// It is in PS5Upload's own folder, so [`cheats_delete_file`] may remove it. Another tool's
    /// files are only read.
    #[serde(default)]
    pub ours: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CheatsGetResponse {
    #[serde(default)]
    pub mods: Vec<CheatMod>,
    /// The files the cheats come from. Absent from helpers that can't remove one file.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub files: Option<Vec<CheatFile>>,
    #[serde(default)]
    pub error: Option<String>,
    /// The title has more cheats than one reply holds: `mods` ends at the last whole one. A
    /// helper before this field cut the reply mid-cheat instead, which did not parse at all.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub truncated: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CheatsToggleRequest {
    pub title_id: String,
    pub index: i32,
    pub on: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CheatsToggleResponse {
    #[serde(default)]
    pub ok: bool,
    #[serde(default)]
    pub err: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CheatsStatusResponse {
    #[serde(default)]
    pub enabled: bool,
    #[serde(default)]
    pub patches_last: i64,
    #[serde(default)]
    pub patches_total: i64,
    #[serde(default)]
    pub game_running: bool,
    #[serde(default)]
    pub game_title_id: String,
    #[serde(default)]
    pub game_pid: i32,
    /// The helper paused the running game's cheats: it closed right after they were applied
    /// (#550). Helpers before 9.5.0 never send it.
    #[serde(default)]
    pub held: bool,
    /// Whether cheats that change the game's program code are allowed on this console (#1389). Only
    /// on firmware 14.00 and later, where they are refused unless this is on: absent on older
    /// firmware and from helpers without the setting.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub code_cheats: Option<bool>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CheatsEngineSetRequest {
    pub enabled: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CheatsEngineSetResponse {
    #[serde(default)]
    pub ok: bool,
    #[serde(default)]
    pub enabled: bool,
    /// The program-code setting, when it was set (see `CheatsStatusResponse`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub code_cheats: Option<bool>,
}

fn send_recv(addr: &str, method: Method, label: &str, body: Option<&[u8]>) -> Result<Vec<u8>> {
    // The handler's `{"ok":false,...}` bodies carry data the callers read; call_keep gives them back
    // as before, and leaves a plain refusal an error ("payload rejected <label>: <cause>").
    mgmt::call_keep(addr, method, label, body.unwrap_or(&[]))
}

pub fn cheats_list(addr: &str) -> Result<CheatsListResponse> {
    let resp = send_recv(addr, m::CHEATS_LIST, "CheatsList", None)?;
    Ok(serde_json::from_slice(&resp)?)
}

pub fn cheats_get(addr: &str, title_id: &str) -> Result<CheatsGetResponse> {
    let body = serde_json::json!({ "title_id": title_id });
    let resp = send_recv(
        addr,
        m::CHEATS_GET,
        "CheatsGet",
        Some(&serde_json::to_vec(&body)?),
    )?;
    Ok(serde_json::from_slice(&resp)?)
}

pub fn cheats_toggle(
    addr: &str,
    title_id: &str,
    index: i32,
    on: bool,
) -> Result<CheatsToggleResponse> {
    let req = CheatsToggleRequest {
        title_id: title_id.to_string(),
        index,
        on,
    };
    let resp = send_recv(
        addr,
        m::CHEATS_TOGGLE,
        "CheatsToggle",
        Some(&serde_json::to_vec(&req)?),
    )?;
    Ok(serde_json::from_slice(&resp)?)
}

pub fn cheats_delete(addr: &str, title_id: &str) -> Result<bool> {
    let body = serde_json::json!({ "title_id": title_id });
    let resp = send_recv(
        addr,
        m::CHEATS_DELETE,
        "CheatsDelete",
        Some(&serde_json::to_vec(&body)?),
    )?;
    let v: serde_json::Value = serde_json::from_slice(&resp)?;
    Ok(v.get("ok").and_then(|o| o.as_bool()).unwrap_or(false))
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CheatsDeleteFileResponse {
    #[serde(default)]
    pub ok: bool,
    /// Why nothing was removed: `cheats_on` (its cheats are on in the running game), `not_ours`
    /// (another tool's file), `no_such_file`, `bad_request` or `io_error`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub err: Option<String>,
    /// The file is gone, but the other files' switches could not be saved and are off now.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub switches_cleared: bool,
}

/// Remove one of a title's cheat files, `file` being a name from [`cheats_get`]'s `files` (#1453).
/// A method of its own: a helper that hasn't got it refuses and removes nothing, where
/// [`cheats_delete`] with one more field would have removed them all. Never falls back to that.
pub fn cheats_delete_file(
    addr: &str,
    title_id: &str,
    file: &str,
) -> Result<CheatsDeleteFileResponse> {
    let body = serde_json::json!({ "title_id": title_id, "file": file });
    let resp = send_recv(
        addr,
        m::CHEATS_DELETE_FILE,
        "CheatsDeleteFile",
        Some(&serde_json::to_vec(&body)?),
    )
    .map_err(|e| {
        if crate::console_files::is_unsupported(&e) {
            anyhow::anyhow!("the PS5 helper is an older version; send the helper again")
        } else {
            e
        }
    })?;
    Ok(serde_json::from_slice(&resp)?)
}

pub fn cheats_reload(addr: &str) -> Result<bool> {
    let resp = send_recv(addr, m::CHEATS_RELOAD, "CheatsReload", None)?;
    let v: serde_json::Value = serde_json::from_slice(&resp)?;
    Ok(v.get("ok").and_then(|o| o.as_bool()).unwrap_or(false))
}

pub fn cheats_status(addr: &str) -> Result<CheatsStatusResponse> {
    let resp = send_recv(addr, m::CHEATS_STATUS, "CheatsStatus", None)?;
    Ok(serde_json::from_slice(&resp)?)
}

pub fn cheats_engine_set(addr: &str, enabled: bool) -> Result<CheatsEngineSetResponse> {
    let req = CheatsEngineSetRequest { enabled };
    let resp = send_recv(
        addr,
        m::CHEATS_ENGINE_SET,
        "CheatsEngineSet",
        Some(&serde_json::to_vec(&req)?),
    )?;
    Ok(serde_json::from_slice(&resp)?)
}

/// Allow (or refuse again) cheats that change the game's program code on firmware 14.00 and later
/// (#1389). The console keeps it. The status is asked first: a helper without the setting would read
/// this as "turn the cheat engine off".
pub fn cheats_code_set(addr: &str, allow: bool) -> Result<CheatsEngineSetResponse> {
    anyhow::ensure!(
        cheats_status(addr)?.code_cheats.is_some(),
        "This PS5 has no such setting: it is for firmware 14.00 and later, with an up-to-date helper"
    );
    let resp = send_recv(
        addr,
        m::CHEATS_ENGINE_SET,
        "CheatsEngineSet",
        Some(&serde_json::to_vec(
            &serde_json::json!({ "code_cheats": allow }),
        )?),
    )?;
    code_set_reply(&resp)
}

/// The engine switch and the program-code setting, whichever is given; the reply is the last one's.
pub fn cheats_settings_set(
    addr: &str,
    enabled: Option<bool>,
    code_cheats: Option<bool>,
) -> Result<CheatsEngineSetResponse> {
    let engine = enabled.map(|on| cheats_engine_set(addr, on)).transpose()?;
    let code = code_cheats
        .map(|on| cheats_code_set(addr, on))
        .transpose()?;
    code.or(engine)
        .ok_or_else(|| anyhow::anyhow!("nothing to set"))
}

fn code_set_reply(resp: &[u8]) -> Result<CheatsEngineSetResponse> {
    let v: serde_json::Value = serde_json::from_slice(resp)?;
    if v["ok"] != true {
        anyhow::bail!(
            "{}",
            v["err"]
                .as_str()
                .unwrap_or("the PS5 didn't change the setting")
        );
    }
    Ok(serde_json::from_value(v)?)
}

// ─── Community cheat download system ─────────────────────────────────
//
// Fetches cheat files from well-known GitHub repositories and installs
// them onto the PS5 filesystem under /data/cheats/<title_id>/.
//
// HTTP goes through `ureq` on every target, Android included.

/// Description of a community GitHub cheat repository.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CheatRepo {
    pub id: String,
    pub name: String,
    /// Base URL for raw file access, e.g.
    /// `https://raw.githubusercontent.com/etaHEN/PS5_Cheats/main/`
    pub raw_base: String,
    /// Index files in the repo root (e.g. `json.txt`, `shn.txt`).
    /// Empty when the repo publishes no index and must be enumerated
    /// through `tree_api` instead.
    pub index_files: Vec<String>,
    /// Base URL holding the `json/`, `shn/` and `mc4/` subdirectories.
    /// Usually equal to `raw_base`, but repos that nest their cheats
    /// (e.g. under `cheats/`) point this deeper.
    #[serde(default)]
    pub content_base: String,
    /// GitHub git-trees API URL used to enumerate repos that ship no
    /// index files. Empty means "use `index_files`".
    #[serde(default)]
    pub tree_api: String,
    /// Path prefix inside the tree that contains the format
    /// subdirectories, e.g. `cheats/`. Empty means the tree root.
    #[serde(default)]
    pub tree_prefix: String,
}

/// One entry parsed from a repo index file (`filename=game_title`).
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CheatRepoEntry {
    pub filename: String,
    pub game_title: String,
    /// Cheat format: `json`, `shn`, or `mc4`.
    pub format: String,
    /// Repo ID this entry came from.
    pub repo_id: String,
    /// Title id parsed out of the filename (`CUSA09193_01.05_2.json` →
    /// `CUSA09193`). Empty when the name does not follow the convention.
    #[serde(default)]
    pub title_id: String,
    /// Game version the cheat was authored against (`01.05`), parsed from the
    /// same filename. Empty when absent. Cheats are version-specific, so this
    /// is the difference between "a cheat for this game" and "a cheat that
    /// will work".
    #[serde(default)]
    pub game_version: String,
}

/// Split a repo filename into `(title_id, game_version)`.
///
/// Every published index uses `<TITLE_ID>_<VERSION>[_<variant>].<ext>`, e.g.
/// `CUSA15438_01.00.json`, `CUSA09193_01.05_2.json` (a second cheat for the
/// same build) and `CUSA34394_05.01.json`. Returning empty strings rather than
/// an Option keeps the caller honest: a name that does not follow the
/// convention still lists, it just cannot be filtered.
pub fn parse_cheat_filename(filename: &str) -> (String, String) {
    let stem = filename.rsplit_once('.').map_or(filename, |(head, _)| head);
    let mut parts = stem.split('_');
    let Some(title) = parts.next() else {
        return (String::new(), String::new());
    };
    // A title id is four letters then five digits (CUSA12345 / PPSA12345).
    // On bytes: a community index is someone else's text, and nine bytes of it need not split
    // into characters at the fourth.
    let id = title.as_bytes();
    let looks_like_title = id.len() == 9
        && id[..4].iter().all(u8::is_ascii_alphabetic)
        && id[4..].iter().all(u8::is_ascii_digit);
    if !looks_like_title {
        return (String::new(), String::new());
    }
    // The version is the next segment when it looks like one; the `_2` that
    // sometimes follows is a variant counter, not a version.
    let version = parts
        .next()
        .filter(|v| {
            !v.is_empty() && v.chars().all(|c| c.is_ascii_digit() || c == '.') && v.contains('.')
        })
        .unwrap_or("")
        .to_string();
    (title.to_ascii_uppercase(), version)
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct CheatRepoSearchResponse {
    #[serde(default)]
    pub entries: Vec<CheatRepoEntry>,
    #[serde(default)]
    pub error: Option<String>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct CheatDownloadResponse {
    #[serde(default)]
    pub ok: bool,
    #[serde(default)]
    pub path: Option<String>,
    #[serde(default)]
    pub size: Option<u64>,
    #[serde(default)]
    pub error: Option<String>,
}

/// Return the hard-coded list of known community cheat repositories.
pub fn cheat_repos() -> Vec<CheatRepo> {
    vec![
        CheatRepo {
            id: "etahen".into(),
            name: "etaHEN/PS5_Cheats".into(),
            raw_base: "https://raw.githubusercontent.com/etaHEN/PS5_Cheats/main/".into(),
            index_files: vec!["json.txt".into(), "shn.txt".into(), "mc4.txt".into()],
            content_base: "https://raw.githubusercontent.com/etaHEN/PS5_Cheats/main/".into(),
            tree_api: String::new(),
            tree_prefix: String::new(),
        },
        CheatRepo {
            id: "goldhen".into(),
            name: "GoldHEN/GoldHEN_Cheat_Repository".into(),
            raw_base: "https://raw.githubusercontent.com/GoldHEN/GoldHEN_Cheat_Repository/main/"
                .into(),
            index_files: vec!["json.txt".into(), "shn.txt".into(), "mc4.txt".into()],
            content_base:
                "https://raw.githubusercontent.com/GoldHEN/GoldHEN_Cheat_Repository/main/".into(),
            tree_api: String::new(),
            tree_prefix: String::new(),
        },
        // This repo publishes no `*.txt` index and lives on `master`
        // with its cheats nested under `cheats/`, so it is enumerated
        // through the git-trees API instead.
        CheatRepo {
            id: "henmix".into(),
            name: "TeeKay87/HEN-Cheats-Collection".into(),
            raw_base: "https://raw.githubusercontent.com/TeeKay87/HEN-Cheats-Collection/master/"
                .into(),
            index_files: Vec::new(),
            content_base:
                "https://raw.githubusercontent.com/TeeKay87/HEN-Cheats-Collection/master/cheats/"
                    .into(),
            tree_api:
                "https://api.github.com/repos/TeeKay87/HEN-Cheats-Collection/git/trees/master?recursive=1"
                    .into(),
            tree_prefix: "cheats/".into(),
        },
        // XML game patches (#527): the PS-Game-Patch release zip, which holds one
        // `<TITLE_ID>.xml` per game (PS4 under xml/, PS5 under xml_prospero/).
        CheatRepo {
            id: PS_GAME_PATCH_REPO.into(),
            name: "illusionyy/PS-Game-Patch".into(),
            raw_base: PS_GAME_PATCH_ZIP.into(),
            index_files: Vec::new(),
            content_base: String::new(),
            tree_api: String::new(),
            tree_prefix: String::new(),
        },
    ]
}

/// The repo id of the PS-Game-Patch XML game patches.
pub const PS_GAME_PATCH_REPO: &str = "psgamepatch";
/// The latest PS-Game-Patch release: every patch, already split into one file per title id.
const PS_GAME_PATCH_ZIP: &str =
    "https://github.com/illusionyy/PS-Game-Patch/releases/latest/download/patch1.zip";

/// One file of the patch archive: `<TITLE_ID>.xml`, the game's title, the file's bytes.
type PatchFile = (String, String, Vec<u8>);

/// `patches/xml/CUSA03173.xml` or `patches/xml_prospero/PPSA01339.xml` -> `CUSA03173.xml`.
/// Anything else in the archive (build notes, folders, other names) is `None`.
fn patch_archive_name(path: &str) -> Option<String> {
    let rest = path
        .strip_prefix("patches/xml/")
        .or_else(|| path.strip_prefix("patches/xml_prospero/"))?;
    let stem = rest.strip_suffix(".xml")?;
    let (title, _) = parse_cheat_filename(rest);
    (!title.is_empty() && title.eq_ignore_ascii_case(stem)).then(|| format!("{title}.xml"))
}

/// The game title of a patch file: its first `Title="..."` attribute.
fn patch_xml_title(xml: &str) -> String {
    let Some(at) = xml.find("Title=\"") else {
        return String::new();
    };
    let rest = &xml[at + 7..];
    let end = rest.find('"').unwrap_or(0);
    rest[..end]
        .replace("&quot;", "\"")
        .replace("&apos;", "'")
        .replace("&lt;", "<")
        .replace("&gt;", ">")
        .replace("&amp;", "&")
}

/// The largest patch file read from the archive.
const PATCH_FILE_MAX: u64 = 1024 * 1024;

/// Every patch file of the release archive.
fn parse_patch_archive(zip_bytes: &[u8]) -> Result<Vec<PatchFile>> {
    let mut archive = zip::ZipArchive::new(std::io::Cursor::new(zip_bytes))?;
    let mut out = Vec::new();
    for i in 0..archive.len() {
        let mut file = archive.by_index(i)?;
        let Some(name) = file.name().ok().and_then(|n| patch_archive_name(&n)) else {
            continue;
        };
        if file.size() > PATCH_FILE_MAX {
            continue;
        }
        // The size is the archive's own word: what the entry inflates to is held to it too.
        let mut bytes = Vec::new();
        (&mut file)
            .take(PATCH_FILE_MAX + 1)
            .read_to_end(&mut bytes)?;
        if bytes.len() as u64 > PATCH_FILE_MAX {
            continue;
        }
        let title = patch_xml_title(&String::from_utf8_lossy(&bytes));
        out.push((name, title, bytes));
    }
    Ok(out)
}

type PatchArchiveCache =
    std::sync::Mutex<Option<(std::time::Instant, std::sync::Arc<Vec<PatchFile>>)>>;

/// The release archive, fetched at most once an hour (it is under 1 MiB).
fn patch_archive() -> Result<std::sync::Arc<Vec<PatchFile>>> {
    static CACHE: std::sync::OnceLock<PatchArchiveCache> = std::sync::OnceLock::new();
    let cache = CACHE.get_or_init(|| std::sync::Mutex::new(None));
    if let Some((at, files)) = cache.lock().ok().and_then(|c| c.clone()) {
        if at.elapsed() < TREE_CACHE_TTL {
            return Ok(files);
        }
    }
    let files = std::sync::Arc::new(parse_patch_archive(&repo_fetch(PS_GAME_PATCH_ZIP)?)?);
    if let Ok(mut c) = cache.lock() {
        *c = Some((std::time::Instant::now(), files.clone()));
    }
    Ok(files)
}

/// Infer cheat format from the index file that contained the entry.
fn format_from_index(index_name: &str) -> &'static str {
    match index_name {
        "json.txt" => "json",
        "shn.txt" => "shn",
        "mc4.txt" => "mc4",
        _ => "json",
    }
}

/// Split a git-tree path into `(filename, format)`.
///
/// Accepts exactly `<prefix><format>/<filename>` where `<format>` is one
/// of `json`, `shn` or `mc4` and the file's extension agrees with it.
/// Anything else — a nested path, an unknown directory, a README —
/// returns `None`.
fn tree_entry_from_path(path: &str, prefix: &str) -> Option<(String, &'static str)> {
    let rest = path.strip_prefix(prefix)?;
    let (dir, filename) = rest.split_once('/')?;
    // Reject nested paths: the filename must be a leaf.
    if filename.contains('/') || filename.is_empty() {
        return None;
    }
    let format = match dir {
        "json" => "json",
        "shn" => "shn",
        "mc4" => "mc4",
        _ => return None,
    };
    // The extension must agree with the directory, so stray files
    // (READMEs, images) inside a format directory are ignored.
    let ext = filename.rsplit_once('.')?.1;
    if !ext.eq_ignore_ascii_case(format) {
        return None;
    }
    Some((filename.to_string(), format))
}

/// The most one cheat or patch download may be.
const REPO_FETCH_MAX: u64 = 64 * 1024 * 1024;

fn repo_fetch(url: &str) -> Result<Vec<u8>> {
    let config = ureq::Agent::config_builder()
        .timeout_connect(Some(std::time::Duration::from_secs(8)))
        .timeout_global(Some(std::time::Duration::from_secs(20)))
        .build();
    let agent = ureq::Agent::new_with_config(config);
    // Offline, the first list waits and the others of its site fail at once: a search used to wait
    // for each of them, 40 s and more (#1406).
    let resp = crate::internet::call(url, || {
        agent.get(url).header("User-Agent", "ps5upload").call()
    })?;
    // The largest thing fetched is the game-patch archive (a few MiB); a server that keeps
    // sending is refused at the cap instead of filling memory.
    Ok(crate::net::read_to_end_capped(
        resp.into_body().into_reader(),
        REPO_FETCH_MAX,
    )?)
}

/// Parse one line of `filename=game_title` format.
fn parse_index_line(line: &str) -> Option<(String, String)> {
    let line = line.trim();
    if line.is_empty() || line.starts_with('#') {
        return None;
    }
    let eq = line.find('=')?;
    let filename = line[..eq].trim().to_string();
    let game_title = line[eq + 1..].trim().to_string();
    if filename.is_empty() {
        return None;
    }
    Some((filename, game_title))
}

/// Cached git-tree listings, keyed by repo id. The trees API is rate
/// limited (60 requests/hour unauthenticated) and each response covers
/// thousands of files, so a listing is reused for an hour rather than
/// refetched on every search.
/// `(filename, format)` pairs for one repo, with the time they were
/// fetched.
type TreeListing = (std::time::Instant, Vec<(String, String)>);

type TreeCache = std::sync::Mutex<std::collections::HashMap<String, TreeListing>>;

fn tree_cache() -> &'static TreeCache {
    static CACHE: std::sync::OnceLock<TreeCache> = std::sync::OnceLock::new();
    CACHE.get_or_init(|| std::sync::Mutex::new(std::collections::HashMap::new()))
}

const TREE_CACHE_TTL: std::time::Duration = std::time::Duration::from_secs(3600);

/// Enumerate a repo that ships no index files by reading its git tree.
/// Returns `(filename, format)` pairs.
fn repo_tree_listing(repo: &CheatRepo) -> Result<Vec<(String, String)>> {
    if let Some((fetched, cached)) = tree_cache()
        .lock()
        .ok()
        .and_then(|c| c.get(&repo.id).cloned())
    {
        if fetched.elapsed() < TREE_CACHE_TTL {
            return Ok(cached);
        }
    }

    let bytes = repo_fetch(&repo.tree_api)?;
    let parsed: serde_json::Value = serde_json::from_slice(&bytes)?;
    let nodes = parsed
        .get("tree")
        .and_then(|t| t.as_array())
        .ok_or_else(|| anyhow::anyhow!("no tree in response for {}", repo.id))?;

    let mut out = Vec::new();
    for node in nodes {
        if node.get("type").and_then(|t| t.as_str()) != Some("blob") {
            continue;
        }
        let Some(path) = node.get("path").and_then(|p| p.as_str()) else {
            continue;
        };
        if let Some((filename, format)) = tree_entry_from_path(path, &repo.tree_prefix) {
            out.push((filename, format.to_string()));
        }
    }

    if let Ok(mut cache) = tree_cache().lock() {
        cache.insert(repo.id.clone(), (std::time::Instant::now(), out.clone()));
    }
    Ok(out)
}

/// Index files fetched, by URL, with when: a search used to fetch all six again each time, and
/// the Collection asks for the whole index at every start.
type IndexCache =
    std::sync::Mutex<std::collections::HashMap<String, (std::time::Instant, Arc<str>)>>;

fn index_cache() -> &'static IndexCache {
    static CACHE: std::sync::OnceLock<IndexCache> = std::sync::OnceLock::new();
    CACHE.get_or_init(Default::default)
}

/// The index file at `url`, from the cache while it is younger than [`TREE_CACHE_TTL`].
fn index_text(url: &str) -> Result<Arc<str>> {
    index_text_with(index_cache(), url, repo_fetch)
}

fn index_text_with(
    cache: &IndexCache,
    url: &str,
    fetch: impl Fn(&str) -> Result<Vec<u8>>,
) -> Result<Arc<str>> {
    if let Some((at, text)) = cache
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .get(url)
        .cloned()
    {
        if at.elapsed() < TREE_CACHE_TTL {
            return Ok(text);
        }
    }
    let text: Arc<str> = String::from_utf8_lossy(&fetch(url)?).into();
    cache.lock().unwrap_or_else(|e| e.into_inner()).insert(
        url.to_string(),
        (std::time::Instant::now(), Arc::clone(&text)),
    );
    Ok(text)
}

/// A search whose every source failed is an error (no internet, GitHub blocked), not an empty
/// result that reads as "no cheats for this game". One source failing among others is not.
fn search_failed(read: usize, failures: &[String]) -> Option<anyhow::Error> {
    (read == 0 && !failures.is_empty()).then(|| {
        anyhow::anyhow!(
            "no cheat repository could be reached (check the internet connection): {}",
            failures[0]
        )
    })
}

/// Did the site give no answer (as opposed to one we can't use, such as a 404)?
fn no_answer(e: &anyhow::Error) -> bool {
    matches!(
        e.downcast_ref::<crate::internet::CallError>(),
        Some(crate::internet::CallError::NoAnswer(_))
    )
}

/// Before the next file of something the user asked for: one file that got no answer does not make
/// its site skip the others, as on a slow connection only that one may have been lost. After a
/// second one the site is left alone as usual, so that offline nobody waits for every file.
fn second_chance(unanswered: usize) {
    if unanswered < 2 {
        crate::internet::ask_again();
    }
}

/// What to say when some lists were read and others gave no answer: the result is then shorter than
/// it should be, which must not read as "no cheats for this game".
fn partly_read(read: usize, unanswered: usize) -> Option<String> {
    (read > 0 && unanswered > 0).then(|| {
        format!(
            "{unanswered} of the cheat lists could not be reached, so some cheats may be missing. Search again to retry."
        )
    })
}

/// Search all community repos for cheat entries matching `query`.
/// `query` may match either the filename (e.g. a CUSA ID) or the game
/// title. Matching is case-insensitive substring.
///
/// `retry`: the user asked for this search, so a site that gave no answer a moment ago is asked
/// again ([`crate::internet`]).
pub fn cheats_repo_search(query: &str, retry: bool) -> Result<CheatRepoSearchResponse> {
    let mut entries: Vec<CheatRepoEntry> = Vec::new();
    // De-duplicate by filename across every repo. `Vec::dedup_by` only
    // collapses *adjacent* duplicates, so it never caught the case it
    // was written for: the same file listed by two different repos,
    // whose entries are never adjacent because repos are walked in turn.
    let mut seen: std::collections::HashSet<String> = std::collections::HashSet::new();
    // Sources read, and why the others could not be.
    let mut read = 0usize;
    let mut failures: Vec<String> = Vec::new();
    let mut unanswered = 0usize;
    for repo in cheat_repos() {
        let q = query.to_lowercase();
        let repo_id = repo.id.clone();
        let mut push = |filename: String, game_title: String, format: String| {
            let matches = q.is_empty()
                || filename.to_lowercase().contains(&q)
                || game_title.to_lowercase().contains(&q);
            if !matches || !seen.insert(filename.clone()) {
                return;
            }
            let (title_id, game_version) = parse_cheat_filename(&filename);
            entries.push(CheatRepoEntry {
                filename,
                game_title,
                format,
                repo_id: repo_id.clone(),
                title_id,
                game_version,
            });
        };

        if retry {
            second_chance(unanswered);
        }
        if repo.id == PS_GAME_PATCH_REPO {
            match patch_archive() {
                Ok(files) => {
                    read += 1;
                    for (filename, title, _) in files.iter() {
                        push(filename.clone(), title.clone(), "xml".into());
                    }
                }
                Err(e) => {
                    crate::core_log!("[cheats] patch archive failed: {e}");
                    unanswered += usize::from(no_answer(&e));
                    failures.push(format!("{}: {e}", repo.id));
                }
            }
        } else if repo.index_files.is_empty() {
            // No index published — enumerate through the git tree.
            // Game titles are not available this way, so these
            // entries match on filename (the title id) only.
            match repo_tree_listing(&repo) {
                Ok(listing) => {
                    read += 1;
                    for (filename, format) in listing {
                        push(filename, String::new(), format);
                    }
                }
                Err(e) => {
                    crate::core_log!("[cheats] tree listing failed for {}: {}", repo.id, e);
                    unanswered += usize::from(no_answer(&e));
                    failures.push(format!("{}: {e}", repo.id));
                }
            }
        } else {
            for idx in &repo.index_files {
                if retry {
                    second_chance(unanswered);
                }
                let url = format!("{}{}", repo.raw_base, idx);
                match index_text(&url) {
                    Ok(text) => {
                        read += 1;
                        for line in text.lines() {
                            if let Some((filename, game_title)) = parse_index_line(line) {
                                push(filename, game_title, format_from_index(idx).into());
                            }
                        }
                    }
                    Err(e) => {
                        crate::core_log!("[cheats] fetch failed for {}/{}: {}", repo.id, idx, e);
                        unanswered += usize::from(no_answer(&e));
                        failures.push(format!("{}/{idx}: {e}", repo.id));
                    }
                }
            }
        }
    }
    if let Some(e) = search_failed(read, &failures) {
        return Err(e);
    }

    Ok(CheatRepoSearchResponse {
        entries,
        error: partly_read(read, unanswered),
    })
}

/// Determine the on-PS5 install path for a cheat file.
/// The payload's cheat engine scans `/data/ps5upload/cheats/{json,shn,mc4}/`
/// and matches files by filename prefix (title_id). So we install into
/// the correct format subdirectory based on the cheat format.
fn cheat_install_path(filename: &str, format: &str) -> String {
    let safe = filename.replace("..", "");
    let subdir = match format {
        "shn" => "shn",
        "mc4" => "mc4",
        "xml" => "xml",
        _ => "json",
    };
    format!("/data/ps5upload/cheats/{}/{}", subdir, safe)
}

/// Download a cheat file from a community repo and install it to the
/// PS5. The file lands in `/data/ps5upload/cheats/{json,shn,mc4}/`
/// so the payload's cheat engine finds it on the next reload.
/// Creates the target directory if needed, then writes the file via
/// `fs_write_bytes` (≤256 KB). For larger files this errors — the
/// caller should use the transfer pipeline instead.
pub fn cheats_repo_download(
    addr: &str,
    repo_id: &str,
    filename: &str,
    title_id: &str,
) -> Result<CheatDownloadResponse> {
    let _ = title_id; // title_id is extracted from filename by the payload

    let repo = cheat_repos()
        .into_iter()
        .find(|r| r.id == repo_id)
        .ok_or_else(|| anyhow::anyhow!("unknown repo: {repo_id}"))?;

    crate::internet::ask_again();
    if repo.id == PS_GAME_PATCH_REPO {
        let files = patch_archive()?;
        let Some((name, _, bytes)) = files
            .iter()
            .find(|(n, _, _)| n.eq_ignore_ascii_case(filename))
        else {
            return Ok(CheatDownloadResponse {
                ok: false,
                error: Some(format!("{filename} is not in the PS-Game-Patch release")),
                ..Default::default()
            });
        };
        return write_cheat_file(
            addr,
            &cheat_install_path(name, "xml"),
            "/data/ps5upload/cheats/xml",
            bytes,
        );
    }

    // Try each format subdirectory until one succeeds.
    let mut bytes = None;
    let mut unanswered = 0usize;
    // `content_base` is where the format directories actually live,
    // which is not always the repo root (see the henmix entry).
    let base = if repo.content_base.is_empty() {
        repo.raw_base.clone()
    } else {
        repo.content_base.clone()
    };
    for subdir in &["json", "shn", "mc4", "misc"] {
        second_chance(unanswered);
        let try_url = format!("{}{}/{}", base, subdir, filename);
        match repo_fetch(&try_url) {
            Ok(b) => {
                bytes = Some(b);
                break;
            }
            Err(e) => unanswered += usize::from(no_answer(&e)),
        }
    }
    let bytes = match bytes {
        Some(b) => b,
        // Not "not found": the folder that has it may be the one that gave no answer.
        None if unanswered > 0 => {
            return Ok(CheatDownloadResponse {
                ok: false,
                error: Some(format!(
                    "{} could not be reached. Check the internet connection and try again.",
                    repo.name
                )),
                ..Default::default()
            });
        }
        None => {
            return Ok(CheatDownloadResponse {
                ok: false,
                error: Some(format!(
                    "file not found in any subdirectory of {}",
                    repo.name
                )),
                ..Default::default()
            });
        }
    };

    // Determine format from filename extension.
    let format = if filename.ends_with(".shn") {
        "shn"
    } else if filename.ends_with(".mc4") {
        "mc4"
    } else {
        "json"
    };

    let path = cheat_install_path(filename, format);

    // Ensure the target directory exists (idempotent).
    let dir = match format {
        "shn" => "/data/ps5upload/cheats/shn",
        "mc4" => "/data/ps5upload/cheats/mc4",
        _ => "/data/ps5upload/cheats/json",
    };
    write_cheat_file(addr, &path, dir, &bytes)
}

/// Clears the saved switches of the game the cheat file at `path` is for, before that file is
/// added or replaced. The helper saves them by position across every cheat file of the game (all
/// JSON files, then SHN, MC4 and XML), so a new or changed file moves the positions: the switches
/// saved for one cheat turned another on at the next launch, and the one chosen stayed off. A
/// name without a title id has no saved switches of its own.
fn forget_saved_switches(addr: &str, path: &str) -> Result<()> {
    let name = path.rsplit('/').next().unwrap_or(path);
    let (title, _) = parse_cheat_filename(name);
    if title.is_empty() {
        return Ok(());
    }
    let state = format!(
        "/data/ps5upload/cheats/state/{}.json",
        title.to_ascii_uppercase()
    );
    match crate::fs_ops::fs_stat(addr, &state) {
        Err(e) if crate::fs_ops::is_not_found(&format!("{e:#}")) => Ok(()),
        Err(e) => Err(e),
        Ok(_) => {
            crate::core_log!(
                "[cheats] {title}: cheat files change; its saved switches are cleared"
            );
            crate::fs_ops::fs_delete(addr, &state)
        }
    }
}

/// Write a downloaded cheat or patch file into its folder on the PS5 (≤ 256 KiB).
fn write_cheat_file(
    addr: &str,
    path: &str,
    dir: &str,
    bytes: &[u8],
) -> Result<CheatDownloadResponse> {
    if let Err(e) = crate::fs_ops::fs_mkdir(addr, dir) {
        crate::core_log!("[cheats] mkdir {} failed (may already exist): {}", dir, e);
    }

    if bytes.len() > 256 * 1024 {
        return Ok(CheatDownloadResponse {
            ok: false,
            error: Some(format!(
                "file too large for fast write ({} bytes > 256 KiB); use the transfer pipeline",
                bytes.len()
            )),
            ..Default::default()
        });
    }

    if let Err(e) = forget_saved_switches(addr, path) {
        return Ok(CheatDownloadResponse {
            ok: false,
            error: Some(format!(
                "this game's saved cheat switches could not be cleared, so the file was not added: {e:#}"
            )),
            ..Default::default()
        });
    }

    match crate::diagnostics::fs_write_bytes(addr, path, bytes, false) {
        Ok(r) => Ok(CheatDownloadResponse {
            ok: true,
            path: Some(path.to_string()),
            size: r.size.or(Some(bytes.len() as u64)),
            ..Default::default()
        }),
        Err(e) => Ok(CheatDownloadResponse {
            ok: false,
            error: Some(e.to_string()),
            ..Default::default()
        }),
    }
}

/// The helper's parser limits (payload/src/cheats.c): MAX_MODS_PER_FILE, MAX_MEM_ENTRIES,
/// MAX_FILE_MEM_ENTRIES, and a location's value field of 255 characters.
const LOCAL_MAX_MODS: usize = 64;
const LOCAL_MAX_LOCATIONS: usize = 4096;
const LOCAL_MAX_FILE_LOCATIONS: usize = 32768;
/// Bytes per location written to the helper: 240 hex digits fit its 255-character field
/// (CHEAT_SPLIT_BYTES in payload/include/cheats_plan.h).
const LOCAL_SPLIT_BYTES: usize = 120;

/// One JSON memory patch as the helper reads it: checked, separators dropped, and a patch longer
/// than one helper location (a long code cave) cut into consecutive locations at offset, offset+120,
/// ... An older helper truncated such a value and refused the cheat; this one splits it too.
fn split_local_patch(patch: &serde_json::Value) -> Result<Vec<serde_json::Value>> {
    use anyhow::ensure;
    let text = patch
        .get("offset")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim();
    let digits = text
        .strip_prefix("0x")
        .or_else(|| text.strip_prefix("0X"))
        .unwrap_or(text);
    ensure!(
        !digits.is_empty() && digits.len() <= 16,
        "invalid offset \"{text}\""
    );
    let offset = u64::from_str_radix(digits, 16)
        .map_err(|_| anyhow::anyhow!("invalid offset \"{text}\""))?;
    let mut values = Vec::new();
    for field in ["on", "off"] {
        let text = patch.get(field).and_then(|v| v.as_str()).unwrap_or("");
        let hex: String = text
            .chars()
            .filter(|c| !" ,-:\t\r\n".contains(*c))
            .collect();
        ensure!(
            !hex.is_empty()
                && hex.len().is_multiple_of(2)
                && hex.bytes().all(|b| b.is_ascii_hexdigit()),
            "invalid \"{field}\" bytes"
        );
        values.push(hex);
    }
    ensure!(
        values[0].len() == values[1].len(),
        "\"on\" and \"off\" must be the same length"
    );
    if values[0].len() <= LOCAL_SPLIT_BYTES * 2 {
        let mut p = patch.clone();
        p["on"] = values[0].clone().into();
        p["off"] = values[1].clone().into();
        return Ok(vec![p]);
    }
    let step = LOCAL_SPLIT_BYTES * 2;
    (0..values[0].len())
        .step_by(step)
        .map(|at| {
            let end = (at + step).min(values[0].len());
            let addr = offset
                .checked_add((at / 2) as u64)
                .ok_or_else(|| anyhow::anyhow!("offset {text} runs past the end of memory"))?;
            let mut p = patch.clone();
            p["offset"] = format!("0x{addr:X}").into();
            p["on"] = values[0][at..end].to_string().into();
            p["off"] = values[1][at..end].to_string().into();
            Ok(p)
        })
        .collect()
}

/// Validate a local JSON trainer and strip persisted activation before writing it.
/// Filename selects the title on the helper; an embedded ID must agree.
pub fn prepare_local_cheat(filename: &str, bytes: &[u8]) -> Result<(String, Vec<u8>)> {
    use anyhow::ensure;
    ensure!(
        bytes.len() <= 256 * 1024,
        "Cheat files must be at most 256 KiB"
    );
    ensure!(
        filename.len() <= 160
            && filename
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b"._-".contains(&b))
            && !filename.contains(".."),
        "Use a plain cheat filename without directories"
    );
    if filename.ends_with(".xml") {
        return prepare_local_patch(filename, bytes);
    }
    ensure!(
        filename.ends_with(".json"),
        "Local import supports JSON trainers and XML game patches; convert SHN/MC4 to JSON first"
    );
    let title = filename.get(..9).unwrap_or("");
    ensure!(
        (title.starts_with("PPSA") || title.starts_with("CUSA"))
            && title[4..].bytes().all(|b| b.is_ascii_digit())
            && matches!(filename.as_bytes().get(9), Some(b'.' | b'_')),
        "Filename must start with its title ID, e.g. PPSA13197_01.000.json"
    );
    let mut v: serde_json::Value = serde_json::from_slice(bytes)?;
    if let Some(id) = v.get("id") {
        ensure!(id.as_str() == Some(title), "Embedded title ID must match the filename; renaming does not make a trainer compatible");
    }
    let mods = v
        .get_mut("mods")
        .and_then(|v| v.as_array_mut())
        .ok_or_else(|| anyhow::anyhow!("JSON trainer needs a mods array"))?;
    ensure!(
        !mods.is_empty(),
        "This trainer has no cheats in its mods array"
    );
    ensure!(
        mods.len() <= LOCAL_MAX_MODS,
        "This trainer has {} cheats; the PS5 helper reads at most {LOCAL_MAX_MODS} per file. \
         Split it into two files, or remove the cheats you do not use",
        mods.len()
    );
    let mut file_locations = 0usize;
    for (i, m) in mods.iter_mut().enumerate() {
        let name = m
            .get("name")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string();
        ensure!(
            !name.is_empty() && name.len() < 128,
            "Cheat {} needs a name under 128 bytes",
            i + 1
        );
        let memory = m
            .get("memory")
            .and_then(|v| v.as_array())
            .ok_or_else(|| anyhow::anyhow!("Cheat \"{name}\" needs a memory array"))?;
        ensure!(!memory.is_empty(), "Cheat \"{name}\" has no memory patches");
        let mut locations = Vec::with_capacity(memory.len());
        for (j, patch) in memory.iter().enumerate() {
            locations.extend(
                split_local_patch(patch)
                    .map_err(|e| anyhow::anyhow!("Cheat \"{name}\", patch {}: {e}", j + 1))?,
            );
        }
        ensure!(
            locations.len() <= LOCAL_MAX_LOCATIONS,
            "Cheat \"{name}\" writes {} locations; the PS5 helper takes at most \
             {LOCAL_MAX_LOCATIONS} per cheat",
            locations.len()
        );
        file_locations += locations.len();
        m["memory"] = serde_json::Value::Array(locations);
        m["_sonic_enabled"] = false.into();
    }
    ensure!(
        file_locations <= LOCAL_MAX_FILE_LOCATIONS,
        "This trainer writes {file_locations} locations in all; the PS5 helper takes at most \
         {LOCAL_MAX_FILE_LOCATIONS} per file. Split it into two files"
    );
    let bytes = serde_json::to_vec(&v)?;
    ensure!(
        bytes.len() <= 256 * 1024,
        "Cheat files must be at most 256 KiB"
    );
    Ok((format!("/data/ps5upload/cheats/json/{filename}"), bytes))
}

/// A PS-Game-Patch XML file (#527): named `<TITLE_ID>.xml` like the published ones, with at least
/// one `<Metadata>` entry. The helper reads it as is (every entry starts off).
fn prepare_local_patch(filename: &str, bytes: &[u8]) -> Result<(String, Vec<u8>)> {
    use anyhow::ensure;
    let (title, _) = parse_cheat_filename(filename);
    ensure!(
        !title.is_empty() && filename.eq_ignore_ascii_case(&format!("{title}.xml")),
        "Name a game patch after its title ID, e.g. PPSA01339.xml"
    );
    let text = String::from_utf8_lossy(bytes);
    ensure!(
        text.contains("<Metadata") && text.contains("<PatchList") && text.contains("<Line"),
        "Not a PS-Game-Patch XML file (no <Metadata> entry with a <PatchList>)"
    );
    Ok((
        format!("/data/ps5upload/cheats/xml/{title}.xml"),
        bytes.to_vec(),
    ))
}

/// Import without replacing files or inheriting index-based toggle state.
pub fn cheats_import_local(addr: &str, source: &std::path::Path) -> Result<CheatDownloadResponse> {
    use anyhow::ensure;
    let filename = source
        .file_name()
        .and_then(|v| v.to_str())
        .ok_or_else(|| anyhow::anyhow!("Invalid filename"))?;
    let mut bytes = Vec::new();
    std::fs::File::open(source)?
        .take(256 * 1024 + 1)
        .read_to_end(&mut bytes)?;
    let (path, bytes) = prepare_local_cheat(filename, &bytes)?;
    // Upper case, as the helper names the title's saved switches and the watcher reads them: a
    // lower-case name looked for `state/ppsa01339.json` and never found saved switches to refuse.
    let title = filename[..9].to_ascii_uppercase();
    ensure!(
        !cheats_status(addr)?.enabled,
        "Turn off the cheat engine before importing"
    );
    let list = cheats_list(addr)?;
    ensure!(
        !list.truncated
            && !list
                .titles
                .iter()
                .any(|t| t.title_id.eq_ignore_ascii_case(&title)),
        "Remove existing cheats for this title before importing (this clears saved toggle state)"
    );
    let state = format!("/data/ps5upload/cheats/state/{title}.json");
    match crate::fs_ops::fs_stat(addr, &state) {
        Err(e) if crate::fs_ops::is_not_found(&format!("{e:#}")) => {}
        Err(e) => return Err(e),
        Ok(_) => anyhow::bail!(
            "Saved toggle state exists for this title. Remove its cheats before importing"
        ),
    }
    // Directory normally exists after cheat-engine initialization; don't suppress unexpected errors.
    let dir = path
        .rsplit_once('/')
        .map_or("/data/ps5upload/cheats/json", |(d, _)| d);
    if let Err(e) = crate::fs_ops::fs_stat(addr, dir) {
        if crate::fs_ops::is_not_found(&format!("{e:#}")) {
            crate::fs_ops::fs_mkdir(addr, dir)?;
        } else {
            return Err(e);
        }
    }
    let r = crate::diagnostics::fs_write_bytes(addr, &path, &bytes, true)?;
    Ok(CheatDownloadResponse {
        ok: true,
        path: Some(path),
        size: r.size.or(Some(bytes.len() as u64)),
        ..Default::default()
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn local_import_never_overwrites_or_enables_and_refuses_saved_state() {
        use crate::mgmt::{MgmtError, MgmtTransport};
        use std::sync::{Arc, Mutex};
        use std::time::Duration;
        struct Fake {
            active: bool,
            existing: bool,
            state: bool,
            writes: Mutex<Vec<serde_json::Value>>,
        }
        impl MgmtTransport for Fake {
            fn call(
                &self,
                _: &str,
                method: Method,
                _: &str,
                body: &[u8],
                _: Duration,
            ) -> Result<Option<Vec<u8>>> {
                let v = if method == m::CHEATS_STATUS {
                    serde_json::json!({"enabled":self.active})
                } else if method == m::CHEATS_LIST {
                    serde_json::json!({"titles": if self.existing { vec![serde_json::json!({"title_id":"PPSA13197"})] } else { vec![] }})
                } else if method == m::FS_STAT {
                    let b: serde_json::Value = serde_json::from_slice(body)?;
                    // The helper names saved switches by the title id in upper case only.
                    let p = b["path"].as_str().unwrap();
                    if p.contains("/state/") && (!self.state || !p.ends_with("/PPSA13197.json")) {
                        return Err(MgmtError {
                            label: "FS_STAT".into(),
                            status: 1,
                            cause: "fs_stat_failed_errno_2".into(),
                        }
                        .into());
                    }
                    serde_json::json!({"kind":"dir","size":0,"mtime":0,"mode":493})
                } else if method == m::FS_WRITE {
                    self.writes
                        .lock()
                        .unwrap()
                        .push(serde_json::from_slice(body)?);
                    serde_json::json!({"ok":true,"size":100})
                } else {
                    panic!("unexpected mutation or RPC: {}", method.label);
                };
                Ok(Some(serde_json::to_vec(&v)?))
            }
        }
        let dir =
            crate::test_tmp::temp_path(format!("ps5upload-local-cheat-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let source = dir.join("PPSA13197.json");
        std::fs::write(
            &source,
            br#"{"mods":[{"name":"HP","memory":[{"offset":"A0","on":"90","off":"80"}]}]}"#,
        )
        .unwrap();
        for (active, existing, state, allowed) in [
            (false, false, false, true),
            (true, false, false, false),
            (false, true, false, false),
            (false, false, true, false),
        ] {
            let f = Arc::new(Fake {
                active,
                existing,
                state,
                writes: Mutex::new(vec![]),
            });
            let _g = mgmt::scoped_transport(f.clone());
            let result = cheats_import_local("h", &source);
            assert_eq!(result.is_ok(), allowed, "{result:?}");
            let writes = f.writes.lock().unwrap();
            assert_eq!(writes.len(), usize::from(allowed));
            if allowed {
                assert_eq!(writes[0]["mode"], "create");
            }
        }
        // A game patch named in lower case (taken, and written as PPSA13197.xml): its title's
        // saved switches are found all the same, and refuse it.
        let lower = dir.join("ppsa13197.xml");
        std::fs::write(
            &lower,
            b"<Patch><Metadata Title=\"D\" Name=\"x\" AppVer=\"01.000.000\"><PatchList>\
              <Line Type=\"bytes\" Address=\"0x400000\" Value=\"90\"/></PatchList></Metadata></Patch>",
        )
        .unwrap();
        let f = Arc::new(Fake {
            active: false,
            existing: false,
            state: true,
            writes: Mutex::new(vec![]),
        });
        let _g = mgmt::scoped_transport(f.clone());
        let e = cheats_import_local("h", &lower).unwrap_err().to_string();
        assert!(e.contains("Saved toggle state"), "{e}");
        assert!(f.writes.lock().unwrap().is_empty());
        std::fs::remove_dir_all(dir).unwrap();
    }

    /// A downloaded file that adds to or replaces a game's cheat files clears that game's saved
    /// switches first (they are saved by position, which the new file moves); a game with none
    /// saved is written as before, and a clear that fails writes nothing.
    #[test]
    fn a_new_cheat_file_clears_the_games_saved_switches_first() {
        use crate::mgmt::{JobCall, JobOp, MgmtError, MgmtTransport};
        use std::sync::{Arc, Mutex};
        use std::time::Duration;
        struct Fake {
            state: bool,
            delete_fails: bool,
            log: Mutex<Vec<String>>,
        }
        impl MgmtTransport for Fake {
            fn call(
                &self,
                _: &str,
                method: Method,
                _: &str,
                body: &[u8],
                _: Duration,
            ) -> Result<Option<Vec<u8>>> {
                let b: serde_json::Value = serde_json::from_slice(body)?;
                let path = b["path"].as_str().unwrap_or("").to_string();
                let v = if method == m::FS_MKDIR {
                    serde_json::json!({"ok":true})
                } else if method == m::FS_STAT {
                    if !self.state {
                        return Err(MgmtError {
                            label: "FS_STAT".into(),
                            status: 1,
                            cause: "fs_stat_failed_errno_2".into(),
                        }
                        .into());
                    }
                    serde_json::json!({"kind":"file","size":12,"mtime":0,"mode":420})
                } else if method == m::FS_WRITE {
                    self.log.lock().unwrap().push(format!("write {path}"));
                    serde_json::json!({"ok":true,"size":10})
                } else {
                    panic!("unexpected RPC: {}", method.label);
                };
                Ok(Some(serde_json::to_vec(&v)?))
            }
            fn run_job(
                &self,
                _: &str,
                _: JobOp,
                label: &str,
                body: &[u8],
                _: &JobCall<'_>,
            ) -> Result<Option<Vec<u8>>> {
                assert_eq!(label, "FS_DELETE");
                if self.delete_fails {
                    anyhow::bail!("fs_delete_failed_errno_13");
                }
                let b: serde_json::Value = serde_json::from_slice(body)?;
                self.log
                    .lock()
                    .unwrap()
                    .push(format!("delete {}", b["path"].as_str().unwrap()));
                Ok(Some(b"{\"ok\":true}".to_vec()))
            }
        }
        let file = "/data/ps5upload/cheats/json/PPSA01339_01.000.json";
        for (state, delete_fails, ok, want) in [
            (
                true,
                false,
                true,
                vec![
                    "delete /data/ps5upload/cheats/state/PPSA01339.json",
                    "write /data/ps5upload/cheats/json/PPSA01339_01.000.json",
                ],
            ),
            (
                false,
                false,
                true,
                vec!["write /data/ps5upload/cheats/json/PPSA01339_01.000.json"],
            ),
            (true, true, false, vec![]),
        ] {
            let f = Arc::new(Fake {
                state,
                delete_fails,
                log: Mutex::new(vec![]),
            });
            let _g = mgmt::scoped_transport(f.clone());
            let r = write_cheat_file("h", file, "/data/ps5upload/cheats/json", b"{}").unwrap();
            assert_eq!(r.ok, ok, "{r:?}");
            assert_eq!(*f.log.lock().unwrap(), want);
        }
    }

    #[test]
    fn local_import_validates_title_and_disables_persisted_toggles() {
        let src = br#"{"id":"PPSA13197","mods":[{"name":"HP","_sonic_enabled":true,"memory":[{"offset":"A0","on":"90","off":"80"}]}]}"#;
        let (path, bytes) = prepare_local_cheat("PPSA13197_01.000.json", src).unwrap();
        assert_eq!(path, "/data/ps5upload/cheats/json/PPSA13197_01.000.json");
        let v: serde_json::Value = serde_json::from_slice(&bytes).unwrap();
        assert_eq!(v["mods"][0]["_sonic_enabled"], false);
        assert!(prepare_local_cheat("PPSA13195.json", src).is_err());
        assert!(prepare_local_cheat("../PPSA13197.json", src).is_err());
        assert!(prepare_local_cheat("PPSA13197.json", b"{}").is_err());
        assert!(prepare_local_cheat("PPSA13197.json", &vec![b' '; 256 * 1024 + 1]).is_err());
    }

    #[test]
    fn local_import_takes_xml_game_patches_named_by_title() {
        let src = b"<Patch><Metadata Title=\"D\" Name=\"x\" AppVer=\"01.000.000\"><PatchList>\
                    <Line Type=\"bytes\" Address=\"0x400000\" Value=\"90\"/></PatchList></Metadata></Patch>";
        let (path, bytes) = prepare_local_cheat("PPSA01339.xml", src).unwrap();
        assert_eq!(path, "/data/ps5upload/cheats/xml/PPSA01339.xml");
        assert_eq!(bytes, src.to_vec());
        assert!(prepare_local_cheat("DemonSouls.xml", src).is_err());
        assert!(prepare_local_cheat("PPSA01339_01.000.xml", src).is_err());
        assert!(prepare_local_cheat("PPSA01339.xml", b"<Trainer/>").is_err());
    }

    #[test]
    fn local_import_splits_long_patches_into_locations_the_helper_takes() {
        // A 300-byte code cave written spaced ("00 01 ..." = 900 characters): the helper holds
        // 255 characters per location, so it becomes three consecutive locations.
        let on: Vec<String> = (0..300).map(|i| format!("{:02X}", i & 0xff)).collect();
        let src = serde_json::json!({"mods":[{"name":"HP","memory":[
            {"offset":"0x5CC0A91","on":on.join(" "),"off":"CC ".repeat(300),"section":2},
            {"offset":"A0","on":"90 90","off":"80 80"}]}]});
        let (_, bytes) =
            prepare_local_cheat("PPSA13197.json", &serde_json::to_vec(&src).unwrap()).unwrap();
        let v: serde_json::Value = serde_json::from_slice(&bytes).unwrap();
        let mem = v["mods"][0]["memory"].as_array().unwrap();
        assert_eq!(mem.len(), 4);
        let offsets: Vec<&str> = mem.iter().map(|p| p["offset"].as_str().unwrap()).collect();
        assert_eq!(offsets, ["0x5CC0A91", "0x5CC0B09", "0x5CC0B81", "A0"]);
        assert_eq!(mem[1]["on"].as_str().unwrap()[..6], *"78797A");
        assert_eq!(mem[2]["on"].as_str().unwrap().len(), 120);
        assert_eq!(mem[3]["on"], "9090");
        for p in &mem[..3] {
            assert_eq!(p["section"], 2);
            assert!(p["on"].as_str().unwrap().len() < 256);
            assert!(p["off"].as_str().unwrap().chars().all(|c| c == 'C'));
        }
        let joined: String = mem[..3].iter().map(|p| p["on"].as_str().unwrap()).collect();
        assert_eq!(joined, on.concat());
    }

    #[test]
    fn local_import_takes_a_realistic_table_and_names_the_limit_it_hits() {
        // ~33 cheats with long patches, like the table from the report.
        let mods: Vec<_> = (0..33)
            .map(|i| serde_json::json!({"name": format!("Cheat {i}"), "memory": [
                {"offset": format!("0x{:X}", 0x1000 + i * 0x400), "on": "90".repeat(200), "off": "CC".repeat(200)}]}))
            .collect();
        let src = serde_json::to_vec(&serde_json::json!({"mods": mods})).unwrap();
        assert!(prepare_local_cheat("PPSA13197.json", &src).is_ok());

        let mods: Vec<_> = (0..65)
            .map(|i| serde_json::json!({"name": format!("C{i}"), "memory": [{"offset":"A0","on":"90","off":"80"}]}))
            .collect();
        let src = serde_json::to_vec(&serde_json::json!({"mods": mods})).unwrap();
        let e = prepare_local_cheat("PPSA13197.json", &src)
            .unwrap_err()
            .to_string();
        assert!(e.contains("65 cheats") && e.contains("at most 64"), "{e}");

        let src = br#"{"mods":[{"name":"HP","memory":[{"offset":"A0","on":"9090","off":"80"}]}]}"#;
        let e = prepare_local_cheat("PPSA13197.json", src)
            .unwrap_err()
            .to_string();
        assert!(
            e.contains("Cheat \"HP\", patch 1") && e.contains("same length"),
            "{e}"
        );
        let src = br#"{"mods":[{"name":"HP","memory":[{"offset":"0xFFFFFFFFFFFFFFC0","on":"","off":""}]}]}"#;
        assert!(prepare_local_cheat("PPSA13197.json", src).is_err());
        let wraps = serde_json::json!({"mods":[{"name":"HP","memory":[
            {"offset":"0xFFFFFFFFFFFFFFC0","on":"90".repeat(300),"off":"80".repeat(300)}]}]});
        let e = prepare_local_cheat("PPSA13197.json", &serde_json::to_vec(&wraps).unwrap())
            .unwrap_err()
            .to_string();
        assert!(e.contains("past the end"), "{e}");
    }

    #[test]
    fn local_import_rejects_unsupported_formats_and_broken_patch_bytes() {
        assert!(prepare_local_cheat("PPSA13197.mc4", b"encrypted").is_err());
        assert!(prepare_local_cheat(
            "PPSA13197.json",
            br#"{"mods":[{"name":"HP","memory":[{"offset":"A0","on":"ZZ"}]}]}"#
        )
        .is_err());
        assert!(prepare_local_cheat(
            "CUSA00001.json",
            br#"{"mods":[{"name":"HP","memory":[{"offset":"A0","on":"90","off":"80"}]}]}"#
        )
        .is_ok());
    }

    #[test]
    fn deserialize_cheats_list_response() {
        let json = r#"{
            "titles": [
                {"title_id":"CUSA00001","name":"Game A","running":false},
                {"title_id":"CUSA00002","name":"Game B","running":true}
            ],
            "game_running": true,
            "game_title_id": "CUSA00002"
        }"#;
        let resp: CheatsListResponse = serde_json::from_str(json).unwrap();
        assert_eq!(resp.titles.len(), 2);
        assert_eq!(resp.titles[0].title_id, "CUSA00001");
        assert!(!resp.titles[0].running);
        assert!(resp.titles[1].running);
        assert!(resp.game_running);
        assert_eq!(resp.game_title_id, "CUSA00002");
    }

    #[test]
    fn cheats_list_keeps_version_and_formats() {
        let json = r#"{"titles":[{"title_id":"CUSA00002","name":"Killzone","version":"01.00","formats":["shn","mc4"],"running":false}]}"#;
        let resp: CheatsListResponse = serde_json::from_str(json).unwrap();
        assert_eq!(resp.titles[0].version, "01.00");
        assert_eq!(resp.titles[0].formats, vec!["shn", "mc4"]);
        let back = serde_json::to_value(&resp).unwrap();
        assert_eq!(back["titles"][0]["formats"][1], "mc4");
        // An older payload without the fields still parses.
        let old: CheatsListResponse =
            serde_json::from_str(r#"{"titles":[{"title_id":"X","name":"X"}]}"#).unwrap();
        assert!(old.titles[0].formats.is_empty());
    }

    #[test]
    fn deserialize_cheats_list_empty() {
        let json = r#"{}"#;
        let resp: CheatsListResponse = serde_json::from_str(json).unwrap();
        assert!(resp.titles.is_empty());
        assert!(!resp.game_running);
    }

    #[test]
    fn deserialize_cheats_get_response() {
        let json = r#"{
            "mods": [
                {"index":0,"name":"Inf HP","desc":"God mode","type":"json","on":true},
                {"index":1,"name":"Inf Ammo","desc":"","type":"shn","on":false}
            ]
        }"#;
        let resp: CheatsGetResponse = serde_json::from_str(json).unwrap();
        assert_eq!(resp.mods.len(), 2);
        assert_eq!(resp.mods[0].name, "Inf HP");
        assert!(resp.mods[0].on);
        assert!(!resp.mods[1].on);
        assert!(resp.error.is_none());
    }

    #[test]
    fn cheats_get_reads_a_list_cut_at_a_whole_cheat() {
        let json = r#"{"title_id":"CUSA00001","mods":[
            {"index":0,"name":"A","desc":"","type":"checkbox","on":false}
        ],"truncated":true}"#;
        let resp: CheatsGetResponse = serde_json::from_str(json).unwrap();
        assert_eq!(resp.mods.len(), 1);
        assert!(resp.truncated);
        assert!(serde_json::to_string(&resp)
            .unwrap()
            .contains("\"truncated\":true"));
        // An older helper, and a list that fits, send no such field.
        let whole: CheatsGetResponse = serde_json::from_str(r#"{"mods":[]}"#).unwrap();
        assert!(!whole.truncated);
        assert!(!serde_json::to_string(&whole).unwrap().contains("truncated"));
    }

    #[test]
    fn cheats_get_passes_on_the_running_game_status() {
        let json = r#"{"title_id":"CUSA04402","mods":[
            {"index":8,"name":"60 FPS (01.18)","desc":"","type":"checkbox","on":true,"format":"xml",
             "applied":"failed","applied_reason":"this patch is for game version 01.17; the game is 01.18"},
            {"index":9,"name":"B","desc":"","type":"checkbox","on":true,"applied":"waiting"},
            {"index":10,"name":"C","desc":"","type":"checkbox","on":false}
        ]}"#;
        let resp: CheatsGetResponse = serde_json::from_str(json).unwrap();
        assert_eq!(resp.mods[0].applied.as_deref(), Some("failed"));
        assert!(resp.mods[0]
            .applied_reason
            .as_deref()
            .unwrap()
            .contains("01.17"));
        assert_eq!(resp.mods[1].applied.as_deref(), Some("waiting"));
        assert!(resp.mods[1].applied_reason.is_none());
        assert!(resp.mods[2].applied.is_none());
        // what the engine hands the apps keeps it, and leaves it out when there is none
        let out = serde_json::to_string(&resp.mods).unwrap();
        assert!(out.contains(r#""applied":"failed","applied_reason":"this patch"#));
        assert!(out.contains(r#""applied":"waiting"}"#));
        assert_eq!(out.matches("applied\"").count(), 2);
    }

    #[test]
    fn cheats_get_passes_on_when_it_applied() {
        let json = r#"{"title_id":"CUSA03041","mods":[
            {"index":0,"name":"Unlock FPS (01.32)","desc":"","type":"checkbox","on":true,
             "format":"xml","applied":"applied","applied_after_ms":180},
            {"index":1,"name":"B","desc":"","type":"checkbox","on":true,"applied":"applied",
             "applied_after_ms":6400,"applied_late":true},
            {"index":2,"name":"C","desc":"","type":"checkbox","on":true,"applied":"applied",
             "applied_late":true},
            {"index":3,"name":"D","desc":"","type":"checkbox","on":true,"applied":"applied"}
        ]}"#;
        let resp: CheatsGetResponse = serde_json::from_str(json).unwrap();
        assert_eq!(resp.mods[0].applied_after_ms, Some(180));
        assert!(!resp.mods[0].applied_late);
        assert_eq!(resp.mods[1].applied_after_ms, Some(6400));
        assert!(resp.mods[1].applied_late);
        assert_eq!(resp.mods[2].applied_after_ms, None);
        assert!(resp.mods[2].applied_late);
        assert_eq!(resp.mods[3].applied_after_ms, None);
        assert!(!resp.mods[3].applied_late);
        let out = serde_json::to_string(&resp.mods).unwrap();
        assert!(out.contains(r#""applied":"applied","applied_after_ms":180}"#));
        assert!(out.contains(r#""applied_after_ms":6400,"applied_late":true}"#));
        assert_eq!(out.matches("applied_late").count(), 2);
        assert_eq!(out.matches("applied_after_ms").count(), 2);
    }

    #[test]
    fn deserialize_cheats_toggle_response_ok() {
        let json = r#"{"ok":true}"#;
        let resp: CheatsToggleResponse = serde_json::from_str(json).unwrap();
        assert!(resp.ok);
        assert!(resp.err.is_none());
    }

    #[test]
    fn deserialize_cheats_toggle_response_err() {
        let json = r#"{"ok":false,"err":"process not running"}"#;
        let resp: CheatsToggleResponse = serde_json::from_str(json).unwrap();
        assert!(!resp.ok);
        assert_eq!(resp.err.as_deref(), Some("process not running"));
    }

    #[test]
    fn deserialize_cheats_status_response() {
        let json = r#"{
            "enabled": true,
            "patches_last": 3,
            "patches_total": 12,
            "game_running": true,
            "game_title_id": "CUSA12345",
            "game_pid": 98765
        }"#;
        let resp: CheatsStatusResponse = serde_json::from_str(json).unwrap();
        assert!(resp.enabled);
        assert_eq!(resp.patches_last, 3);
        assert_eq!(resp.patches_total, 12);
        assert!(resp.game_running);
        assert_eq!(resp.game_title_id, "CUSA12345");
        assert_eq!(resp.game_pid, 98765);
        // A helper before 9.5.0 sends no "held".
        assert!(!resp.held);
        let held: CheatsStatusResponse = serde_json::from_str(
            r#"{"enabled":true,"game_running":true,"game_title_id":"CUSA04402","held":true}"#,
        )
        .unwrap();
        assert!(held.held);
    }

    #[test]
    fn deserialize_cheats_engine_set_response() {
        let json = r#"{"ok":true,"enabled":false}"#;
        let resp: CheatsEngineSetResponse = serde_json::from_str(json).unwrap();
        assert!(resp.ok);
        assert!(!resp.enabled);
        assert!(resp.code_cheats.is_none());
    }

    #[test]
    fn the_code_setting_is_absent_not_off_without_support() {
        let old: CheatsStatusResponse = serde_json::from_str(r#"{"enabled":true}"#).unwrap();
        assert_eq!(old.code_cheats, None);
        assert!(!serde_json::to_string(&old).unwrap().contains("code_cheats"));
        let fw14: CheatsStatusResponse =
            serde_json::from_str(r#"{"enabled":true,"code_cheats":false}"#).unwrap();
        assert_eq!(fw14.code_cheats, Some(false));
        assert!(serde_json::to_string(&fw14)
            .unwrap()
            .contains(r#""code_cheats":false"#));
    }

    #[test]
    fn a_refused_code_setting_is_an_error() {
        let set = code_set_reply(br#"{"ok":true,"enabled":false,"code_cheats":true}"#).unwrap();
        assert_eq!((set.enabled, set.code_cheats), (false, Some(true)));
        let e =
            code_set_reply(br#"{"ok":false,"err":"the setting could not be saved on the PS5"}"#)
                .unwrap_err();
        assert!(e.to_string().contains("could not be saved"));
        assert!(code_set_reply(br#"{}"#).is_err());
    }

    /// An index file is fetched once for many searches, and again once it is old.
    #[test]
    fn an_index_file_is_fetched_once_for_many_searches() {
        let cache = IndexCache::default();
        let fetches = std::sync::atomic::AtomicUsize::new(0);
        let fetch = |_: &str| {
            fetches.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            Ok(b"CUSA00001_01.00.json=Game".to_vec())
        };
        for _ in 0..3 {
            let text = index_text_with(&cache, "https://x/json.txt", fetch).unwrap();
            assert_eq!(&*text, "CUSA00001_01.00.json=Game");
        }
        assert_eq!(fetches.load(std::sync::atomic::Ordering::SeqCst), 1);
        // A failed fetch is not kept.
        assert!(
            index_text_with(&cache, "https://x/shn.txt", |_| anyhow::bail!("offline")).is_err()
        );
        assert!(cache.lock().unwrap().get("https://x/shn.txt").is_none());
        // Old: fetched again.
        cache
            .lock()
            .unwrap()
            .get_mut("https://x/json.txt")
            .unwrap()
            .0 = std::time::Instant::now() - TREE_CACHE_TTL - std::time::Duration::from_secs(1);
        index_text_with(&cache, "https://x/json.txt", fetch).unwrap();
        assert_eq!(fetches.load(std::sync::atomic::Ordering::SeqCst), 2);
    }

    /// Offline, a search says so; one source down among others does not fail it.
    #[test]
    fn a_list_that_gave_no_answer_is_told_and_a_404_is_not() {
        let sites = crate::internet::Sites::default();
        let lost = |url: &str| -> anyhow::Error {
            sites
                .call::<()>(url, || Err(ureq::Error::HostNotFound))
                .unwrap_err()
                .into()
        };
        assert!(no_answer(&lost("https://a.invalid/x")));
        // Left alone after that: still no answer.
        assert!(no_answer(&lost("https://a.invalid/y")));
        let gone: anyhow::Error = sites
            .call::<()>("https://b.invalid/x", || Err(ureq::Error::StatusCode(404)))
            .unwrap_err()
            .into();
        assert!(!no_answer(&gone));
        assert_eq!(partly_read(5, 0), None);
        assert!(partly_read(5, 2)
            .unwrap()
            .starts_with("2 of the cheat lists"));
        // Nothing read at all is `search_failed`'s.
        assert_eq!(partly_read(0, 3), None);
    }

    #[test]
    fn a_search_with_no_source_read_is_an_error() {
        let failures = vec!["a: dns error".to_string(), "b: dns error".to_string()];
        let e = search_failed(0, &failures).unwrap().to_string();
        assert!(e.contains("no cheat repository could be reached"), "{e}");
        assert!(e.contains("a: dns error"), "{e}");
        assert!(search_failed(1, &failures).is_none());
        assert!(search_failed(0, &[]).is_none());
    }

    #[test]
    fn tree_entry_from_path_json() {
        assert_eq!(
            tree_entry_from_path("cheats/json/CUSA00002_01.00_c20ae0e8.json", "cheats/"),
            Some(("CUSA00002_01.00_c20ae0e8.json".to_string(), "json"))
        );
    }

    #[test]
    fn tree_entry_from_path_shn_and_mc4() {
        assert_eq!(
            tree_entry_from_path("cheats/shn/CUSA123.shn", "cheats/"),
            Some(("CUSA123.shn".to_string(), "shn"))
        );
        assert_eq!(
            tree_entry_from_path("cheats/mc4/CUSA123.mc4", "cheats/"),
            Some(("CUSA123.mc4".to_string(), "mc4"))
        );
    }

    #[test]
    fn tree_entry_from_path_empty_prefix() {
        assert_eq!(
            tree_entry_from_path("json/CUSA1.json", ""),
            Some(("CUSA1.json".to_string(), "json"))
        );
    }

    #[test]
    fn tree_entry_from_path_rejects_outside_prefix() {
        assert_eq!(tree_entry_from_path("docs/json/a.json", "cheats/"), None);
    }

    #[test]
    fn tree_entry_from_path_rejects_unknown_dir() {
        assert_eq!(tree_entry_from_path("cheats/misc/a.json", "cheats/"), None);
    }

    #[test]
    fn tree_entry_from_path_rejects_nested() {
        assert_eq!(
            tree_entry_from_path("cheats/json/sub/a.json", "cheats/"),
            None
        );
    }

    #[test]
    fn tree_entry_from_path_rejects_mismatched_extension() {
        // A README or image sitting inside a format directory.
        assert_eq!(
            tree_entry_from_path("cheats/json/README.md", "cheats/"),
            None
        );
        assert_eq!(tree_entry_from_path("cheats/json/noext", "cheats/"), None);
    }

    #[test]
    fn tree_entry_from_path_rejects_directory_itself() {
        assert_eq!(tree_entry_from_path("cheats/json/", "cheats/"), None);
    }

    #[test]
    fn every_repo_is_enumerable() {
        // A repo must be reachable one way or the other: either it
        // publishes index files, or it declares a tree API. An entry
        // with neither contributes nothing and fails silently.
        for r in cheat_repos() {
            if r.id == PS_GAME_PATCH_REPO {
                // enumerated from its release archive instead
                assert!(r.raw_base.ends_with("/patch1.zip"), "{}", r.raw_base);
                continue;
            }
            assert!(
                !r.index_files.is_empty() || !r.tree_api.is_empty(),
                "repo {} has no enumeration strategy",
                r.id
            );
            assert!(
                !r.content_base.is_empty(),
                "repo {} has no content_base",
                r.id
            );
            assert!(
                r.content_base.ends_with('/'),
                "repo {} content_base must end in / so URLs join correctly",
                r.id
            );
        }
    }

    #[test]
    fn henmix_points_at_master_branch_and_cheats_root() {
        // Regression: this entry used to point at `main/` (the repo is
        // on `master`) and at the repo root (cheats live under
        // `cheats/`), so every lookup 404'd.
        let r = cheat_repos()
            .into_iter()
            .find(|r| r.id == "henmix")
            .unwrap();
        assert!(
            r.content_base.ends_with("/master/cheats/"),
            "{}",
            r.content_base
        );
        assert!(r.tree_api.contains("/git/trees/master"), "{}", r.tree_api);
        assert!(r.index_files.is_empty());
    }

    #[test]
    fn cheat_repos_list_nonempty() {
        let repos = cheat_repos();
        assert!(repos.len() >= 2);
        for r in &repos {
            assert!(!r.id.is_empty());
            assert!(!r.raw_base.is_empty());
            // Enumeration strategy is asserted by
            // `every_repo_is_enumerable`; a repo may legitimately have
            // no index files if it declares a tree API instead.
        }
    }

    #[test]
    fn parse_index_line_basic() {
        let (f, t) = parse_index_line("CUSA00001_cheats.json=Spider-Man").unwrap();
        assert_eq!(f, "CUSA00001_cheats.json");
        assert_eq!(t, "Spider-Man");
    }

    #[test]
    fn parse_index_line_empty_filename() {
        assert!(parse_index_line("=No Filename").is_none());
    }

    #[test]
    fn parse_index_line_comment() {
        assert!(parse_index_line("# this is a comment").is_none());
    }

    #[test]
    fn parse_index_line_blank() {
        assert!(parse_index_line("").is_none());
        assert!(parse_index_line("   ").is_none());
    }

    #[test]
    fn parse_index_line_no_equals() {
        assert!(parse_index_line("just a filename").is_none());
    }

    #[test]
    fn parse_index_line_trims_whitespace() {
        let (f, t) = parse_index_line("  file.json  =  My Game  ").unwrap();
        assert_eq!(f, "file.json");
        assert_eq!(t, "My Game");
    }

    #[test]
    fn format_from_index_mappings() {
        assert_eq!(format_from_index("json.txt"), "json");
        assert_eq!(format_from_index("shn.txt"), "shn");
        assert_eq!(format_from_index("mc4.txt"), "mc4");
        assert_eq!(format_from_index("unknown"), "json");
    }

    #[test]
    fn a_version_locked_cheat_keeps_both_versions_and_others_stay_as_before() {
        let r: CheatsGetResponse = serde_json::from_slice(
            br#"{"mods":[{"index":0,"name":"A","on":false,"version_locked":true,"made_for":"01.004.000","game_version":"01.005.000"},{"index":1,"name":"B","on":true}]}"#,
        )
        .unwrap();
        assert!(r.mods[0].version_locked);
        assert_eq!(r.mods[0].made_for.as_deref(), Some("01.004.000"));
        assert_eq!(r.mods[0].game_version.as_deref(), Some("01.005.000"));
        assert!(!r.mods[1].version_locked);
        // A cheat without the lock is sent to the apps without the new fields.
        let v = serde_json::to_value(&r.mods[1]).unwrap();
        assert!(v.get("version_locked").is_none() && v.get("made_for").is_none());
        let v = serde_json::to_value(&r.mods[0]).unwrap();
        assert_eq!(v["version_locked"], true);
        assert_eq!(v["game_version"], "01.005.000");
    }

    #[test]
    fn cheat_install_path_basic() {
        let p = cheat_install_path("cheats.json", "json");
        assert_eq!(p, "/data/ps5upload/cheats/json/cheats.json");
    }

    #[test]
    fn cheat_install_path_shn() {
        let p = cheat_install_path("game.shn", "shn");
        assert_eq!(p, "/data/ps5upload/cheats/shn/game.shn");
    }

    #[test]
    fn cheat_install_path_mc4() {
        let p = cheat_install_path("game.mc4", "mc4");
        assert_eq!(p, "/data/ps5upload/cheats/mc4/game.mc4");
    }

    #[test]
    fn patch_archive_names_are_title_id_files() {
        assert_eq!(
            patch_archive_name("patches/xml/CUSA03173.xml").as_deref(),
            Some("CUSA03173.xml")
        );
        assert_eq!(
            patch_archive_name("patches/xml_prospero/PPSA01339.xml").as_deref(),
            Some("PPSA01339.xml")
        );
        assert_eq!(patch_archive_name("patches/xml/"), None);
        assert_eq!(patch_archive_name("patches/build.txt"), None);
        assert_eq!(patch_archive_name("patches/xml/Bloodborne.xml"), None);
        assert_eq!(patch_archive_name("patches/xml/CUSA03173_01.09.xml"), None);
        assert_eq!(patch_archive_name("other/xml/CUSA03173.xml"), None);
    }

    #[test]
    fn patch_archive_lists_each_title_with_its_game_title() {
        use std::io::{Cursor, Write};
        let mut buf: Vec<u8> = Vec::new();
        {
            let mut zw = zip::ZipWriter::new(Cursor::new(&mut buf));
            let opts = zip::write::SimpleFileOptions::default()
                .compression_method(zip::CompressionMethod::Deflated);
            zw.start_file("patches/build.txt", opts).unwrap();
            zw.write_all(b"Patch database version").unwrap();
            zw.add_directory("patches/xml/", opts).unwrap();
            zw.start_file("patches/xml/CUSA03173.xml", opts).unwrap();
            zw.write_all(
                b"<Patch><Metadata Title=\"Bloodborne &amp; Co\" Name=\"60 FPS\"/></Patch>",
            )
            .unwrap();
            zw.start_file("patches/xml_prospero/PPSA01339.xml", opts)
                .unwrap();
            zw.write_all(
                b"<Patch>\n  <Metadata Title=\"Demons Souls\" Name=\"Debug Menu\"/></Patch>",
            )
            .unwrap();
            zw.finish().unwrap();
        }
        let files = parse_patch_archive(&buf).unwrap();
        assert_eq!(files.len(), 2);
        let bb = files.iter().find(|f| f.0 == "CUSA03173.xml").unwrap();
        assert_eq!(bb.1, "Bloodborne & Co");
        assert!(bb.2.starts_with(b"<Patch>"));
        let ds = files.iter().find(|f| f.0 == "PPSA01339.xml").unwrap();
        assert_eq!(ds.1, "Demons Souls");
        assert_eq!(patch_xml_title("<Patch/>"), "");
    }

    #[test]
    fn xml_patches_install_into_the_xml_folder() {
        assert_eq!(
            cheat_install_path("PPSA01339.xml", "xml"),
            "/data/ps5upload/cheats/xml/PPSA01339.xml"
        );
    }

    #[test]
    fn cheat_install_path_strips_traversal() {
        let p = cheat_install_path("../../../etc/passwd", "json");
        assert!(!p.contains(".."));
        assert!(p.starts_with("/data/ps5upload/cheats/json/"));
    }
}

#[cfg(test)]
mod cheat_filename_tests {
    use super::parse_cheat_filename;

    #[test]
    fn reads_the_title_and_version_from_a_published_name() {
        // Shapes taken verbatim from the etaHEN and GoldHEN indexes.
        assert_eq!(
            parse_cheat_filename("CUSA15438_01.00.json"),
            ("CUSA15438".into(), "01.00".into())
        );
        assert_eq!(
            parse_cheat_filename("CUSA34394_05.01.json"),
            ("CUSA34394".into(), "05.01".into())
        );
        assert_eq!(
            parse_cheat_filename("PPSA01234_02.10.mc4"),
            ("PPSA01234".into(), "02.10".into())
        );
    }

    #[test]
    fn a_variant_counter_is_not_a_version() {
        // `_2` marks a second cheat for the SAME build; reading it as the
        // version would split one game's cheats across two filter values.
        assert_eq!(
            parse_cheat_filename("CUSA09193_01.05_2.json"),
            ("CUSA09193".into(), "01.05".into())
        );
    }

    #[test]
    fn a_name_that_breaks_the_convention_still_lists() {
        // Empty rather than an error: such an entry must still appear in the
        // browser, it just cannot be filtered on.
        assert_eq!(
            parse_cheat_filename("ab\u{20AC}cdef_01.00.json"),
            (String::new(), String::new()),
            "nine bytes that do not split into characters at the fourth are not a title id"
        );
        assert_eq!(
            parse_cheat_filename("\u{20AC}\u{20AC}\u{20AC}.json"),
            (String::new(), String::new())
        );
        assert_eq!(
            parse_cheat_filename("readme.md"),
            (String::new(), String::new())
        );
        assert_eq!(
            parse_cheat_filename("CUSA1.json"),
            (String::new(), String::new())
        );
        assert_eq!(parse_cheat_filename(""), (String::new(), String::new()));
        // Title id but no version segment.
        assert_eq!(
            parse_cheat_filename("CUSA15438.json"),
            ("CUSA15438".into(), String::new())
        );
    }

    #[test]
    fn the_title_id_is_normalised_for_matching() {
        // The installed-apps list reports upper case; a lower-case filename
        // must still match it.
        assert_eq!(parse_cheat_filename("cusa15438_01.00.json").0, "CUSA15438");
    }
}
