//! A rename, on packages this crate writes: the name reads back, the package still verifies in
//! full, and nothing but the planned bytes moved.

use std::io::{Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};

use super::*;
use crate::build::{self, BuildRequest};
use crate::crypto::DEFAULT_PASSCODE;
use crate::source::SourceTree;

const CONTENT_ID: &str = "UP0000-PPSA01234_00-TESTGAME00000000";
const MARKED: &str = "Rise of the Example-example.invalid-abc";

/// A folder of its own, removed when dropped (a failed test too).
struct TempDir(PathBuf);

impl TempDir {
    fn new(name: &str) -> Self {
        static N: AtomicU32 = AtomicU32::new(0);
        let dir = crate::test_tmp::temp_path(format!(
            "fpkg-name-{}-{}-{name}",
            std::process::id(),
            N.fetch_add(1, Ordering::Relaxed)
        ));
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

/// A `param.json` as a Publishing Tools package has it: indented, CRLF line ends, the name in
/// three languages (two the same, one its own).
fn pretty_param() -> String {
    format!(
        "{{\r\n  \"applicationCategoryType\": 0,\r\n  \"attributePub\": 0,\r\n  \"contentId\": \
         \"{CONTENT_ID}\",\r\n  \"contentVersion\": \"01.001.000\",\r\n  \"localizedParameters\": \
         {{\r\n    \"defaultLanguage\": \"en-US\",\r\n    \"en-US\": {{\r\n      \"titleName\": \
         \"{MARKED}\"\r\n    }},\r\n    \"fr-FR\": {{\r\n      \"titleName\": \"{MARKED}\"\r\n    \
         }},\r\n    \"ja-JP\": {{\r\n      \"titleName\": \"テストゲーム\"\r\n    }}\r\n  }},\r\n  \
         \"titleId\": \"PPSA01234\"\r\n}}\r\n"
    )
}

/// [`pretty_param`] with a top-level `titleName` as well, which is the one this crate's
/// builder writes into the package's manifest (`pfsimage.xml`).
fn pretty_param_with_a_top_name() -> String {
    pretty_param().replace(
        "  \"titleId\"",
        &format!("  \"titleName\": \"{MARKED}\",\r\n  \"titleId\""),
    )
}

fn compact_param() -> String {
    format!(
        "{{\"applicationCategoryType\":0,\"attributePub\":0,\"contentId\":\"{CONTENT_ID}\",\
         \"contentVersion\":\"01.001.000\",\"localizedParameters\":{{\"defaultLanguage\":\"en-US\",\
         \"en-US\":{{\"titleName\":\"{MARKED}\"}}}},\"titleId\":\"PPSA01234\"}}"
    )
}

/// A small PS5 package built from a folder with `param`, in `dir`.
fn ps5_package(dir: &Path, param: &str) -> PathBuf {
    let source = dir.join("game");
    let put = |path: &str, data: &[u8]| {
        let full = source.join(path);
        std::fs::create_dir_all(full.parent().unwrap()).unwrap();
        std::fs::write(full, data).unwrap();
    };
    put(
        "eboot.bin",
        &(0..4096u32).map(|i| (i % 251) as u8).collect::<Vec<_>>(),
    );
    put("data/large.bin", &vec![0xAB; 300 * 1024]);
    put("sce_sys/param.json", param.as_bytes());
    put("sce_sys/icon0.png", &[0x89; 2048]);
    put("sce_sys/icon0.dds", &[0x44; 4096]);
    let out = dir.join("out");
    std::fs::create_dir_all(&out).unwrap();
    let request = BuildRequest {
        time: Some((1_700_000_000, 0)),
        ..BuildRequest::new(&source, &out)
    };
    let report = build::build(&request, &mut |_| {}).unwrap();
    assert!(report.verify.ok(), "{}", report.verify);
    report.path
}

/// What the engine does through its undo journal, plainly: the plan's bytes into the file.
fn apply(path: &Path, plan: &Plan) {
    let mut f = std::fs::OpenOptions::new().write(true).open(path).unwrap();
    for p in &plan.patches {
        f.seek(SeekFrom::Start(p.offset)).unwrap();
        f.write_all(&p.data).unwrap();
    }
    f.sync_all().unwrap();
}

/// Every byte outside the plan's patches is as it was, and the length too.
fn only_the_patches_changed(before: &[u8], after: &[u8], plan: &Plan) {
    assert_eq!(before.len(), after.len(), "the package keeps its length");
    let mut planned = vec![false; before.len()];
    for p in &plan.patches {
        planned[p.offset as usize..p.offset as usize + p.data.len()].fill(true);
    }
    let stray = (0..before.len()).find(|i| before[*i] != after[*i] && !planned[*i]);
    assert_eq!(stray, None, "a byte outside the plan changed");
}

/// Every file a package reads back as, by path.
fn ps5_files(path: &Path) -> Vec<(String, Vec<u8>)> {
    let mut tree = crate::pkg_source::open(path, DEFAULT_PASSCODE).unwrap();
    let paths: Vec<String> = tree.files().iter().map(|f| f.path.clone()).collect();
    paths
        .into_iter()
        .map(|p| {
            let data = tree.read(&p).unwrap();
            (p, data)
        })
        .collect()
}

/// The package's manifest (`pfsimage.xml` in the ZIP that ends it), whose CRC in that ZIP
/// must be right.
fn manifest(path: &Path) -> String {
    let mut file = PkgFile::open(path).unwrap();
    let zip = si::read(&mut file).unwrap().unwrap();
    let m = zip
        .members
        .iter()
        .find(|m| m.name.ends_with("pfsimage.xml"))
        .expect("our packages carry a manifest");
    let xml = file.read_at(m.offset, m.size as usize).unwrap();
    assert_eq!(crc32fast::hash(&xml), m.crc, "the ZIP's own CRC of it");
    String::from_utf8(xml).unwrap()
}

fn full_verify(path: &Path) -> crate::verify::Report {
    crate::verify::verify_streaming(path, DEFAULT_PASSCODE, &mut |_, _| {}).unwrap()
}

#[test]
fn a_ps5_package_gets_a_shorter_name_in_place() {
    let dir = TempDir::new("ps5-short");
    let pkg = ps5_package(dir.path(), &pretty_param_with_a_top_name());
    let names = read(&pkg).unwrap();
    assert_eq!(names.platform, Platform::Ps5);
    assert_eq!(names.content_id, CONTENT_ID);
    assert_eq!(names.name, MARKED);
    assert_eq!(names.refusal, None);
    assert_eq!(names.other_names, 1, "ja-JP has its own");
    let keys: Vec<&str> = names.entries.iter().map(|e| e.key.as_str()).collect();
    assert_eq!(keys, ["en-US", "fr-FR", "ja-JP", ""]);

    let before = std::fs::read(&pkg).unwrap();
    let files = ps5_files(&pkg);
    let plan = plan(&pkg, "  Rise of the Example ", false).unwrap();
    assert_eq!(plan.name, "Rise of the Example", "trimmed");
    assert_eq!((plan.previous.as_str(), plan.changed), (MARKED, 3));
    assert!(!plan.patches.is_empty());
    assert!(
        plan.write_bytes() < 64 * 1024,
        "{} bytes for a rename",
        plan.write_bytes()
    );
    assert_eq!(
        std::fs::read(&pkg).unwrap(),
        before,
        "a plan writes nothing"
    );

    apply(&pkg, &plan);
    check(&pkg, &plan).unwrap();
    let after = std::fs::read(&pkg).unwrap();
    only_the_patches_changed(&before, &after, &plan);

    // The reader, the app's package reader and the full verifier.
    let names = read(&pkg).unwrap();
    assert_eq!(names.refusal, None);
    assert_eq!(names.name, "Rise of the Example");
    let read_back: Vec<&str> = names.entries.iter().map(|e| e.name.as_str()).collect();
    assert_eq!(
        read_back,
        [
            "Rise of the Example",
            "Rise of the Example",
            "テストゲーム",
            "Rise of the Example"
        ]
    );
    assert_eq!(
        ps5upload_pkg::parse_pkg(&pkg).unwrap().title,
        "Rise of the Example"
    );
    let report = full_verify(&pkg);
    assert!(report.ok(), "{report}");
    assert!(report
        .checks
        .iter()
        .any(|c| c.name == "si playgo-chunk.crc"));
    // The game's files, the image's own param.json among them, are the ones packaged.
    assert_eq!(ps5_files(&pkg), files);

    // The manifest in the ZIP that ends the package says the same.
    let xml = manifest(&pkg);
    assert!(
        xml.contains("<titleName>Rise of the Example</titleName>"),
        "{xml}"
    );
    assert!(!xml.contains(MARKED));
}

#[test]
fn a_ps5_package_gets_a_longer_name_in_every_language() {
    let dir = TempDir::new("ps5-long");
    let pkg = ps5_package(dir.path(), &pretty_param_with_a_top_name());
    let before = std::fs::read(&pkg).unwrap();
    let files = ps5_files(&pkg);
    let name = "Rise of the Example: \"Final\" & <Best> ゲーム";
    let plan = plan(&pkg, name, true).unwrap();
    assert_eq!(plan.changed, 4);
    apply(&pkg, &plan);
    check(&pkg, &plan).unwrap();
    only_the_patches_changed(&before, &std::fs::read(&pkg).unwrap(), &plan);
    let names = read(&pkg).unwrap();
    assert_eq!((names.name.as_str(), names.other_names), (name, 0));
    assert!(names.entries.iter().all(|e| e.name == name));
    assert_eq!(ps5upload_pkg::parse_pkg(&pkg).unwrap().title, name);
    let report = full_verify(&pkg);
    assert!(report.ok(), "{report}");
    assert_eq!(ps5_files(&pkg), files);
    assert!(
        manifest(&pkg).contains(
            "<titleName>Rise of the Example: &quot;Final&quot; &amp; &lt;Best&gt; ゲーム</titleName>"
        ),
        "the manifest's name grew with it"
    );

    // A second rename of the renamed package, back to a short name.
    let again = super::plan(&pkg, "Example", true).unwrap();
    assert_eq!(again.previous, name);
    apply(&pkg, &again);
    check(&pkg, &again).unwrap();
    assert!(full_verify(&pkg).ok());
    assert_eq!(read(&pkg).unwrap().name, "Example");
}

#[test]
fn a_name_that_does_not_fit_is_refused_and_nothing_is_written() {
    let dir = TempDir::new("ps5-full");
    let pkg = ps5_package(dir.path(), &compact_param());
    let before = std::fs::read(&pkg).unwrap();
    // No whitespace to give up: one byte more than the old name does not fit.
    let longer = format!("{MARKED}!");
    let e = plan(&pkg, &longer, false).unwrap_err().to_string();
    assert!(e.contains("too long for this package"), "{e}");
    // The same length, and shorter, do.
    let same = MARKED.replace("abc", "xyz");
    let p = plan(&pkg, &same, false).unwrap();
    assert_eq!(std::fs::read(&pkg).unwrap(), before);
    apply(&pkg, &p);
    check(&pkg, &p).unwrap();
    assert!(full_verify(&pkg).ok());
    assert_eq!(read(&pkg).unwrap().name, same);
}

#[test]
fn the_name_it_already_has_plans_nothing() {
    let dir = TempDir::new("ps5-same");
    let pkg = ps5_package(dir.path(), &pretty_param());
    let p = plan(&pkg, MARKED, false).unwrap();
    assert_eq!((p.changed, p.patches.len()), (0, 0));
    check(&pkg, &p).unwrap();
}

#[test]
fn names_that_can_not_be_stored_are_refused() {
    for (name, why) in [
        ("   ", "empty"),
        ("two\nlines", "control character"),
        (&"x".repeat(MAX_NAME_BYTES + 1), "at most 127"),
    ] {
        let e = clean_name(name).unwrap_err().to_string();
        assert!(e.contains(why), "{name:?}: {e}");
    }
    assert_eq!(clean_name(&"x".repeat(MAX_NAME_BYTES)).unwrap().len(), 127);
}

#[test]
fn an_official_package_is_refused_with_the_reason() {
    let dir = TempDir::new("ps5-retail");
    let pkg = ps5_package(dir.path(), &pretty_param());
    let mut bytes = std::fs::read(&pkg).unwrap();
    bytes[5] = 0x80; // the finalized-image header's "signed" byte: retail
    std::fs::write(&pkg, &bytes).unwrap();
    let names = read(&pkg).unwrap();
    let refusal = names.refusal.expect("refused");
    assert_eq!(refusal.code, "retail");
    assert!(refusal.reason.contains("official package"), "{refusal:?}");
    let e = plan(&pkg, "Anything", false).unwrap_err().to_string();
    assert!(e.contains("publisher's signature"), "{e}");
    assert_eq!(std::fs::read(&pkg).unwrap(), bytes);
}

#[test]
fn a_package_whose_digests_do_not_hold_is_refused() {
    let dir = TempDir::new("ps5-damaged");
    let pkg = ps5_package(dir.path(), &pretty_param());
    let clean = std::fs::read(&pkg).unwrap();
    let cnt_at = u64::from_le_bytes(clean[0x58..0x60].try_into().unwrap()) as usize;
    // The body digest, the package digest and one byte of an entry: each alone is enough.
    for at in [cnt_at + 0x160, cnt_at + 0xFE0, cnt_at + 0x2010] {
        let mut bytes = clean.clone();
        bytes[at] ^= 1;
        std::fs::write(&pkg, &bytes).unwrap();
        let refusal = read(&pkg).unwrap().refusal.expect("refused");
        assert_eq!(refusal.code, "unsupported");
        assert!(refusal.reason.contains("does not hold"), "{refusal:?}");
        assert!(plan(&pkg, "Anything", false).is_err());
    }
    // A wrong block checksum outside the container is found when the change is planned.
    std::fs::write(&pkg, &clean).unwrap();
    let mut file = PkgFile::open(&pkg).unwrap();
    let zip = si::read(&mut file).unwrap().unwrap();
    let crc = zip
        .members
        .iter()
        .find(|m| m.name.ends_with("/playgo-chunk.crc"))
        .unwrap();
    let mut bytes = clean.clone();
    bytes[crc.offset as usize + (cnt_at / BLOCK as usize) * 4] ^= 1;
    std::fs::write(&pkg, &bytes).unwrap();
    assert_eq!(read(&pkg).unwrap().refusal, None);
    let e = plan(&pkg, "Anything", false).unwrap_err().to_string();
    assert!(e.contains("block checksums"), "{e}");
}

#[test]
fn a_change_written_in_part_does_not_check_out() {
    let dir = TempDir::new("ps5-part");
    let pkg = ps5_package(dir.path(), &pretty_param());
    let clean = std::fs::read(&pkg).unwrap();
    let whole = plan(&pkg, "Example", false).unwrap();
    for skip in 0..whole.patches.len() {
        std::fs::write(&pkg, &clean).unwrap();
        let mut part = whole.clone();
        part.patches.remove(skip);
        apply(&pkg, &part);
        let e = check(&pkg, &whole).unwrap_err().to_string();
        assert!(
            e.contains("does not check out"),
            "without patch {skip}: {e}"
        );
    }
    std::fs::write(&pkg, &clean).unwrap();
    apply(&pkg, &whole);
    check(&pkg, &whole).unwrap();
}

#[test]
fn what_is_not_a_package_and_a_delta_update_are_told_apart() {
    let dir = TempDir::new("not");
    let p = dir.path().join("x.pkg");
    std::fs::write(&p, b"PK\x03\x04 not a package at all").unwrap();
    let e = read(&p).unwrap_err().to_string();
    assert!(e.contains("not a PS4 or PS5 package"), "{e}");
    std::fs::write(&p, [crate::lih::MAGIC.as_slice(), &[0u8; 64][..]].concat()).unwrap();
    let refusal = read(&p).unwrap().refusal.expect("refused");
    assert_eq!(refusal.code, "patch");
    assert!(plan(&p, "Anything", false).is_err());
}

/// `pkg` as the update of only its changes that Sony's tools make of it: a 64 KiB header, the header
/// block, some of the image's blocks, the container, and `zip` (#1318).
fn update_of(pkg: &[u8], container_end: usize, zip: &[u8]) -> Vec<u8> {
    let b = BLOCK as usize;
    let at = |o: usize| u64::from_le_bytes(pkg[o..o + 8].try_into().unwrap()) as usize;
    let (pfs, cnt) = (at(0x10), at(0x58));
    let mut out = vec![0u8; b];
    out.extend_from_slice(&pkg[..b]);
    out.extend_from_slice(&pkg[pfs..pfs + b]);
    let cnt_at = out.len();
    out.extend_from_slice(&pkg[cnt..container_end]);
    let zip_at = out.len();
    out.extend_from_slice(zip);
    let len = out.len();
    out[..4].copy_from_slice(crate::lih::MAGIC);
    let zip_pair = if zip.is_empty() {
        (0, 0)
    } else {
        (zip_at, zip.len())
    };
    for (o, v) in [
        (0x18, len),
        (0x20, b),
        (0x28, b),
        (0x30, cnt_at),
        (0x38, container_end - cnt),
        (0x40, zip_pair.0),
        (0x48, zip_pair.1),
    ] {
        out[o..o + 8].copy_from_slice(&(v as u64).to_le_bytes());
    }
    out
}

#[test]
fn an_update_of_only_the_changes_is_renamed_like_the_package_it_makes() {
    let dir = TempDir::new("update");
    let path = ps5_package(dir.path(), &pretty_param());
    let whole = std::fs::read(&path).unwrap();
    let zip_start = crate::si::read(&mut PkgFile::open(&path).unwrap())
        .unwrap()
        .map_or(whole.len() as u64, |z| z.zip_start) as usize;
    let cnt = u64::from_le_bytes(whole[0x58..0x60].try_into().unwrap()) as usize;
    let upd = dir.path().join("update.pkg");
    let before = update_of(&whole, zip_start, &[]);
    std::fs::write(&upd, &before).unwrap();

    let names = read(&upd).unwrap();
    assert_eq!(names.refusal, None);
    assert_eq!(names.name, read(&path).unwrap().name);
    let p = plan(&upd, "Short", true).unwrap();
    assert!(!p.patches.is_empty());
    apply(&upd, &p);
    check(&upd, &p).unwrap();
    assert_eq!(read(&upd).unwrap().name, "Short");
    let after = std::fs::read(&upd).unwrap();
    only_the_patches_changed(&before, &after, &p);

    // Its container is the one the whole package gets.
    let q = plan(&path, "Short", true).unwrap();
    apply(&path, &q);
    let renamed = std::fs::read(&path).unwrap();
    let at = 3 * BLOCK as usize;
    assert!(after[at..] == renamed[cnt..zip_start]);
}

#[test]
fn an_update_with_anything_unknown_is_refused_and_left_as_it_is() {
    let dir = TempDir::new("update-unknown");
    let path = ps5_package(dir.path(), &pretty_param());
    let whole = std::fs::read(&path).unwrap();
    let zip_start = crate::si::read(&mut PkgFile::open(&path).unwrap())
        .unwrap()
        .expect("the package ends in a ZIP")
        .zip_start as usize;
    let upd = dir.path().join("update.pkg");
    // A byte in the header that nobody has described.
    let mut odd = update_of(&whole, zip_start, &[]);
    odd[0x200] = 7;
    std::fs::write(&upd, &odd).unwrap();
    let r = read(&upd).unwrap().refusal.expect("refused");
    assert_eq!(r.code, "unsupported");
    assert!(r.reason.contains("0x200"), "{}", r.reason);
    assert!(plan(&upd, "Short", true).is_err());
    // Block checksums that belong to neither this file nor the game it makes.
    let mut wrong = update_of(&whole, zip_start, &whole[zip_start..]);
    let table = crc_table(&upd, &wrong);
    wrong[table].fill(0x5A);
    std::fs::write(&upd, &wrong).unwrap();
    let e = plan(&upd, "Short", true).unwrap_err().to_string();
    assert!(e.contains("were not found"), "{e}");
}

/// Where a package's `playgo-chunk.crc` is.
fn crc_table(path: &Path, bytes: &[u8]) -> std::ops::Range<usize> {
    std::fs::write(path, bytes).unwrap();
    let zip = crate::si::read(&mut PkgFile::open(path).unwrap())
        .unwrap()
        .unwrap();
    let m = zip
        .members
        .iter()
        .find(|m| m.name.ends_with("/playgo-chunk.crc"))
        .unwrap();
    m.offset as usize..(m.offset + m.size) as usize
}

/// #1318: a backport whose checksum table lists the blocks of the whole game, not its own.
#[test]
fn an_update_that_lists_the_whole_games_blocks_is_renamed_with_them() {
    let dir = TempDir::new("update-whole-table");
    let path = ps5_package(dir.path(), &pretty_param());
    let whole = std::fs::read(&path).unwrap();
    let zip_start = crate::si::read(&mut PkgFile::open(&path).unwrap())
        .unwrap()
        .unwrap()
        .zip_start as usize;
    let upd = dir.path().join("update.pkg");
    let update = update_of(&whole, zip_start, &whole[zip_start..]);
    let range = crc_table(&upd, &update);
    let own = (update.len() - (whole.len() - zip_start)).div_ceil(BLOCK as usize);
    assert_ne!(
        range.len(),
        own * 4,
        "the table is not one of this file's blocks"
    );

    let p = plan(&upd, "Short", true).unwrap();
    apply(&upd, &p);
    check(&upd, &p).unwrap();
    let renamed = std::fs::read(&upd).unwrap();
    only_the_patches_changed(&update, &renamed, &p);
    assert_eq!(read(&upd).unwrap().name, "Short");

    // The table is the one the whole game gets when it is renamed the same way.
    let p = plan(&path, "Short", true).unwrap();
    apply(&path, &p);
    let game = std::fs::read(&path).unwrap();
    let there = crc_table(&path, &game);
    assert_ne!(renamed[range.clone()], update[range.clone()]);
    assert_eq!(renamed[range], game[there]);
}

// ─── PS4 ────────────────────────────────────────────────────────────────────────────────

/// A PS4 fake package written by this crate from the synthetic fixture's game, so every
/// digest in it is filled (the fixture itself has its digests zeroed).
fn ps4_package(dir: &Path) -> PathBuf {
    let bytes = crate::ps4_pkg::tests::fixture("synthetic");
    let len = bytes.len() as u64;
    let mut game = crate::ps4_pkg::Ps4Package::open(
        Box::new(std::io::Cursor::new(bytes)),
        len,
        DEFAULT_PASSCODE,
        "fixture".into(),
    )
    .unwrap();
    let path = dir.join("game.pkg");
    let mut out = std::fs::OpenOptions::new()
        .read(true)
        .write(true)
        .create_new(true)
        .open(&path)
        .unwrap();
    crate::ps4_pkg_write::write(
        &mut game,
        &mut out,
        &crate::ps4_pkg_write::Options {
            time: Some(1_600_000_000),
        },
        &mut |_, _, _| {},
        &AtomicBool::new(false),
    )
    .unwrap();
    path
}

fn ps4_files(path: &Path) -> Vec<(String, Vec<u8>)> {
    let file = std::fs::File::open(path).unwrap();
    let len = file.metadata().unwrap().len();
    let mut p = crate::ps4_pkg::Ps4Package::open(
        Box::new(file),
        len,
        DEFAULT_PASSCODE,
        path.display().to_string(),
    )
    .unwrap();
    let paths: Vec<String> = p.files().iter().map(|f| f.path.clone()).collect();
    paths
        .into_iter()
        .map(|f| {
            let data = p.read(&f).unwrap();
            (f, data)
        })
        .collect()
}

#[test]
fn a_ps4_package_is_renamed_in_place() {
    let dir = TempDir::new("ps4");
    let pkg = ps4_package(dir.path());
    let names = read(&pkg).unwrap();
    assert_eq!(names.platform, Platform::Ps4);
    assert_eq!(names.refusal, None);
    assert_eq!(names.name, "Test PS4 Game");
    assert_eq!(names.entries[0].key, "TITLE");

    let before = std::fs::read(&pkg).unwrap();
    let files = ps4_files(&pkg);
    let plan = plan(&pkg, "A Game With Another, Rather Longer Name", false).unwrap();
    assert_eq!(plan.platform, Platform::Ps4);
    assert_eq!(plan.changed, 1);
    apply(&pkg, &plan);
    check(&pkg, &plan).unwrap();
    only_the_patches_changed(&before, &std::fs::read(&pkg).unwrap(), &plan);

    let names = read(&pkg).unwrap();
    assert_eq!(names.refusal, None, "every digest holds again");
    assert_eq!(names.name, "A Game With Another, Rather Longer Name");
    assert_eq!(
        ps5upload_pkg::parse_pkg(&pkg).unwrap().title,
        "A Game With Another, Rather Longer Name"
    );
    // Every file but param.sfo is the same, and param.sfo differs only in its name.
    let after = ps4_files(&pkg);
    assert_eq!(after.len(), files.len());
    for ((path, was), (path_now, now)) in files.iter().zip(&after) {
        assert_eq!(path, path_now);
        if path == "sce_sys/param.sfo" {
            let (a, b) = (
                ps5upload_pkg::sfo_params(was).unwrap(),
                ps5upload_pkg::sfo_params(now).unwrap(),
            );
            assert_eq!(a.len(), b.len());
            for ((key, x), (_, y)) in a.iter().zip(&b) {
                assert_eq!(x == y, key != "TITLE", "{key}");
            }
        } else {
            assert!(was == now, "{path} changed");
        }
    }

    // And back to a short one.
    let again = super::plan(&pkg, "Short", false).unwrap();
    apply(&pkg, &again);
    check(&pkg, &again).unwrap();
    assert_eq!(read(&pkg).unwrap().name, "Short");
}

#[test]
fn a_ps4_package_that_is_not_a_fake_one_or_does_not_hold_is_refused() {
    let dir = TempDir::new("ps4-refused");
    let pkg = ps4_package(dir.path());
    let clean = std::fs::read(&pkg).unwrap();

    // Its image no longer opens with the all-zero passcode's keys: as an official one reads.
    let pfs_at = crate::be64(&clean, 0x410) as usize;
    let mut bytes = clean.clone();
    bytes[pfs_at + 0x380] ^= 1; // the superblock's signature
    std::fs::write(&pkg, &bytes).unwrap();
    let refusal = read(&pkg).unwrap().refusal.expect("refused");
    assert_eq!(refusal.code, "retail");
    let e = plan(&pkg, "Anything", false).unwrap_err().to_string();
    assert!(e.contains("not a fake package"), "{e}");

    // A digest that does not hold.
    let mut bytes = clean.clone();
    bytes[0x160] ^= 1;
    std::fs::write(&pkg, &bytes).unwrap();
    let refusal = read(&pkg).unwrap().refusal.expect("refused");
    assert_eq!(refusal.code, "unsupported");
    assert!(refusal.reason.contains("the body digest"), "{refusal:?}");
}

/// The synthetic fixture is another writer's package (Alembic's, LibOrbisPkg's bytes): its
/// digests follow the same rules, so it is renamed as ours are.
#[test]
fn a_ps4_package_another_writer_made_is_renamed() {
    let dir = TempDir::new("ps4-other");
    let pkg = dir.path().join("fixture.pkg");
    let before = crate::ps4_pkg::tests::fixture("synthetic");
    std::fs::write(&pkg, &before).unwrap();
    let files = ps4_files(&pkg);
    let names = read(&pkg).unwrap();
    assert_eq!(
        (names.name.as_str(), names.refusal),
        ("Test PS4 Game", None)
    );
    let plan = plan(&pkg, "Renamed", false).unwrap();
    apply(&pkg, &plan);
    check(&pkg, &plan).unwrap();
    only_the_patches_changed(&before, &std::fs::read(&pkg).unwrap(), &plan);
    assert_eq!(read(&pkg).unwrap().name, "Renamed");
    let after = ps4_files(&pkg);
    for ((path, was), (_, now)) in files.iter().zip(&after) {
        assert_eq!(was == now, path != "sce_sys/param.sfo", "{path}");
    }
}

/// The helper changes a PS4 package's name on the console itself (#1170, `payload/src/pkg_name.c`):
/// its self-test holds the same digest of the same package renamed alike.
#[test]
fn the_helper_renames_a_ps4_package_alike() {
    let dir = TempDir::new("ps4-helper");
    let pkg = dir.path().join("fixture.pkg");
    std::fs::write(&pkg, crate::ps4_pkg::tests::fixture("synthetic")).unwrap();
    apply(&pkg, &plan(&pkg, "Renamed ゲーム", false).unwrap());
    let digest: String = Sha256::digest(std::fs::read(&pkg).unwrap())
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect();
    assert_eq!(
        digest,
        "ce803d0ce39e2f6fbfd742adef4bb2a7b6711c3d9e89b0b508e21afae4116096"
    );
}

// ─── One name per language (#1024) ──────────────────────────────────────────────────────

/// A `param.json` with four languages, indented; the Traditional Chinese name is written with
/// `\u` escapes, so a name kept byte for byte can be told from one written again.
fn four_languages_param() -> String {
    format!(
        "{{\r\n  \"contentId\": \"{CONTENT_ID}\",\r\n  \"contentVersion\": \"01.001.000\",\r\n  \
         \"localizedParameters\": {{\r\n    \"defaultLanguage\": \"en-US\",\r\n    \"en-US\": {{\r\n      \
         \"titleName\": \"{MARKED}\"\r\n    }},\r\n    \"ja-JP\": {{\r\n      \"titleName\": \
         \"{MARKED}\"\r\n    }},\r\n    \"zh-Hans\": {{\r\n      \"titleName\": \"{MARKED}\"\r\n    \
         }},\r\n    \"zh-Hant\": {{\r\n      \"titleName\": \"\\u904a\\u6232\\u540d\\u7a31\"\r\n    \
         }}\r\n  }},\r\n  \"titleId\": \"PPSA01234\"\r\n}}\r\n"
    )
}

/// The `param.json` the package's container holds, as stored.
fn stored_param(path: &Path) -> Vec<u8> {
    let Loaded::Ps5(p) = load(path).unwrap() else {
        panic!("a PS5 fake package");
    };
    let (range, _) = p.param.clone().unwrap();
    p.cnt.bytes[range].to_vec()
}

fn by_key(pairs: &[(&str, &str)]) -> std::collections::BTreeMap<String, String> {
    pairs
        .iter()
        .map(|(k, v)| (k.to_string(), v.to_string()))
        .collect()
}

fn file_hash(path: &Path) -> [u8; 32] {
    sha256(&std::fs::read(path).unwrap())
}

#[test]
fn each_language_gets_its_own_name_and_the_others_keep_theirs() {
    let dir = TempDir::new("ps5-per-language");
    let pkg = ps5_package(dir.path(), &four_languages_param());
    let names = read(&pkg).unwrap();
    assert_eq!(names.default_language.as_deref(), Some("en-US"));
    let room = names.room.clone().unwrap();
    let keys: Vec<&str> = room.languages.iter().map(|l| l.key.as_str()).collect();
    assert_eq!(keys, ["en-US", "ja-JP", "zh-Hans", "zh-Hant"]);
    // The escaped name takes its stored bytes: six per character.
    assert_eq!(room.languages[3].used, 4 * 6);
    assert!(room.shared.unwrap() >= room.languages.iter().map(|l| l.used).sum());

    let before = std::fs::read(&pkg).unwrap();
    let files = ps5_files(&pkg);
    let p = plan_names(
        &pkg,
        &by_key(&[("ja-JP", " ゲームタイトル "), ("zh-Hans", "游戏名称")]),
    )
    .unwrap();
    assert_eq!(p.changed, 2);
    assert_eq!((p.previous.as_str(), p.name.as_str()), (MARKED, MARKED));
    assert_eq!(
        std::fs::read(&pkg).unwrap(),
        before,
        "a plan writes nothing"
    );
    apply(&pkg, &p);
    check(&pkg, &p).unwrap();
    only_the_patches_changed(&before, &std::fs::read(&pkg).unwrap(), &p);

    let names = read(&pkg).unwrap();
    let got: Vec<(&str, &str)> = names
        .entries
        .iter()
        .map(|e| (e.key.as_str(), e.name.as_str()))
        .collect();
    assert_eq!(
        got,
        [
            ("en-US", MARKED),
            ("ja-JP", "ゲームタイトル"),
            ("zh-Hans", "游戏名称"),
            ("zh-Hant", "遊戲名稱"),
        ]
    );
    assert_eq!(p.entries(), names.entries.as_slice());
    let param = String::from_utf8(stored_param(&pkg)).unwrap();
    assert!(
        param.contains(r#""titleName": "\u904a\u6232\u540d\u7a31""#),
        "a name not asked for keeps its bytes: {param}"
    );
    assert!(param.contains(&format!("\"titleName\": \"{MARKED}\"")));
    assert_eq!(ps5upload_pkg::parse_pkg(&pkg).unwrap().title, MARKED);
    let report = full_verify(&pkg);
    assert!(report.ok(), "{report}");
    assert_eq!(ps5_files(&pkg), files);

    // The default language as well: the name the package shows by default follows it.
    let p = plan_names(&pkg, &by_key(&[("en-US", "Game Title")])).unwrap();
    assert_eq!(
        (p.previous.as_str(), p.name.as_str()),
        (MARKED, "Game Title")
    );
    apply(&pkg, &p);
    check(&pkg, &p).unwrap();
    let names = read(&pkg).unwrap();
    assert_eq!(names.name, "Game Title");
    assert_eq!(names.entries[1].name, "ゲームタイトル");
    assert_eq!(ps5upload_pkg::parse_pkg(&pkg).unwrap().title, "Game Title");
    assert!(full_verify(&pkg).ok());

    // A name set to what it holds already is no change at all.
    let p = plan_names(&pkg, &by_key(&[("zh-Hant", "遊戲名稱")])).unwrap();
    assert_eq!((p.changed, p.patches.len()), (0, 0));
}

#[test]
fn names_that_together_do_not_fit_are_refused_and_the_file_is_as_it_was() {
    let dir = TempDir::new("ps5-per-language-budget");
    // No whitespace at all: the names can only share the bytes they have.
    let param = format!(
        "{{\"contentId\":\"{CONTENT_ID}\",\"localizedParameters\":{{\"defaultLanguage\":\"en-US\",\
         \"en-US\":{{\"titleName\":\"{MARKED}\"}},\"ja-JP\":{{\"titleName\":\"テストゲーム\"}}}},\
         \"titleId\":\"PPSA01234\"}}"
    );
    let pkg = ps5_package(dir.path(), &param);
    let room = read(&pkg).unwrap().room.unwrap();
    let shared = room.shared.unwrap();
    assert_eq!(shared, MARKED.len() + "テストゲーム".len());
    let hash = file_hash(&pkg);

    // Longer in English alone: refused.
    let longer = format!("{MARKED}!!!");
    let e = plan_names(&pkg, &by_key(&[("en-US", &longer)]))
        .unwrap_err()
        .to_string();
    assert!(e.contains("too long for this package"), "{e}");
    assert_eq!(file_hash(&pkg), hash, "nothing was written");

    // The same, with Japanese giving up three bytes (one character): it fits exactly.
    let p = plan_names(
        &pkg,
        &by_key(&[("en-US", &longer), ("ja-JP", "テストゲー")]),
    )
    .unwrap();
    assert_eq!(
        stored_len(Platform::Ps5, &longer) + stored_len(Platform::Ps5, "テストゲー"),
        shared
    );
    // One byte more than the pool: refused.
    let e = plan_names(
        &pkg,
        &by_key(&[("en-US", &format!("{longer}!")), ("ja-JP", "テストゲー")]),
    )
    .unwrap_err()
    .to_string();
    assert!(e.contains("too long for this package"), "{e}");
    assert_eq!(file_hash(&pkg), hash);

    apply(&pkg, &p);
    check(&pkg, &p).unwrap();
    assert!(full_verify(&pkg).ok());
    assert_eq!(read(&pkg).unwrap().entries[1].name, "テストゲー");
}

#[test]
fn per_language_names_are_checked_before_anything() {
    let dir = TempDir::new("ps5-per-language-refusals");
    let pkg = ps5_package(dir.path(), &pretty_param());
    let hash = file_hash(&pkg);
    for (names, why) in [
        (by_key(&[]), "no names were given"),
        (by_key(&[("de-DE", "Spiel")]), "can't be added"),
        (by_key(&[("ja-JP", "two\nlines")]), "control character"),
        (by_key(&[("ja-JP", "  ")]), "empty"),
        (
            by_key(&[("fr-FR", &"x".repeat(MAX_NAME_BYTES + 1))]),
            "at most 127",
        ),
    ] {
        let e = plan_names(&pkg, &names).unwrap_err().to_string();
        assert!(e.contains(why), "{names:?}: {e}");
    }
    assert_eq!(file_hash(&pkg), hash);
}

#[test]
fn a_ps4_package_gets_names_per_language_too() {
    let dir = TempDir::new("ps4-per-language");
    let pkg = ps4_package(dir.path());
    let names = read(&pkg).unwrap();
    let room = names.room.clone().unwrap();
    assert_eq!(room.shared, None, "each PS4 name has its own room");
    assert_eq!(names.default_language.as_deref(), Some("TITLE"));
    let p = plan_names(&pkg, &by_key(&[("TITLE", "ゲーム")])).unwrap();
    assert_eq!(p.changed, 1);
    apply(&pkg, &p);
    check(&pkg, &p).unwrap();
    assert_eq!(read(&pkg).unwrap().name, "ゲーム");
    let too_long = "n".repeat(room.languages[0].max + 1);
    if room.languages[0].max < MAX_NAME_BYTES {
        let e = plan_names(&pkg, &by_key(&[("TITLE", &too_long)]))
            .unwrap_err()
            .to_string();
        assert!(e.contains("too long for this package"), "{e}");
    }
}

/// The same names, for the tests of `edit_param` below.
fn same(which: &[usize], name: &str) -> Vec<(usize, String)> {
    which.iter().map(|i| (*i, name.to_string())).collect()
}

// ─── The texts ──────────────────────────────────────────────────────────────────────────

#[test]
fn a_param_json_keeps_its_length_and_everything_but_the_names() {
    let text = pretty_param();
    let doc = scan_param(text.as_bytes()).unwrap();
    assert_eq!(doc.default_language.as_deref(), Some("en-US"));
    assert_eq!(doc.default_index(), Some(0));
    assert_eq!(text.as_bytes()[doc.close], b'}');
    assert_eq!(doc.close, text.rfind('}').unwrap());

    // Shorter: the spaces go in before the closing brace.
    let short = edit_param(text.as_bytes(), &doc, &same(&[0, 1], "X")).unwrap();
    assert_eq!(short.len(), text.len());
    let short = String::from_utf8(short).unwrap();
    assert!(short.ends_with("}\r\n"), "{short:?}");
    assert_eq!(short.matches("\"titleName\": \"X\"").count(), 2);
    assert!(short.contains("テストゲーム"));

    // Longer: whitespace between tokens comes out, from the end.
    let name = format!("{MARKED} and \"so\" \\ on");
    let long = edit_param(text.as_bytes(), &doc, &same(&[0, 1, 2], &name)).unwrap();
    assert_eq!(long.len(), text.len());
    let v: serde_json::Value = serde_json::from_slice(&long).unwrap();
    for language in ["en-US", "fr-FR", "ja-JP"] {
        assert_eq!(
            v["localizedParameters"][language]["titleName"],
            name.as_str()
        );
    }
    assert_eq!(v["contentId"], CONTENT_ID);

    // More than its whitespace holds.
    let e = edit_param(text.as_bytes(), &doc, &same(&[0, 1, 2], &"y".repeat(127)))
        .unwrap_err()
        .to_string();
    assert!(e.contains("too long for this package"), "{e}");
}

#[test]
fn a_param_json_with_a_mark_padding_and_a_top_level_name_reads() {
    let mut bytes = vec![0xEF, 0xBB, 0xBF];
    bytes.extend_from_slice(
        br#"{"titleName":"Top \"one\"","list":[1,{"titleName":"not a name"},[]],"n":-1.5e3,"t":true,"localizedParameters":{"de-DE":{"x":null,"titleName":"Eins"}}}"#,
    );
    bytes.extend_from_slice(&[0; 5]);
    let doc = scan_param(&bytes).unwrap();
    let names: Vec<(&str, &str)> = doc
        .names
        .iter()
        .map(|n| (n.key.as_str(), n.value.as_str()))
        .collect();
    assert_eq!(names, [("", "Top \"one\""), ("de-DE", "Eins")]);
    assert_eq!(
        doc.default_index(),
        Some(0),
        "no default language: the top one"
    );
    // Shorter fits (it pads); the padding and the mark stay.
    let out = edit_param(&bytes, &doc, &same(&[0, 1], "Neu")).unwrap();
    assert_eq!(out.len(), bytes.len());
    assert!(out.starts_with(&[0xEF, 0xBB, 0xBF]) && out.ends_with(&[0; 5]));
    let again = scan_param(&out).unwrap();
    assert!(again.names.iter().all(|n| n.value == "Neu"));

    for bad in [
        &b"[1]"[..],
        b"{\"a\":1} x",
        b"{\"a\":\"open",
        b"{\"a\" 1}",
        b"",
    ] {
        assert!(
            scan_param(bad).is_err(),
            "{:?}",
            String::from_utf8_lossy(bad)
        );
    }
}

const MANIFEST: &str = "<?xml version=\"1.0\" encoding=\"utf-8\"?>\n<package-configuration \
     version=\"1.0\">\n  <digests version=\"1.2\">\n    <param-digest>\n      0x01 0x02 0x03 0x04 \
     0x05 0x06 0x07 0x08 0x09 0x0a 0x0b 0x0c 0x0d 0x0e 0x0f 0x10\n      0x11 0x12 0x13 0x14 0x15 \
     0x16 0x17 0x18 0x19 0x1a 0x1b 0x1c 0x1d 0x1e 0x1f 0x20\n    </param-digest>\n  \
     </digests>\n  <params>\n    <contentId>X</contentId>\n    <titleName>Tom &amp; \
     Jerry</titleName>\n  </params>\n  <container nth-of-image=\"1\">\n    \
     <empty>\n    </empty>\n    <size>0x10</size>\n  </container>\n</package-configuration>\n";

#[test]
fn a_manifest_keeps_its_length() {
    let xml = MANIFEST.as_bytes();
    // Another name than the one it holds: left alone.
    assert_eq!(set_manifest_name(xml, "Someone else", "New").unwrap(), None);

    let short = set_manifest_name(xml, "Tom & Jerry", "T<J")
        .unwrap()
        .unwrap();
    assert_eq!(short.len(), xml.len());
    let short = String::from_utf8(short).unwrap();
    let padded = format!("<titleName>T&lt;J</titleName>{}\n", " ".repeat(9));
    assert!(short.contains(&padded), "{short}");

    let long = set_manifest_name(xml, "Tom & Jerry", "Tom & Jerry & Spike")
        .unwrap()
        .unwrap();
    assert_eq!(long.len(), xml.len());
    let long = String::from_utf8(long).unwrap();
    assert!(long.contains("<titleName>Tom &amp; Jerry &amp; Spike</titleName>\n"));
    // The indentation given up is the nearest after the name, and never an element's text.
    assert!(
        long.contains("</titleName>\n</params>\n<container nth-of-image=\"1\">\n"),
        "{long}"
    );
    assert!(long.contains("<empty>\n    </empty>"), "{long}");
    assert!(long.contains("      0x01 0x02"), "{long}");
    assert!(long.contains("\n    </param-digest>"), "{long}");

    let e = set_manifest_name(xml, "Tom & Jerry", &"z".repeat(120))
        .unwrap_err()
        .to_string();
    assert!(e.contains("no more room"), "{e}");
}

#[test]
fn a_manifest_digest_is_set_only_over_the_one_it_holds() {
    let mut xml = MANIFEST.as_bytes().to_vec();
    let old: [u8; 32] = std::array::from_fn(|i| i as u8 + 1);
    let new = [0xABu8; 32];
    set_manifest_digest(&mut xml, "param-digest", &old, &new).unwrap();
    assert_eq!(xml.len(), MANIFEST.len());
    let text = String::from_utf8(xml.clone()).unwrap();
    assert_eq!(text.matches("0xab").count(), 32);
    // No such element: nothing to do. Another digest than the container's: an error.
    set_manifest_digest(&mut xml, "body-digest", &old, &new).unwrap();
    let e = set_manifest_digest(&mut xml, "param-digest", &old, &new).unwrap_err();
    assert!(e.contains("is not the container's"), "{e}");
}

/// The room `read` reports is exact for plain text: a name of that many bytes fits, one more
/// does not. With and without whitespace to give up, for the default name and for every
/// language.
#[test]
fn the_room_a_ps5_package_reports_is_what_fits() {
    for (label, param) in [
        ("compact", compact_param()),
        ("pretty", pretty_param()),
        ("top", pretty_param_with_a_top_name()),
    ] {
        let dir = TempDir::new(&format!("ps5-room-{label}"));
        let pkg = ps5_package(dir.path(), &param);
        let names = read(&pkg).unwrap();
        let room = names.room.expect("a fake package says its room");
        assert!(room.default_name <= MAX_NAME_BYTES && room.all_languages <= MAX_NAME_BYTES);
        for (all, bytes) in [(false, room.default_name), (true, room.all_languages)] {
            let fits = "n".repeat(bytes);
            let p = plan(&pkg, &fits, all)
                .unwrap_or_else(|e| panic!("{label} all={all}: {bytes} bytes should fit: {e}"));
            assert!(p.changed > 0);
            if bytes < MAX_NAME_BYTES {
                let over = "n".repeat(bytes + 1);
                let e = plan(&pkg, &over, all).unwrap_err().to_string();
                assert!(
                    e.contains("too long for this package"),
                    "{label} all={all}: {e}"
                );
            }
        }
        // A name written to the limit still checks out on disk.
        let p = plan(&pkg, &"n".repeat(room.all_languages), true).unwrap();
        apply(&pkg, &p);
        check(&pkg, &p).unwrap();
        assert!(full_verify(&pkg).ok(), "{label}");
    }
    // No whitespace at all: exactly the old name's length.
    let dir = TempDir::new("ps5-room-exact");
    let pkg = ps5_package(dir.path(), &compact_param());
    let room = read(&pkg).unwrap().room.unwrap();
    assert!(room.default_name >= MARKED.len(), "{room:?}");
}

#[test]
fn the_room_a_ps4_package_reports_is_what_fits() {
    let dir = TempDir::new("ps4-room");
    let pkg = ps4_package(dir.path());
    let room = read(&pkg)
        .unwrap()
        .room
        .expect("a fake package says its room");
    for (all, bytes) in [(false, room.default_name), (true, room.all_languages)] {
        assert!(bytes > 0 && bytes <= MAX_NAME_BYTES);
        plan(&pkg, &"n".repeat(bytes), all)
            .unwrap_or_else(|e| panic!("all={all}: {bytes} bytes should fit: {e}"));
        if bytes < MAX_NAME_BYTES {
            let e = plan(&pkg, &"n".repeat(bytes + 1), all)
                .unwrap_err()
                .to_string();
            assert!(e.contains("too long for this package"), "all={all}: {e}");
        }
    }
}

#[test]
fn a_package_that_can_not_be_renamed_reports_no_room() {
    let dir = TempDir::new("no-room");
    let delta = dir.path().join("delta.pkg");
    std::fs::write(
        &delta,
        [crate::lih::MAGIC.as_slice(), &[0u8; 64][..]].concat(),
    )
    .unwrap();
    let names = read(&delta).unwrap();
    assert!(names.refusal.is_some());
    assert_eq!(names.room, None);
}

#[test]
fn a_package_read_through_the_patches_has_the_new_name_and_the_file_is_as_it_was() {
    let t = TempDir::new("reader");
    let path = ps5_package(t.path(), &pretty_param());
    let before = std::fs::read(&path).unwrap();
    let plan = plan_reader(&|| PkgFile::open(&path), "Short", true).unwrap();
    assert!(!plan.patches.is_empty());
    assert_eq!(std::fs::read(&path).unwrap(), before);
    // The whole package, read in odd pieces with the patches over each, is the renamed one.
    let mut served = Vec::new();
    for at in (0..before.len()).step_by(1009) {
        let mut piece = before[at..before.len().min(at + 1009)].to_vec();
        overlay(&mut piece, at as u64, &plan.patches);
        served.extend(piece);
    }
    std::fs::write(&path, &served).unwrap();
    assert_eq!(read(&path).unwrap().name, "Short");
    assert!(full_verify(&path).ok());
    // What can't be renamed says so.
    assert!(plan_reader(&|| PkgFile::open(&path), "", false).is_err());
}

#[test]
fn a_table_of_more_blocks_than_the_package_has_is_found_by_its_bytes() {
    let table = |sums: &[u32]| -> Vec<u8> { sums.iter().flat_map(|s| s.to_le_bytes()).collect() };
    // The package's blocks 2 and 3 are listed three places further on.
    let t = table(&[9, 9, 9, 7, 9, 21, 22, 9]);
    assert_eq!(table_shift(&t, &[(2, 21), (3, 22)]), Some(3));
    // Listed earlier than they stand.
    assert_eq!(
        table_shift(&table(&[21, 22]), &[(5, 21), (6, 22)]),
        Some(-5)
    );
    // One block is missing, or only near: no guess.
    assert_eq!(table_shift(&t, &[(2, 21), (3, 23)]), None);
    assert_eq!(table_shift(&table(&[21]), &[(2, 21), (3, 22)]), None);
    // Two places fit: neither is certain.
    let twice = table(&[21, 22, 0, 21, 22]);
    assert_eq!(table_shift(&twice, &[(0, 21), (1, 22)]), None);
    assert_eq!(table_shift(&[], &[(0, 1)]), None);
    assert_eq!(table_shift(&t, &[]), None);
}
