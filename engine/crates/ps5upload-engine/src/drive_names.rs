//! DriveNameStore the user gives the console's drives (#1161): "Games SSD", "Backup HDD", "M.2 SSD".
//!
//! A name is filed under the drive's own id (`Volume::drive_id`, read by the payload from the
//! file system), not under its mount path: `/mnt/usb0` and `/mnt/usb1` swap when two USB drives
//! are plugged in in another order, and the name has to follow the drive. A USB drive keeps its
//! name on another PS5 too. Internal storage has no id of its own on the wire ("internal"), so
//! its name is filed per console.
//!
//! A name is only ever shown for a drive the list identifies on its own: no id (an older payload,
//! a drive that could not be read) or an id two mounted drives share (a cloned drive) shows the
//! path alone, never another drive's name.
//!
//! A drive the payload can't identify by its disk serial or file system serial (`drive_id`
//! empty) can still be named: the engine then writes a marker file, [`MARKER_NAME`], at the
//! drive's root holding a new random id, and files the name under that. That is the only write,
//! and only when the user names the drive; the payload just reads the file back.
//!
//! Stored in `drive-names.json` next to the engine's other state.

use std::collections::{BTreeMap, HashMap};
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};

use axum::{http::StatusCode, response::IntoResponse, Json};
use ps5upload_core::volumes::Volume;
use serde::{Deserialize, Serialize};

/// Longest name kept (characters).
pub(crate) const NAME_MAX: usize = 40;
/// Most names kept: past it, a new name is refused (a drive's id can't be reused by mistake).
const NAMES_MAX: usize = 500;
const FILE: &str = "drive-names.json";
/// The marker file at a drive's root (the payload's `DRIVE_ID_MARKER_NAME`).
pub(crate) const MARKER_NAME: &str = ".ps5upload-drive-id";

#[derive(Serialize, Deserialize, Default)]
struct DriveNamesFile {
    version: u32,
    /// Key ([`key_of`]) → name.
    names: BTreeMap<String, String>,
}

pub(crate) struct DriveNameStore {
    /// None: kept in memory only (tests, or no state folder).
    path: Option<PathBuf>,
    names: BTreeMap<String, String>,
}

/// Where a drive's name is filed: its id, or for internal storage the id with the console.
pub(crate) fn key_of(console: &str, drive_id: &str) -> Option<String> {
    let id = drive_id.trim();
    if id.is_empty() || id.len() > 64 || !id.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-')
    {
        return None;
    }
    if id == "internal" {
        let host = crate::helper_stop::console_key(console);
        if host.is_empty() {
            return None;
        }
        return Some(format!("internal@{host}"));
    }
    Some(id.to_ascii_lowercase())
}

/// The name as kept: trimmed, control characters dropped, spaces collapsed, at most
/// [`NAME_MAX`] characters. Empty = no name.
pub(crate) fn clean_name(raw: &str) -> String {
    let mut out = String::new();
    for word in raw
        .chars()
        .map(|c| if c.is_control() { ' ' } else { c })
        .collect::<String>()
        .split_whitespace()
    {
        if !out.is_empty() {
            out.push(' ');
        }
        out.push_str(word);
    }
    out.chars()
        .take(NAME_MAX)
        .collect::<String>()
        .trim_end()
        .to_string()
}

impl DriveNameStore {
    pub(crate) fn in_memory() -> Self {
        DriveNameStore {
            path: None,
            names: BTreeMap::new(),
        }
    }

    pub(crate) fn open(dir: Option<&Path>) -> Self {
        let Some(dir) = dir else {
            return Self::in_memory();
        };
        let path = dir.join(FILE);
        let names = std::fs::read(&path)
            .ok()
            .and_then(|b| serde_json::from_slice::<DriveNamesFile>(&b).ok())
            .map(|f| f.names)
            .unwrap_or_default();
        DriveNameStore {
            path: Some(path),
            names,
        }
    }

