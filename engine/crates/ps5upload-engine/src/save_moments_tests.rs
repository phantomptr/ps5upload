use super::*;
use std::cell::RefCell;

const META: &str = "/user/home/1e24b13c/savedata_prospero_meta/user/PPSA01474";
const SHOTS: &str = "/user/av_contents/photo/NPXS40087";

/// A details file as the console writes it: a PSF with these text entries.
fn sfo(entries: &[(&str, &str)]) -> Vec<u8> {
    let (mut keys, mut data, mut index) = (Vec::new(), Vec::new(), Vec::new());
    for (k, v) in entries {
        index.extend((keys.len() as u16).to_le_bytes());
        index.extend(0x0204u16.to_le_bytes());
        index.extend((v.len() as u32 + 1).to_le_bytes());
        index.extend(128u32.to_le_bytes());
        index.extend((data.len() as u32).to_le_bytes());
        keys.extend(k.as_bytes());
        keys.push(0);
        data.extend(v.as_bytes());
        data.resize(data.len().div_ceil(128) * 128 + 128, 0);
    }
    let at = 20 + index.len() as u32;
    let mut out = b"\0PSF\x01\x01\0\0".to_vec();
    out.extend(at.to_le_bytes());
    out.extend((at + keys.len() as u32).to_le_bytes());
    out.extend((entries.len() as u32).to_le_bytes());
    out.extend(index);
    out.extend(keys);
    out.extend(data);
    out
}

fn png(w: u32, h: u32, shade: u8) -> Vec<u8> {
    let mut out = Vec::new();
    image::RgbaImage::from_pixel(w, h, image::Rgba([shade, 40, 90, 255]))
        .write_to(&mut std::io::Cursor::new(&mut out), image::ImageFormat::Png)
        .unwrap();
    out
}

/// A folder of this test's own, gone when it ends.
struct Scratch(PathBuf);

