use super::*;
use std::cell::{Cell, RefCell};
use std::collections::BTreeMap;

const SRC: &str = "/data/homebrew/PPSA01234";
const LIB: &str = "libScePsmlMfsr2b.sprx";

/// A console's files by path, which can stop answering after a number of changes.
#[derive(Default)]
struct Fake {
    files: RefCell<BTreeMap<String, Vec<u8>>>,
    dirs: RefCell<Vec<String>>,
    /// Changes left before the console is gone for good; `None`: it stays.
    left: Cell<Option<u32>>,
    /// The next rename happens, and its answer is lost.
    lose_rename_answer: Cell<bool>,
    /// The first hash after a rename is not answered.
    lose_hash: Cell<bool>,
    renamed: Cell<bool>,
    /// What is written arrives with its last byte missing.
    cut: Cell<bool>,
}

impl Fake {
    fn with(files: &[(&str, &[u8])]) -> Self {
        let f = Self::default();
        if !files.is_empty() {
            f.dirs.borrow_mut().push(format!("{SRC}/fakelib"));
        }
        for (name, bytes) in files {
            f.files
                .borrow_mut()
                .insert(format!("{SRC}/fakelib/{name}"), bytes.to_vec());
        }
        f
    }
    /// Every file's name and bytes, and whether the folder is there.
    fn state(&self) -> (bool, Vec<(String, Vec<u8>)>) {
        (
            !self.dirs.borrow().is_empty(),
            self.files
                .borrow()
                .iter()
                .map(|(p, b)| (p.rsplit('/').next().unwrap().to_string(), b.clone()))
                .collect(),
        )
    }
    fn get(&self, name: &str) -> Option<Vec<u8>> {
        self.files
            .borrow()
            .get(&format!("{SRC}/fakelib/{name}"))
            .cloned()
    }
    fn up(&self) -> Result<(), String> {
        if self.left.get() == Some(0) {
            return Err("the console is gone".into());
        }
        Ok(())
    }
    fn change(&self) -> Result<(), String> {
        self.up()?;
        self.left.set(self.left.get().map(|n| n - 1));
        Ok(())
    }
    fn added(&self) -> Vec<AddedLibrary> {
        Folder::open(self, SRC).unwrap().added().unwrap()
    }
}

impl Files for Fake {
    fn list(&self, dir: &str) -> Result<Option<Vec<(String, u64)>>, String> {
        self.up()?;
        if !self.dirs.borrow().iter().any(|d| d == dir) {
            return Ok(None);
        }
        Ok(Some(
            self.files
                .borrow()
                .iter()
                .filter_map(|(p, b)| {
                    Some((
                        p.strip_prefix(&format!("{dir}/"))?.to_string(),
                        b.len() as u64,
                    ))
                })
                .collect(),
        ))
    }
    fn hash(&self, path: &str) -> Result<String, String> {
        self.up()?;
        if self.lose_hash.get() && self.renamed.get() {
            self.lose_hash.set(false);
            return Err("timed out".into());
        }
        let files = self.files.borrow();
        let bytes = files.get(path).ok_or("no such file")?;
        Ok(blake3::hash(bytes).to_hex().to_string())
    }
    fn read(&self, path: &str, _: u64) -> Result<Vec<u8>, String> {
        self.up()?;
        self.files
            .borrow()
            .get(path)
            .cloned()
            .ok_or_else(|| "no such file".into())
    }
    fn write(&self, path: &str, bytes: &[u8]) -> Result<(), String> {
        self.change()?;
        let dir = path.rsplit_once('/').unwrap().0;
        assert!(self.dirs.borrow().iter().any(|d| d == dir), "no {dir}");
        let end = bytes.len() - usize::from(self.cut.get());
        self.files
            .borrow_mut()
            .insert(path.into(), bytes[..end].to_vec());
        Ok(())
    }
    fn rename(&self, from: &str, to: &str) -> Result<(), String> {
        assert_eq!(
            from.rsplit_once('/').unwrap().0,
            to.rsplit_once('/').unwrap().0,
            "a rename never leaves its folder"
        );
        self.change()?;
        let bytes = self.files.borrow_mut().remove(from).ok_or("no source")?;
        self.files.borrow_mut().insert(to.into(), bytes);
        self.renamed.set(true);
        if self.lose_rename_answer.take() {
            return Err("timed out".into());
        }
        Ok(())
    }
    fn delete(&self, path: &str) -> Result<(), String> {
        self.change()?;
        if self.dirs.borrow().iter().any(|d| d == path) {
            let inside = format!("{path}/");
            assert!(
                !self.files.borrow().keys().any(|p| p.starts_with(&inside)),
                "a folder with files in it is never deleted"
            );
            self.dirs.borrow_mut().retain(|d| d != path);
            return Ok(());
        }
        self.files
            .borrow_mut()
            .remove(path)
            .map(|_| ())
            .ok_or_else(|| "no such file".into())
    }
    fn mkdir(&self, path: &str) -> Result<(), String> {
        self.change()?;
        self.dirs.borrow_mut().push(path.into());
        Ok(())
    }
}