    fn save(&self) -> Result<(), String> {
        let Some(path) = &self.path else {
            return Ok(());
        };
        let file = DriveNamesFile {
            version: 1,
            names: self.names.clone(),
        };
        let bytes = serde_json::to_vec_pretty(&file).map_err(|e| e.to_string())?;
        let tmp = path.with_extension("json.tmp");
        std::fs::write(&tmp, bytes)
            .and_then(|_| std::fs::rename(&tmp, path))
            .map_err(|e| crate::state_io::describe("drive names", path, &e))
    }

    /// DriveNameStore a drive (`name` empty: forgets its name). Returns the name as kept.
    pub(crate) fn set(
        &mut self,
        console: &str,
        drive_id: &str,
        name: &str,
    ) -> Result<String, String> {
        let key = key_of(console, drive_id)
            .ok_or("this drive can't be told apart from others, so it can't be named")?;
        let name = clean_name(name);
        let before = self.names.clone();
        if name.is_empty() {
            self.names.remove(&key);
        } else {
            if !self.names.contains_key(&key) && self.names.len() >= NAMES_MAX {
                return Err(format!("at most {NAMES_MAX} drive names are kept"));
            }
            self.names.insert(key, name.clone());
        }
        if let Err(e) = self.save() {
            self.names = before;
            return Err(e);
        }
        Ok(name)
    }

    /// Puts each volume's name on it, for a drive the list identifies on its own.
    pub(crate) fn apply(&self, console: &str, volumes: &mut [Volume]) {
        let mut seen: HashMap<String, usize> = HashMap::new();
        for v in volumes.iter() {
            if let Some(k) = key_of(console, &v.drive_id) {
                *seen.entry(k).or_default() += 1;
            }
        }
        for v in volumes.iter_mut() {
            v.drive_name = key_of(console, &v.drive_id)
                .filter(|k| seen.get(k) == Some(&1))
                .and_then(|k| self.names.get(&k).cloned());
        }
    }
}

fn drive_name_store() -> &'static Mutex<DriveNameStore> {
    static NAMES: OnceLock<Mutex<DriveNameStore>> = OnceLock::new();
    NAMES.get_or_init(|| {
        Mutex::new(DriveNameStore::open(
            crate::shared_state::state_dir().as_deref(),
        ))
    })
}

/// Puts the user's drive names on a console's volume list.
pub(crate) fn apply(console: &str, volumes: &mut [Volume]) {
    drive_name_store()
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .apply(console, volumes);
}

/// Names a drive of `console` (empty `name`: forgets it): the name as kept, or why not.
fn set_name(console: &str, drive_id: &str, name: &str) -> Result<String, String> {
    let mut store = drive_name_store().lock().unwrap_or_else(|e| e.into_inner());
    store.set(console, drive_id, name)
}

/// `/mnt/usbN` or `/mnt/extN`: a drive slot, the only places a marker file is written.
pub(crate) fn is_drive_slot(path: &str) -> bool {
    ["/mnt/usb", "/mnt/ext"].iter().any(|p| {
        path.strip_prefix(p)
            .is_some_and(|n| !n.is_empty() && n.bytes().all(|b| b.is_ascii_digit()))
    })
}

/// The id in a marker file: its first line, "mark-" and 16 to 32 lowercase hex digits (the
/// payload's `drive_id_from_marker`).
pub(crate) fn parse_marker(bytes: &[u8]) -> Option<String> {
    let text = std::str::from_utf8(bytes).ok()?;
    let line = text.lines().next()?.trim();
    let hex = line.strip_prefix("mark-")?;
    ((16..=32).contains(&hex.len())
        && hex
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b)))
    .then(|| line.to_string())
}

/// A new marker id: "mark-" and 32 hex digits from the OS's randomness.
fn new_marker_id() -> Result<String, String> {
    let mut b = [0u8; 16];
    getrandom::fill(&mut b).map_err(|e| format!("reading OS randomness: {e}"))?;
    Ok(format!(
        "mark-{}",
        b.iter().map(|x| format!("{x:02x}")).collect::<String>()
    ))
}

