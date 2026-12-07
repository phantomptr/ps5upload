//! A homebrew app folder shaped like PS5Upload Play's (`FAKE99261/`) builds into a package
//! (`app_pkg::build`, what `make -C apps/play pkg` runs), and the package reads back through
//! `pkg_source` as the same files with the same `param.json`: title id, content id, version.

use std::path::{Path, PathBuf};

use ps5upload_fpkg::app_pkg;
use ps5upload_fpkg::crypto::DEFAULT_PASSCODE;
use ps5upload_fpkg::pkg_source;
use ps5upload_fpkg::source::SourceTree;

const TITLE_ID: &str = "FAKE99261";
const CONTENT_ID: &str = "UP9000-FAKE99261_00-PS5UPLOADPLAY000";

struct TempDir(PathBuf);

impl TempDir {
    fn new(name: &str) -> Self {
        let dir = crate::test_tmp::temp_path(format!("fpkg-apppkg-{}-{name}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        Self(dir)
    }

    fn path(&self) -> &Path {
        &self.0
    }
}

impl Drop for TempDir {
    fn drop(&mut self) {
        std::fs::remove_dir_all(&self.0).ok();
    }
}

fn bytes(len: usize, seed: u8) -> Vec<u8> {
    (0..len)
        .map(|i| (i as u8).wrapping_mul(31).wrapping_add(seed))
        .collect()
}

/// The app's files (path, bytes): a module, its `param.json` and icon, and some assets.
fn app_files(version: &str) -> Vec<(&'static str, Vec<u8>)> {
    let param = format!(
        "{{\"applicationCategoryType\":0,\"applicationDrmType\":\"free\",\"contentId\":\"{CONTENT_ID}\",\
         \"contentVersion\":\"{version}\",\"localizedParameters\":{{\"defaultLanguage\":\"en-US\",\
         \"en-US\":{{\"titleName\":\"PS5Upload Play\"}}}},\"requiredSystemSoftwareVersion\":\"0x0000000000000000\",\
         \"titleId\":\"{TITLE_ID}\"}}"
    );
    vec![
        ("eboot.bin", bytes(70_000, 1)),
        ("sce_sys/param.json", param.into_bytes()),
        ("sce_sys/icon0.png", bytes(4_000, 2)),
        ("assets/font.bin", bytes(300_000, 3)),
        ("assets/i18n/en.txt", b"hello\n".to_vec()),
        ("sce_module/libc.prx", bytes(9_000, 4)),
    ]
}

fn write_app(root: &Path, version: &str) {
    for (path, data) in app_files(version) {
        let full = root.join(path);
        std::fs::create_dir_all(full.parent().unwrap()).unwrap();
        std::fs::write(full, data).unwrap();
    }
}

#[test]
fn app_folder_builds_and_reads_back() {
    let tmp = TempDir::new("roundtrip");
    let folder = tmp.path().join(TITLE_ID);
    write_app(&folder, "13.000.017");
    let out = tmp
        .path()
        .join("out")
        .join("PS5Upload-Play-PS5-FAKE99261-13.0.17.pkg");

    let (report, info) = app_pkg::build(&folder, &out, Some("13.0.17")).unwrap();
    assert_eq!(report.path, out);
    assert!(std::fs::metadata(&out).unwrap().len() > 0);
    assert_eq!(report.content_id, CONTENT_ID);
    assert_eq!(info.title_id, TITLE_ID);
    assert_eq!(info.content_id, CONTENT_ID);
    assert_eq!(info.content_version, "13.000.017");
    // No partial or spool file left beside it.
    let names: Vec<_> = std::fs::read_dir(out.parent().unwrap())
        .unwrap()
        .map(|e| e.unwrap().file_name().into_string().unwrap())
        .collect();
    assert_eq!(names, vec!["PS5Upload-Play-PS5-FAKE99261-13.0.17.pkg"]);

    // The repo's pkg reader on its own: every file of the folder, byte for byte.
    let mut pkg = pkg_source::open(&out, DEFAULT_PASSCODE).unwrap();
    let mut have: Vec<String> = pkg.files().iter().map(|f| f.path.clone()).collect();
    have.sort();
    let want_files = app_files("13.000.017");
    for (path, data) in &want_files {
        assert!(
            have.iter().any(|h| h == path),
            "{path} missing from {have:?}"
        );
        if *path != "sce_sys/param.json" {
            assert_eq!(&pkg.read(path).unwrap(), data, "{path}");
        }
    }
    assert_eq!(info.files, have);
    let param: serde_json::Value =
        serde_json::from_slice(&pkg.read("sce_sys/param.json").unwrap()).unwrap();
    assert_eq!(param["titleId"], TITLE_ID);
    assert_eq!(param["contentId"], CONTENT_ID);
    assert_eq!(param["contentVersion"], "13.000.017");

    // The release check: right title id and version pass, others fail.
    assert!(app_pkg::check(&out, Some(TITLE_ID), Some("13.0.17")).is_ok());
    let wrong = app_pkg::check(&out, Some(TITLE_ID), Some("13.0.18")).unwrap_err();
    assert!(wrong.to_string().contains("13.000.017"), "{wrong}");
    assert!(app_pkg::check(&out, Some("FAKE99260"), None).is_err());

    // An existing package is not overwritten.
    assert!(app_pkg::build(&folder, &out, Some("13.0.17")).is_err());
}

#[test]
fn folder_of_another_version_is_refused() {
    let tmp = TempDir::new("version");
    let folder = tmp.path().join(TITLE_ID);
    write_app(&folder, "13.000.016");
    let out = tmp.path().join("app.pkg");
    let Err(err) = app_pkg::build(&folder, &out, Some("13.0.17")) else {
        panic!("a folder of another version built");
    };
    assert!(err.to_string().contains("13.000.016"), "{err}");
    assert!(!out.exists());
}

#[test]
fn output_must_be_a_pkg() {
    let tmp = TempDir::new("name");
    let folder = tmp.path().join(TITLE_ID);
    write_app(&folder, "13.000.017");
    assert!(app_pkg::build(&folder, &tmp.path().join("app.zip"), None).is_err());
}

// Test scratch paths removed when the test process exits (engine/test-support/test_tmp.rs).
#[path = "../../../test-support/test_tmp.rs"]
mod test_tmp;
