//! Engine-owned settings files with a schema version and an ordered list of migrations.
//!
//! A file is one JSON object. Its version sits under [`VERSION_KEY`]; a file without one is
//! version 0. Reading a file older than the code runs the missing migrations in order (each a pure
//! function on the object, with its own test), keeps a copy of the file as it was
//! (`<file>.v<N>.bak`, made once and never overwritten), and writes the result back. Every write
//! goes to a temporary file in the same folder and is renamed over the old one, so a crash or a
//! full disk leaves the old file whole, and the rename never crosses a device.
//!
//! The version is written as `{"rev": N}`: engines before the store read `web-shared.json` as a map
//! of documents (`{rev, value}`), so they see it as one more document they do not serve and keep
//! it as it is, instead of calling the whole file damaged.
//!
//! First user: the shared settings (shared_state.rs, `state/web-shared.json`). Later phases move
//! the engine's other JSON files, the desktop app's settings.json mirror and the settings kept in
//! localStorage here, one at a time.

use std::io::{self, Write};
use std::path::{Path, PathBuf};

use serde_json::{Map, Value};

/// The top-level key that holds a file's schema version.
pub(crate) const VERSION_KEY: &str = "schema_version";

/// One step: turns a file of version `index` (its place in [`Spec::migrations`]) into `index + 1`.
pub(crate) struct Migration {
    /// What it changes, for the log.
    pub what: &'static str,
    pub run: fn(&mut Map<String, Value>),
}

/// A settings file's history.
pub(crate) struct Spec {
    /// What the file holds, for messages ("shared settings").
    pub what: &'static str,
    pub migrations: &'static [Migration],
}

impl Spec {
    /// The version this build writes.
    pub(crate) fn current(&self) -> u32 {
        self.migrations.len() as u32
    }
}

/// A file as read: its object without the version key, and the version it is at now.
#[derive(Debug, PartialEq)]
pub(crate) struct Loaded {
    pub map: Map<String, Value>,
    /// [`Spec::current`] after a migration; higher when a newer build wrote the file.
    pub version: u32,
}

#[derive(Debug)]
pub(crate) enum LoadError {
    Unreadable(io::Error),
    /// Not JSON, not an object, or a version that is not a number.
    Damaged(String),
}

/// The version stored in `v`: `{"rev": N}` (what this module writes) or a bare number.
fn version_of(v: &Value) -> Option<u32> {
    let n = match v {
        Value::Object(o) => o.get("rev")?.as_u64()?,
        other => other.as_u64()?,
    };
    u32::try_from(n).ok()
}

fn stamp(version: u32) -> Value {
    serde_json::json!({ "rev": version })
}

/// Runs the migrations from `from` up to the spec's current version, in order. Pure: no files.
pub(crate) fn upgrade(spec: &Spec, map: &mut Map<String, Value>, from: u32) {
    for m in spec.migrations.iter().skip(from as usize) {
        (m.run)(map);
    }
}

/// Parses a file's bytes: the object without its version key, and that version.
pub(crate) fn parse(bytes: &[u8]) -> Result<(Map<String, Value>, u32), String> {
    let mut map = match serde_json::from_slice::<Value>(bytes) {
        Ok(Value::Object(m)) => m,
        Ok(_) => return Err("not a JSON object".into()),
        Err(e) => return Err(e.to_string()),
    };
    let version = match map.remove(VERSION_KEY) {
        None => 0,
        Some(v) => version_of(&v).ok_or_else(|| format!("{VERSION_KEY} {v} is not a version"))?,
    };
    Ok((map, version))
}

/// The bytes written for `map` at `version`.
pub(crate) fn render(map: &Map<String, Value>, version: u32) -> io::Result<Vec<u8>> {
    let mut out = map.clone();
    out.insert(VERSION_KEY.into(), stamp(version));
    serde_json::to_vec_pretty(&Value::Object(out)).map_err(io::Error::other)
}

/// The copy kept of a file before it is migrated from `version`.
pub(crate) fn backup_path(path: &Path, version: u32) -> PathBuf {
    let mut name = path.file_name().unwrap_or_default().to_os_string();
    name.push(format!(".v{version}.bak"));
    path.with_file_name(name)
}

