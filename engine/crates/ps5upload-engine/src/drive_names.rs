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

#[derive(Deserialize)]
pub(crate) struct DriveNameBody {
    pub addr: Option<String>,
    pub drive_id: String,
    #[serde(default)]
    pub name: String,
}

/// PUT /api/ps5/drive-name — `{addr, drive_id, name}`: names the drive with that id (`drive_id`
/// from `/api/ps5/volumes`); an empty name forgets it. Answers `{drive_id, name}`.
pub(crate) async fn put(
    axum::extract::State(state): axum::extract::State<crate::AppState>,
    Json(body): Json<DriveNameBody>,
) -> impl IntoResponse {
    let console = crate::console_addr_or_default(body.addr, &state.default_ps5_addr);
    let result = set_name(&console, &body.drive_id, &body.name);
    match result {
        Ok(name) => (
            StatusCode::OK,
            Json(serde_json::json!({ "drive_id": body.drive_id, "name": name })),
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
