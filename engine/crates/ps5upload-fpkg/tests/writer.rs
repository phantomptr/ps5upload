//! Gate G2: a package this crate builds must verify with its own reader, and the inner
//! image must walk back to the exact source bytes.

use std::path::{Path, PathBuf};

use ps5upload_fpkg::build::{self, BuildRequest};
use ps5upload_fpkg::crypto::DEFAULT_PASSCODE;
use ps5upload_fpkg::inner::MetaCodec;
use ps5upload_fpkg::{cnt, fih, inner, naps, outer, plan, source, verify, PkgFile};

const CONTENT_ID: &str = "UP0000-PPSA01234_00-TESTGAME00000000";

struct TempDir(PathBuf);

impl TempDir {
    fn new(name: &str) -> Self {
        let dir = crate::test_tmp::temp_path(format!("fpkg-writer-{}-{name}", std::process::id()));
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

/// A small app tree: a module, the `sce_sys` files the container carries, one file that
/// crosses a block boundary, one empty directory and one file that only exists in `uroot`.
fn write_tree(root: &Path) -> Vec<(String, Vec<u8>)> {
    let mut files = Vec::new();
    let mut put = |path: &str, data: Vec<u8>| {
        let full = root.join(path);
        std::fs::create_dir_all(full.parent().unwrap()).unwrap();
        std::fs::write(&full, &data).unwrap();
        files.push((path.to_string(), data));
    };
    put("eboot.bin", (0..4096u32).map(|i| (i % 251) as u8).collect());
    put(
        "data/small.bin",
        (0..100u32).map(|i| (i % 13) as u8).collect(),
    );
    put("data/large.bin", vec![0xAB; 600 * 1024]);
    put(
        "sce_sys/param.json",
        format!(
            "{{\"contentId\":\"{CONTENT_ID}\",\"contentVersion\":\"01.001.000\",\"titleId\":\"PPSA01234\",\"applicationCategoryType\":0,\"attributePub\":0}}"
        )
        .into_bytes(),
    );
    put("sce_sys/icon0.png", vec![0x89; 2048]);
    put("sce_sys/icon0.dds", vec![0x44; 4096]);
    put(
        "sce_sys/about/right.sprx",
        vec![0x54, 0x14, 0xF5, 0xEE, 0, 0, 0, 0],
    );
    std::fs::create_dir_all(root.join("data/empty")).unwrap();
    files
}

/// The inner image as stored in the built package's outer PFS.
fn outer_file(pkg: &Path, name: &str) -> Vec<u8> {
    let mut file = PkgFile::open(pkg).unwrap();
    let head = file.read_at(0, fih::HEADER_LEN).unwrap();
    let parsed = fih::parse(&head).unwrap();
    let container = cnt::read(&mut file, parsed.cnt_offset).unwrap();
    let image = outer::open(&mut file, &parsed, &container, DEFAULT_PASSCODE).unwrap();
    let nodes = image.dinodes();
    let uroot = nodes.get(2).unwrap();
    let ino = image
        .dirents(uroot)
        .into_iter()
        .find(|d| d.name == name)
        .unwrap()
        .ino as usize;
    image.file_data(&nodes[ino])
}

#[test]
fn gate_g2_a_built_package_verifies_and_round_trips() {
    let source_dir = TempDir::new("source");
    let output_dir = TempDir::new("out");
    let expected = write_tree(source_dir.path());

    let request = BuildRequest {
        time: Some((1_700_000_000, 0)),
        seed: Some([0x42; 16]),
        // This gate asserts the container shape (a stored image shorter than the mount), so it
        // pins the codec the container belongs to. The default is `Stored`, whose round trip
        // `mounts.rs` covers.
        metadata_codec: MetaCodec::Zlib,
        // The flat layout, which this gate reads back directly.
        kraken: false,
        // One chunk: this gate re-plans the source as it is, without the PlayGo placeholders a
        // game build adds.
        playgo_chunks: ps5upload_fpkg::playgo::DEFAULT_CHUNKS,
        ..BuildRequest::new(source_dir.path(), output_dir.path())
    };
    let mut phases = Vec::new();
    let report = build::build(&request, &mut |phase| phases.push(phase.to_string())).unwrap();
    assert!(report.verify.ok(), "{}", report.verify);
    assert_eq!(report.content_id, CONTENT_ID);
    assert!(report.size > 600 * 1024);
    assert!(phases.contains(&"verifying".to_string()));
    assert!(report.path.extension().unwrap() == "pkg");
    assert!(!output_dir
        .path()
        .join(format!("{CONTENT_ID}.pkg.partial"))
        .exists());

    // The reader's own report must include the checks the writer was built against.
    for required in [
        "cnt package digest",
        "cnt header rollup digest",
        "cnt body digest",
        "cnt finalized-image digest",
        "cnt general digest playgo",
        "outer flat-path table hashes the uroot names",
        "si playgo-chunk.crc",
    ] {
        assert!(
            report
                .verify
                .checks
                .iter()
                .any(|c| c.name == required && c.ok),
            "missing check: {required}"
        );
    }

    // The plan's geometry is what the package carries — less the icons, which the container
    // carries instead of the image.
    let only_in_container = |path: &str| ps5upload_fpkg::cnt_write::CONTAINER_ONLY.contains(&path);
    let (mut files, empty_dirs) = source::scan_tree(source_dir.path()).unwrap();
    files.retain(|f| !only_in_container(&f.path));
    let built = plan::build_tree(&files, &empty_dirs, false).unwrap();
    let mut pkg = PkgFile::open(&report.path).unwrap();
    let head = pkg.read_at(0, fih::HEADER_LEN).unwrap();
    let parsed = fih::parse(&head).unwrap();
    let fih_block = pkg.read_at(0, ps5upload_fpkg::BLOCK as usize).unwrap();
    assert_eq!(
        u32::from_le_bytes(fih_block[0x50..0x54].try_into().unwrap()) as u64,
        built.meta_base / ps5upload_fpkg::BLOCK,
        "the header must point at the inner metadata base in mount blocks, which the console \
         multiplies by the block size the header carries at 0x60"
    );
    assert_eq!(
        u32::from_le_bytes(fih_block[0x94..0x98].try_into().unwrap()),
        built.content_inodes
    );
    assert_eq!(
        u64::from_le_bytes(fih_block[0xA0..0xA8].try_into().unwrap()),
        built.ndblock * ps5upload_fpkg::BLOCK
    );

    // The inner image walks back to the source bytes, and the layout reconstructs the mount.
    let inner_image = outer_file(&report.path, "pfs_image.dat");
    assert_eq!(
        u32::from_le_bytes(fih_block[0x90..0x94].try_into().unwrap()) as u64,
        inner_image.len() as u64 / ps5upload_fpkg::BLOCK,
        "the header's 0x90 is the stored image's block count"
    );
    assert!(
        (inner_image.len() as u64) < built.ndblock * ps5upload_fpkg::BLOCK,
        "the fixture's metadata deflates, so the stored image must be shorter than the mount"
    );
    assert!(parsed.pfs_size >= inner_image.len() as u64);
    // What the mount reads at the metadata base is the container expanded, not the container.
    let mount_image = inner::logical_mount(
        &inner_image,
        built.meta_base,
        MetaCodec::Zlib,
        &built.placements(),
    )
    .unwrap();
    assert!(
        mount_image.len() as u64 >= built.ndblock * ps5upload_fpkg::BLOCK,
        "the mount reaches at least to the end the plan fixed"
    );
    let mount = inner::read(&mount_image, built.meta_base).unwrap();
    assert!(
        mount.flt_ok,
        "the inner flat-path table must hash every path"
    );
    let mut recovered: Vec<(String, Vec<u8>)> = mount
        .files
        .iter()
        .map(|f| {
            let at = f.offset as usize;
            (
                f.path.clone(),
                mount_image[at..at + f.size as usize].to_vec(),
            )
        })
        .collect();
    recovered.sort();
    let mut wanted: Vec<(String, Vec<u8>)> = expected
        .iter()
        .filter(|(p, _)| !only_in_container(p))
        .map(|(p, d)| (p.clone(), d.clone()))
        .chain([(
            "sce_sys/keystone".to_string(),
            inner::keystone(DEFAULT_PASSCODE).to_vec(),
        )])
        .collect();
    wanted.sort();
    assert_eq!(recovered, wanted);

    let layout = naps::parse(&outer_file(&report.path, "naps_pkg_layout.dat")).unwrap();
    assert_eq!(layout.mount_size(), built.ndblock * ps5upload_fpkg::BLOCK);
    assert_eq!(
        layout.compression_type, 1,
        "the layout must declare the codec its payloads use (1 = zlib)"
    );
    assert_eq!(layout.num_files as usize, built.afid_order.len() + 3);
    let faces: Vec<u64> = layout.fidx.iter().map(|(o, _)| *o).collect();
    assert_eq!(
        faces[faces.len() - 3..],
        [
            built.data_end,
            built.meta_base,
            built.ndblock * ps5upload_fpkg::BLOCK
        ]
    );
    // The layout's own reconstruction has to land on the same mount the container expands to.
    let rebuilt = naps::reconstruct(&inner_image, &layout, &built.placements()).unwrap();
    let data_end = built.data_end as usize;
    assert_eq!(
        &rebuilt[..data_end],
        &mount_image[..data_end],
        "the data region is stored where the mount reads it"
    );
    assert_eq!(
        &rebuilt[built.meta_base as usize..],
        &mount_image[built.meta_base as usize..],
        "the layout's metadata region is the container's expansion"
    );
}

/// The PlayGo scenario a package of `source` carries, built with `language` chosen.
fn packaged_scenario(source: &Path, name: &str, language: Option<&str>) -> serde_json::Value {
    let output_dir = TempDir::new(name);
    let request = BuildRequest {
        time: Some((1_700_000_000, 0)),
        seed: Some([7; 16]),
        language: language.map(str::to_string),
        ..BuildRequest::new(source, output_dir.path())
    };
    let report = build::build(&request, &mut |_| {}).unwrap();
    assert!(report.verify.ok());
    let mut pkg = PkgFile::open(&report.path).unwrap();
    let head = pkg.read_at(0, fih::HEADER_LEN).unwrap();
    let parsed = fih::parse(&head).unwrap();
    let container = cnt::read(&mut pkg, parsed.cnt_offset).unwrap();
    let entry = container.entry(cnt::ids::PLAYGO_SCENARIO_JSON).unwrap();
    serde_json::from_slice(container.payload(entry)).unwrap()
}

/// The chunk count of the `playgo-chunk.dat` a package of `source` carries.
fn packaged_chunk_count(source: &Path, name: &str) -> u16 {
    let output_dir = TempDir::new(name);
    let request = BuildRequest {
        time: Some((1_700_000_000, 0)),
        seed: Some([7; 16]),
        playgo_chunks: 1,
        ..BuildRequest::new(source, output_dir.path())
    };
    let report = build::build(&request, &mut |_| {}).unwrap();
    assert!(report.verify.ok());
    let mut pkg = PkgFile::open(&report.path).unwrap();
    let head = pkg.read_at(0, fih::HEADER_LEN).unwrap();
    let parsed = fih::parse(&head).unwrap();
    let container = cnt::read(&mut pkg, parsed.cnt_offset).unwrap();
    let entry = container.entry(cnt::ids::PLAYGO_CHUNK).unwrap();
    ps5upload_fpkg::playgo::source_chunk_count(container.payload(entry)).unwrap()
}

/// A package has every PlayGo chunk its game asks about. The console answers a question about a
/// chunk the package doesn't declare with an error (0x80B2000C, measured on FW 13.60). An
/// Unreal game's pak chunks are PlayGo chunks (`pakchunk3-ps5.pak` is chunk 3), and a dump's own
/// chunk table says how many chunks its game was shipped with.
#[test]
fn a_package_declares_the_chunks_its_game_asks_about() {
    // Bytes that don't compress, so the image has a 64 KiB unit for every chunk.
    let noise = |len: usize| -> Vec<u8> {
        let mut x = 0x2545_F491_4F6C_DD1Du64;
        (0..len)
            .map(|_| {
                x ^= x << 13;
                x ^= x >> 7;
                x ^= x << 17;
                x as u8
            })
            .collect()
    };
    let plain = TempDir::new("chunks-plain");
    write_tree(plain.path());
    std::fs::write(plain.path().join("data/noise.bin"), noise(500 * 1024)).unwrap();
    assert_eq!(packaged_chunk_count(plain.path(), "chunks-plain-out"), 1);

    let unreal = TempDir::new("chunks-unreal");
    write_tree(unreal.path());
    let paks = unreal.path().join("Game/Content/Paks");
    std::fs::create_dir_all(&paks).unwrap();
    for (name, len) in [
        ("pakchunk0-ps5.pak", 300 * 1024),
        ("pakchunk0-ps5.utoc", 2048),
        ("pakchunk3-ps5.ucas", 200 * 1024),
    ] {
        std::fs::write(paks.join(name), noise(len)).unwrap();
    }
    assert_eq!(packaged_chunk_count(unreal.path(), "chunks-unreal-out"), 4);

    // The dump's own chunk table (left out of the package as a stale copy) counts too.
    let own = TempDir::new("chunks-own");
    write_tree(own.path());
    std::fs::write(own.path().join("data/noise.bin"), noise(500 * 1024)).unwrap();
    let chunks: Vec<Vec<u32>> = (0..6).map(|k| vec![k]).collect();
    let mchunks: Vec<(u64, u64)> = (0..6).map(|k| (k * 0x10000, 0x10000)).collect();
    std::fs::write(
        own.path().join("sce_sys/playgo-chunk.dat"),
        ps5upload_fpkg::playgo::chunk_dat(CONTENT_ID, &chunks, &mchunks, true),
    )
    .unwrap();
    assert_eq!(packaged_chunk_count(own.path(), "chunks-own-out"), 6);
}

/// The fixture game's `param.json`, naming the title in `named` and starting in `default`.
fn write_param(root: &Path, default: &str, named: &[&str]) {
    let names: String = named
        .iter()
        .map(|l| format!(",\"{l}\":{{\"titleName\":\"Test Game\"}}"))
        .collect();
    std::fs::write(
        root.join("sce_sys/param.json"),
        format!(
            "{{\"contentId\":\"{CONTENT_ID}\",\"contentVersion\":\"01.001.000\",\"titleId\":\"PPSA01234\",\"applicationCategoryType\":0,\"attributePub\":0,\"localizedParameters\":{{\"defaultLanguage\":\"{default}\"{names}}}}}"
        ),
    )
    .unwrap();
}

/// The chunk table a dump carries, supporting the languages in `mask` (one bit per language
/// from the top bit down: `ja-JP`, `en-US`, `fr-FR`, …).
fn write_chunk_table(root: &Path, mask: u64) {
    let mut table =
        ps5upload_fpkg::playgo::chunk_dat(CONTENT_ID, &[vec![0]], &[(0, 0x10000)], false);
    table[0x38..0x40].copy_from_slice(&mask.to_le_bytes());
    std::fs::write(root.join("sce_sys/playgo-chunk.dat"), table).unwrap();
}

/// A dump's own PlayGo scenario is left out as a stale copy, but the package keeps the game's
/// languages and default from it (an EU game came up in Japanese when the package declared all
/// 31 languages, Japanese first, with en-US as the default).
#[test]
fn a_package_keeps_the_games_own_languages() {
    let source_dir = TempDir::new("lang-source");
    write_tree(source_dir.path());
    std::fs::write(
        source_dir.path().join("sce_sys/playgo-scenario.json"),
        br#"{"scenarioDefaultLanguage":"en-GB","chunkDefaultLanguage":"en-GB","chunkSupportedLanguages":["en-GB","fr-FR","de-DE"]}"#,
    )
    .unwrap();
    let v = packaged_scenario(source_dir.path(), "lang-out", None);
    assert_eq!(v["chunkDefaultLanguage"], "en-GB");
    assert_eq!(v["scenarioDefaultLanguage"], "en-GB");
    assert_eq!(
        v["chunkSupportedLanguages"],
        serde_json::json!(["en-GB", "fr-FR", "de-DE"])
    );
}

/// A game that declares one language in its own chunk table (`0x4000…` is `en-US`, as read
/// out of a real dump) is packaged declaring that one: the console's "Manage Game Content"
/// listed a language pack for each of the 31 a package used to declare (#939).
#[test]
fn a_package_of_a_one_language_game_declares_that_language() {
    let source_dir = TempDir::new("lang-one-source");
    write_tree(source_dir.path());
    write_param(source_dir.path(), "en-US", &["en-US"]);
    write_chunk_table(source_dir.path(), 0x4000_0000_0000_0000);
    let v = packaged_scenario(source_dir.path(), "lang-one-out", None);
    assert_eq!(v["chunkSupportedLanguages"], serde_json::json!(["en-US"]));
    assert_eq!(v["chunkDefaultLanguage"], "en-US");
    assert_eq!(v["scenarioDefaultLanguage"], "en-US");
}

/// A game that declares several is packaged declaring exactly those, starting in its default.
#[test]
fn a_package_of_a_game_with_several_languages_declares_those() {
    let source_dir = TempDir::new("lang-several-source");
    write_tree(source_dir.path());
    write_param(source_dir.path(), "fr-FR", &["fr-FR", "en-US"]);
    // ja-JP, en-US, fr-FR and de-DE.
    write_chunk_table(source_dir.path(), 0xE800_0000_0000_0000);
    let v = packaged_scenario(source_dir.path(), "lang-several-out", None);
    assert_eq!(
        v["chunkSupportedLanguages"],
        serde_json::json!(["ja-JP", "en-US", "fr-FR", "de-DE"])
    );
    assert_eq!(v["chunkDefaultLanguage"], "fr-FR");
    assert_eq!(v["scenarioDefaultLanguage"], "fr-FR");
}

/// A game that declares no PlayGo languages (the usual dump: neither PlayGo file) is packaged
/// declaring all 31, starting in its own default: one language is never guessed for it.
/// The language option changes only what it says: one language, or all 31.
#[test]
fn a_package_of_a_game_that_declares_no_languages_keeps_them_all() {
    // No language named anywhere: all, starting in en-US.
    let bare = TempDir::new("lang-none-source");
    write_tree(bare.path());
    let v = packaged_scenario(bare.path(), "lang-none-out", None);
    assert_eq!(v["chunkSupportedLanguages"].as_array().unwrap().len(), 31);
    assert_eq!(v["chunkDefaultLanguage"], "en-US");

    // A default and three title names: all, starting in the default.
    let named = TempDir::new("lang-named-source");
    write_tree(named.path());
    write_param(named.path(), "de-DE", &["de-DE", "en-US", "ja-JP"]);
    let v = packaged_scenario(named.path(), "lang-named-out", None);
    assert_eq!(v["chunkSupportedLanguages"].as_array().unwrap().len(), 31);
    assert_eq!(v["chunkDefaultLanguage"], "de-DE");
    assert_eq!(v["scenarioDefaultLanguage"], "de-DE");
    // A chunk table that names no language in particular (every bit set) changes nothing.
    write_chunk_table(named.path(), u64::MAX);
    let v = packaged_scenario(named.path(), "lang-unset-out", None);
    assert_eq!(v["chunkSupportedLanguages"].as_array().unwrap().len(), 31);

    // One language chosen: that one, as the default too.
    let v = packaged_scenario(named.path(), "lang-chosen-out", Some("ja-JP"));
    assert_eq!(v["chunkSupportedLanguages"], serde_json::json!(["ja-JP"]));
    assert_eq!(v["chunkDefaultLanguage"], "ja-JP");
    // Every language chosen: the 31, starting in the game's own default.
    let v = packaged_scenario(named.path(), "lang-all-out", Some("all"));
    assert_eq!(v["chunkSupportedLanguages"].as_array().unwrap().len(), 31);
    assert_eq!(v["chunkDefaultLanguage"], "de-DE");
}

/// A libSceAmpr game whose own `ampr_emu.index` is stale: the check of the folder says so (it
/// matters for the folder used as it is), but the package gets an index made from the files it
/// carries, so the build reports no warning about it.
#[test]
fn a_stale_index_the_build_replaces_is_no_warning() {
    let source_dir = TempDir::new("stale-warning-source");
    let output_dir = TempDir::new("stale-warning-out");
    write_tree(source_dir.path());
    let mut eboot = vec![0u8; 8192];
    eboot[4096..4096 + 14].copy_from_slice(b"libSceAmpr.prx");
    std::fs::write(source_dir.path().join("eboot.bin"), &eboot).unwrap();
    // The index of some other day: a file that is gone, and eboot.bin at another size.
    let stale = ps5upload_fpkg::ampr_index::build(
        &[
            ("eboot.bin".to_string(), 100),
            ("data/gone.bin".to_string(), 5),
        ],
        0,
    )
    .unwrap();
    std::fs::write(source_dir.path().join("ampr_emu.index"), &stale).unwrap();

    let inspection = build::inspect(source_dir.path(), output_dir.path()).unwrap();
    let check = inspection
        .checks
        .iter()
        .find(|c| c.name == "ampr_emu.index for a libSceAmpr title")
        .expect("the index check");
    assert!(!check.ok, "{}", check.detail);
    assert!(check.detail.contains("is stale"), "{}", check.detail);
    assert_eq!(check.applies_to, Some(source::applies::SOURCE_AS_IS));

    let request = BuildRequest {
        time: Some((1_700_000_000, 0)),
        seed: Some([7; 16]),
        ..BuildRequest::new(source_dir.path(), output_dir.path())
    };
    let report = build::build(&request, &mut |_| {}).unwrap();
    assert!(report.verify.ok());
    assert!(
        !report.warnings.iter().any(|w| w.contains("ampr_emu.index")),
        "{:?}",
        report.warnings
    );
    // What went in is the fresh one: every file of the image at its size (the icons are the
    // container's, so the image and its index leave them out).
    let mut pkg = source::open(&report.path).unwrap();
    let index = pkg.read("ampr_emu.index").unwrap();
    assert_ne!(index, stale);
    let mut listed: Vec<(String, u64)> = ps5upload_fpkg::ampr_index::parse(&index)
        .unwrap()
        .into_iter()
        .map(|e| (e.path, e.size))
        .collect();
    let mut carried: Vec<(String, u64)> = pkg
        .files()
        .iter()
        .filter(|f| f.path != "ampr_emu.index" && !f.path.starts_with("sce_sys/icon0."))
        .map(|f| (f.path.clone(), f.size))
        .collect();
    listed.sort();
    carried.sort();
    assert_eq!(listed, carried);
}

/// A game whose param.json names a content id with a path in it (36 characters, like a real
/// one) is refused: the id names the package file, which landed outside the chosen folder.
#[test]
fn a_content_id_with_a_path_in_it_is_refused() {
    let source_dir = TempDir::new("cid-source");
    let output_dir = TempDir::new("cid-out");
    write_tree(source_dir.path());
    let escaped = format!("../fpkg-writer-{}-cid-escaped", std::process::id());
    let id = format!("{escaped}{}", "A".repeat(36 - escaped.len()));
    assert_eq!(id.len(), 36);
    std::fs::write(
        source_dir.path().join("sce_sys/param.json"),
        format!(
            "{{\"contentId\":\"{id}\",\"contentVersion\":\"01.001.000\",\"titleId\":\"PPSA01234\",\"applicationCategoryType\":0,\"attributePub\":0}}"
        ),
    )
    .unwrap();
    let request = BuildRequest {
        time: Some((1_700_000_000, 0)),
        seed: Some([7; 16]),
        ..BuildRequest::new(source_dir.path(), output_dir.path())
    };
    let Err(e) = build::build(&request, &mut |_| {}) else {
        panic!("a content id with a path in it was built");
    };
    let e = e.to_string();
    assert!(e.contains("characters a content id never has"), "{e}");
    let outside = output_dir.path().join(format!("{id}.pkg"));
    let outside_partial = output_dir.path().join(format!("{id}.pkg.partial"));
    assert!(!outside.exists() && !outside_partial.exists());
    assert!(build::content_id_is_plain(CONTENT_ID));
    assert!(!build::content_id_is_plain(""));
    assert!(!build::content_id_is_plain("UP0000-PPSA01234_00\\X"));
}

#[test]
fn a_second_build_reports_warnings_but_still_verifies() {
    let source_dir = TempDir::new("warn-source");
    let output_dir = TempDir::new("warn-out");
    write_tree(source_dir.path());
    // Remove the icon pair: not fatal, but the readiness report says so.
    std::fs::remove_file(source_dir.path().join("sce_sys/icon0.dds")).unwrap();
    let request = BuildRequest {
        time: Some((1_700_000_000, 0)),
        seed: Some([7; 16]),
        ..BuildRequest::new(source_dir.path(), output_dir.path())
    };
    let report = build::build(&request, &mut |_| {}).unwrap();
    assert!(report.verify.ok());
    assert!(report.verify.checks.iter().all(|c| c.ok));
    // The icon entry is now empty; the container still verifies.
    let mut pkg = PkgFile::open(&report.path).unwrap();
    let head = pkg.read_at(0, fih::HEADER_LEN).unwrap();
    let parsed = fih::parse(&head).unwrap();
    let container = cnt::read(&mut pkg, parsed.cnt_offset).unwrap();
    assert_eq!(container.entry(cnt::ids::ICON0_DDS).unwrap().size, 0);
}

#[test]
fn a_build_never_overwrites_an_existing_package() {
    let source_dir = TempDir::new("preserve-source");
    let output_dir = TempDir::new("preserve-out");
    write_tree(source_dir.path());
    let request = BuildRequest::new(source_dir.path(), output_dir.path());
    let first = build::build(&request, &mut |_| {}).unwrap();
    let original = std::fs::read(&first.path).unwrap();
    let error = build::build(&request, &mut |_| {}).err().unwrap();
    assert!(error.to_string().contains("output already exists"));
    assert_eq!(std::fs::read(&first.path).unwrap(), original);
}

/// An Output folder the engine can't write (a read-only Docker mount, a folder of another
/// user): the build stops at its plan with the package's exact path and what to change, not a
/// bare "Read-only file system (os error 30)", and the source is never written.
#[cfg(unix)]
#[test]
fn an_output_folder_it_cannot_write_is_named_with_the_fix() {
    use std::os::unix::fs::PermissionsExt;
    let source_dir = TempDir::new("locked-source");
    let output_dir = TempDir::new("locked-out");
    write_tree(source_dir.path());
    let before: Vec<_> = std::fs::read_dir(source_dir.path())
        .unwrap()
        .map(|e| e.unwrap().file_name())
        .collect();
    let locked = output_dir.path();
    std::fs::set_permissions(locked, std::fs::Permissions::from_mode(0o555)).unwrap();
    // Root writes anyway: nothing to prove then.
    let probe = locked.join("probe");
    let as_root = std::fs::write(&probe, b"x").is_ok();
    let _ = std::fs::remove_file(&probe);
    let request = BuildRequest::new(source_dir.path(), locked);
    let result = build::build(&request, &mut |_| {});
    std::fs::set_permissions(locked, std::fs::Permissions::from_mode(0o755)).unwrap();
    if as_root {
        return;
    }
    let error = result.err().expect("the build must fail").to_string();
    assert!(error.starts_with("Cannot write "), "{error}");
    assert!(
        error.contains(&locked.join(CONTENT_ID).display().to_string()),
        "{error}"
    );
    assert!(error.contains(".pkg.partial"), "{error}");
    assert!(error.contains("Output folder"), "{error}");
    let after: Vec<_> = std::fs::read_dir(source_dir.path())
        .unwrap()
        .map(|e| e.unwrap().file_name())
        .collect();
    assert_eq!(before, after, "nothing was written into the source");
}

/// A file takes the package's name while the package is being made: the finished, checked
/// package is kept under its `.partial` name (hours of work), not removed with the error.
#[test]
fn a_package_whose_name_was_taken_meanwhile_is_kept() {
    use ps5upload_fpkg::build::{BuildControl, Stage};
    let source_dir = TempDir::new("taken-source");
    let named = TempDir::new("taken-name");
    let out = TempDir::new("taken-out");
    write_tree(source_dir.path());
    let name = build::build(
        &BuildRequest::new(source_dir.path(), named.path()),
        &mut |_| {},
    )
    .unwrap()
    .path
    .file_name()
    .unwrap()
    .to_owned();
    let taken = out.path().join(&name);
    let request = BuildRequest::new(source_dir.path(), out.path());
    let mut on_stage = |s: Stage| {
        if s == Stage::Verify {
            std::fs::write(&taken, b"someone else's file").unwrap();
        }
    };
    let mut control = BuildControl {
        stage: Some(&mut on_stage),
        ..BuildControl::default()
    };
    let error = build::build_controlled(&request, &mut |_| {}, &mut control)
        .err()
        .unwrap()
        .to_string();
    let _ = control;
    let partial = out
        .path()
        .join(format!("{}.partial", name.to_string_lossy()));
    assert!(error.contains("kept"), "{error}");
    assert!(
        partial.is_file(),
        "the finished package was removed: {error}"
    );
    assert!(ps5upload_fpkg::verify::written_in_full(&partial));
    assert!(ps5upload_fpkg::finish::is_kept(&partial));
    assert_eq!(std::fs::read(&taken).unwrap(), b"someone else's file");
}

/// #1002: a build that stopped during its read-back left a whole package under its `.partial`
/// name. It is told from one that stopped while writing, and checking it alone finishes it.
#[test]
fn a_written_but_unchecked_package_is_checked_and_named() {
    let source_dir = TempDir::new("finish-source");
    let output_dir = TempDir::new("finish-out");
    write_tree(source_dir.path());
    let built = build::build(
        &BuildRequest::new(source_dir.path(), output_dir.path()),
        &mut |_| {},
    )
    .unwrap();
    let bytes = std::fs::read(&built.path).unwrap();
    let partial = output_dir.path().join(format!("{CONTENT_ID}.pkg.partial"));
    // As the engine's death during Verify leaves it.
    std::fs::rename(&built.path, &partial).unwrap();
    assert_eq!(build::final_name_of(&partial), Some(built.path.clone()));
    assert_eq!(build::final_name_of(&built.path), None);
    assert_eq!(
        build::final_name_of(&output_dir.path().join("Game.exfat.partial")),
        None
    );
    assert!(verify::written_in_full(&partial));

    // Stopped while writing: the end is missing, or the header (written last) is.
    let cut = output_dir.path().join("Cut.pkg.partial");
    std::fs::write(&cut, &bytes[..bytes.len() - 4096]).unwrap();
    assert!(!verify::written_in_full(&cut));
    let headless = output_dir.path().join("Headless.pkg.partial");
    let mut no_head = bytes.clone();
    no_head[..0x10000].fill(0);
    std::fs::write(&headless, &no_head).unwrap();
    assert!(!verify::written_in_full(&headless));
    let error = build::finish_written(&cut, DEFAULT_PASSCODE, None, None, &mut |_, _| {})
        .err()
        .unwrap();
    assert!(
        error.to_string().contains("not written to its end"),
        "{error}"
    );
    assert!(cut.exists(), "never removed here");

    // Written whole but with a damaged block: said, and the file stays for the user to decide.
    let damaged = output_dir.path().join("Damaged.pkg.partial");
    let mut bad = bytes.clone();
    bad[0x10000 + 100] ^= 0xFF;
    std::fs::write(&damaged, &bad).unwrap();
    assert!(verify::written_in_full(&damaged));
    let error = build::finish_written(&damaged, DEFAULT_PASSCODE, None, None, &mut |_, _| {})
        .err()
        .unwrap();
    assert!(error.to_string().contains("failed verification"), "{error}");
    assert!(damaged.exists());
    assert!(!output_dir.path().join("Damaged.pkg").exists());

    let mut seen = 0u64;
    let report = build::finish_written(&partial, DEFAULT_PASSCODE, None, None, &mut |done, _| {
        seen = done
    })
    .unwrap();
    assert!(report.verify.ok(), "{}", report.verify);
    assert_eq!(report.path, built.path);
    assert_eq!(report.content_id, CONTENT_ID);
    assert_eq!(report.size, bytes.len() as u64);
    assert!(seen > 0);
    assert!(!partial.exists());
    assert_eq!(std::fs::read(&built.path).unwrap(), bytes);

    // A package already under the final name is never replaced.
    std::fs::write(&partial, &bytes).unwrap();
    let error = build::finish_written(&partial, DEFAULT_PASSCODE, None, None, &mut |_, _| {})
        .err()
        .unwrap();
    assert!(error.to_string().contains("already exists"), "{error}");
    assert!(partial.exists());
}

#[test]
fn a_source_without_a_content_id_is_refused() {
    let source_dir = TempDir::new("bad-source");
    let output_dir = TempDir::new("bad-out");
    std::fs::create_dir_all(source_dir.path().join("sce_sys")).unwrap();
    std::fs::write(source_dir.path().join("eboot.bin"), [0u8; 16]).unwrap();
    std::fs::write(source_dir.path().join("sce_sys/param.json"), b"{}").unwrap();
    let request = BuildRequest {
        time: Some((1_700_000_000, 0)),
        seed: Some([0; 16]),
        ..BuildRequest::new(source_dir.path(), output_dir.path())
    };
    let error = match build::build(&request, &mut |_| {}) {
        Ok(report) => panic!("expected a refusal, built {}", report.path.display()),
        Err(error) => error,
    };
    assert!(error.to_string().contains("content id"), "{error}");
    assert!(!output_dir.path().join("out.pkg.partial").exists());
    assert!(verify::verify_package(&output_dir.path().join("x.pkg"), DEFAULT_PASSCODE).is_err());
}

/// A Kraken package decodes back to its source: every block through the descriptor, the way
/// the console reads it, then the inner file system walked and each file compared.
#[test]
fn a_kraken_package_decodes_back_to_its_source() {
    use ps5upload_fpkg::kraken_image;
    let source_dir = TempDir::new("kraken-src");
    let out = TempDir::new("kraken-out");
    let expected = write_tree(source_dir.path());
    // The default: the block layout, Kraken-compressed.
    let mut request = BuildRequest::new(source_dir.path(), out.path());
    assert!(request.kraken, "the block layout is the default");
    request.time = Some((1_700_000_000, 0));
    // One chunk (the source is re-planned below as it is).
    request.playgo_chunks = ps5upload_fpkg::playgo::DEFAULT_CHUNKS;
    let report = build::build(&request, &mut |_| {}).unwrap();
    assert!(report.verify.ok(), "{}", report.verify);

    let naps = outer_file(&report.path, "naps_pkg_layout.dat");
    let image = outer_file(&report.path, "pfs_image.dat");
    let blocks = kraken_image::describe(&naps).unwrap();
    let mount_size = blocks.last().map(|b| b.logical + b.len).unwrap();
    assert!((image.len() as u64) < mount_size, "the image is compressed");
    let mut mount = vec![0u8; mount_size as usize];
    for b in &blocks {
        let bytes = kraken_image::decode_described(&image, b).unwrap();
        mount[b.logical as usize..(b.logical + b.len) as usize].copy_from_slice(&bytes);
    }
    let files = source::scan(source_dir.path()).unwrap();
    // A Kraken build plans with the compressed image's rules (see plan::build_with).
    let meta_base = plan::build_with(
        &files
            .into_iter()
            .filter(|f| !ps5upload_fpkg::cnt_write::CONTAINER_ONLY.contains(&f.path.as_str()))
            .collect::<Vec<_>>(),
        true,
    )
    .unwrap()
    .meta_base;
    let walked = inner::read(&mount, meta_base).unwrap();
    assert!(walked.flt_ok);
    for (path, data) in &expected {
        if ps5upload_fpkg::cnt_write::CONTAINER_ONLY.contains(&path.as_str())
            || path == "sce_sys/param.json"
        {
            continue;
        }
        let f = walked
            .files
            .iter()
            .find(|f| &f.path == path)
            .unwrap_or_else(|| panic!("{path} missing from the mount"));
        assert_eq!(
            &mount[f.offset as usize..(f.offset + f.size) as usize],
            &data[..],
            "{path}"
        );
    }
}

/// The in-memory writer only has the flat layout. Asked for the block layout (the default),
/// it hands the build to the streaming writer instead of writing a block plan flat, and the
/// package decodes block by block like any other.
#[test]
fn an_in_memory_build_of_the_block_layout_is_written_by_the_streaming_writer() {
    use ps5upload_fpkg::kraken_image;
    let source_dir = TempDir::new("mem-kraken-src");
    let out = TempDir::new("mem-kraken-out");
    write_tree(source_dir.path());
    let mut request = BuildRequest::new(source_dir.path(), out.path());
    request.kraken = true;
    request.time = Some((1_700_000_000, 0));
    let report = build::build_in_memory(&request, &mut |_| {}).unwrap();
    assert!(report.verify.ok(), "{}", report.verify);
    let naps = outer_file(&report.path, "naps_pkg_layout.dat");
    let image = outer_file(&report.path, "pfs_image.dat");
    let blocks = kraken_image::describe(&naps).unwrap();
    assert!(!blocks.is_empty());
    for b in &blocks {
        kraken_image::decode_described(&image, b).unwrap();
    }
    assert!(!out
        .path()
        .join(format!("{CONTENT_ID}.pkg.partial"))
        .exists());
}

/// A title whose module imports libSceAmpr gets an `ampr_emu.index` generated into its image
/// root when the dump has none, listing every packaged file at its packaged size; a title that
/// does not import it gets none.
#[test]
fn a_libsceampr_title_gets_an_ampr_index() {
    use ps5upload_fpkg::kraken_image;
    let mount_of = |source: &Path, name: &str| -> Vec<u8> {
        let out = TempDir::new(name);
        let mut request = BuildRequest::new(source, out.path());
        request.time = Some((1_700_000_000, 0));
        let mut phases = Vec::new();
        let report = build::build(&request, &mut |p| phases.push(p.to_string())).unwrap();
        assert!(report.verify.ok(), "{}", report.verify);
        let naps = outer_file(&report.path, "naps_pkg_layout.dat");
        let image = outer_file(&report.path, "pfs_image.dat");
        let blocks = kraken_image::describe(&naps).unwrap();
        let size = blocks.last().map(|b| b.logical + b.len).unwrap();
        let mut mount = vec![0u8; size as usize];
        for b in &blocks {
            let bytes = kraken_image::decode_described(&image, b).unwrap();
            mount[b.logical as usize..(b.logical + b.len) as usize].copy_from_slice(&bytes);
        }
        mount
    };
    let find = |hay: &[u8], needle: &[u8]| hay.windows(needle.len()).position(|w| w == needle);

    let plain = TempDir::new("ampr-plain");
    write_tree(plain.path());
    assert!(find(&mount_of(plain.path(), "ampr-plain-out"), b"AMPRIDX3").is_none());

    let ampr = TempDir::new("ampr-src");
    write_tree(ampr.path());
    let mut eboot: Vec<u8> = (0..4096u32).map(|i| (i % 251) as u8).collect();
    eboot[1000..1014].copy_from_slice(b"libSceAmpr.prx");
    std::fs::write(ampr.path().join("eboot.bin"), &eboot).unwrap();
    let mount = mount_of(ampr.path(), "ampr-out");
    let at = find(&mount, b"AMPRIDX3").expect("the image carries an ampr_emu.index");
    let index = &mount[at..];
    let u64_at = |o: usize| u64::from_le_bytes(index[o..o + 8].try_into().unwrap());
    let u32_at = |o: usize| u32::from_le_bytes(index[o..o + 4].try_into().unwrap());
    let n = u64_at(0x10) as usize;
    let paths_at = 0x30 + n * 24;
    let listed: Vec<(String, u64)> = (0..n)
        .map(|i| {
            let r = 0x30 + i * 24;
            let (off, len) = (u32_at(r) as usize, u32_at(r + 4) as usize);
            let path = std::str::from_utf8(&index[paths_at + off..paths_at + off + len]).unwrap();
            (path.to_string(), u64_at(r + 8))
        })
        .collect();
    assert!(
        listed.contains(&("/app0/eboot.bin".to_string(), 4096)),
        "{listed:?}"
    );
    assert!(listed.contains(&("/app0/data/large.bin".to_string(), 600 * 1024)));
    // The icons the container carries instead of the image are not listed.
    assert!(!listed.iter().any(|(p, _)| p == "/app0/sce_sys/icon0.png"));
}

/// A dump's own `ampr_emu.index` describes the folder as it was dumped. The package carries
/// one regenerated from what it actually holds: param.json after its rewrite, an executable
/// after its repair, without the files left out — so every listed size is the packaged one.
#[test]
fn a_dumps_stale_ampr_index_is_regenerated_from_the_packaged_files() {
    use ps5upload_fpkg::{ampr_index, kraken_image};
    let src = TempDir::new("stale-index-src");
    write_tree(src.path());
    // "free" DRM is rewritten to "standard", which changes param.json's size.
    std::fs::write(
        src.path().join("sce_sys/param.json"),
        format!(
            "{{\"contentId\":\"{CONTENT_ID}\",\"contentVersion\":\"01.001.000\",\
             \"titleId\":\"PPSA01234\",\"applicationDrmType\":\"free\"}}"
        ),
    )
    .unwrap();
    let mut eboot: Vec<u8> = (0..4096u32).map(|i| (i % 251) as u8).collect();
    eboot[1000..1014].copy_from_slice(b"libSceAmpr.prx");
    std::fs::write(src.path().join("eboot.bin"), &eboot).unwrap();
    // A module whose version records start 3 bytes before its header's marker: the repair
    // inserts 3 bytes.
    let record = |name: &str| {
        let mut r = vec![0, 0];
        r.extend_from_slice(&((name.len() + 17) as u16).to_le_bytes());
        r.push(8);
        r.extend_from_slice(name.as_bytes());
        r.extend_from_slice(&0x0100_0000u64.to_le_bytes());
        r.extend_from_slice(&0x0100_0000u64.to_le_bytes());
        r
    };
    let mut module = vec![0x54, 0x14, 0xF5, 0xEE];
    module.resize(0x200, 0x22);
    let records_at = module.len();
    module.extend_from_slice(&record("libc:"));
    module[0x10..0x18].copy_from_slice(&((records_at + 3) as u64).to_le_bytes());
    std::fs::write(src.path().join("data/mod.sprx"), &module).unwrap();
    // Left out of every package as a stale packaging sidecar.
    std::fs::write(src.path().join("sce_sys/ext_info.dat"), [1u8; 40]).unwrap();
    // The dump's index, made from the folder as it is on disk.
    let on_disk: Vec<(String, u64)> = source::scan(src.path())
        .unwrap()
        .into_iter()
        .map(|f| (f.path, f.size))
        .collect();
    std::fs::write(
        src.path().join("ampr_emu.index"),
        ampr_index::build(&on_disk, 0).unwrap(),
    )
    .unwrap();

    let out = TempDir::new("stale-index-out");
    let mut request = BuildRequest::new(src.path(), out.path());
    request.time = Some((1_700_000_000, 0));
    let mut phases = Vec::new();
    let report = build::build(&request, &mut |p| phases.push(p.to_string())).unwrap();
    assert!(report.verify.ok(), "{}", report.verify);
    assert!(
        phases
            .iter()
            .any(|p| p.starts_with("regenerating ampr_emu.index")),
        "{phases:?}"
    );

    let naps = outer_file(&report.path, "naps_pkg_layout.dat");
    let image = outer_file(&report.path, "pfs_image.dat");
    let blocks = kraken_image::describe(&naps).unwrap();
    let size = blocks.last().map(|b| b.logical + b.len).unwrap();
    let mut mount = vec![0u8; size as usize];
    for b in &blocks {
        let bytes = kraken_image::decode_described(&image, b).unwrap();
        mount[b.logical as usize..(b.logical + b.len) as usize].copy_from_slice(&bytes);
    }
    // The inner superblock opens the metadata region, on a block boundary after the data.
    let meta_base = (0..mount.len() / 0x10000)
        .rev()
        .map(|b| b * 0x10000)
        .find(|&at| {
            mount[at..at + 8] == 2u64.to_le_bytes()
                && mount[at + 8..at + 16] == 20_130_315u64.to_le_bytes()
        })
        .unwrap() as u64;
    let walked = inner::read(&mount, meta_base).unwrap();
    let file = |path: &str| walked.files.iter().find(|f| f.path == path).unwrap();
    let index_file = file("ampr_emu.index");
    let index = &mount[index_file.offset as usize..(index_file.offset + index_file.size) as usize];
    let mut listed = ampr_index::parse(index).expect("a well-formed index");
    let mut packaged: Vec<(String, u64)> = walked
        .files
        .iter()
        .filter(|f| f.path != "ampr_emu.index")
        .map(|f| (f.path.clone(), f.size))
        .collect();
    let mut listed_pairs: Vec<(String, u64)> = listed.drain(..).map(|e| (e.path, e.size)).collect();
    packaged.sort();
    listed_pairs.sort();
    assert_eq!(listed_pairs, packaged, "the index lists exactly the image");
    assert_eq!(file("data/mod.sprx").size, module.len() as u64 + 3);
    assert!(!listed_pairs
        .iter()
        .any(|(p, _)| p == "sce_sys/ext_info.dat"));
    assert_ne!(
        file("sce_sys/param.json").size,
        std::fs::metadata(src.path().join("sce_sys/param.json"))
            .unwrap()
            .len()
    );
}

/// A game in zstd packs keeps its own `ampr_emu.index` byte for byte: it lists the files inside
/// the packs, which are not on disk, and one made from the folder would leave every packed file
/// unserved.
#[test]
fn a_zstd_packed_games_index_goes_in_as_it_is() {
    use ps5upload_fpkg::{ampr_index, kraken_image};
    let src = TempDir::new("zstd-index-src");
    write_tree(src.path());
    let mut eboot: Vec<u8> = (0..4096u32).map(|i| (i % 251) as u8).collect();
    eboot[1000..1014].copy_from_slice(b"libSceAmpr.prx");
    std::fs::write(src.path().join("eboot.bin"), &eboot).unwrap();
    let mut zstd = b"AMPRZPK1".to_vec();
    zstd.resize(128, 0);
    std::fs::write(src.path().join("ampr_zstd.index"), &zstd).unwrap();
    let mut listed: Vec<(String, u64)> = source::scan(src.path())
        .unwrap()
        .into_iter()
        .map(|f| (f.path, f.size))
        .collect();
    listed.push(("data/packed.bin".to_string(), 1 << 20));
    let own = ampr_index::build(&listed, 0).unwrap();
    std::fs::write(src.path().join("ampr_emu.index"), &own).unwrap();

    let out = TempDir::new("zstd-index-out");
    let mut request = BuildRequest::new(src.path(), out.path());
    request.time = Some((1_700_000_000, 0));
    let mut phases = Vec::new();
    let report = build::build(&request, &mut |p| phases.push(p.to_string())).unwrap();
    assert!(report.verify.ok(), "{}", report.verify);
    assert!(
        phases
            .iter()
            .any(|p| p.starts_with("keeping the zstd-packed game's ampr_emu.index")),
        "{phases:?}"
    );
    let naps = outer_file(&report.path, "naps_pkg_layout.dat");
    let image = outer_file(&report.path, "pfs_image.dat");
    let blocks = kraken_image::describe(&naps).unwrap();
    let size = blocks.last().map(|b| b.logical + b.len).unwrap();
    let mut mount = vec![0u8; size as usize];
    for b in &blocks {
        let bytes = kraken_image::decode_described(&image, b).unwrap();
        mount[b.logical as usize..(b.logical + b.len) as usize].copy_from_slice(&bytes);
    }
    let at = mount
        .windows(own.len())
        .position(|w| w == own.as_slice())
        .is_some();
    assert!(at, "the package carries the game's own index");
}

/// Two paths an `ampr_emu.index` cannot tell apart stop the build with a message naming them.
#[test]
fn a_case_collision_in_an_ampr_title_is_refused() {
    let src = TempDir::new("case-src");
    write_tree(src.path());
    let mut eboot: Vec<u8> = (0..4096u32).map(|i| (i % 251) as u8).collect();
    eboot[1000..1014].copy_from_slice(b"libSceAmpr.prx");
    std::fs::write(src.path().join("eboot.bin"), &eboot).unwrap();
    std::fs::write(src.path().join("data/Case.bin"), b"a").unwrap();
    std::fs::write(src.path().join("data/case.bin"), b"b").unwrap();
    if source::scan(src.path()).unwrap().len() < 9 {
        // A case-insensitive file system kept one file: nothing to test here.
        return;
    }
    let out = TempDir::new("case-out");
    let err = match build::build(&BuildRequest::new(src.path(), out.path()), &mut |_| {}) {
        Ok(_) => panic!("built a package whose index cannot tell two files apart"),
        Err(e) => e.to_string(),
    };
    assert!(
        err.contains("data/Case.bin") && err.contains("data/case.bin"),
        "{err}"
    );
}

/// A build reports its stages in order, each once: what the Convert screen's stage list shows.
/// A minimal unsigned PS5 executable: one `PT_LOAD` of the file past its headers.
fn unsigned_elf() -> Vec<u8> {
    let mut f: Vec<u8> = (0..0x3000u32).map(|i| (i * 7 + 3) as u8).collect();
    f[..0x78].fill(0);
    f[..8].copy_from_slice(&[0x7F, b'E', b'L', b'F', 2, 1, 1, 9]);
    f[0x10..0x12].copy_from_slice(&0xFE10u16.to_le_bytes());
    f[0x12..0x14].copy_from_slice(&0x3Eu16.to_le_bytes());
    f[0x14..0x18].copy_from_slice(&1u32.to_le_bytes());
    f[0x20..0x28].copy_from_slice(&0x40u64.to_le_bytes()); // e_phoff
    f[0x34..0x36].copy_from_slice(&0x40u16.to_le_bytes()); // e_ehsize
    f[0x36..0x38].copy_from_slice(&0x38u16.to_le_bytes()); // e_phentsize
    f[0x38..0x3A].copy_from_slice(&1u16.to_le_bytes()); // e_phnum
    f[0x40..0x44].copy_from_slice(&1u32.to_le_bytes()); // PT_LOAD
    f[0x48..0x50].copy_from_slice(&0x1000u64.to_le_bytes()); // p_offset
    f[0x60..0x68].copy_from_slice(&0x2000u64.to_le_bytes()); // p_filesz
    f
}

/// An unsigned eboot goes into a package fake-signed: the console's loader refuses a plain ELF.
/// The package verifies, holds the signed bytes with the segment inside them, and the source
/// is left as it was.
#[test]
fn an_unsigned_eboot_is_fake_signed_in_the_package() {
    let source_dir = TempDir::new("unsigned-source");
    let output_dir = TempDir::new("unsigned-out");
    write_tree(source_dir.path());
    let elf = unsigned_elf();
    std::fs::write(source_dir.path().join("eboot.bin"), &elf).unwrap();

    let request = BuildRequest {
        time: Some((1_700_000_000, 0)),
        seed: Some([0x42; 16]),
        ..BuildRequest::new(source_dir.path(), output_dir.path())
    };
    let mut phases = Vec::new();
    let report = build::build(&request, &mut |phase| phases.push(phase.to_string())).unwrap();
    assert!(report.verify.ok(), "{}", report.verify);
    assert!(
        phases.iter().any(|p| p.contains("fake-signing 1")),
        "{phases:?}"
    );

    let mut built = source::open(&report.path).unwrap();
    let eboot = built.read("eboot.bin").unwrap();
    // The signing writes the older mark; a package build's own repair makes it the PS5 one.
    assert_eq!(eboot[..4], source::magic::SELF_PS5);
    assert!(eboot.len() > elf.len() - 0x1000);
    assert!(
        eboot.windows(0x2000).any(|w| w == &elf[0x1000..0x3000]),
        "the segment's bytes are in the SELF"
    );
    assert_eq!(
        std::fs::read(source_dir.path().join("eboot.bin")).unwrap(),
        elf
    );
}

#[test]
fn a_build_reports_its_stages_in_order() {
    use ps5upload_fpkg::build::{BuildControl, Stage};
    let source_dir = TempDir::new("stages-src");
    let out = TempDir::new("stages-out");
    write_tree(source_dir.path());
    let mut request = BuildRequest::new(source_dir.path(), out.path());
    request.time = Some((1_700_000_000, 0));
    let mut seen = Vec::new();
    let mut on_stage = |s: Stage| seen.push(s);
    let mut control = BuildControl {
        stage: Some(&mut on_stage),
        ..BuildControl::default()
    };
    let report = build::build_controlled(&request, &mut |_| {}, &mut control).unwrap();
    assert!(report.verify.ok());
    let _ = control;
    assert_eq!(
        seen,
        vec![
            Stage::Check,
            Stage::Plan,
            Stage::Compress,
            Stage::Write,
            Stage::Verify
        ]
    );
    assert_eq!(Stage::Compress.id(), "compress");
    assert_eq!(Stage::Verify.index(), 4);
}

/// A remembered output folder that is gone (an unplugged drive) must not stop the check: the
/// inspection still answers, reporting the room on the nearest folder that exists.
#[test]
fn inspecting_toward_a_missing_output_folder_still_answers() {
    let dir = TempDir::new("missing-out-src");
    write_tree(dir.path());
    let gone = dir.path().join("no/such/drive/fpkg");
    let inspection = build::inspect(dir.path(), &gone).unwrap();
    assert!(inspection.files > 0);
}

/// The Convert tiles' numbers: each level's estimated size and time for this game.
#[test]
fn estimates_rank_the_levels_and_cover_the_game() {
    let dir = TempDir::new("estimate-src");
    write_tree(dir.path());
    let e = build::estimate(dir.path(), Some(dir.path())).unwrap();
    assert!(e.smallest.bytes <= e.balanced.bytes && e.balanced.bytes <= e.fast.bytes);
    // The tree is mostly a 600 KiB run of one byte: well under its size once compressed.
    assert!(e.balanced.bytes < 600 * 1024);
    assert!(e.fast.seconds <= e.smallest.seconds);
}

/// A package too big for the console it is for is refused before a byte of the game is read or
/// written: 300 GiB (a sparse file, so no disk is used) is past what 9.60 opens.
#[cfg(unix)]
#[test]
fn a_package_too_big_for_its_firmware_is_refused_before_any_work() {
    use ps5upload_fpkg::package_limit::Firmware;
    let source_dir = TempDir::new("too-big-src");
    let out = TempDir::new("too-big-out");
    write_tree(source_dir.path());
    let huge = std::fs::File::create(source_dir.path().join("data/huge.bin")).unwrap();
    huge.set_len(300 << 30).unwrap();
    drop(huge);
    let mut request = BuildRequest::new(source_dir.path(), out.path());
    request.level = ps5upload_fpkg::kraken::Level::Stored;
    request.size_target.target = Firmware::parse("9.60");
    let started = std::time::Instant::now();
    let mut lines = Vec::new();
    let err = build::build(&request, &mut |l| lines.push(l.to_string()))
        .map(|_| ())
        .unwrap_err()
        .to_string();
    assert!(
        err.contains("This package would be 300.5 GiB. PS5 firmware 7.xx to 10.xx can't open a fake package larger than 256 GiB")
            && err.contains("Keep it as a game image instead"),
        "{err}"
    );
    assert!(started.elapsed() < std::time::Duration::from_secs(60));
    assert!(
        !lines.iter().any(|l| l.contains("planning")),
        "refused before planning: {lines:?}"
    );
    assert_eq!(
        std::fs::read_dir(out.path()).unwrap().count(),
        0,
        "nothing written"
    );
}

/// The layout index a build reports is the descriptor it wrote, and the plan predicts it.
#[test]
fn a_build_reports_its_layout_index() {
    let source_dir = TempDir::new("index-src");
    let out = TempDir::new("index-out");
    write_tree(source_dir.path());
    for i in 0..300 {
        let dir = source_dir.path().join(format!("data/many/{}", i % 9));
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join(format!("f{i}.bin")), vec![i as u8; 100 + i * 37]).unwrap();
    }
    let mut request = BuildRequest::new(source_dir.path(), out.path());
    request.time = Some((1_700_000_000, 0));
    // One chunk: the PlayGo placeholders' 64 KiB-aligned blocks add anchors the prediction
    // below does not count.
    request.playgo_chunks = ps5upload_fpkg::playgo::DEFAULT_CHUNKS;
    let report = build::build(&request, &mut |_| {}).unwrap();
    let naps = outer_file(&report.path, "naps_pkg_layout.dat");
    assert_eq!(report.layout_index, naps.len() as u64);
    assert!(report.warnings.iter().all(|w| !w.contains("layout index")));
    // Predicted from the plan and the stored image's length, which the descriptor records.
    let image = outer_file(&report.path, "pfs_image.dat");
    let blocks = ps5upload_fpkg::kraken_image::describe(&naps).unwrap();
    let files = u64::from_le_bytes(naps[0..8].try_into().unwrap()) & 0xFF_FFFF;
    let mount = blocks.last().map(|b| b.logical + b.len).unwrap();
    assert_eq!(
        ps5upload_fpkg::kraken_image::layout_len(
            files + 1 - 3,
            mount,
            image.len() as u64,
            blocks.len() as u64
        ),
        report.layout_index
    );
}

/// A game with a file no compressor shrinks (`size` bytes of a hashed counter, made as it is
/// read: nothing on disk) beside the real tree.
struct Incompressible {
    inner: Box<dyn source::SourceTree>,
    files: Vec<source::SourceFile>,
    size: u64,
}

const NOISE: &str = "data/noise.bin";

/// `len` bytes of noise at `offset`: each 8-byte word from its own index, so any range reads
/// the same bytes.
fn noise(offset: u64, len: usize) -> Vec<u8> {
    let skip = (offset % 8) as usize;
    let mut out = Vec::with_capacity(len + 16);
    let mut word = offset / 8;
    while out.len() < len + skip {
        let mut x = word.wrapping_mul(0x9E37_79B9_7F4A_7C15) ^ 0x2545_F491_4F6C_DD1D;
        x ^= x >> 31;
        x = x.wrapping_mul(0xBF58_476D_1CE4_E5B9);
        x ^= x >> 29;
        out.extend_from_slice(&x.to_le_bytes());
        word += 1;
    }
    out[skip..skip + len].to_vec()
}

impl source::SourceTree for Incompressible {
    fn files(&self) -> &[source::SourceFile] {
        &self.files
    }
    fn read(&mut self, path: &str) -> ps5upload_fpkg::Result<Vec<u8>> {
        assert_ne!(path, NOISE, "the whole noise file is never read");
        self.inner.read(path)
    }
    fn read_range(
        &mut self,
        path: &str,
        offset: u64,
        len: usize,
    ) -> ps5upload_fpkg::Result<Vec<u8>> {
        if path == NOISE {
            let len = self.size.saturating_sub(offset).min(len as u64) as usize;
            return Ok(noise(offset, len));
        }
        self.inner.read_range(path, offset, len)
    }
    fn describe(&self) -> String {
        "a game with noise".into()
    }
}

/// A compressed build whose uncompressed size is past the ceiling is refused before anything
/// is written when a sample shows it doesn't shrink enough: 300 GiB of noise is past what 9.60
/// opens, compressed or not.
#[test]
fn a_compressed_package_that_wont_shrink_enough_is_refused_before_any_work() {
    use ps5upload_fpkg::package_limit::Firmware;
    if std::env::var("PS5UPLOAD_FPKG_KRAKEN_STORE").as_deref() == Ok("1") {
        return;
    }
    let source_dir = TempDir::new("noise-src");
    let out = TempDir::new("noise-out");
    write_tree(source_dir.path());
    let mut request = BuildRequest::new(source_dir.path(), out.path());
    request.kraken = true;
    request.level = ps5upload_fpkg::kraken::Level::Fast;
    request.size_target.target = Firmware::parse("9.60");
    request.reader = Some(build::SourceReader(std::sync::Arc::new(|inner| {
        let size = 300u64 << 30;
        let mut files = inner.files().to_vec();
        files.push(source::SourceFile {
            path: NOISE.into(),
            size,
        });
        Ok(Box::new(Incompressible { inner, files, size }) as Box<dyn source::SourceTree>)
    })));
    let mut lines = Vec::new();
    let err = build::build(&request, &mut |l| lines.push(l.to_string()))
        .map(|_| ())
        .unwrap_err()
        .to_string();
    assert!(
        err.starts_with("This package would be about 29")
            && err.contains(
                "PS5 firmware 7.xx to 10.xx can't open a fake package larger than 256 GiB"
            ),
        "{err}"
    );
    assert!(
        lines.iter().any(|l| l.contains("sampling how far")),
        "{lines:?}"
    );
    assert!(!lines.iter().any(|l| l.contains("planning")), "{lines:?}");
    assert_eq!(std::fs::read_dir(out.path()).unwrap().count(), 0);
}

/// `write_tree` plus voice and text files for three languages, and one file whose name only
/// looks like a language (`frame.bin`).
fn write_language_tree(root: &Path) {
    write_tree(root);
    for (path, len) in [
        ("Localization/fr-FR/strings.bin", 3000usize),
        ("Localization/de-DE/strings.bin", 2000),
        ("audio/lang_fr_voice.pck", 70_000),
        ("audio/lang_en_voice.pck", 50_000),
        ("data/frame.bin", 500),
    ] {
        let full = root.join(path);
        std::fs::create_dir_all(full.parent().unwrap()).unwrap();
        std::fs::write(&full, vec![(len % 251) as u8; len]).unwrap();
    }
}

fn packaged_paths(pkg: &Path) -> Vec<String> {
    let tree = source::open(pkg).unwrap();
    let mut paths: Vec<String> = tree.files().iter().map(|f| f.path.clone()).collect();
    paths.sort();
    paths
}

fn language_request(source: &Path, out: &Path) -> BuildRequest {
    BuildRequest {
        time: Some((1_700_000_000, 0)),
        seed: Some([0x42; 16]),
        ..BuildRequest::new(source, out)
    }
}

/// #1221: nothing picked is today's build. The same game built with no languages asked and
/// with an empty list gives the same package byte for byte, every file in it.
#[test]
fn leaving_out_no_language_builds_the_same_package() {
    let source_dir = TempDir::new("lang-same-src");
    write_language_tree(source_dir.path());
    let (out_a, out_b) = (TempDir::new("lang-same-a"), TempDir::new("lang-same-b"));
    let plain = language_request(source_dir.path(), out_a.path());
    assert!(
        plain.leave_out_languages.is_empty(),
        "nothing is left out by default"
    );
    let mut lines_a = Vec::new();
    let a = build::build(&plain, &mut |l| lines_a.push(l.to_string())).unwrap();
    let empty = BuildRequest {
        leave_out_languages: Vec::new(),
        ..language_request(source_dir.path(), out_b.path())
    };
    let mut lines_b = Vec::new();
    let b = build::build(&empty, &mut |l| lines_b.push(l.to_string())).unwrap();
    assert!(a.verify.ok() && b.verify.ok());
    assert_eq!(a.left_out_languages, None);
    assert_eq!(b.left_out_languages, None);
    let (bytes_a, bytes_b) = (
        std::fs::read(&a.path).unwrap(),
        std::fs::read(&b.path).unwrap(),
    );
    assert!(bytes_a == bytes_b, "the two packages differ");
    eprintln!(
        "no-language package: {} bytes, sha3-256 {}",
        bytes_a.len(),
        hex(&ps5upload_fpkg::crypto::sha3(&bytes_a))
    );
    assert_eq!(lines_a, lines_b);
    assert!(
        !lines_a.iter().any(|l| l.contains("leaving out")),
        "{lines_a:?}"
    );
    let paths = packaged_paths(&a.path);
    for path in [
        "Localization/fr-FR/strings.bin",
        "Localization/de-DE/strings.bin",
        "audio/lang_fr_voice.pck",
        "audio/lang_en_voice.pck",
        "data/frame.bin",
    ] {
        assert!(paths.iter().any(|p| p == path), "{path} missing: {paths:?}");
    }
}

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

/// #1221: a picked language's files are not in the package, the others' are, and the build
/// says what it left out.
#[test]
fn a_picked_language_is_left_out_of_the_package() {
    let source_dir = TempDir::new("lang-out-src");
    write_language_tree(source_dir.path());
    let out = TempDir::new("lang-out");
    let request = BuildRequest {
        leave_out_languages: vec!["FR".to_string()],
        ..language_request(source_dir.path(), out.path())
    };
    let mut lines = Vec::new();
    let report = build::build(&request, &mut |l| lines.push(l.to_string())).unwrap();
    assert!(report.verify.ok(), "{}", report.verify);
    let paths = packaged_paths(&report.path);
    // The game's own French files; the build's PlayGo placeholders (`playgo-languages/`) are
    // not the game's.
    for gone in ["Localization/fr-FR/strings.bin", "audio/lang_fr_voice.pck"] {
        assert!(!paths.iter().any(|p| p == gone), "{gone}: {paths:?}");
    }
    for path in [
        "Localization/de-DE/strings.bin",
        "audio/lang_en_voice.pck",
        "data/frame.bin",
        "eboot.bin",
    ] {
        assert!(paths.iter().any(|p| p == path), "{path} missing: {paths:?}");
    }
    assert_eq!(
        report.left_out_languages.as_deref(),
        Some("left out 2 file(s), 73 KB of French")
    );
    assert!(
        lines
            .iter()
            .any(|l| l == "leaving out French: 2 file(s), 73 KB"),
        "{lines:?}"
    );
}

#[test]
fn a_language_the_app_does_not_know_is_refused() {
    let source_dir = TempDir::new("lang-bad-src");
    write_language_tree(source_dir.path());
    let out = TempDir::new("lang-bad");
    let request = BuildRequest {
        leave_out_languages: vec!["klingon".to_string()],
        ..language_request(source_dir.path(), out.path())
    };
    let err = build::build(&request, &mut |_| {})
        .err()
        .unwrap()
        .to_string();
    assert!(err.contains("klingon"), "{err}");
    assert_eq!(std::fs::read_dir(out.path()).unwrap().count(), 0);
}

// Test scratch paths removed when the test process exits (engine/test-support/test_tmp.rs).
#[path = "../../../test-support/test_tmp.rs"]
mod test_tmp;
