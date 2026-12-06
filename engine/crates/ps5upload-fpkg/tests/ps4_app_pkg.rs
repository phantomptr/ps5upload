//! A PS4 app folder shaped like PS5Upload Play's PS4 test build builds into a PS4 package
//! (`ps4_app_pkg::build`, what `make -C apps/play ps4-pkg` runs), and the package reads back as the
//! same files with the same `param.sfo`: content id, title id, title, versions.

use std::path::{Path, PathBuf};

use ps5upload_fpkg::ps4_app_pkg::{self, Ps4App};
use ps5upload_fpkg::source::magic;

const CONTENT_ID: &str = "IV0000-FAKE99262_00-PS5UPLOADPLAYPS4";

struct TempDir(PathBuf);

impl TempDir {
    fn new(name: &str) -> Self {
        let dir =
            crate::test_tmp::temp_path(format!("fpkg-ps4apppkg-{}-{name}", std::process::id()));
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

fn app_files(eboot_magic: [u8; 4]) -> Vec<(&'static str, Vec<u8>)> {
    let mut eboot = bytes(90_000, 1);
    eboot[..4].copy_from_slice(&eboot_magic);
    let sfo = ps4_app_pkg::param_sfo(&Ps4App {
        content_id: CONTENT_ID,
        title: "PS5Upload Play (PS4 test)",
        version: "00.01",
    })
    .unwrap();
    vec![
        ("eboot.bin", eboot),
        ("sce_sys/param.sfo", sfo),
        ("sce_sys/icon0.png", bytes(4_000, 2)),
        ("sce_sys/about/right.sprx", bytes(3_000, 5)),
        ("sce_module/libc.prx", bytes(9_000, 4)),
        ("assets/font.bin", bytes(300_000, 3)),
        ("assets/i18n/de.bin", b"hallo\n".to_vec()),
    ]
}

fn write_app(root: &Path, files: &[(&str, Vec<u8>)]) {
    for (path, data) in files {
        let p = root.join(path);
        std::fs::create_dir_all(p.parent().unwrap()).unwrap();
        std::fs::write(p, data).unwrap();
    }
}

#[test]
fn ps4_app_folder_builds_and_reads_back() {
    let tmp = TempDir::new("ok");
    let app = tmp.path().join("app");
    let files = app_files(magic::SELF_PS4);
    write_app(&app, &files);
    let out = tmp.path().join(format!("{CONTENT_ID}.pkg"));

    let (written, info) = ps4_app_pkg::build(&app, &out, Some(1_764_979_200)).unwrap();
    assert_eq!(written.content_id, CONTENT_ID);
    assert!(out.is_file());
    assert!(!out.with_extension("pkg.partial").exists());
    assert_eq!(info.content_id, CONTENT_ID);
    assert_eq!(info.title_id, "FAKE99262");
    assert_eq!(info.title, "PS5Upload Play (PS4 test)");
    assert_eq!(info.category, "gd");
    assert_eq!(
        (info.app_ver.as_str(), info.version.as_str()),
        ("00.01", "00.01")
    );
    // Every file of the folder, at its size (param.sfo is rewritten with the package's tool info).
    for (path, data) in &files {
        let got = info.files.iter().find(|(f, _)| f == path);
        let got = got.unwrap_or_else(|| panic!("{path} missing from {:?}", info.files));
        if *path != "sce_sys/param.sfo" {
            assert_eq!(got.1, data.len() as u64, "{path}");
        }
    }
    // The bytes themselves were compared by `build` (read_back); `check` agrees on its own.
    let again = ps4_app_pkg::check(&out, Some(CONTENT_ID)).unwrap();
    assert_eq!(again, info);
    assert!(ps4_app_pkg::check(&out, Some("IV0000-FAKE99263_00-PS5UPLOADPLAYPS4")).is_err());
}

#[test]
fn plain_elf_eboot_is_refused() {
    let tmp = TempDir::new("elf");
    let app = tmp.path().join("app");
    write_app(&app, &app_files(*b"\x7fELF"));
    let out = tmp.path().join("x.pkg");
    let err = ps4_app_pkg::build(&app, &out, None).unwrap_err();
    assert!(err.to_string().contains("SELF"), "{err}");
    assert!(!out.exists());
}

// Test scratch paths removed when the test process exits (engine/test-support/test_tmp.rs).
#[path = "../../../test-support/test_tmp.rs"]
mod test_tmp;