fn ok() -> Result<(), LibraryRefusal> {
    Ok(())
}

fn reason<T: std::fmt::Debug>(r: Result<T, LibraryRefusal>) -> &'static str {
    r.unwrap_err().reason
}

#[test]
fn only_a_plain_library_name_is_taken() {
    for (given, want) in [
        (LIB, LIB),
        ("C:\\mine\\libSceAgc.prx", "libSceAgc.prx"),
        ("../../x/libSceAgc.SPRX", "libSceAgc.SPRX"),
    ] {
        assert_eq!(library_name(given).unwrap(), want);
    }
    let long = format!("{}.sprx", "a".repeat(MAX_NAME));
    for bad in [
        "",
        ".sprx",
        "._libSceAgc.sprx",
        "libSceAgc.elf",
        "libSceAgc.sprx/",
        "libSceAgc.sprx/..",
        "libSceAgc",
        "lib Sce.sprx",
        "lib\0.sprx",
        "lib..sprx",
        "libé.sprx",
        "lib\".sprx",
        long.as_str(),
    ] {
        assert_eq!(reason(library_name(bad)), "bad_name", "{bad:?}");
    }
}

fn elf() -> Vec<u8> {
    let mut b = vec![0u8; 0x100];
    b[..4].copy_from_slice(b"\x7fELF");
    b
}

#[test]
fn only_a_whole_module_is_taken() {
    assert_eq!(check_library(LIB, &elf()), Ok(()));
    for bad in [&b""[..], b"\x7fEL", b"PK\x03\x04 a zip with enough bytes"] {
        assert_eq!(reason(check_library(LIB, bad)), "not_a_library");
    }
    // A wrapped one whose table says it goes on past its end.
    let mut cut = vec![0u8; 0x100];
    cut[..4].copy_from_slice(&[0x54, 0x14, 0xF5, 0xEE]);
    cut[0x18] = 1;
    cut[0x28..0x30].copy_from_slice(&0x80u64.to_le_bytes());
    cut[0x30..0x38].copy_from_slice(&0x1000u64.to_le_bytes());
    assert_eq!(reason(check_library(LIB, &cut)), "not_a_library");
    let mut large = elf();
    large.resize(MAX_LIBRARY + 1, 0);
    assert_eq!(reason(check_library(LIB, &large)), "too_large");
}

#[test]
fn only_a_game_in_a_folder_takes_one() {
    let app = |src: &str, image_backed| RegisteredApp {
        title_id: "PPSA01234".into(),
        title_name: String::new(),
        src: src.into(),
        image_backed,
    };
    let place = |src: &str| game_folder(Some(false), Some(&app(src, false)));
    assert_eq!(place(&format!("{SRC}/")).unwrap(), SRC);
    assert_eq!(place("/mnt/ext1/games/A").unwrap(), "/mnt/ext1/games/A");
    for image in [
        "/mnt/shadowmnt/A_0011aabb",
        "/mnt/ps5upload/A",
        "/data/a.exfat",
    ] {
        assert_eq!(reason(place(image)), "image", "{image}");
    }
    assert_eq!(
        reason(game_folder(Some(false), Some(&app("/data/x/A", true)))),
        "image"
    );
    for bad in [
        "/",
        "/data",
        "/mnt/usb0",
        "/data/../user/app",
        "/user/app/A",
        "data/x",
    ] {
        assert_eq!(reason(place(bad)), "not_a_folder", "{bad}");
    }
    assert_eq!(reason(game_folder(Some(false), None)), "not_a_folder");
    // A package wins over a folder it once was registered from; unknown is no "no".
    assert_eq!(
        reason(game_folder(Some(true), Some(&app(SRC, false)))),
        "package"
    );
    assert_eq!(reason(game_folder(None, Some(&app(SRC, false)))), "console");
}

