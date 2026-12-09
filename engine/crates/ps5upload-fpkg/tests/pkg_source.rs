//! A package this crate builds reads back, through `pkg_source`, as the folder it was built from:
//! every layout the builder writes, names, sizes, bytes (whole and by range) and empty
//! directories. Packages it cannot read are refused with the reason in plain words.

use std::path::{Path, PathBuf};

use ps5upload_fpkg::build::{self, BuildRequest};
use ps5upload_fpkg::crypto::DEFAULT_PASSCODE;
use ps5upload_fpkg::inner::MetaCodec;
use ps5upload_fpkg::kraken::Level;
use ps5upload_fpkg::pkg_source::{self, PkgSource};
use ps5upload_fpkg::source::{self, SourceTree};
use ps5upload_fpkg::{inner, plan, ImageMode};

const CONTENT_ID: &str = "UP0000-PPSA04690_00-PKGSOURCETEST000";

struct TempDir(PathBuf);

impl TempDir {
    fn new(name: &str) -> Self {
        let dir =
            crate::test_tmp::temp_path(format!("fpkg-pkgsource-{}-{name}", std::process::id()));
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

/// Bytes that are neither all one value nor random: some runs compress, some do not.
fn pattern(len: usize, seed: u32) -> Vec<u8> {
    let mut x = seed.wrapping_mul(2_654_435_761).max(1);
    (0..len)
        .map(|i| {
            if (i / 4096) % 3 == 0 {
                (i % 7) as u8
            } else {
                x ^= x << 13;
                x ^= x >> 17;
                x ^= x << 5;
                x as u8
            }
        })
        .collect()
}

/// A small game: a module, the `sce_sys` files the container takes over, a 0-byte file, a file
/// over several 256 KiB blocks, nested directories and two empty ones (one nested).
fn write_game(root: &Path, big: usize) {
    let put = |path: &str, data: &[u8]| {
        let full = root.join(path);
        std::fs::create_dir_all(full.parent().unwrap()).unwrap();
        std::fs::write(full, data).unwrap();
    };
    put("eboot.bin", &pattern(5000, 1));
    put(
        "sce_sys/param.json",
        format!(
            "{{\"contentId\":\"{CONTENT_ID}\",\"contentVersion\":\"01.001.000\",\"titleId\":\"PPSA04690\",\"applicationCategoryType\":0,\"attributePub\":0,\"applicationDrmType\":\"standard\"}}"
        )
        .as_bytes(),
    );
    put("sce_sys/icon0.png", &pattern(3000, 2));
    put("sce_sys/pic0.png", &pattern(7000, 3));
    put("sce_sys/trophy2/trophy00.ucp", &pattern(900, 4));
    put("data/zero.bin", &[]);
    put("data/big.bin", &pattern(big, 5));
    put("data/nested/deep/leaf.txt", b"a leaf three levels down\n");
    put("data/nested/odd.bin", &pattern(65_537, 6));
    std::fs::create_dir_all(root.join("data/empty")).unwrap();
    std::fs::create_dir_all(root.join("data/nested/hollow")).unwrap();
}

fn request(src: &Path, out: &Path) -> BuildRequest {
    let mut r = BuildRequest::new(src, out);
    r.time = Some((1_700_000_000, 0));
    r.seed = Some([0x5A; 16]);
    // Pinned against the environment's overrides, so each test builds exactly what it names.
    r.kraken = true;
    r.level = Level::Balanced;
    r.metadata_codec = MetaCodec::Stored;
    r.image_mode = ImageMode::PlaintextNoAuth;
    r.firmware = None;
    // One chunk: these read the folder back file for file. The PlayGo placeholders a game
    // build adds have their own test.
    r.playgo_chunks = ps5upload_fpkg::playgo::DEFAULT_CHUNKS;
    r
}

fn build(req: &BuildRequest) -> PathBuf {
    let report = build::build(req, &mut |_| {}).unwrap();
    assert!(report.verify.ok(), "{}", report.verify);
    report.path
}

/// The package's tree is the source's: the same files (plus the keystone the build generates),
/// the same bytes — whole, by odd ranges and read in odd-sized pieces — and the same empty
/// directories. `param.json` is the one file the build rewrites, so it is compared by content id.
fn assert_matches_source(tree: &mut dyn SourceTree, src: &Path) {
    let (mut want, want_empty) = source::scan_tree(src).unwrap();
    want.push(source::SourceFile {
        path: plan::KEYSTONE.to_string(),
        size: plan::KEYSTONE_LEN,
    });
    want.sort_by(|a, b| a.path.cmp(&b.path));
    let got: Vec<_> = tree.files().to_vec();
    let names = |v: &[source::SourceFile]| v.iter().map(|f| f.path.clone()).collect::<Vec<_>>();
    assert_eq!(names(&got), names(&want), "file names");
    assert_eq!(tree.empty_dirs(), &want_empty[..], "empty directories");

    for f in &got {
        let data = tree.read(&f.path).unwrap();
        assert_eq!(data.len() as u64, f.size, "{} size", f.path);
        if f.path == "sce_sys/param.json" {
            assert_eq!(source::content_id(&data).as_deref(), Some(CONTENT_ID));
            continue;
        }
        let expected = if f.path == plan::KEYSTONE {
            inner::keystone(DEFAULT_PASSCODE).to_vec()
        } else {
            std::fs::read(src.join(&f.path)).unwrap()
        };
        assert_eq!(data.len(), expected.len(), "{} size", f.path);
        assert!(data == expected, "{} bytes", f.path);

        // Odd ranges: a byte in, across 64 KiB and 256 KiB boundaries, and past the end.
        let n = expected.len() as u64;
        for (off, len) in [
            (1u64, 3usize),
            (n.saturating_sub(5), 11),
            (65_535, 70_001),
            (262_141, 7),
            (n, 10),
            (n + 100, 10),
        ] {
            let got = tree.read_range(&f.path, off, len).unwrap();
            let a = (off as usize).min(expected.len());
            let b = (a + len).min(expected.len());
            assert!(got == expected[a..b], "{} range {off}+{len}", f.path);
        }
        let mut pieced = Vec::new();
        while (pieced.len() as u64) < n {
            pieced.extend(
                tree.read_range(&f.path, pieced.len() as u64, 100_003)
                    .unwrap(),
            );
        }
        assert!(pieced == expected, "{} read in pieces", f.path);
    }
}

fn round_trip(name: &str, adjust: impl FnOnce(&mut BuildRequest)) -> String {
    let src = TempDir::new(&format!("{name}-src"));
    let out = TempDir::new(&format!("{name}-out"));
    write_game(src.path(), 700 * 1024);
    let mut req = request(src.path(), out.path());
    adjust(&mut req);
    let pkg = build(&req);
    let mut tree = source::open(&pkg).unwrap();
    assert_matches_source(tree.as_mut(), src.path());
    tree.describe()
}

/// The `playgo-chunk.dat` a package carries in its container.
fn packaged_chunk_table(pkg: &Path) -> Vec<u8> {
    use ps5upload_fpkg::{cnt, fih, PkgFile};
    let mut file = PkgFile::open(pkg).unwrap();
    let head = file.read_at(0, fih::HEADER_LEN).unwrap();
    let container = cnt::read(&mut file, fih::parse(&head).unwrap().cnt_offset).unwrap();
    let entry = container.entry(cnt::ids::PLAYGO_CHUNK).unwrap();
    container.payload(entry).to_vec()
}

/// A game with no PlayGo chunk table of its own (Uncharted, #1122) gets 100 chunks: a 1 MiB
/// placeholder of zeros per chunk past 0, stored raw on 64 KiB units of its own after the
/// game's data, which chunk 0 owns. The package reads back as its folder plus the placeholders,
/// and costs 99 MiB more than the one-chunk package. A dump's own table asking for 120 gets 120.
#[test]
fn a_game_without_a_chunk_table_gets_a_hundred_chunks_with_placeholders() {
    use ps5upload_fpkg::cnt_write::SCENARIO_LANGUAGES;
    use ps5upload_fpkg::playgo::{self, AUTO_CHUNKS, PLACEHOLDER_LEN};
    let src = TempDir::new("hundred-src");
    write_game(src.path(), 700 * 1024);
    let one_out = TempDir::new("hundred-one");
    let one = build(&request(src.path(), one_out.path()));
    let out = TempDir::new("hundred-out");
    let mut req = request(src.path(), out.path());
    req.playgo_chunks = AUTO_CHUNKS;
    let pkg = build(&req);

    // The chunk table: 100 chunks; the game and the tail in chunk 0, each placeholder alone in
    // its own chunk, whole 64 KiB units, back to back; a language per chunk for the game's 31.
    let d = packaged_chunk_table(&pkg);
    let u16_at = |at: usize| u16::from_le_bytes(d[at..at + 2].try_into().unwrap());
    let u32_at = |at: usize| u32::from_le_bytes(d[at..at + 4].try_into().unwrap()) as usize;
    let u64_at = |at: usize| u64::from_le_bytes(d[at..at + 8].try_into().unwrap());
    assert_eq!(playgo::source_chunk_count(&d), Some(100));
    assert_eq!(u16_at(0x20), 101, "an mchunk per chunk and the tail");
    let mchunk = |i: usize| {
        (
            u64_at(u32_at(0xD8) + i * 16),
            u64_at(u32_at(0xD8) + i * 16 + 8),
        )
    };
    let (_, game_len) = mchunk(0);
    assert!(game_len > 0 && game_len.is_multiple_of(ps5upload_fpkg::BLOCK));
    for k in 1..100 {
        let (at, len) = mchunk(k);
        assert_eq!(
            len, PLACEHOLDER_LEN,
            "chunk {k} holds its placeholder, stored raw"
        );
        assert_eq!(at, game_len + (k as u64 - 1) * PLACEHOLDER_LEN, "chunk {k}");
    }
    let attrs = u32_at(0xC0);
    assert_eq!(u64_at(attrs + 0x20 + 0x10), 1 << 63, "chunk 1 is ja-JP's");
    assert_eq!(
        u64_at(attrs + 31 * 0x20 + 0x10),
        1 << 33,
        "chunk 31 is uk-UA's"
    );
    assert_eq!(u64_at(attrs + 32 * 0x20 + 0x10), 0xFFFF_FFFE_0000_0000);
    assert_eq!(playgo::language_mask(&d), Some(0xFFFF_FFFE_0000_0000));
    assert_eq!(u16_at(u32_at(0xE0) + 0x14), 100, "every chunk initial");

    // Read back: the folder, plus 99 placeholders of zeros.
    let mut tree = source::open(&pkg).unwrap();
    let names = playgo::placeholders(100, &SCENARIO_LANGUAGES);
    let mut held: Vec<String> = tree
        .files()
        .iter()
        .filter(|f| playgo::is_placeholder(&f.path))
        .inspect(|f| assert_eq!(f.size, PLACEHOLDER_LEN, "{}", f.path))
        .map(|f| f.path.clone())
        .collect();
    held.sort();
    let mut want = names.clone();
    want.sort();
    assert_eq!(held, want);
    for path in &names {
        let data = tree.read(path).unwrap();
        assert!(data.len() as u64 == PLACEHOLDER_LEN && data.iter().all(|b| *b == 0));
    }
    let (game, _) = source::scan_tree(src.path()).unwrap();
    for f in &game {
        if f.path == "sce_sys/param.json" {
            continue;
        }
        let data = tree.read(&f.path).unwrap();
        assert!(
            data == std::fs::read(src.path().join(&f.path)).unwrap(),
            "{}",
            f.path
        );
    }
    assert_eq!(
        tree.files().len(),
        game.len() + 1 + names.len(),
        "the game, the keystone and the placeholders"
    );

    // The size: 99 MiB of placeholders, and at most a unit of padding before the first.
    let size = |p: &Path| std::fs::metadata(p).unwrap().len();
    let extra = size(&pkg) - size(&one);
    assert!(
        (99 * PLACEHOLDER_LEN..99 * PLACEHOLDER_LEN + (1 << 20)).contains(&extra),
        "{extra} more bytes"
    );

    // A package of that package is the same game: its placeholders give way to new ones.
    let again_out = TempDir::new("hundred-again");
    let again = build(&BuildRequest {
        playgo_chunks: AUTO_CHUNKS,
        ..request(&pkg, again_out.path())
    });
    assert_eq!(
        playgo::source_chunk_count(&packaged_chunk_table(&again)),
        Some(100)
    );

    // A dump whose own table asks for 120 chunks gets 120.
    let own = TempDir::new("hundred-own");
    write_game(own.path(), 64 * 1024);
    let chunks: Vec<Vec<u32>> = (0..120).map(|k| vec![k]).collect();
    let mchunks: Vec<(u64, u64)> = (0..120).map(|k| (k * 0x10000, 0x10000)).collect();
    std::fs::write(
        own.path().join("sce_sys/playgo-chunk.dat"),
        playgo::chunk_dat(CONTENT_ID, &chunks, &mchunks, true),
    )
    .unwrap();
    let own_out = TempDir::new("hundred-own-out");
    let built = build(&BuildRequest {
        playgo_chunks: AUTO_CHUNKS,
        ..request(own.path(), own_out.path())
    });
    let d = packaged_chunk_table(&built);
    assert_eq!(playgo::source_chunk_count(&d), Some(120));
    let mut tree = source::open(&built).unwrap();
    let held = tree
        .files()
        .iter()
        .filter(|f| playgo::is_placeholder(&f.path))
        .count();
    assert_eq!(held, 119);
    assert!(tree
        .read("playgo-chunks/119.bin")
        .unwrap()
        .iter()
        .all(|b| *b == 0));
}

/// A game's own chunk table with `n` chunks and two play modes, as Uncharted: Legacy of Thieves
/// declares them (scenario 0 chunks `0..split`, scenario 1 chunk 0 and `split..n`, the second
/// one the default), with mchunks of its own image.
fn two_mode_chunk_table(n: u16, split: u16) -> Vec<u8> {
    let chunks: Vec<Vec<u32>> = (0..u32::from(n)).map(|k| vec![k]).collect();
    let mchunks: Vec<(u64, u64)> = (0..u64::from(n)).map(|k| (k << 22, 1 << 22)).collect();
    let mut d = ps5upload_fpkg::playgo::chunk_dat(CONTENT_ID, &chunks, &mchunks, true);
    let put =
        |d: &mut Vec<u8>, at: usize, bytes: &[u8]| d[at..at + bytes.len()].copy_from_slice(bytes);
    let scenarios_at = u32::from_le_bytes(d[0xE0..0xE4].try_into().unwrap()) as usize;
    d.truncate(scenarios_at);
    let first: Vec<u16> = (0..split).collect();
    let second: Vec<u16> = std::iter::once(0).chain(split..n).collect();
    let mut attrs = vec![0u8; 0x40];
    for (i, (len, at, label)) in [
        (first.len(), 0u32, 0u32),
        (second.len(), first.len() as u32 * 2, 7),
    ]
    .into_iter()
    .enumerate()
    {
        attrs[i * 0x20] = 0x21;
        put(&mut attrs, i * 0x20 + 0x14, &1u16.to_le_bytes());
        put(&mut attrs, i * 0x20 + 0x16, &(len as u16).to_le_bytes());
        put(&mut attrs, i * 0x20 + 0x18, &at.to_le_bytes());
        put(&mut attrs, i * 0x20 + 0x1C, &label.to_le_bytes());
    }
    let ids: Vec<u8> = first
        .iter()
        .chain(&second)
        .flat_map(|k| k.to_le_bytes())
        .collect();
    for (i, part) in [&attrs[..], &ids[..], &b"Main\0\0\0Bonus\0"[..]]
        .iter()
        .enumerate()
    {
        let at = d.len() as u32;
        put(&mut d, 0xC0 + (4 + i) * 8, &at.to_le_bytes());
        put(
            &mut d,
            0xC4 + (4 + i) * 8,
            &(part.len() as u32).to_le_bytes(),
        );
        d.extend_from_slice(part);
        d.resize(d.len().next_multiple_of(16), 0);
    }
    put(&mut d, 0x0E, &2u16.to_le_bytes());
    put(&mut d, 0x14, &1u16.to_le_bytes());
    let total = d.len() as u32;
    put(&mut d, 0x10, &total.to_le_bytes());
    d
}

/// The package's own PlayGo scenario document.
fn packaged_scenario(pkg: &Path) -> Vec<u8> {
    use ps5upload_fpkg::{cnt, fih, PkgFile};
    let mut file = PkgFile::open(pkg).unwrap();
    let head = file.read_at(0, fih::HEADER_LEN).unwrap();
    let container = cnt::read(&mut file, fih::parse(&head).unwrap().cnt_offset).unwrap();
    let entry = container.entry(cnt::ids::PLAYGO_SCENARIO_JSON).unwrap();
    container.payload(entry).to_vec()
}

/// A game with two play modes (Uncharted 4 and The Lost Legacy, #1122) keeps its own
/// `playgo-scenario.json` and its own chunks and scenarios, a placeholder in each chunk past 0,
/// in both writers. Without its chunk table it gets the generated layout, and says why.
#[test]
fn a_game_with_two_play_modes_keeps_its_own_playgo_layout() {
    use ps5upload_fpkg::playgo::{self, OwnLayout, AUTO_CHUNKS, PLACEHOLDER_LEN};
    const SCENARIO: &str = r#"{"scenarioCount":2,"scenarioDefaultId":1,"scenarioDefaultLanguage":"en-US","scenarios":[{"id":0,"type":"playmode","en-US":{"title":"Main"}},{"id":1,"type":"playmode","en-US":{"title":"Bonus"}}],"chunkDefaultLanguage":"en-US","chunkSupportedLanguages":["en-US"]}"#;
    let src = TempDir::new("modes-src");
    write_game(src.path(), 300 * 1024);
    let own_table = two_mode_chunk_table(7, 4);
    std::fs::write(src.path().join("sce_sys/playgo-chunk.dat"), &own_table).unwrap();
    std::fs::write(src.path().join("sce_sys/playgo-scenario.json"), SCENARIO).unwrap();
    let own = OwnLayout::parse(&own_table).unwrap();

    for kraken in [true, false] {
        let out = TempDir::new(&format!("modes-out-{kraken}"));
        let mut req = request(src.path(), out.path());
        req.playgo_chunks = AUTO_CHUNKS;
        req.kraken = kraken;
        let mut lines = Vec::new();
        let report = build::build_in_memory(&req, &mut |l| lines.push(l.to_string())).unwrap();
        assert!(report.verify.ok(), "{}", report.verify);
        assert!(
            lines
                .iter()
                .any(|l| l.contains("keeping the game's own 2 play modes and 7 chunks")),
            "{lines:?}"
        );
        let pkg = report.path;
        assert_eq!(packaged_scenario(&pkg), SCENARIO.as_bytes());
        let d = packaged_chunk_table(&pkg);
        let kept = OwnLayout::parse(&d).unwrap();
        assert_eq!(kept.scenarios, own.scenarios);
        assert_eq!(kept.default_scenario(), 1);
        assert_eq!(playgo::source_chunk_count(&d), Some(7));
        // Each chunk past 0 is its placeholder, after the game's data.
        let u32_at = |at: usize| u32::from_le_bytes(d[at..at + 4].try_into().unwrap()) as usize;
        let u64_at = |at: usize| u64::from_le_bytes(d[at..at + 8].try_into().unwrap());
        let game_len = u64_at(u32_at(0xD8) + 8);
        for k in 1..7 {
            assert_eq!(
                u64_at(u32_at(0xD8) + k * 16 + 8),
                PLACEHOLDER_LEN,
                "chunk {k}"
            );
            assert_eq!(
                u64_at(u32_at(0xD8) + k * 16),
                game_len + (k as u64 - 1) * PLACEHOLDER_LEN
            );
        }
        let mut tree = source::open(&pkg).unwrap();
        let held: Vec<String> = tree
            .files()
            .iter()
            .filter(|f| playgo::is_placeholder(&f.path))
            .map(|f| f.path.clone())
            .collect();
        assert_eq!(held.len(), 6);
        assert!(tree
            .read("playgo-chunks/006.bin")
            .unwrap()
            .iter()
            .all(|b| *b == 0));
    }

    // No chunk table: the generated layout (one play mode, 100 chunks), with the reason.
    std::fs::remove_file(src.path().join("sce_sys/playgo-chunk.dat")).unwrap();
    let out = TempDir::new("modes-fallback");
    let mut req = request(src.path(), out.path());
    req.playgo_chunks = AUTO_CHUNKS;
    let mut lines = Vec::new();
    let report = build::build(&req, &mut |l| lines.push(l.to_string())).unwrap();
    assert!(
        lines
            .iter()
            .any(|l| l.contains("no sce_sys/playgo-chunk.dat; packaging one play mode")),
        "{lines:?}"
    );
    assert_eq!(
        playgo::source_chunk_count(&packaged_chunk_table(&report.path)),
        Some(100)
    );
    let v: serde_json::Value = serde_json::from_slice(&packaged_scenario(&report.path)).unwrap();
    assert_eq!(v["scenarioCount"], 1);
}

#[test]
fn a_kraken_package_at_each_level_reads_back_as_its_folder() {
    for level in [Level::Fast, Level::Balanced, Level::Smallest] {
        let described = round_trip(&format!("kraken-{level:?}"), |r| r.level = level);
        assert!(described.contains("Kraken block layout"), "{described}");
    }
}

#[test]
fn a_stored_block_package_reads_back_as_its_folder() {
    let described = round_trip("blocks-stored", |r| r.level = Level::Stored);
    assert!(described.contains("stored block layout"), "{described}");
}

#[test]
fn a_flat_package_reads_back_with_either_metadata_codec() {
    let described = round_trip("flat-stored", |r| r.kraken = false);
    assert!(described.contains("flat layout"), "{described}");
    let described = round_trip("flat-zlib", |r| {
        r.kraken = false;
        r.metadata_codec = MetaCodec::Zlib;
    });
    assert!(described.contains("zlib metadata"), "{described}");
}

#[test]
fn a_native_package_with_the_debug_passcode_reads_back() {
    round_trip("native-blocks", |r| r.image_mode = ImageMode::Native);
    round_trip("native-flat", |r| {
        r.image_mode = ImageMode::Native;
        r.kraken = false;
    });
}

/// A native package made with any other passcode cannot be opened with the debug one, which is
/// what a retail package looks like from here.
#[test]
fn a_package_made_with_another_passcode_is_refused_as_retail() {
    let src = TempDir::new("retail-src");
    let out = TempDir::new("retail-out");
    write_game(src.path(), 300 * 1024);
    let mut req = request(src.path(), out.path());
    req.image_mode = ImageMode::Native;
    req.passcode = "0123456789ABCDEF0123456789ABCDEF".into();
    let pkg = build(&req);
    let Err(e) = source::open(&pkg) else {
        panic!("a package made with another passcode must not open");
    };
    assert!(e.to_string().contains(pkg_source::RETAIL_MESSAGE), "{e}");
    // With its own passcode it reads.
    let tree = pkg_source::open(&pkg, &req.passcode).unwrap();
    assert!(!tree.files().is_empty());
}

#[test]
fn a_truncated_package_is_refused() {
    let src = TempDir::new("trunc-src");
    let out = TempDir::new("trunc-out");
    write_game(src.path(), 300 * 1024);
    let pkg = build(&request(src.path(), out.path()));
    let len = std::fs::metadata(&pkg).unwrap().len();
    for keep in [len / 2, len * 3 / 4, 0x10000 + 0x100, 0x80] {
        let cut = out.path().join(format!("cut-{keep}.pkg"));
        let mut bytes = std::fs::read(&pkg).unwrap();
        bytes.truncate(keep as usize);
        std::fs::write(&cut, bytes).unwrap();
        let Err(e) = source::open(&cut) else {
            panic!("a package cut to {keep} bytes must not open");
        };
        assert!(e.to_string().contains("incomplete"), "{keep}: {e}");
    }
}

/// A package whose image bytes were damaged is refused when the damaged block is read, not
/// handed out as if it were the game.
#[test]
fn a_damaged_block_is_an_error_not_bad_bytes() {
    let src = TempDir::new("damage-src");
    let out = TempDir::new("damage-out");
    write_game(src.path(), 300 * 1024);
    let mut req = request(src.path(), out.path());
    req.kraken = false;
    let pkg = build(&req);
    let mut bytes = std::fs::read(&pkg).unwrap();
    // The first outer block holds the start of the inner image (the keystone, then sce_sys).
    bytes[0x10000 + 0x10] ^= 0xFF;
    let bad = out.path().join("bad.pkg");
    std::fs::write(&bad, bytes).unwrap();
    let opened = source::open(&bad);
    let err = match opened {
        Err(e) => e.to_string(),
        Ok(mut tree) => tree.read(plan::KEYSTONE).unwrap_err().to_string(),
    };
    assert!(err.contains("damaged"), "{err}");
}

fn le64(b: &[u8], at: usize) -> u64 {
    u64::from_le_bytes(b[at..at + 8].try_into().unwrap())
}

/// `pkg` as a patch package (`\x7FLIH`) that carries every outer block but `omit`: a 64 KiB
/// header, the FIH block, the carried blocks in order, the container. From PS5 Dump Forge's
/// `crates/ps5-dump-forge-fpkg/tests/patch.rs`.
fn patch_of(pkg: &[u8], omit: &[usize]) -> Vec<u8> {
    const B: usize = 0x10000;
    let (pfs_offset, pfs_size, cnt_offset) = (
        le64(pkg, 0x10) as usize,
        le64(pkg, 0x18) as usize,
        le64(pkg, 0x58) as usize,
    );
    // The container runs to the image or to the package's end, whichever comes first after it.
    let cnt_end = if cnt_offset < pfs_offset {
        pfs_offset
    } else {
        pkg.len()
    };
    let mut out = vec![0u8; B];
    out.extend_from_slice(&pkg[..B]);
    for i in (0..pfs_size / B).filter(|i| !omit.contains(i)) {
        out.extend_from_slice(&pkg[pfs_offset + i * B..pfs_offset + (i + 1) * B]);
    }
    let cnt_at = out.len();
    out.extend_from_slice(&pkg[cnt_offset..cnt_end]);
    let len = out.len() as u64;
    out[..4].copy_from_slice(b"\x7FLIH");
    for (at, v) in [
        (0x18, len),
        (0x20, B as u64),
        (0x28, B as u64),
        (0x30, cnt_at as u64),
        (0x38, (cnt_end - cnt_offset) as u64),
    ] {
        out[at..at + 8].copy_from_slice(&v.to_le_bytes());
    }
    out
}

/// A package re-wrapped as a patch package that lacks one outer block, for every block in
/// turn and every layout the builder writes. Whichever block is missing, the patch either opens
/// as the files it carries whole, each reading back byte for byte, with every other file
/// accounted for as left to the base game, or is refused as not holding its own file table.
/// It never opens with bad bytes and never fails any other way.
#[test]
fn a_patch_package_reads_as_the_files_it_carries_whole() {
    const BIG: &str = "data/big.bin";
    for (name, kraken, level) in [
        ("patch-kraken", true, Level::Fast),
        ("patch-stored", true, Level::Stored),
        ("patch-flat", false, Level::Fast),
    ] {
        let src = TempDir::new(&format!("{name}-src"));
        let out = TempDir::new(&format!("{name}-out"));
        write_game(src.path(), 700 * 1024);
        let mut req = request(src.path(), out.path());
        req.kraken = kraken;
        req.level = level;
        let pkg_path = build(&req);
        let pkg = std::fs::read(&pkg_path).unwrap();
        let mut whole = pkg_source::open(&pkg_path, DEFAULT_PASSCODE).unwrap();
        assert!(whole.patch().is_none() && whole.notes().is_empty());
        let outer_blocks = le64(&pkg, 0x18) as usize / 0x10000;
        let path = out.path().join("update.pkg");

        // Every block carried: the patch is the package.
        std::fs::write(&path, patch_of(&pkg, &[])).unwrap();
        let all = pkg_source::open(&path, DEFAULT_PASSCODE).unwrap();
        assert_eq!(all.files(), whole.files(), "{name}");
        assert_eq!(all.empty_dirs(), whole.empty_dirs(), "{name}");
        let info = all.patch().unwrap();
        assert!(info.partial.is_empty() && info.in_base.is_empty(), "{name}");
        assert_eq!(info.outer_blocks, outer_blocks as u64, "{name}");

        let (mut opened, mut refused, mut without_big) = (0, 0, 0);
        for omit in 0..outer_blocks {
            std::fs::write(&path, patch_of(&pkg, &[omit])).unwrap();
            let mut patch = match pkg_source::open(&path, DEFAULT_PASSCODE) {
                Ok(p) => p,
                Err(e) => {
                    let e = e.to_string();
                    assert!(
                        e.contains("does not hold the blocks that list its files"),
                        "{name}, block {omit}: {e}"
                    );
                    refused += 1;
                    continue;
                }
            };
            opened += 1;
            let info = patch.patch().unwrap().clone();
            assert_eq!(info.outer_blocks, outer_blocks as u64);
            // Not always one fewer: a block left out that is byte for byte another one the
            // patch stores (padding) is served by that one.
            assert!(info.carried_blocks <= info.outer_blocks);
            let listed: Vec<String> = patch.files().iter().map(|f| f.path.clone()).collect();
            assert!(
                listed.iter().any(|p| p == "sce_sys/icon0.png"),
                "{name}, block {omit}: the container's files are always carried: {listed:?}"
            );
            for p in &listed {
                assert!(
                    patch.read(p).unwrap() == whole.read(p).unwrap(),
                    "{name}, block {omit}: {p}"
                );
            }
            // Every file of the package that is not listed is named as left out: by itself, or
            // by a folder above it that only the base game lists.
            for f in whole.files() {
                let accounted = listed.contains(&f.path)
                    || info.partial.contains(&f.path)
                    || info.in_base.iter().any(|b| {
                        *b == f.path
                            || b == "the top folder"
                            || f.path.starts_with(&format!("{b}/"))
                    });
                assert!(accounted, "{name}, block {omit}: {} vanished", f.path);
            }
            let left = info.partial.len() + info.in_base.len();
            if left > 0 {
                let notes = patch.notes().join("\n");
                assert!(notes.contains("patch package"), "{notes}");
                assert!(
                    notes.contains(&format!(
                        "{} files the patch holds only part of",
                        info.partial.len()
                    )),
                    "{notes}"
                );
                assert!(
                    patch.describe().contains("patch package"),
                    "{}",
                    patch.describe()
                );
            }
            if info.partial.iter().any(|p| p == BIG) {
                without_big += 1;
                assert!(!listed.iter().any(|p| p == BIG));
            }
        }
        // The big file spans several blocks, and some block is one an open cannot do without.
        assert!(
            without_big > 1,
            "{name}: {without_big} patches lacked part of {BIG}"
        );
        assert!(
            opened > 0 && refused > 0,
            "{name}: {opened} opened, {refused} refused"
        );
    }
}

/// The patch's blocks are placed by the digests the package records for them, which are of
/// the blocks as the game reads them. A native (encrypted) package's stored blocks match
/// none, and that is said rather than guessed around.
#[test]
fn a_patch_of_an_encrypted_package_is_refused() {
    let src = TempDir::new("patch-native-src");
    let out = TempDir::new("patch-native-out");
    write_game(src.path(), 300 * 1024);
    let mut req = request(src.path(), out.path());
    req.image_mode = ImageMode::Native;
    let pkg = std::fs::read(build(&req)).unwrap();
    let path = out.path().join("update.pkg");
    std::fs::write(&path, patch_of(&pkg, &[3])).unwrap();
    let Err(e) = source::open(&path) else {
        panic!("a patch of an encrypted package must not open");
    };
    assert!(e.to_string().contains("match no block"), "{e}");
}

/// The extension is matched in any case, and Convert's check step accepts a package.
#[test]
fn a_package_is_a_source_convert_can_check() {
    let src = TempDir::new("inspect-src");
    let out = TempDir::new("inspect-out");
    write_game(src.path(), 300 * 1024);
    let pkg = build(&request(src.path(), out.path()));
    let upper = out.path().join("GAME.PKG");
    std::fs::rename(&pkg, &upper).unwrap();
    let inspection = build::inspect(&upper, out.path()).unwrap();
    assert_eq!(inspection.content_id.as_deref(), Some(CONTENT_ID));
    assert_eq!(
        inspection.files,
        source::open(&upper).unwrap().files().len()
    );
}

/// A package becomes an image (exFAT here) and another package through the existing writers,
/// and both hold the same tree.
#[test]
fn a_package_becomes_an_image_and_another_package() {
    let src = TempDir::new("convert-src");
    let out = TempDir::new("convert-out");
    write_game(src.path(), 300 * 1024);
    let pkg = build(&request(src.path(), out.path()));
    let mut tree = source::open(&pkg).unwrap();

    let image = out.path().join("game.exfat");
    ps5upload_fpkg::exfat_write::build_exfat(tree.as_mut(), &image, None, &mut |_, _| {}, &|| {
        false
    })
    .unwrap();
    let mut from_image = source::open(&image).unwrap();
    assert_eq!(from_image.files(), tree.files());
    assert_eq!(from_image.empty_dirs(), tree.empty_dirs());
    for f in tree.files().to_vec() {
        assert!(from_image.read(&f.path).unwrap() == tree.read(&f.path).unwrap());
    }

    let again = TempDir::new("convert-again");
    let mut req = request(&pkg, again.path());
    req.file_name = Some("again".into());
    let second = build(&req);
    let mut rebuilt = source::open(&second).unwrap();
    assert_eq!(rebuilt.files(), tree.files());
    assert_eq!(rebuilt.empty_dirs(), tree.empty_dirs());
    for f in tree.files().to_vec() {
        assert!(rebuilt.read(&f.path).unwrap() == tree.read(&f.path).unwrap());
    }
}

/// A package made elsewhere can contain OS junk that our folder scanner would omit.
/// Keep the raw afid layout while hiding that junk, including directories it leaves empty.
#[test]
fn packages_with_os_junk_convert_with_the_same_visible_tree() {
    use ps5upload_fpkg::stream::{self, KrakenSpool, Progress, StreamRequest};
    use std::sync::atomic::AtomicBool;

    let data = [
        ("eboot.bin", pattern(5000, 1)),
        ("data/big.bin", pattern(300_000, 2)),
        ("only-junk/.DS_Store", pattern(127, 3)),
        ("System Volume Information/tracking.bin", pattern(4000, 4)),
        ("data/.Trashes/old.bin", pattern(6000, 5)),
        ("._eboot.bin", pattern(7000, 6)),
        ("data/zero.bin", Vec::new()),
    ];
    let files: Vec<_> = data
        .iter()
        .map(|(path, bytes)| source::SourceFile {
            path: (*path).into(),
            size: bytes.len() as u64,
        })
        .collect();
    let empty: Vec<String> = [
        "System Volume Information/K4W-21-25",
        "data/nested/sYsTeM vOlUmE iNfOrMaTiOn/empty",
        "fakelib",
        "sce_sys/trophy2",
        "sce_sys/uds",
    ]
    .map(String::from)
    .into();
    let want_empty = [
        "data/nested",
        "fakelib",
        "only-junk",
        "sce_sys/trophy2",
        "sce_sys/uds",
    ];

    for kraken in [false, true] {
        let out = TempDir::new(&format!("junk-{kraken}"));
        let pkg = out.path().join("junk.pkg");
        // Bypass FolderSource's filter so the fixture really stores the ignored entries.
        let plan = plan::build_tree(&files, &empty, kraken).unwrap();
        let mut file = std::fs::OpenOptions::new()
            .read(true)
            .write(true)
            .create_new(true)
            .open(&pkg)
            .unwrap();
        let request = StreamRequest {
            plan: &plan,
            passcode: DEFAULT_PASSCODE,
            seed: ps5upload_fpkg::PLAINTEXT_MARKER,
            image_mode: ImageMode::PlaintextNoAuth,
            time: (1_700_000_000, 0),
            content_id: CONTENT_ID,
            content_version: 0x0100_0100,
            param_json: Vec::new(),
            icon_png: Vec::new(),
            icon_dds: Vec::new(),
            extras: Vec::new(),
            playgo_chunks: 1,
            playgo_own: None,
            kraken_spool: kraken.then_some(KrakenSpool::InPlace),
            level: Level::Fast,
            metadata_codec: MetaCodec::Stored,
            size_check: None,
        };
        stream::write_package(
            &mut file,
            &request,
            &mut |path, offset, len| {
                let bytes = &data.iter().find(|(p, _)| *p == path).unwrap().1;
                let start = (offset as usize).min(bytes.len());
                let end = start.saturating_add(len).min(bytes.len());
                Ok(bytes[start..end].to_vec())
            },
            &mut Progress {
                phase: &mut |_| {},
                bytes: &mut |_, _| {},
                stage: &mut |_| {},
            },
            &AtomicBool::new(false),
        )
        .unwrap();
        drop(file);

        let mut tree = source::open(&pkg).unwrap();
        assert_eq!(tree.empty_dirs(), want_empty, "kraken={kraken}");
        let names: Vec<_> = tree.files().iter().map(|f| f.path.as_str()).collect();
        assert_eq!(
            names,
            [
                "data/big.bin",
                "data/zero.bin",
                "eboot.bin",
                "sce_sys/keystone"
            ],
            "kraken={kraken}"
        );
        // Ignored files still occupy physical space in a flat package. Check the bytes
        // after them, not just the filtered names, so their afids cannot shift offsets.
        for (path, bytes) in data.iter().take(2).chain(data.iter().skip(6)) {
            assert_eq!(&tree.read(path).unwrap(), bytes, "{path} kraken={kraken}");
        }
        let image = out.path().join("game.exfat");
        ps5upload_fpkg::exfat_write::build_exfat(
            tree.as_mut(),
            &image,
            None,
            &mut |_, _| {},
            &|| false,
        )
        .unwrap();
        let mut converted = source::open(&image).unwrap();
        assert_eq!(converted.files(), tree.files(), "kraken={kraken}");
        assert_eq!(converted.empty_dirs(), tree.empty_dirs(), "kraken={kraken}");
        for f in tree.files().to_vec() {
            assert_eq!(
                converted.read(&f.path).unwrap(),
                tree.read(&f.path).unwrap()
            );
        }
    }
}

/// A large file streams: reading all of it in pieces holds a few blocks, never the file.
#[test]
fn a_large_file_streams_in_bounded_memory() {
    const BIG: usize = 40 << 20;
    for (name, kraken) in [("stream-flat", false), ("stream-blocks", true)] {
        let src = TempDir::new(&format!("{name}-src"));
        let out = TempDir::new(&format!("{name}-out"));
        write_game(src.path(), BIG);
        let mut req = request(src.path(), out.path());
        req.kraken = kraken;
        req.level = Level::Fast;
        let pkg = build(&req);
        let mut tree = pkg_source::open(&pkg, DEFAULT_PASSCODE).unwrap();
        let want = std::fs::read(src.path().join("data/big.bin")).unwrap();
        let mut at = 0usize;
        let mut peak = 0usize;
        while at < want.len() {
            let piece = tree.read_range("data/big.bin", at as u64, 1 << 20).unwrap();
            assert!(piece == want[at..at + piece.len()], "{name} at {at}");
            at += piece.len();
            peak = peak.max(tree.cached_bytes());
        }
        assert!(
            peak <= 2 << 20,
            "{name}: {peak} bytes cached for a {BIG}-byte file"
        );
        let _: &PkgSource = &tree;
    }
}

/// The image browser (#479) opens a debug package as a read-only tree: its folders list with
/// their totals, and one folder of it reads back as a tree of its own.
#[test]
fn a_package_browses_read_only() {
    use ps5upload_fpkg::browse::{self, Filesystem, Index, Kind, Subtree};
    let src = TempDir::new("browse-src");
    let out = TempDir::new("browse-out");
    write_game(src.path(), 300 * 1024);
    let pkg = build(&request(src.path(), out.path()));
    let opened = browse::open(&pkg).unwrap();
    assert_eq!(opened.filesystem, Filesystem::Pkg);
    assert!(!opened.filesystem.editable() && !opened.compressed);
    let index = Index::new(&*opened.tree);
    let nested: Vec<(String, bool)> = index
        .list("data/nested")
        .unwrap()
        .into_iter()
        .map(|e| (e.name, e.is_dir))
        .collect();
    assert_eq!(
        nested,
        [
            ("deep".to_string(), true),
            ("hollow".to_string(), true),
            ("odd.bin".to_string(), false)
        ]
    );
    assert_eq!(index.kind("data/nested/odd.bin"), Some(Kind::File(65_537)));
    let mut sub = Subtree::new(opened.tree, "data/nested").unwrap();
    assert_eq!(
        sub.read("deep/leaf.txt").unwrap(),
        std::fs::read(src.path().join("data/nested/deep/leaf.txt")).unwrap()
    );
    assert_eq!(sub.empty_dirs(), ["hollow"]);
}

// Test scratch paths removed when the test process exits (engine/test-support/test_tmp.rs).
#[path = "../../../test-support/test_tmp.rs"]
mod test_tmp;