/// Reads `path`; `Ok(None)` when there is no file. An older file is migrated and written back
/// (after its `.bak` copy); when either write fails the migrated content is still returned, and
/// the next save writes it.
pub(crate) fn load(spec: &Spec, path: &Path) -> Result<Option<Loaded>, LoadError> {
    let bytes = match std::fs::read(path) {
        Ok(b) => b,
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(LoadError::Unreadable(e)),
    };
    let (mut map, version) = parse(&bytes).map_err(LoadError::Damaged)?;
    let current = spec.current();
    if version > current {
        crate::log_warn!(
            "{}: {} is at version {version}, newer than this build ({current}); read as it is",
            spec.what,
            path.display()
        );
        return Ok(Some(Loaded { map, version }));
    }
    if version == current {
        return Ok(Some(Loaded { map, version }));
    }
    upgrade(spec, &mut map, version);
    let steps: Vec<&str> = spec.migrations[version as usize..]
        .iter()
        .map(|m| m.what)
        .collect();
    match keep_backup(path, version, &bytes)
        .and_then(|_| render(&map, current).and_then(|b| write_atomic(path, &b)))
    {
        Ok(()) => crate::log_info!(
            "{}: {} moved from version {version} to {current} ({}); the old file is kept as {}",
            spec.what,
            path.display(),
            steps.join("; "),
            backup_path(path, version).display()
        ),
        Err(e) => crate::log_warn!(
            "{}: {} read as version {current} but not rewritten yet: {e}",
            spec.what,
            path.display()
        ),
    }
    Ok(Some(Loaded {
        map,
        version: current,
    }))
}

/// Writes `map` at `version` (never lower than the spec's current version).
pub(crate) fn save(
    spec: &Spec,
    path: &Path,
    map: &Map<String, Value>,
    version: u32,
) -> io::Result<()> {
    write_atomic(path, &render(map, version.max(spec.current()))?)
}

/// The `.bak` copy of `bytes` (the file as read), unless one for this version exists already.
fn keep_backup(path: &Path, version: u32, bytes: &[u8]) -> io::Result<()> {
    let bak = backup_path(path, version);
    if bak.exists() {
        return Ok(());
    }
    write_atomic(&bak, bytes)
}

