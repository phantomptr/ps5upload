//! The shared library corpus (`tests/library-cases/*.json`, rules in `docs/library-rules.md`):
//! every case's folder layout is built on disk with minimal packages and param files, scanned
//! as the Collection scans a root, and its games (parts, copies, duplicate) and items (kind,
//! type, title id, version) checked. The PS5 page's reader and grouping run the same cases
//! (`payload/tests/library_cases_selftest.c`, `client/src/console/library/cases.test.ts`).

use std::collections::{BTreeMap, BTreeSet};
use std::path::{Path, PathBuf};
use std::sync::atomic::AtomicBool;

use serde_json::Value;

use super::scan::{scan, Progress};
use super::Library;
use crate::inspect::test_fixtures::{scratch, sfo, write_lih_patch};

const RUNNER: &str = "engine";

fn corpus() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("../../../tests/library-cases")
}

fn s<'a>(v: &'a Value, k: &str) -> &'a str {
    v.get(k).and_then(Value::as_str).unwrap_or("")
}

/// The reason this runner does not check `v`, when the case says so.
fn skipped(v: &Value) -> Option<&str> {
    v.get("skip")?.get(RUNNER)?.as_str()
}

/// A PARAM.SFO's string keys from a case's description.
fn sfo_of(d: &Value) -> Vec<u8> {
    let mut pairs = Vec::new();
    for (key, k) in [
        ("category", "CATEGORY"),
        ("title", "TITLE"),
        ("title_id", "TITLE_ID"),
        ("content_id", "CONTENT_ID"),
        ("version", "APP_VER"),
    ] {
        if !s(d, key).is_empty() {
            pairs.push((k, s(d, key)));
        }
    }
    sfo(&pairs)
}

/// A PS5 param.json from a case's description.
fn param_json_of(d: &Value) -> Vec<u8> {
    let mut o = serde_json::Map::new();
    let cat = match s(d, "category") {
        "gp" => 1,
        "ac" => 2,
        _ => 0,
    };
    o.insert("applicationCategoryType".into(), cat.into());
    for (key, k) in [
        ("content_id", "contentId"),
        ("title_id", "titleId"),
        ("version", "contentVersion"),
    ] {
        if !s(d, key).is_empty() {
            o.insert(k.into(), s(d, key).into());
        }
    }
    if !s(d, "title").is_empty() {
        o.insert(
            "localizedParameters".into(),
            serde_json::json!({"defaultLanguage": "en-US", "en-US": {"titleName": s(d, "title")}}),
        );
    }
    serde_json::to_vec(&Value::Object(o)).unwrap()
}

/// A PS4 `\x7FCNT` package: its header's content id, type and flags, and a PARAM.SFO.
fn ps4_pkg(d: &Value) -> Vec<u8> {
    let (content_type, flags, category) = match s(d, "type") {
        "update" => (0x1Au32, 0x6210_0000u32, "gp"),
        "dlc" => (0x1B, 0, "ac"),
        _ => (0x1A, 0x0A00_0000, "gd"),
    };
    let mut desc = d.clone();
    desc["category"] = category.into();
    let body = sfo_of(&desc);
    let cid = s(d, "content_id");
    let table = 0x100u32;
    let data_off = table + 0x20;
    let mut pkg = vec![0u8; data_off as usize];
    pkg[0..4].copy_from_slice(&ps5upload_pkg::PKG_MAGIC.to_be_bytes());
    pkg[0x10..0x14].copy_from_slice(&1u32.to_be_bytes());
    pkg[0x18..0x1C].copy_from_slice(&table.to_be_bytes());
    pkg[0x40..0x40 + cid.len()].copy_from_slice(cid.as_bytes());
    pkg[0x74..0x78].copy_from_slice(&content_type.to_be_bytes());
    pkg[0x78..0x7C].copy_from_slice(&flags.to_be_bytes());
    let e = table as usize;
    pkg[e..e + 4].copy_from_slice(&0x1000u32.to_be_bytes());
    pkg[e + 0x10..e + 0x14].copy_from_slice(&data_off.to_be_bytes());
    pkg[e + 0x14..e + 0x18].copy_from_slice(&(body.len() as u32).to_be_bytes());
    pkg.extend_from_slice(&body);
    pkg.resize(pkg.len().max(0x200), 0);
    pkg
}