/// What [`mark_drive`] does on the console (a trait so the tests run it without one).
pub(crate) trait MarkerIo {
    fn volumes(&self) -> Result<Vec<Volume>, String>;
    /// Creates `path` with `bytes`; fails when it is already there.
    fn create(&self, path: &str, bytes: &[u8]) -> Result<(), String>;
    fn read(&self, path: &str) -> Result<Vec<u8>, String>;
}

/// The id to file a name under for the drive mounted at `path` that the user is naming: its own
/// id when the payload has one now, else a marker file's — the one already on the drive, or a new
/// one written there. Refused for anything but a mounted, writable drive slot, and with a payload
/// that does not read marker files (no `drive_id_why` on its list).
pub(crate) fn mark_drive(io: &dyn MarkerIo, path: &str) -> Result<String, String> {
    let path = path.trim_end_matches('/');
    if !is_drive_slot(path) {
        return Err("only a USB or M.2 drive can be named this way".into());
    }
    let volumes = io.volumes()?;
    let v = volumes
        .iter()
        .find(|v| v.path == path)
        .ok_or_else(|| format!("{path} is not mounted"))?;
    if !v.drive_id.trim().is_empty() {
        return Ok(v.drive_id.trim().to_string());
    }
    if v.drive_id_why.is_empty() {
        return Err("update the PS5Upload helper on the PS5 to name this drive".into());
    }
    // Only once the helper has finished looking and found no id: a lookup still running (or
    // hung), no room to look, or a mount that is no drive (an image, a view) gets no marker.
    let why = v.drive_id_why.trim();
    if [
        "still looking",
        "no room",
        "not a drive",
        "the drive did not answer",
    ]
    .iter()
    .any(|p| why.starts_with(p))
    {
        return Err(format!(
            "the PS5 hasn't finished identifying {path} ({why}); try again in a moment"
        ));
    }
    if !v.writable {
        return Err(format!("{path} is read-only, so it can't be named"));
    }
    let marker = format!("{path}/{MARKER_NAME}");
    let id = new_marker_id()?;
    match io.create(&marker, format!("{id}\n").as_bytes()) {
        Ok(()) => Ok(id),
        // Already there (named from another computer, or a list read before it was written):
        // use the one on the drive.
        Err(e) => io
            .read(&marker)
            .ok()
            .and_then(|b| parse_marker(&b))
            .ok_or(e),
    }
}

struct ConsoleMarkerIo<'a>(&'a str);

impl MarkerIo for ConsoleMarkerIo<'_> {
    fn volumes(&self) -> Result<Vec<Volume>, String> {
        ps5upload_core::volumes::list_volumes(self.0)
            .map(|l| l.volumes)
            .map_err(|e| format!("{e:#}"))
    }
    fn create(&self, path: &str, bytes: &[u8]) -> Result<(), String> {
        ps5upload_core::diagnostics::fs_write_bytes(self.0, path, bytes, true)
            .map(|_| ())
            .map_err(|e| format!("{e:#}"))
    }
    fn read(&self, path: &str) -> Result<Vec<u8>, String> {
        ps5upload_core::fs_ops::fs_read(self.0, path, 0, 256).map_err(|e| format!("{e:#}"))
    }
}

#[derive(Deserialize)]
pub(crate) struct DriveNameBody {
    pub addr: Option<String>,
    #[serde(default)]
    pub drive_id: String,
    #[serde(default)]
    pub name: String,
    /// The drive's mount path, for a drive without an id (`drive_id` empty): naming it writes a
    /// marker file there ([`mark_drive`]).
    #[serde(default)]
    pub path: Option<String>,
}