impl Scratch {
    fn new(what: &str) -> Self {
        let d = std::env::temp_dir().join(format!("ps5up-moments-{what}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(&d).unwrap();
        Self(d)
    }
}

impl Drop for Scratch {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

#[derive(Default)]
struct Fake {
    files: BTreeMap<String, (Vec<u8>, i64)>,
    shots: Vec<ScreenshotEntry>,
    played: Option<u64>,
    read: RefCell<Vec<String>>,
}

impl Fake {
    fn with(mut self, path: &str, bytes: Vec<u8>, mtime: i64) -> Self {
        self.files.insert(path.into(), (bytes, mtime));
        self
    }
    fn shot(mut self, path: &str, mtime: i64) -> Self {
        self.shots.push(ScreenshotEntry {
            path: path.into(),
            size: 1_000_000,
            mtime,
        });
        self
    }
}

impl Look for Fake {
    fn files(&self, dir: &str) -> Vec<Found> {
        self.files
            .iter()
            .filter_map(|(p, (b, mtime))| {
                let name = p.strip_prefix(dir)?.strip_prefix('/')?;
                (!name.contains('/')).then(|| Found {
                    name: name.into(),
                    size: b.len() as u64,
                    mtime: *mtime,
                })
            })
            .collect()
    }
    fn read(&self, path: &str, max: u64) -> Option<Vec<u8>> {
        self.read.borrow_mut().push(path.into());
        let (b, _) = self.files.get(path)?;
        (b.len() as u64 <= max).then(|| b.clone())
    }
    fn screenshots(&self) -> Vec<ScreenshotEntry> {
        self.shots.clone()
    }
    fn play_secs(&self, _title: &str) -> Option<u64> {
        self.played
    }
}

fn entry(path: &str, mtime: i64) -> SaveEntry {
    SaveEntry {
        title_id: path.rsplit('/').next().unwrap().into(),
        user_id: 0x1e24_b13c,
        path: path.into(),
        size: 1,
        mtime,
        kind: "ps5".into(),
    }
}

fn save(mtime: i64) -> SaveEntry {
    entry("/user/home/1e24b13c/savedata_prospero/PPSA01474", mtime)
}

#[test]
fn a_save_says_what_the_game_wrote_last_not_its_settings() {
    let prefs = sfo(&[
        ("MAINTITLE", "User Preferences"),
        ("SAVEDATA_DIRECTORY", "i29-prefs"),
        ("SUBTITLE", ""),
    ]);
    let auto = sfo(&[
        ("DETAIL", ""),
        ("MAINTITLE", "Slot 1 [Auto] Find Clank"),
        ("SAVEDATA_DIRECTORY", "i29slot0-s-autosave"),
        ("SUBTITLE", "Follow the Phantom"),
    ]);
    let at = Fake {
        played: Some(5400),
        ..Fake::default()
    }
    .with(&format!("{META}/sce_bu_i29-prefs.sfo"), prefs, 100)
    .with(&format!("{META}/sce_bu_i29slot0-s-autosave.sfo"), auto, 500)
    .with(
        &format!("{META}/sce_bu_sce_sdmemory.sfo"),
        sfo(&[("MAINTITLE", "x")]),
        900,
    )
    .with(
        &format!("{META}/i29slot0-s-autosave_icon0.png"),
        png(960, 540, 7),
        500,
    );
    let (m, picture) = look(&at, &save(500));
    assert_eq!(
        m.words.as_deref(),
        Some("Slot 1 [Auto] Find Clank · Follow the Phantom")
    );
    assert_eq!((m.play_secs, m.saved_at), (Some(5400), 500));
    assert!(
        !m.screenshot,
        "the icon stands in when there is no screenshot"
    );
    let bytes = picture.unwrap();
    let img = image::load_from_memory(&bytes).unwrap();
    assert_eq!((img.width(), img.height()), (480, 270));
}

/// What real games put there on 13.60 that tells a person nothing.
#[test]
fn placeholders_and_file_names_are_not_words() {
    let of = |main: &str, sub: &str, detail: &str, dir: &str| {
        words_of(&sfo(&[
            ("DETAIL", detail),
            ("MAINTITLE", main),
            ("SAVEDATA_DIRECTORY", dir),
            ("SUBTITLE", sub),
        ]))
    };
    assert_eq!(of("SaveSlot_0", "", "", "SaveSlot0"), None);
    assert_eq!(of("Saved Data", "", "", "SAVEDATA00"), None);
    assert_eq!(
        of("LHP1MetaData", "DEFAULTSAVE", "DEFAULTSAVE", "LHP1MetaData"),
        None
    );
    assert_eq!(
        of(
            "LEGO® Harry Potter™: Years 1-4",
            "DEFAULTSAVE",
            "DEFAULTSAVE",
            "HP1Slot0"
        )
        .as_deref(),
        Some("LEGO® Harry Potter™: Years 1-4")
    );
    assert_eq!(
        of("Autosave", "Autosave (Offline)", "", "KntSlotSaveFile-0").as_deref(),
        Some("Autosave · Autosave (Offline)")
    );
    assert_eq!(
        of("Saved Data", "第3章\n 12:30", "", "S").as_deref(),
        Some("第3章 12:30")
    );
    assert_eq!(words_of(b"not a details file"), None);
    let long = of(&"é".repeat(500), "", "", "S").unwrap();
    assert_eq!(long.chars().count(), WORDS_MAX);
}

#[test]
fn a_screenshot_of_the_game_from_around_then_is_the_picture() {
    let near = format!("{SHOTS}/PPSA01474/084/near.jpg");
    let small = near.replace("/photo/", "/thumbnails/photo/") + ".jpeg";
    let at = Fake::default()
        .with(&small, png(320, 180, 200), 0)
        .shot(&format!("{SHOTS}/PPSA01474/001/yesterday.jpg"), 10_000)
        .shot(&format!("{SHOTS}/PPSA99999/002/another-game.jpg"), 99_990)
        .shot(&format!("{SHOTS}/PPSA01474/003/much-later.jpg"), 103_000)
        .shot(&near, 98_000);
    let (m, picture) = look(&at, &save(100_000));
    assert!(m.screenshot && picture.is_some());
    assert_eq!(
        *at.read.borrow(),
        vec![small],
        "only the small copy is read"
    );
}

#[test]
fn an_hdr_screenshot_is_never_read_and_the_icon_stands_in() {
    let at = Fake::default()
        .with(
            &format!("{META}/a.sfo"),
            sfo(&[("MAINTITLE", "Chapter 3")]),
            90,
        )
        .with(&format!("{META}/sce_bu_a_icon0.png"), png(64, 64, 1), 90)
        .shot(&format!("{SHOTS}/PPSA01474/084/hdr.jxr"), 100);
    let (m, picture) = look(&at, &save(100));
    assert!(picture.is_some() && !m.screenshot);
    assert!(at.read.borrow().iter().all(|p| !p.contains("av_contents")));
}

#[test]
fn an_emulators_save_has_no_details_folder() {
    assert_eq!(details_dir("/data/emu/memcards"), None);
    assert_eq!(details_dir("PPSA01474"), None);
    assert_eq!(
        details_dir("/user/home/1e24b13c/savedata/CUSA00001").as_deref(),
        Some("/user/home/1e24b13c/savedata_meta/user/CUSA00001")
    );
}

#[test]
fn a_picture_is_kept_once_and_goes_with_the_last_backup_that_shows_it() {
    let dir = Scratch::new("pictures");
    let d = dir.0.join("save-moments");
    let m = |at| Moment {
        saved_at: at,
        ..Moment::default()
    };
    keep(&d, "a.zip", m(1), Some(vec![1, 2, 3])).unwrap();
    keep(&d, "b.zip", m(2), Some(vec![1, 2, 3])).unwrap();
    let pictures = || {
        let mut v: Vec<String> = std::fs::read_dir(&d)
            .unwrap()
            .map(|e| e.unwrap().file_name().to_string_lossy().into_owned())
            .filter(|n| n != "index.json")
            .collect();
        v.sort();
        v
    };
    let index = read_index(&d);
    assert_eq!(index["a.zip"].picture, index["b.zip"].picture);
    assert_eq!(pictures().len(), 1);
    assert!(is_picture(&pictures()[0]));
    keep(&d, "a.zip", m(3), Some(vec![4])).unwrap();
    assert_eq!(pictures().len(), 2);
    keep(&d, "b.zip", m(4), None).unwrap();
    assert_eq!(pictures().len(), 1, "nothing names the first any more");
}

#[test]
fn the_oldest_are_forgotten_past_the_limit() {
    let dir = Scratch::new("limit");
    let mut index = Index::new();
    for i in 0..KEEP {
        index.insert(
            format!("{i}.zip"),
            Moment {
                saved_at: 10 + i as i64,
                ..Moment::default()
            },
        );
    }
    local::save_to(&dir.0.join("index.json"), &index).unwrap();
    let new = Moment {
        saved_at: 99_999,
        ..Moment::default()
    };
    keep(&dir.0, "new.zip", new, None).unwrap();
    let index = read_index(&dir.0);
    assert_eq!(index.len(), KEEP);
    assert!(index.contains_key("new.zip") && !index.contains_key("0.zip"));
}

#[test]
fn only_names_made_here_are_pictures() {
    let ok = format!("{}.jpg", "0a".repeat(16));
    assert!(is_picture(&ok));
    for bad in [
        "index.json",
        "../save-backup.json",
        &format!("{}.jpg.part", "0a".repeat(16)),
        &format!("{}/x.jpg", "0a".repeat(15)),
        &format!("{}.JPG", "0a".repeat(16)),
        &format!("{}.html", "0a".repeat(16)),
    ] {
        assert!(!is_picture(bad), "{bad}");
    }
}

#[test]
fn a_backup_lists_as_before_with_its_moment_beside() {
    let backup = |file: &str| BackupFile {
        file: file.into(),
        title_id: "PPSA01474".into(),
        user_id: 1,
        stamp: "2026-12-22_010203".into(),
        size: 5,
        tag: None,
        made_on: None,
    };
    let index = Index::from([(
        "a.zip".to_string(),
        Moment {
            words: Some("Chapter 3".into()),
            saved_at: 7,
            ..Moment::default()
        },
    )]);
    let v = serde_json::to_value(told(vec![backup("a.zip"), backup("b.zip")], &index)).unwrap();
    assert_eq!(v[0]["file"], "a.zip");
    assert_eq!(
        v[0]["moment"],
        serde_json::json!({"words": "Chapter 3", "saved_at": 7})
    );
    assert!(v[1].get("moment").is_none());
}