/// A PS5 add-on: a `\x7FFIH` header around a container that says add-on (0x21), no param.
fn ps5_dlc(d: &Value) -> Vec<u8> {
    let cid = s(d, "content_id");
    let mut b = vec![0u8; 0x2000];
    b[0..4].copy_from_slice(&ps5upload_pkg::PKG_MAGIC_FIH.to_be_bytes());
    b[0x06..0x08].copy_from_slice(&3u16.to_le_bytes());
    b[0x58..0x60].copy_from_slice(&0x1000u64.to_le_bytes());
    let c = 0x1000usize;
    b[c..c + 4].copy_from_slice(&ps5upload_pkg::PKG_MAGIC.to_be_bytes());
    b[c + 0x40..c + 0x40 + cid.len()].copy_from_slice(cid.as_bytes());
    b[c + 0x74..c + 0x78].copy_from_slice(&0x21u32.to_be_bytes());
    b[c + 0x78..c + 0x7C].copy_from_slice(&0x0a02_0000u32.to_be_bytes());
    b[c + 0x10..c + 0x14].copy_from_slice(&1u32.to_be_bytes());
    b[c + 0x18..c + 0x1C].copy_from_slice(&0x100u32.to_be_bytes());
    b
}

/// A PS5 game package built from a folder with this param.json, or its update as a patch
/// package (`\x7FLIH`).
fn ps5_pkg(d: &Value) -> Vec<u8> {
    let json = param_json_of(d);
    let work = scratch();
    let path = if s(d, "type") == "update" {
        write_lih_patch(&work, &json)
    } else {
        let game = work.join("game");
        std::fs::create_dir_all(game.join("sce_sys")).unwrap();
        std::fs::write(game.join("eboot.bin"), [7u8; 3000]).unwrap();
        std::fs::write(game.join("sce_sys/param.json"), &json).unwrap();
        let out = work.join("out");
        std::fs::create_dir_all(&out).unwrap();
        // One PlayGo chunk: the corpus gives packages sizes smaller than the 99 MiB of chunk
        // placeholders a game build adds by default.
        let mut request = ps5upload_fpkg::build::BuildRequest::new(&game, &out);
        request.playgo_chunks = ps5upload_fpkg::playgo::DEFAULT_CHUNKS;
        ps5upload_fpkg::build::build(&request, &mut |_| {})
            .unwrap()
            .path
    };
    let b = std::fs::read(path).unwrap();
    let _ = std::fs::remove_dir_all(&work);
    b
}

/// Lays a case's files out under `root`.
fn materialize(case: &Value, root: &Path) {
    for f in case["files"].as_array().unwrap() {
        let path = root.join(s(f, "path"));
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        let bytes = if let Some(p) = f.get("pkg") {
            match (s(p, "platform"), s(p, "type")) {
                ("ps5", "dlc") => ps5_dlc(p),
                ("ps5", _) => ps5_pkg(p),
                _ => ps4_pkg(p),
            }
        } else if let Some(p) = f.get("param") {
            if s(f, "path").ends_with(".json") {
                param_json_of(p)
            } else {
                sfo_of(p)
            }
        } else {
            Vec::new()
        };
        let mut bytes = bytes;
        if bytes.starts_with(b"\x7FLIH") {
            // A patch package states its own length: padded, it says the padded length.
            if let Some(size) = f.get("size").and_then(Value::as_u64) {
                bytes.resize(size.max(bytes.len() as u64) as usize, 0);
                let len = bytes.len() as u64;
                bytes[0x18..0x20].copy_from_slice(&len.to_le_bytes());
            }
        }
        std::fs::write(&path, &bytes).unwrap();
        if let Some(size) = f.get("size").and_then(Value::as_u64) {
            assert!(
                size >= bytes.len() as u64,
                "{}: size {size} is under the {} bytes the package takes",
                s(f, "path"),
                bytes.len()
            );
            std::fs::OpenOptions::new()
                .write(true)
                .open(&path)
                .unwrap()
                .set_len(size)
                .unwrap();
        }
    }
}

/// What the corpus calls a location's kind and type.
fn kind_of(kind: &str) -> &str {
    match kind {
        "pkg" | "folder" => kind,
        k if k.starts_with("mount.") => "image",
        "zip" | "7z" | "rar" => "archive",
        other => other,
    }
}

fn type_of(pkg_kind: Option<&str>) -> Option<&str> {
    pkg_kind.map(|k| match k {
        "base" => "game",
        "patch" => "update",
        "" => "unknown",
        other => other,
    })
}