#[test]
fn a_running_game_or_an_unknown_one_is_left_alone() {
    let list = |ids: &[&str], truncated| ps5upload_core::process_mgr::ProcessListResult {
        processes: ids
            .iter()
            .map(|id| {
                serde_json::from_value(serde_json::json!({"pid": 9, "title_id": id})).unwrap()
            })
            .collect(),
        truncated,
    };
    assert_eq!(
        not_running(&list(&["", "PPSA00001"], false), "PPSA01234"),
        Ok(())
    );
    assert_eq!(
        reason(not_running(&list(&["PPSA01234"], true), "PPSA01234")),
        "running"
    );
    for unknown in [list(&[""], true), list(&[], false)] {
        assert_eq!(
            reason(not_running(&unknown, "PPSA01234")),
            "running_unknown"
        );
    }
}

#[test]
fn shadowmounts_own_folders_for_the_game_are_looked_at() {
    let on_drive = ahead_of_fakelib("/mnt/ext0/games/A", "PPSA01234");
    for want in [
        "/mnt/ext0/games/A/fakelib2",
        "/mnt/ext0/games/backports/PPSA01234/fakelib",
        "/mnt/ext0/backports/PPSA01234/fakelib2",
        "/data/homebrew/backports/PPSA01234/fakelib",
    ] {
        assert!(on_drive.iter().any(|p| p == want), "{want}: {on_drive:?}");
    }
    assert!(!on_drive.iter().any(|p| p == "/mnt/ext0/games/A/fakelib"));
}

#[test]
fn a_library_goes_in_and_comes_out_without_a_trace() {
    let files = Fake::default();
    add(&files, SRC, LIB, b"mine", false, &ok).unwrap();
    assert_eq!(files.get(LIB).unwrap(), b"mine");
    assert_eq!(
        files.added(),
        [AddedLibrary {
            name: LIB.into(),
            size: 4,
            replaced: false,
            changed: false
        }]
    );
    remove(&files, SRC, LIB, &ok).unwrap();
    assert_eq!(
        files.state(),
        (false, vec![]),
        "the folder it made goes too"
    );
    assert_eq!(reason(remove(&files, SRC, LIB, &ok)), "not_listed");

    // A folder that was there stays, empty or not.
    let files = Fake::with(&[("libc.prx", b"c")]);
    let before = files.state();
    add(&files, SRC, LIB, b"mine", false, &ok).unwrap();
    remove(&files, SRC, LIB, &ok).unwrap();
    assert_eq!(files.state(), before);
    let files = Fake::default();
    files.dirs.borrow_mut().push(format!("{SRC}/fakelib"));
    add(&files, SRC, LIB, b"mine", false, &ok).unwrap();
    remove(&files, SRC, LIB, &ok).unwrap();
    assert_eq!(files.state(), (true, vec![]));
}

#[test]
fn a_library_that_was_there_is_kept_and_put_back() {
    let files = Fake::with(&[("LIBSCEAGC.sprx", b"the game's"), ("libc.prx", b"c")]);
    let before = files.state();
    assert_eq!(
        reason(add(&files, SRC, "libSceAgc.sprx", b"mine", false, &ok)),
        "exists"
    );
    assert_eq!(files.state(), before, "nothing was touched");
    // Another spelling is the same file on an exFAT drive: the one that is there is replaced.
    add(&files, SRC, "libSceAgc.sprx", b"mine", true, &ok).unwrap();
    assert_eq!(files.get("LIBSCEAGC.sprx").unwrap(), b"mine");
    assert!(files.get("libSceAgc.sprx").is_none());
    assert!(files.added()[0].replaced);
    // A second one of theirs over the first: the game's own is still what comes back.
    add(&files, SRC, "libSceAgc.sprx", b"mine, newer", true, &ok).unwrap();
    assert_eq!(files.added().len(), 1);
    remove(&files, SRC, "libSceAgc.sprx", &ok).unwrap();
    assert_eq!(files.state(), before);
}