/// Writes `bytes` to a temporary file beside `path`, flushes it to disk, then renames it over
/// `path`. Same folder, so the rename is atomic and never crosses a device.
pub(crate) fn write_atomic(path: &Path, bytes: &[u8]) -> io::Result<()> {
    use std::sync::atomic::{AtomicU64, Ordering};
    static N: AtomicU64 = AtomicU64::new(0);
    let mut name = path.file_name().unwrap_or_default().to_os_string();
    name.push(format!(
        ".tmp-{}-{}",
        std::process::id(),
        N.fetch_add(1, Ordering::Relaxed)
    ));
    let tmp = path.with_file_name(name);
    let written = (|| {
        let mut f = std::fs::File::create(&tmp)?;
        f.write_all(bytes)?;
        f.sync_all()?;
        drop(f);
        std::fs::rename(&tmp, path)
    })();
    if written.is_err() {
        let _ = std::fs::remove_file(&tmp);
    }
    written
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn add_b(m: &mut Map<String, Value>) {
        m.insert("b".into(), json!(2));
    }
    fn rename_a(m: &mut Map<String, Value>) {
        if let Some(v) = m.remove("a") {
            m.insert("a2".into(), v);
        }
    }
    static TWO: Spec = Spec {
        what: "test settings",
        migrations: &[
            Migration {
                what: "add b",
                run: add_b,
            },
            Migration {
                what: "rename a",
                run: rename_a,
            },
        ],
    };

    fn dir(tag: &str) -> PathBuf {
        let d = crate::test_tmp::temp_path(format!("settings-store-{tag}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(&d).unwrap();
        d
    }

    fn obj(v: Value) -> Map<String, Value> {
        v.as_object().unwrap().clone()
    }

    #[test]
    fn migrations_run_in_order_from_the_files_version() {
        let mut m = obj(json!({"a": 1}));
        upgrade(&TWO, &mut m, 0);
        assert_eq!(Value::Object(m), json!({"a2": 1, "b": 2}));
        // Already at 1: only the second step.
        let mut m = obj(json!({"a": 1}));
        upgrade(&TWO, &mut m, 1);
        assert_eq!(Value::Object(m), json!({"a2": 1}));
        let mut m = obj(json!({"a": 1}));
        upgrade(&TWO, &mut m, 2);
        assert_eq!(Value::Object(m), json!({"a": 1}));
    }

    #[test]
    fn the_version_is_read_in_both_forms_and_missing_is_zero() {
        assert_eq!(parse(br#"{"x":1}"#).unwrap(), (obj(json!({"x": 1})), 0));
        assert_eq!(
            parse(br#"{"x":1,"schema_version":{"rev":3,"value":null}}"#).unwrap(),
            (obj(json!({"x": 1})), 3)
        );
        assert_eq!(parse(br#"{"schema_version":2}"#).unwrap().1, 2);
        assert!(parse(br#"{"schema_version":"two"}"#).is_err());
        assert!(parse(b"[1]").is_err());
        assert!(parse(b"{ not json").is_err());
    }

    #[test]
    fn a_file_without_a_version_is_migrated_in_place_with_one_backup() {
        let d = dir("migrate");
        let file = d.join("s.json");
        let original = br#"{"a": 1}"#.to_vec();
        std::fs::write(&file, &original).unwrap();

        let got = load(&TWO, &file).unwrap().unwrap();
        assert_eq!(got.version, 2);
        assert_eq!(Value::Object(got.map.clone()), json!({"a2": 1, "b": 2}));
        // The backup is the file byte for byte as it was.
        assert_eq!(std::fs::read(backup_path(&file, 0)).unwrap(), original);
        // The file on disk is the migrated one, stamped, and reads back the same with no work.
        let (on_disk, v) = parse(&std::fs::read(&file).unwrap()).unwrap();
        assert_eq!((on_disk, v), (got.map.clone(), 2));
        assert_eq!(load(&TWO, &file).unwrap().unwrap(), got);

        // A later version-0 file never overwrites the first backup.
        std::fs::write(&file, br#"{"a": 9}"#).unwrap();
        load(&TWO, &file).unwrap();
        assert_eq!(std::fs::read(backup_path(&file, 0)).unwrap(), original);
        // No temporary files left behind.
        let names: Vec<String> = std::fs::read_dir(&d)
            .unwrap()
            .map(|e| e.unwrap().file_name().to_string_lossy().into_owned())
            .collect();
        assert!(names.iter().all(|n| !n.contains(".tmp-")), "{names:?}");
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn a_newer_file_is_read_as_it_is_and_keeps_its_version_when_saved() {
        let d = dir("newer");
        let file = d.join("s.json");
        let bytes = br#"{"z": 1, "schema_version": {"rev": 7}}"#;
        std::fs::write(&file, bytes).unwrap();
        let got = load(&TWO, &file).unwrap().unwrap();
        assert_eq!(
            (Value::Object(got.map.clone()), got.version),
            (json!({"z": 1}), 7)
        );
        assert!(!backup_path(&file, 7).exists());
        save(&TWO, &file, &got.map, got.version).unwrap();
        assert_eq!(parse(&std::fs::read(&file).unwrap()).unwrap().1, 7);
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn missing_damaged_and_saved() {
        let d = dir("misc");
        let file = d.join("s.json");
        assert!(load(&TWO, &file).unwrap().is_none());
        std::fs::write(&file, b"{ not json").unwrap();
        assert!(matches!(load(&TWO, &file), Err(LoadError::Damaged(_))));
        // A damaged file is not migrated or backed up.
        assert!(!backup_path(&file, 0).exists());
        save(&TWO, &file, &obj(json!({"k": "v"})), 0).unwrap();
        assert_eq!(
            serde_json::from_slice::<Value>(&std::fs::read(&file).unwrap()).unwrap(),
            json!({"k": "v", "schema_version": {"rev": 2}})
        );
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn a_failed_write_leaves_the_old_file_and_no_temporary() {
        let d = dir("fail");
        let file = d.join("s.json");
        std::fs::write(&file, b"old").unwrap();
        // The rename target is a non-empty folder: the rename fails after the temp is written.
        let blocked = d.join("blocked");
        std::fs::create_dir_all(blocked.join("x")).unwrap();
        assert!(write_atomic(&blocked, b"new").is_err());
        assert_eq!(std::fs::read(&file).unwrap(), b"old");
        let names: Vec<String> = std::fs::read_dir(&d)
            .unwrap()
            .map(|e| e.unwrap().file_name().to_string_lossy().into_owned())
            .collect();
        assert!(names.iter().all(|n| !n.contains(".tmp-")), "{names:?}");
        let _ = std::fs::remove_dir_all(&d);
    }
}