fn check_case(name: &str, case: &Value, lib: &Library) -> Vec<String> {
    let mut bad = Vec::new();
    // Every location, by path: (game id, kind, type, version, size).
    let mut locs = BTreeMap::new();
    for (id, g) in &lib.games {
        for l in &g.locations {
            locs.insert(
                l.path.clone(),
                (
                    id.clone(),
                    kind_of(&l.kind).to_string(),
                    type_of(l.pkg.as_ref().map(|p| p.kind.as_str())).map(str::to_string),
                    l.pkg
                        .as_ref()
                        .map(|p| p.version.clone())
                        .unwrap_or_default(),
                    l.size_bytes,
                ),
            );
        }
    }
    let skipped_parts: BTreeSet<&str> = case["games"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|g| skipped(g).is_some())
        .flat_map(|g| g["parts"].as_array().unwrap().iter())
        .filter_map(Value::as_str)
        .collect();
    let mut want_items = BTreeSet::new();
    for it in case["items"].as_array().unwrap() {
        let path = s(it, "path");
        if skipped_parts.contains(path) {
            continue;
        }
        want_items.insert(path.to_string());
        let Some((id, kind, ty, ver, size)) = locs.get(path) else {
            bad.push(format!("{name}: item {path} not found"));
            continue;
        };
        if kind != s(it, "kind") {
            bad.push(format!(
                "{name}: {path}: kind {kind}, want {}",
                s(it, "kind")
            ));
        }
        let want_type = it["type"].as_str();
        if ty.as_deref() != want_type {
            bad.push(format!("{name}: {path}: type {ty:?}, want {want_type:?}"));
        }
        let tid = s(it, "title_id");
        if !tid.is_empty() && tid != id {
            bad.push(format!("{name}: {path}: in game {id}, want {tid}"));
        }
        let want_ver = ps5upload_pkg::kind::normalize_version(s(it, "version"));
        if ver != &want_ver {
            bad.push(format!(
                "{name}: {path}: version {ver:?}, want {want_ver:?}"
            ));
        }
        if let Some(want) = it.get("size").and_then(Value::as_u64) {
            if *size != want {
                bad.push(format!("{name}: {path}: size {size}, want {want}"));
            }
        }
    }
    for path in locs.keys() {
        if !want_items.contains(path) {
            bad.push(format!("{name}: {path} listed, not in the case's items"));
        }
    }
    let mut want_games = BTreeSet::new();
    for g in case["games"].as_array().unwrap() {
        if let Some(why) = skipped(g) {
            eprintln!("{name}: a game not checked here: {why}");
            continue;
        }
        let id = s(g, "id");
        want_games.insert(id.to_string());
        let Some(got) = lib.games.get(id) else {
            bad.push(format!("{name}: game {id} not found"));
            continue;
        };
        let parts: BTreeSet<&str> = got.locations.iter().map(|l| l.path.as_str()).collect();
        let want: BTreeSet<&str> = g["parts"]
            .as_array()
            .unwrap()
            .iter()
            .filter_map(Value::as_str)
            .collect();
        if parts != want {
            bad.push(format!("{name}: {id}: parts {parts:?}, want {want:?}"));
        }
        let (copies, dup) = (
            g["copies"].as_u64().unwrap() as usize,
            g["duplicate"] == true,
        );
        if (got.copies, got.is_duplicate) != (copies, dup) {
            bad.push(format!(
                "{name}: {id}: copies {} duplicate {}, want {copies} {dup}",
                got.copies, got.is_duplicate
            ));
        }
    }
    for id in lib.games.keys() {
        if !want_games.contains(id) {
            bad.push(format!("{name}: game {id} found, not in the case"));
        }
    }
    bad
}

#[test]
fn every_library_case_reads_and_groups_as_the_corpus_says() {
    let mut names: Vec<PathBuf> = std::fs::read_dir(corpus())
        .expect("tests/library-cases")
        .flatten()
        .map(|e| e.path())
        .filter(|p| p.extension().is_some_and(|x| x == "json"))
        .collect();
    names.sort();
    assert!(names.len() >= 10, "the corpus: {names:?}");
    let mut bad = Vec::new();
    for path in names {
        let name = path.file_stem().unwrap().to_string_lossy().into_owned();
        let case: Value = serde_json::from_slice(&std::fs::read(&path).unwrap())
            .unwrap_or_else(|e| panic!("{name}: {e}"));
        if let Some(why) = skipped(&case) {
            eprintln!("{name}: not checked here: {why}");
            continue;
        }
        let root = scratch();
        materialize(&case, &root);
        let lib = scan(
            &[root.to_string_lossy().into_owned()],
            None,
            false,
            None,
            false,
            &AtomicBool::new(false),
            &Progress::default(),
            None,
        )
        .unwrap();
        bad.extend(check_case(&name, &case, &lib));
        let _ = std::fs::remove_dir_all(&root);
    }
    assert!(bad.is_empty(), "\n{}", bad.join("\n"));
}