/// PUT /api/ps5/drive-name — `{addr, drive_id, name, path}`: names the drive with that id
/// (`drive_id` from `/api/ps5/volumes`); an empty name forgets it. For a drive without an id,
/// send `drive_id` empty and its `path`: a marker file is written at its root and the name is
/// filed under it. Answers `{drive_id, name}`.
pub(crate) async fn put(
    axum::extract::State(state): axum::extract::State<crate::AppState>,
    Json(body): Json<DriveNameBody>,
) -> impl IntoResponse {
    let console = crate::console_addr_or_default(body.addr, &state.default_ps5_addr);
    let mut drive_id = body.drive_id.trim().to_string();
    if drive_id.is_empty() && !clean_name(&body.name).is_empty() {
        if let Some(path) = body.path.filter(|p| !p.trim().is_empty()) {
            let addr = console.clone();
            let marked = tokio::task::spawn_blocking(move || {
                mark_drive(&ConsoleMarkerIo(&addr), path.trim())
            })
            .await
            .map_err(|e| e.to_string())
            .and_then(|r| r);
            match marked {
                Ok(id) => drive_id = id,
                Err(e) => {
                    return (
                        StatusCode::BAD_REQUEST,
                        Json(serde_json::json!({ "error": e })),
                    )
                        .into_response()
                }
            }
        }
    }
    let result = set_name(&console, &drive_id, &body.name);
    match result {
        Ok(name) => (
            StatusCode::OK,
            Json(serde_json::json!({ "drive_id": drive_id, "name": name })),
        )
            .into_response(),
        Err(e) => (
            StatusCode::BAD_REQUEST,
            Json(serde_json::json!({ "error": e })),
        )
            .into_response(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn vol(path: &str, id: &str) -> Volume {
        serde_json::from_value(serde_json::json!({
            "path": path, "fs_type": "exfatfs", "total_bytes": 1, "free_bytes": 1,
            "writable": true, "drive_id": id,
        }))
        .unwrap()
    }

    #[test]
    fn the_name_follows_the_drive_when_mount_paths_swap() {
        let mut n = DriveNameStore::in_memory();
        n.set("192.168.1.5", "exfat-1111aaaa-100", "Games SSD")
            .unwrap();
        n.set("192.168.1.5", "exfat-2222bbbb-100", "Backup HDD")
            .unwrap();
        let mut first = vec![
            vol("/mnt/usb0", "exfat-1111aaaa-100"),
            vol("/mnt/usb1", "exfat-2222bbbb-100"),
        ];
        n.apply("192.168.1.5", &mut first);
        assert_eq!(first[0].drive_name.as_deref(), Some("Games SSD"));
        assert_eq!(first[1].drive_name.as_deref(), Some("Backup HDD"));
        // Plugged in the other way round.
        let mut swapped = vec![
            vol("/mnt/usb0", "exfat-2222bbbb-100"),
            vol("/mnt/usb1", "exfat-1111aaaa-100"),
        ];
        n.apply("192.168.1.5", &mut swapped);
        assert_eq!(swapped[0].drive_name.as_deref(), Some("Backup HDD"));
        assert_eq!(swapped[1].drive_name.as_deref(), Some("Games SSD"));
    }

    #[test]
    fn a_drive_that_cannot_be_told_apart_gets_no_name() {
        let mut n = DriveNameStore::in_memory();
        n.set("ps5", "exfat-1111aaaa-100", "Games SSD").unwrap();
        // No id (older payload, unreadable drive): path only.
        let mut v = vec![vol("/mnt/usb0", "")];
        n.apply("ps5", &mut v);
        assert_eq!(v[0].drive_name, None);
        // Two drives with one id (a cloned drive): neither gets the name.
        let mut v = vec![
            vol("/mnt/usb0", "exfat-1111aaaa-100"),
            vol("/mnt/usb1", "exfat-1111aaaa-100"),
        ];
        n.apply("ps5", &mut v);
        assert!(v.iter().all(|v| v.drive_name.is_none()));
        // And naming one without an id is refused.
        assert!(n.set("ps5", "", "x").is_err());
        assert!(n.set("ps5", "bad id!", "x").is_err());
    }

    #[test]
    fn internal_storage_is_named_per_console() {
        let mut n = DriveNameStore::in_memory();
        n.set("10.0.0.2:9200", "internal", "Pro internal").unwrap();
        let mut a = vec![vol("/data", "internal")];
        n.apply("10.0.0.2", &mut a);
        assert_eq!(a[0].drive_name.as_deref(), Some("Pro internal"));
        let mut b = vec![vol("/data", "internal")];
        n.apply("10.0.0.3", &mut b);
        assert_eq!(b[0].drive_name, None);
    }

    #[test]
    fn names_are_cleaned_and_an_empty_one_forgets() {
        let mut n = DriveNameStore::in_memory();
        assert_eq!(
            n.set("ps5", "ufs-1-2", "  M.2 \n SSD\t ").unwrap(),
            "M.2 SSD"
        );
        let long = "x".repeat(100);
        assert_eq!(
            n.set("ps5", "ufs-1-2", &long).unwrap().chars().count(),
            NAME_MAX
        );
        assert_eq!(n.set("ps5", "UFS-1-2", "   ").unwrap(), "");
        let mut v = vec![vol("/mnt/ext1", "ufs-1-2")];
        n.apply("ps5", &mut v);
        assert_eq!(v[0].drive_name, None);
    }

    #[test]
    fn names_are_kept_in_the_state_folder() {
        let dir = std::env::temp_dir().join(format!(
            "ps5upload-drive-names-{}-{:?}",
            std::process::id(),
            std::thread::current().id()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        let mut n = DriveNameStore::open(Some(&dir));
        n.set("ps5", "exfat-1111aaaa-100", "Backup HDD").unwrap();
        let again = DriveNameStore::open(Some(&dir));
        let mut v = vec![vol("/mnt/usb1", "exfat-1111aaaa-100")];
        again.apply("ps5", &mut v);
        let _ = std::fs::remove_dir_all(&dir);
        assert_eq!(v[0].drive_name.as_deref(), Some("Backup HDD"));
    }

    struct FakeIo {
        volumes: Vec<Volume>,
        existing: Option<Vec<u8>>,
        created: std::cell::RefCell<Vec<(String, Vec<u8>)>>,
    }

    impl MarkerIo for FakeIo {
        fn volumes(&self) -> Result<Vec<Volume>, String> {
            Ok(self.volumes.clone())
        }
        fn create(&self, path: &str, bytes: &[u8]) -> Result<(), String> {
            if self.existing.is_some() {
                return Err("FS_WRITE_BYTES failed: exists".into());
            }
            self.created
                .borrow_mut()
                .push((path.to_string(), bytes.to_vec()));
            Ok(())
        }
        fn read(&self, _path: &str) -> Result<Vec<u8>, String> {
            self.existing.clone().ok_or_else(|| "missing".into())
        }
    }

    fn fake(volumes: Vec<Volume>, existing: Option<&str>) -> FakeIo {
        FakeIo {
            volumes,
            existing: existing.map(|s| s.as_bytes().to_vec()),
            created: Default::default(),
        }
    }

    fn new_payload_vol(path: &str, id: &str) -> Volume {
        let mut v = vol(path, id);
        v.drive_id_why = "ident /dev/da1p1: open errno 1; mark: none".into();
        v
    }

    #[test]
    fn naming_a_drive_without_an_id_writes_a_marker_once() {
        let io = fake(vec![new_payload_vol("/mnt/usb0", "")], None);
        let id = mark_drive(&io, "/mnt/usb0/").unwrap();
        assert!(parse_marker(id.as_bytes()).as_deref() == Some(id.as_str()));
        let created = io.created.borrow();
        assert_eq!(created.len(), 1);
        assert_eq!(created[0].0, "/mnt/usb0/.ps5upload-drive-id");
        assert_eq!(parse_marker(&created[0].1).as_deref(), Some(id.as_str()));
        // The name is filed under it and shows once the payload reads the marker back.
        let mut n = DriveNameStore::in_memory();
        n.set("ps5", &id, "Backup HDD").unwrap();
        let mut v = vec![vol("/mnt/usb1", &id)];
        n.apply("ps5", &mut v);
        assert_eq!(v[0].drive_name.as_deref(), Some("Backup HDD"));
    }

    #[test]
    fn a_marker_already_on_the_drive_is_used_and_nothing_is_written_needlessly() {
        let io = fake(
            vec![new_payload_vol("/mnt/usb0", "")],
            Some("mark-00112233445566778899aabbccddeeff\n"),
        );
        assert_eq!(
            mark_drive(&io, "/mnt/usb0").unwrap(),
            "mark-00112233445566778899aabbccddeeff"
        );
        // A drive the payload identifies now: its own id, no write.
        let io = fake(
            vec![new_payload_vol("/mnt/usb0", "disk-575834314134-p1")],
            None,
        );
        assert_eq!(
            mark_drive(&io, "/mnt/usb0").unwrap(),
            "disk-575834314134-p1"
        );
        assert!(io.created.borrow().is_empty());
        // A file there that isn't a marker: the write's error, nothing overwritten.
        let io = fake(vec![new_payload_vol("/mnt/usb0", "")], Some("hello"));
        assert!(mark_drive(&io, "/mnt/usb0").unwrap_err().contains("exists"));
    }

    #[test]
    fn a_marker_is_never_written_outside_a_mounted_writable_drive_or_for_an_old_payload() {
        let io = fake(vec![new_payload_vol("/mnt/usb0", "")], None);
        for p in [
            "/data",
            "/mnt/usb",
            "/mnt/usb0/games",
            "/mnt/ps5upload/x",
            "/mnt/usb1",
        ] {
            assert!(mark_drive(&io, p).is_err(), "{p}");
        }
        // An older payload doesn't read markers (no drive_id_why): refused.
        let io = fake(vec![vol("/mnt/usb0", "")], None);
        assert!(mark_drive(&io, "/mnt/usb0").unwrap_err().contains("helper"));
        let mut ro = new_payload_vol("/mnt/ext1", "");
        ro.writable = false;
        let io = fake(vec![ro], None);
        assert!(mark_drive(&io, "/mnt/ext1")
            .unwrap_err()
            .contains("read-only"));
        assert!(io.created.borrow().is_empty());
    }

    #[test]
    fn no_marker_while_the_helper_is_still_looking_or_for_a_mount_that_is_no_drive() {
        for why in [
            "still looking (over 300 ms)",
            "no room to look it up",
            "not a drive: nullfs from /data/x.img",
            "the drive did not answer the lookup (over 5 s)",
        ] {
            let mut v = vol("/mnt/usb0", "");
            v.drive_id_why = why.into();
            let io = fake(vec![v], None);
            assert!(mark_drive(&io, "/mnt/usb0").is_err(), "{why}");
            assert!(io.created.borrow().is_empty(), "{why}");
        }
    }

    #[test]
    fn marker_contents_are_checked() {
        assert_eq!(
            parse_marker(b"mark-0123456789abcdef\r\n").as_deref(),
            Some("mark-0123456789abcdef")
        );
        assert_eq!(parse_marker(b"mark-0123"), None);
        assert_eq!(parse_marker(b"mark-0123456789ABCDEF"), None);
        assert_eq!(parse_marker(b"disk-0123456789abcdef"), None);
        assert_eq!(parse_marker(&[0xff, 0xfe]), None);
        assert!(is_drive_slot("/mnt/usb0") && is_drive_slot("/mnt/ext12"));
        assert!(
            !is_drive_slot("/mnt/usb") && !is_drive_slot("/mnt/usb0/x") && !is_drive_slot("/data")
        );
        // A new id is one the payload accepts, and the engine can file a name under.
        let id = new_marker_id().unwrap();
        assert_eq!(parse_marker(id.as_bytes()).as_deref(), Some(id.as_str()));
        assert!(key_of("ps5", &id).is_some());
    }

    #[test]
    fn the_wire_keeps_old_lists_working() {
        // An older payload sends no drive_id; the app gets no drive_name field either.
        let v: Volume = serde_json::from_str(
            r#"{"path":"/mnt/usb0","fs_type":"exfatfs","total_bytes":1,"free_bytes":1,"writable":true}"#,
        )
        .unwrap();
        assert_eq!(v.drive_id, "");
        let out = serde_json::to_value(&v).unwrap();
        assert!(out.get("drive_id").is_none() && out.get("drive_name").is_none());
    }
}