#[test]
fn a_game_that_started_meanwhile_is_left_as_it_was() {
    for files in [Fake::default(), Fake::with(&[(LIB, b"old")])] {
        let before = files.state();
        let started = || refuse("running", "it runs");
        assert_eq!(
            reason(add(&files, SRC, LIB, b"mine", true, &started)),
            "running"
        );
        assert_eq!(files.state(), before);
    }
}

#[test]
fn a_game_that_started_meanwhile_keeps_its_library_until_it_is_closed() {
    let files = Fake::with(&[(LIB, b"old")]);
    add(&files, SRC, LIB, b"mine", true, &ok).unwrap();
    let before = files.state();
    let started = || refuse("running", "it runs");
    assert_eq!(reason(remove(&files, SRC, LIB, &started)), "running");
    assert_eq!(files.state(), before);
}

/// Two devices add to one game at once: the second one's read must not overwrite what is kept.
#[test]
fn another_devices_add_in_between_does_not_cost_the_original() {
    struct Between<'a>(&'a Fake, Cell<bool>);
    impl Files for Between<'_> {
        fn list(&self, dir: &str) -> Result<Option<Vec<(String, u64)>>, String> {
            self.0.list(dir)
        }
        fn hash(&self, path: &str) -> Result<String, String> {
            let h = self.0.hash(path);
            if !self.1.replace(true) {
                add(self.0, SRC, LIB, b"theirs", true, &ok).unwrap();
            }
            h
        }
        fn read(&self, path: &str, size: u64) -> Result<Vec<u8>, String> {
            self.0.read(path, size)
        }
        fn write(&self, path: &str, bytes: &[u8]) -> Result<(), String> {
            self.0.write(path, bytes)
        }
        fn rename(&self, from: &str, to: &str) -> Result<(), String> {
            self.0.rename(from, to)
        }
        fn delete(&self, path: &str) -> Result<(), String> {
            self.0.delete(path)
        }
        fn mkdir(&self, path: &str) -> Result<(), String> {
            self.0.mkdir(path)
        }
    }
    let files = Fake::with(&[(LIB, b"old")]);
    let between = Between(&files, Cell::new(false));
    assert_eq!(
        reason(add(&between, SRC, LIB, b"mine", true, &ok)),
        "console"
    );
    remove(&files, SRC, LIB, &ok).unwrap();
    assert_eq!(files.get(LIB).unwrap(), b"old");
}

#[test]
fn a_file_that_arrives_broken_never_reaches_the_game() {
    for files in [Fake::default(), Fake::with(&[("libc.prx", b"c")])] {
        let before = files.state();
        files.cut.set(true);
        assert_eq!(reason(add(&files, SRC, LIB, b"mine", true, &ok)), "console");
        assert_eq!(files.state(), before);
    }
}

/// The console goes away after every possible number of changes. The library the game loads is
/// whole, the old one or the new one; the list says which; and from there Remove, or adding again
/// and then Remove, ends where it all began.
#[test]
fn a_break_at_any_step_leaves_the_game_whole_and_can_be_undone() {
    let starts: [&[(&str, &[u8])]; 3] = [&[], &[("libc.prx", b"c")], &[(LIB, b"old")]];
    for start in starts {
        let before = Fake::with(start).state();
        let old = start
            .iter()
            .find(|(n, _)| *n == LIB)
            .map(|(_, b)| b.to_vec());
        for steps in 0..8 {
            let files = Fake::with(start);
            files.left.set(Some(steps));
            let done = add(&files, SRC, LIB, b"mine", true, &ok);
            files.left.set(None);
            let now = files.get(LIB);
            assert!(
                now == old || now.as_deref() == Some(&b"mine"[..]),
                "{steps}"
            );
            let listed = files.added();
            assert_eq!(listed.len(), usize::from(now != old), "{steps}");
            assert!(listed.iter().all(|l| !l.changed));
            assert!(done.is_err() || now != old);
            if now == old {
                add(&files, SRC, LIB, b"mine", true, &ok).unwrap();
            }
            remove(&files, SRC, LIB, &ok).unwrap();
            let after = files.state();
            assert_eq!(after.1, before.1, "{steps}");

            // And a Remove that breaks, done again.
            let files = Fake::with(start);
            add(&files, SRC, LIB, b"mine", true, &ok).unwrap();
            files.left.set(Some(steps));
            let first = remove(&files, SRC, LIB, &ok);
            files.left.set(None);
            if first.is_err() {
                let now = files.get(LIB);
                assert!(
                    now == old || now.as_deref() == Some(&b"mine"[..]),
                    "{steps}"
                );
                let _ = remove(&files, SRC, LIB, &ok);
            }
            assert_eq!(files.get(LIB), old, "{steps}");
            assert!(files.added().is_empty(), "{steps}");
        }
    }
}

#[test]
fn a_rename_whose_answer_was_lost_counts() {
    let files = Fake::with(&[(LIB, b"old")]);
    files.lose_rename_answer.set(true);
    add(&files, SRC, LIB, b"mine", true, &ok).unwrap();
    assert_eq!(files.added().len(), 1);
    files.lose_rename_answer.set(true);
    remove(&files, SRC, LIB, &ok).unwrap();
    assert_eq!(files.get(LIB).unwrap(), b"old");
}

/// The rename happened, and neither it nor the look after it was answered: reported as failed, and
/// still known as theirs, with the original kept.
#[test]
fn a_change_nobody_could_confirm_is_not_forgotten() {
    for start in [&[][..], &[(LIB, &b"old"[..])]] {
        let files = Fake::with(start);
        let before = files.state();
        files.lose_rename_answer.set(true);
        files.lose_hash.set(true);
        assert!(add(&files, SRC, LIB, b"mine", true, &ok).is_err());
        assert_eq!(files.added().len(), 1);
        remove(&files, SRC, LIB, &ok).unwrap();
        assert_eq!(files.state(), before);
    }
}

#[test]
fn what_something_else_put_there_since_is_not_touched() {
    let files = Fake::with(&[(LIB, b"old")]);
    add(&files, SRC, LIB, b"mine", true, &ok).unwrap();
    let live = format!("{SRC}/fakelib/{LIB}");
    files
        .files
        .borrow_mut()
        .insert(live.clone(), b"a backport's".to_vec());
    assert!(files.added()[0].changed);
    let before = files.state();
    assert_eq!(reason(remove(&files, SRC, LIB, &ok)), "changed");
    assert_eq!(
        reason(add(&files, SRC, LIB, b"again", true, &ok)),
        "changed"
    );
    assert_eq!(files.state(), before);
    // Gone altogether: the one from before comes back.
    files.files.borrow_mut().remove(&live);
    assert!(files.added()[0].changed);
    remove(&files, SRC, LIB, &ok).unwrap();
    assert_eq!(files.state().1, [(LIB.to_string(), b"old".to_vec())]);
}

#[test]
fn a_list_that_cannot_be_read_is_not_written_over() {
    let files = Fake::with(&[(RECORD, b"{half")]);
    let before = files.state();
    assert_eq!(reason(add(&files, SRC, LIB, b"mine", true, &ok)), "console");
    assert_eq!(reason(remove(&files, SRC, LIB, &ok)), "console");
    assert_eq!(files.state(), before);
    // A name in it that leads out of the folder is dropped.
    let planted =
        br#"{"made_folder":false,"libraries":[{"name":"../eboot.prx","size":1,"hashes":[]}]}"#;
    let files = Fake::with(&[(RECORD, planted)]);
    assert!(files.added().is_empty());
    assert_eq!(
        reason(remove(&files, SRC, "../eboot.prx", &ok)),
        "not_listed"
    );
}
