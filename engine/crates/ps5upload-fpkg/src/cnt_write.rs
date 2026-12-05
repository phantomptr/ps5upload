//! The `\x7FCNT` metadata container writer: header, entries, digests and signature.
//!
//! Big-endian throughout, offsets relative to the container. The entry set, flags, header
//! constants and digest formulas are the ones measured on the three samples; the body is
//! laid out in the sample's order, which puts the entry table (`0x0100`, which *is* the
//! entry table) right after the general digests and the digest table after it.

use std::collections::HashMap;

use crate::cnt::ids;
use crate::crypto::{derive_pfs_key, sha3};
use crate::keys;
use crate::rsa;
use crate::{format_err, Result, BLOCK};

/// Where the body region starts.
const BODY_AT: usize = 0x2000;
/// Offset of the package digest (the container's self-seal).
const PACKAGE_DIGEST_AT: usize = 0xFE0;
/// Offset of the header signature.
const SIGNATURE_AT: usize = 0x1000;
/// The leading system entries (0x0001, 0x0010, 0x0020, 0x0080, 0x0100, 0x0200) the header
/// counts at 0x14, and the rows of the entry table the second rollup at 0x120 covers.
const SC_ENTRY_COUNT: u16 = 6;
/// One entry-table row.
const ENTRY_ROW: u32 = 32;
/// The `set_digests` bits a debug package sets.
const GENERAL_DIGEST_SET: u32 = 0x10DE;
/// The general-digests payload's length.
const GENERAL_LEN: usize = 0x20 + 14 * 32;

/// `(id, flags1, name)` in entry-table order.
const ENTRIES: [(u32, u32, &str); 13] = [
    (ids::DIGESTS, 0x4000_0000, ""),
    (ids::ENTRY_KEYS, 0x6000_0000, ""),
    (ids::IMAGE_KEY, 0x6000_0000, ""),
    (ids::GENERAL_DIGESTS, 0x6000_0000, ""),
    (ids::METAS, 0x6000_0000, ""),
    (ids::ENTRY_NAMES, 0x4000_0000, ""),
    (ids::IMAGE_DIGESTS, 0x0800_0000, ""),
    (ids::PLAYGO_CHUNK, 0x0800_0000, "playgo-chunk.dat"),
    (ids::ICON0_PNG, 0x0800_0000, "icon0.png"),
    (ids::ICON0_DDS, 0x0800_0000, "icon0.dds"),
    (ids::PARAM_JSON, 0x0000_0000, "param.json"),
    (ids::PLAYGO_HASH_TABLE, 0x0800_0000, "playgo-hash-table.dat"),
    (ids::PLAYGO_FICM, 0x0800_0000, "playgo-ficm.dat"),
];

/// Presentation files the container carries beside the icons, when the source has them:
/// `(entry id, source path, entry name)`. The ids and names are the ones a Publishing Tools
/// package uses for the same files. Each is also left in the image, as that package does.
pub const PRESENTATION: [(u32, &str, &str); 8] = [
    (ids::SAVE_DATA_PNG, "sce_sys/save_data.png", "save_data.png"),
    (ids::PIC0_PNG, "sce_sys/pic0.png", "pic0.png"),
    (ids::SND0_AT9, "sce_sys/snd0.at9", "snd0.at9"),
    (ids::PIC0_DDS, "sce_sys/pic0.dds", "pic0.dds"),
    (ids::PIC1_DDS, "sce_sys/pic1.dds", "pic1.dds"),
    (
        ids::TROPHY,
        "sce_sys/trophy2/trophy00.ucp",
        "trophy2/trophy00.ucp",
    ),
    (ids::UDS, "sce_sys/uds/uds00.ucp", "uds/uds00.ucp"),
    (ids::PIC2_DDS, "sce_sys/pic2.dds", "pic2.dds"),
];

/// Artwork and sound the image need not carry once the container does: the installer
/// extracts the container's copies to `/user/appmeta/<title>/`, which is where the system
/// reads them, and a Publishing Tools image leaves them out. `param.json`, the trophy and
/// UDS data and the NP files stay in the image — our own backport tooling and third-party
/// trophy tools read them from the game's folder.
pub const CONTAINER_ONLY: [&str; 8] = [
    "sce_sys/icon0.png",
    "sce_sys/icon0.dds",
    "sce_sys/pic0.png",
    "sce_sys/pic0.dds",
    "sce_sys/pic1.dds",
    "sce_sys/pic2.dds",
    "sce_sys/snd0.at9",
    "sce_sys/save_data.png",
];

/// The rest of the artwork Publishing Tools 2.79 carries in the container alone (It
/// Takes Two, Uncharted): `pic1.png` and `pic2.png`, the per-language `icon0_NN` and `pic2_NN`
/// in PNG and DDS, and the PlayGo scenario's own pictures. `(entry id, source path, entry
/// name)`, ids as its packages number them (`icon0_10.png` 0x120b, `pic2_11.dds` 0x206c,
/// `playgo-scenario01.dds` 0x3051).
pub static ART: std::sync::LazyLock<Vec<(u32, &'static str, &'static str)>> =
    std::sync::LazyLock::new(|| {
        let mut out: Vec<(u32, String)> =
            vec![(0x1006, "pic1.png".into()), (0x2040, "pic2.png".into())];
        for nn in 0..=30u32 {
            out.push((0x1201 + nn, format!("icon0_{nn:02}.png")));
            out.push((0x1281 + nn, format!("icon0_{nn:02}.dds")));
            out.push((0x2041 + nn, format!("pic2_{nn:02}.png")));
            out.push((0x2061 + nn, format!("pic2_{nn:02}.dds")));
        }
        for nn in 0..64u32 {
            out.push((0x3010 + nn, format!("playgo-scenario{nn:02}.png")));
            out.push((0x3050 + nn, format!("playgo-scenario{nn:02}.dds")));
        }
        out.into_iter()
            .map(|(id, name)| {
                let path: &'static str = Box::leak(format!("sce_sys/{name}").into_boxed_str());
                (id, path, &path["sce_sys/".len()..])
            })
            .collect()
    });

/// Whether `path` is artwork the image need not carry once the container does
/// ([`CONTAINER_ONLY`] and [`ART`]).
pub fn container_only(path: &str) -> bool {
    CONTAINER_ONLY.contains(&path) || ART.iter().any(|(_, p, _)| *p == path)
}

/// Every presentation entry the container may carry beside the icons: [`PRESENTATION`] and
/// [`ART`].
pub fn presentation() -> impl Iterator<Item = (u32, &'static str, &'static str)> {
    PRESENTATION.iter().copied().chain(ART.iter().copied())
}

/// A container entry beyond the fixed set: stored in the clear, digested like the rest.
#[derive(Debug, Clone)]
pub struct ExtraEntry {
    pub id: u32,
    pub name: &'static str,
    pub data: Vec<u8>,
    /// `Some(k)` for a protected entry: stored encrypted with entry key `k` (flags2 `k << 12`).
    pub key_index: Option<u8>,
}

/// The protected entries a dump carries itself: `(id, source path, entry name, key index)`.
/// Encrypted with [`crate::crypto::encrypt_entry`], which needs nothing but the content id and
/// the passcode. Ids, names and key 3 as in Sony's and LibProsperoPkg's packages. The license
/// entries (0x0400/0x0401) are not here: a valid `license.dat` is signed with Sony's debug RIF
/// key, which this project does not use.
pub const PROTECTED: [(u32, &str, &str, u8); 3] = [
    (0x0402, "sce_sys/nptitle.dat", "nptitle.dat", 3),
    (0x2020, "sce_sys/uds/npbind.dat", "uds/npbind.dat", 3),
    (
        0x2021,
        "sce_sys/trophy2/npbind.dat",
        "trophy2/npbind.dat",
        3,
    ),
];

/// The languages a generated PlayGo scenario names, in LibProsperoPkg's order.
pub const SCENARIO_LANGUAGES: [&str; 31] = [
    "ja-JP", "en-US", "fr-FR", "es-ES", "de-DE", "it-IT", "nl-NL", "pt-PT", "ru-RU", "ko-KR",
    "zh-Hant", "zh-Hans", "fi-FI", "sv-SE", "da-DK", "no-NO", "pl-PL", "pt-BR", "en-GB", "tr-TR",
    "es-419", "ar-AE", "fr-CA", "cs-CZ", "hu-HU", "el-GR", "ro-RO", "th-TH", "vi-VN", "id-ID",
    "uk-UA",
];

/// `playgo-scenario.json` (entry `0x3000`): one play-mode scenario covering the package.
///
/// Without it the console logs `[PlayGoCore] ... not found PlayGoScenario json` at every launch,
/// and Minecraft sat on a black screen with its main thread busy: it waits on PlayGo before
/// drawing. LibProsperoPkg's packages carry this exact document and play.
///
/// `language` narrows it to one of [`SCENARIO_LANGUAGES`], as the default and the only language
/// supported: a game that asks PlayGo which languages it has (Battlefield 6 imports
/// `scePlayGoGetLanguageMask`) is then told that one. `None` (or a code that is not one of
/// them) is the document with all 31 and `en-US` as the default, which a build writes only when
/// asked for every language ([`ALL_LANGUAGES`]).
pub fn playgo_scenario_json(language: Option<&str>) -> Vec<u8> {
    let chosen = language.and_then(known_language);
    let list: &[&str] = match &chosen {
        Some(l) => std::slice::from_ref(l),
        None => &SCENARIO_LANGUAGES,
    };
    scenario_json(list, chosen.unwrap_or("en-US"))
}

/// One of [`SCENARIO_LANGUAGES`], by its code.
fn known_language(code: &str) -> Option<&'static str> {
    SCENARIO_LANGUAGES.iter().copied().find(|k| *k == code)
}

/// The value of a build's language option that declares every language, as packages did
/// before they kept to the game's own.
pub const ALL_LANGUAGES: &str = "all";

/// Where a game's languages were read from.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DeclaredBy {
    /// Its own `sce_sys/playgo-scenario.json`.
    Scenario,
    /// The language mask of its own `sce_sys/playgo-chunk.dat`.
    ChunkTable,
    /// Neither names a language: all of them, starting in the default language of its `param.json`.
    ParamDefault,
    /// Nothing names a language at all: all of them, starting in `en-US`.
    Nothing,
}

/// The languages a game ships with and the one it starts in, as the game itself declares them.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct GameLanguages {
    pub supported: Vec<&'static str>,
    pub default: &'static str,
    pub declared_by: DeclaredBy,
}

/// The languages `mask` names ([`crate::playgo::language_mask`]), in [`SCENARIO_LANGUAGES`]'
/// order. Empty for a mask with every bit set: that one names no language in particular.
pub fn languages_of_mask(mask: u64) -> Vec<&'static str> {
    if mask == u64::MAX {
        return Vec::new();
    }
    SCENARIO_LANGUAGES
        .iter()
        .enumerate()
        .filter(|(i, _)| mask & (1u64 << (63 - i)) != 0)
        .map(|(_, l)| *l)
        .collect()
}

/// The game's own languages, so a package declares those and no others.
///
/// A dump can carry the `sce_sys/playgo-scenario.json` and `playgo-chunk.dat` of the package it
/// was installed from. Packaging generates both (see `sdk_rules`), so neither is copied, but
/// what they say about languages is the game's own. In order:
///
/// 1. the scenario's language list and default, when it names a known language;
/// 2. the languages in the chunk table's mask (`chunk_dat`, [`languages_of_mask`]), starting in
///    `param.json`'s default language when the mask holds it;
/// 3. otherwise all 31, starting in `param.json`'s default language
///    (`localizedParameters.defaultLanguage`), or in `en-US` when it names none.
///
/// Most dumps carry neither PlayGo file (none of ten game folders looked at had a scenario, two
/// had a chunk table). For those the console's "Manage Game Content" may list a language pack
/// for each of the 31 (#939); one language chosen under Game language lists none. A single
/// language is not guessed for them, as a game that asks PlayGo for its language mask would be
/// locked to it. The languages `param.json` gives the title a name in are not used for this: a
/// game with thirty of those was seen with a chunk table and scenario of `en-US` alone.
pub fn game_languages(scenario: &[u8], chunk_dat: &[u8], param_json: &[u8]) -> GameLanguages {
    let param_default = crate::source::parse_param_json(param_json).and_then(|p| {
        p.get("localizedParameters")?
            .get("defaultLanguage")?
            .as_str()
            .and_then(known_language)
    });
    if let Some(v) = crate::source::parse_param_json(scenario) {
        let mut supported: Vec<&'static str> = Vec::new();
        let listed = v.get("chunkSupportedLanguages").and_then(|a| a.as_array());
        for code in listed.into_iter().flatten().filter_map(|l| l.as_str()) {
            if let Some(k) = known_language(code) {
                if !supported.contains(&k) {
                    supported.push(k);
                }
            }
        }
        if let Some(first) = supported.first().copied() {
            let default = ["chunkDefaultLanguage", "scenarioDefaultLanguage"]
                .iter()
                .filter_map(|key| v.get(*key)?.as_str().and_then(known_language))
                .find(|d| supported.contains(d))
                .unwrap_or(first);
            return GameLanguages {
                supported,
                default,
                declared_by: DeclaredBy::Scenario,
            };
        }
    }
    let masked = crate::playgo::language_mask(chunk_dat)
        .map(languages_of_mask)
        .unwrap_or_default();
    if let Some(first) = masked.first().copied() {
        let default = param_default
            .filter(|d| masked.contains(d))
            .unwrap_or(first);
        return GameLanguages {
            supported: masked,
            default,
            declared_by: DeclaredBy::ChunkTable,
        };
    }
    // Nothing in the game names its languages. All 31 then, starting in the game's default: a
    // game that asks PlayGo which languages it may use (some do) keeps every one it has. One
    // language alone here would lock such a game to it, and that can't be told from the files.
    // The cost is known (#939): the console may list a language pack for each; choosing one
    // language under Game language avoids that.
    GameLanguages {
        supported: SCENARIO_LANGUAGES.to_vec(),
        default: param_default.unwrap_or("en-US"),
        declared_by: if param_default.is_some() {
            DeclaredBy::ParamDefault
        } else {
            DeclaredBy::Nothing
        },
    }
}

/// The scenario document supporting `list`, starting in `default`.
fn scenario_json(list: &[&str], default: &str) -> Vec<u8> {
    let names = list
        .iter()
        .map(|l| format!(r#""{l}":{{"title":"Scenario #0","description":"Scenario #0"}}"#))
        .collect::<Vec<_>>()
        .join(",");
    let langs = list
        .iter()
        .map(|l| format!(r#""{l}""#))
        .collect::<Vec<_>>()
        .join(",");
    format!(
        r#"{{"scenarioCount":1,"scenarioDefaultId":0,"scenarioDefaultLanguage":"{default}","scenarios":[{{"id":0,"type":"playmode",{names}}}],"chunkDefaultLanguage":"{default}","chunkSupportedLanguages":[{langs}]}}"#
    )
    .into_bytes()
}

/// The languages a package declares: `language` when it is one of [`SCENARIO_LANGUAGES`] (that
/// one alone), all 31 starting in the game's default when it is [`ALL_LANGUAGES`], and otherwise
/// the game's own (`game`, see [`game_languages`]) exactly.
pub fn declared_languages(
    language: Option<&str>,
    game: &GameLanguages,
) -> (Vec<&'static str>, &'static str) {
    match language {
        Some(ALL_LANGUAGES) => (SCENARIO_LANGUAGES.to_vec(), game.default),
        Some(code) => match known_language(code) {
            Some(one) => (vec![one], one),
            None => (game.supported.clone(), game.default),
        },
        None => (game.supported.clone(), game.default),
    }
}

/// The PlayGo scenario entry; see [`playgo_scenario_json`] and [`declared_languages`].
pub fn playgo_scenario_extra(language: Option<&str>, game: &GameLanguages) -> ExtraEntry {
    let (supported, default) = declared_languages(language, game);
    ExtraEntry {
        id: crate::cnt::ids::PLAYGO_SCENARIO_JSON,
        name: "playgo-scenario.json",
        data: scenario_json(&supported, default),
        key_index: None,
    }
}

/// The debug license entries for `content_id`: `license.dat` (0x0400, key 3) and
/// `license.info` (0x0401, key 4), as in Sony's and LibProsperoPkg's packages.
pub fn license_extras(content_id: &str) -> Vec<ExtraEntry> {
    vec![
        ExtraEntry {
            id: 0x0400,
            name: "license.dat",
            data: crate::license::license_dat(content_id).to_vec(),
            key_index: Some(3),
        },
        ExtraEntry {
            id: 0x0401,
            name: "license.info",
            data: crate::license::license_info(content_id).to_vec(),
            key_index: Some(4),
        },
    ]
}

/// The DRM type of a package that carries a debug license — LibProsperoPkg's, in a package
/// that launches. `PS5UPLOAD_FPKG_DRM_TYPE` still overrides it.
pub const LICENSED_DRM_TYPE: u32 = 0x10;

/// The [`PROTECTED`] entries `read` finds (a missing or empty file is skipped).
pub fn protected_extras(read: &mut dyn FnMut(&str) -> Option<Vec<u8>>) -> Vec<ExtraEntry> {
    PROTECTED
        .iter()
        .filter_map(|(id, path, name, key)| {
            let data = read(path).filter(|d| !d.is_empty())?;
            Some(ExtraEntry {
                id: *id,
                name,
                data,
                key_index: Some(*key),
            })
        })
        .collect()
}

/// The [`presentation`] entries `read` finds (a missing or empty file is skipped).
pub fn presentation_extras(read: &mut dyn FnMut(&str) -> Option<Vec<u8>>) -> Vec<ExtraEntry> {
    presentation()
        .filter_map(|(id, path, name)| {
            let data = read(path).filter(|d| !d.is_empty())?;
            Some(ExtraEntry {
                id,
                name,
                data,
                key_index: None,
            })
        })
        .collect()
}

/// Where an entry's payload sits, as Publishing Tools 2.79 orders its body (It Takes
/// Two, Uncharted): the key and table entries, `param.json`, the encrypted entries by id, the
/// image digests, then every other entry by id (the PlayGo chunk table, the `0x1000`-range
/// art, the PlayGo hash tables, the `0x2040` art, the PlayGo scenario and its pictures).
fn body_rank(id: u32) -> (u8, u32) {
    match id {
        ids::ENTRY_KEYS => (0, 0),
        ids::IMAGE_KEY => (1, 0),
        ids::GENERAL_DIGESTS => (2, 0),
        ids::METAS => (3, 0),
        ids::DIGESTS => (4, 0),
        ids::ENTRY_NAMES => (5, 0),
        ids::PARAM_JSON => (6, 0),
        0x0400..=0x0402 | 0x2020 | 0x2021 => (7, id),
        ids::IMAGE_DIGESTS => (8, 0),
        _ => (9, id),
    }
}

/// A game's `content_flags`, as Publishing Tools 2.79 writes them (see [`content_class`]).
pub const GAME_CONTENT_FLAGS: u32 = 0x0a02_0000;

/// Every payload starts on this boundary, as in every sample.
const ENTRY_ALIGN: usize = 16;

pub struct CntParams<'a> {
    pub content_id: &'a str,
    pub param_json: &'a [u8],
    pub icon_png: &'a [u8],
    pub icon_dds: &'a [u8],
    /// Presentation entries beyond the icons; see [`presentation_extras`].
    pub extras: &'a [ExtraEntry],
    pub playgo_chunk: &'a [u8],
    pub playgo_hash_table: &'a [u8],
    pub playgo_ficm: &'a [u8],
    /// One digest per outer block, natural order (the container stores them reversed).
    pub imagedigs: &'a [[u8; 32]],
    pub game_digest: [u8; 32],
    /// The finalized-image header block (`CNT+0x460` is its SHA3).
    pub fih_block: &'a [u8],
    pub outer_size: u64,
    /// Absolute offset of this container (the SI segment follows it).
    pub cnt_offset: u64,
    /// The outer superblock seed (`CNT+0x4A0`).
    pub seed: [u8; 16],
    pub passcode: &'a str,
    /// `0x20` for a game, `0x26` for an app, `0x21` for additional content; DLC also sets
    /// `drm_type` `0x10`. See [`content_class`].
    pub content_type: u32,
    pub drm_type: u32,
    pub content_flags: u32,
    /// The block-aligned inner image size (the promote size).
    pub inner_size: u64,
}

/// `PS5UPLOAD_FPKG_DRM_TYPE` (hex, e.g. `0x10`): a diagnostic override of the container's DRM
/// type (`0x70`). LibProsperoPkg's application packages carry 0x10 where ours carry 0.
pub fn drm_type_override() -> Option<u32> {
    let v = std::env::var("PS5UPLOAD_FPKG_DRM_TYPE").ok()?;
    u32::from_str_radix(v.trim_start_matches("0x"), 16).ok()
}

/// The container's `(content_type, content_flags)` for a package, from its `param.json`.
///
/// Measured on Publishing Tools packages: a game (`applicationCategoryType` 0: Spider-Man 2,
/// Stellar Blade, Black Myth Wukong) is `0x20` / `0x0202_0000`, an app (category 65536: the Web
/// Browser, YouTube) `0x26` / `0x0602_0000`, and additional content `0x21` / `0x0a02_0000`
/// (all seven DLC packages read, from four publishers). A DLC's param.json names neither an
/// `applicationCategoryType` nor an `applicationDrmType`, which every game's and app's does,
/// and a DLC carries no `eboot.bin`; both together tell one apart. A homebrew's minimal
/// param.json names neither key either, but it has an `eboot.bin`: still a game. A param.json
/// with a category but no DRM type, or a DRM type but no category, is still a game.
///
/// A game is `0x0a02_0000` as Publishing Tools 2.79 writes its fake packages (It Takes
/// Two and Uncharted, both `standard` DRM): the upgradable-application bit (`0x0800_0000`) on
/// top of the retail packages' `0x0202_0000`, with `ekc_version` (`0x9C`) 1 beside it.
pub fn content_class(param_json: &[u8], has_eboot: bool) -> (u32, u32) {
    let json = crate::source::parse_param_json(param_json);
    let has = |key: &str| json.as_ref().is_some_and(|j| j.get(key).is_some());
    if !has_eboot && json.is_some() && !has("applicationCategoryType") && !has("applicationDrmType")
    {
        return (0x21, 0x0a02_0000);
    }
    let category = json
        .as_ref()
        .and_then(|j| j.get("applicationCategoryType").and_then(|v| v.as_u64()))
        .unwrap_or(0);
    if category == 0 {
        (0x20, GAME_CONTENT_FLAGS)
    } else {
        (0x26, 0x0602_0000)
    }
}

fn be32_into(buf: &mut [u8], at: usize, value: u32) {
    buf[at..at + 4].copy_from_slice(&value.to_be_bytes());
}

fn be64_into(buf: &mut [u8], at: usize, value: u64) {
    buf[at..at + 8].copy_from_slice(&value.to_be_bytes());
}

struct Body {
    bytes: Vec<u8>,
    /// Entry id to `(offset, size)`.
    spans: HashMap<u32, (u32, u32)>,
}

impl Body {
    fn new() -> Self {
        Self {
            bytes: vec![0u8; BODY_AT],
            spans: HashMap::new(),
        }
    }

    fn add(&mut self, id: u32, data: &[u8]) {
        let aligned = self.bytes.len().next_multiple_of(ENTRY_ALIGN);
        self.bytes.resize(aligned, 0);
        let at = self.bytes.len() as u32;
        self.bytes.extend_from_slice(data);
        self.spans.insert(id, (at, data.len() as u32));
    }

    /// Store `data` but record `size` (<= its length) as the entry's size.
    fn add_sized(&mut self, id: u32, data: &[u8], size: u32) {
        self.add(id, data);
        if let Some(span) = self.spans.get_mut(&id) {
            span.1 = size;
        }
    }

    fn span(&self, id: u32) -> (u32, u32) {
        self.spans[&id]
    }

    fn payload(&self, id: u32) -> &[u8] {
        let (at, size) = self.span(id);
        &self.bytes[at as usize..(at + size) as usize]
    }

    fn write_at(&mut self, at: u32, data: &[u8]) {
        self.bytes[at as usize..at as usize + data.len()].copy_from_slice(data);
    }
}

/// The entry-keys slot: the seed digest, seven key digests and seven RSA wraps. Slot 0
/// wraps the raw passcode, the others the passcode-derived keys.
fn keys_entry(content_id: &str, passcode: &str) -> Vec<u8> {
    let mut out = Vec::with_capacity(32 + 7 * 32 + 7 * 384);
    let mut cid = [0u8; 48];
    let n = content_id.len().min(48);
    cid[..n].copy_from_slice(&content_id.as_bytes()[..n]);
    out.extend_from_slice(&sha3(&cid));
    let keys: Vec<[u8; 32]> = (0..7)
        .map(|i| derive_pfs_key(content_id, passcode, i))
        .collect();
    for key in &keys {
        let mut digest = sha3(key);
        for (d, k) in digest.iter_mut().zip(key) {
            *d ^= k;
        }
        out.extend_from_slice(&digest);
    }
    for (i, key) in keys.iter().enumerate() {
        let modulus = &keys::PASSCODE_MODULI[i * 384..(i + 1) * 384];
        let message: &[u8] = if i == 0 { passcode.as_bytes() } else { key };
        out.extend_from_slice(&rsa::pkcs1_encrypt(modulus, message));
    }
    out
}

/// The image-key slot: 0x800 bytes of back-to-back RSA wraps of the EKPFS.
fn image_key_entry(ekpfs: &[u8; 32]) -> Vec<u8> {
    let mut out = vec![0u8; 0x800];
    let mut at = 0usize;
    while at < out.len() {
        let wrap = rsa::pkcs1_encrypt(&keys::MOUNT_IMAGE_MODULUS, ekpfs);
        let n = wrap.len().min(out.len() - at);
        out[at..at + n].copy_from_slice(&wrap[..n]);
        at += wrap.len();
    }
    out
}

/// The GeneralDigests slot: `0xD256`, type `0x0102`, the set mask, then fourteen slots.
fn general_digests(
    header_prefix: &[u8],
    mount_descriptor: &[u8],
    game_digest: &[u8; 32],
    entry_digest: &dyn Fn(u32) -> Option<[u8; 32]>,
) -> Vec<u8> {
    let mut out = vec![0u8; GENERAL_LEN];
    out[0x00..0x02].copy_from_slice(&0xD256u16.to_be_bytes());
    out[0x02..0x04].copy_from_slice(&0x0102u16.to_be_bytes());
    be32_into(&mut out, 0x1C, GENERAL_DIGEST_SET);
    let mut slot = |i: usize, digest: &[u8; 32]| {
        out[0x20 + i * 32..0x40 + i * 32].copy_from_slice(digest);
    };
    let mut pre = Vec::with_capacity(0x38 + 64);
    pre.extend_from_slice(&header_prefix[0x40..0x78]);
    pre.extend_from_slice(game_digest);
    pre.extend_from_slice(&[0u8; 32]);
    slot(0, &sha3(&pre));
    slot(1, game_digest);
    let mut pre = Vec::with_capacity(0xC0);
    pre.extend_from_slice(&header_prefix[0..0x40]);
    pre.extend_from_slice(mount_descriptor);
    slot(2, &sha3(&pre));
    let mut system = Vec::with_capacity(ids::SYSTEM_DIGEST_IDS.len() * 32);
    for id in ids::SYSTEM_DIGEST_IDS {
        if let Some(digest) = entry_digest(id) {
            system.extend_from_slice(&digest);
        }
    }
    if !system.is_empty() {
        slot(3, &sha3(&system));
    }
    if let Some(param) = entry_digest(ids::PARAM_JSON) {
        slot(5, &param);
    }
    if let (Some(chunk), Some(hash), Some(ficm)) = (
        entry_digest(ids::PLAYGO_CHUNK),
        entry_digest(ids::PLAYGO_HASH_TABLE),
        entry_digest(ids::PLAYGO_FICM),
    ) {
        let mut pre = Vec::with_capacity(96);
        pre.extend_from_slice(&chunk);
        pre.extend_from_slice(&hash);
        pre.extend_from_slice(&ficm);
        slot(6, &sha3(&pre));
    }
    slot(11, game_digest);
    out
}

/// What the container measured, for the install manifest that describes it elsewhere. Every
/// value here is one this writer just fixed; nothing is recomputed from the bytes later.
pub struct Facts {
    /// The container's padded length: where the SI segment begins.
    pub container_size: u64,
    /// The header region's end — the image-digests offset, as the samples record it.
    pub mandatory_size: u64,
    pub body_offset: u64,
    pub body_size: u64,
    pub body_digest: [u8; 32],
    pub package_digest: [u8; 32],
    /// `SHA3` of the finalized-image header block.
    pub fih_digest: [u8; 32],
    /// The general-digest slots the manifest repeats.
    pub content_digest: [u8; 32],
    pub header_digest: [u8; 32],
    pub system_digest: [u8; 32],
    pub param_digest: [u8; 32],
    /// The named entries' `(offset, size, name)`, relative to the container, in offset order.
    pub entries: Vec<(u32, u32, &'static str)>,
}

/// The entry table: the fixed set plus the extras, in id order.
fn entry_list(extras: &[ExtraEntry]) -> Result<Vec<(u32, u32, &'static str)>> {
    let mut entries: Vec<(u32, u32, &'static str)> = ENTRIES.to_vec();
    for extra in extras {
        if entries.iter().any(|(id, _, _)| *id == extra.id) {
            return format_err(format!("container entry {:#06x} given twice", extra.id));
        }
        let flags1 = if extra.key_index.is_some() {
            0x8000_0000
        } else {
            0x0800_0000
        };
        // Publishing Tools 2.79 leaves the license and title entries unnamed.
        let name = if (0x0400..=0x0402).contains(&extra.id) {
            ""
        } else {
            extra.name
        };
        entries.push((extra.id, flags1, name));
    }
    entries.sort_by_key(|(id, _, _)| *id);
    Ok(entries)
}

pub struct Container {
    pub bytes: Vec<u8>,
    pub facts: Facts,
}

/// Build the container. Its length ends where the SI segment begins.
pub fn write(p: &CntParams) -> Result<Container> {
    if p.content_id.len() != 36 || !p.content_id.is_ascii() {
        return format_err("content id must be 36 ASCII characters");
    }
    let entries = entry_list(p.extras)?;
    let count = entries.len();
    let digest_table_len = count * 32;
    let ekpfs = derive_pfs_key(p.content_id, p.passcode, 1);

    // Names table: the empty name, then each named entry's name in entry order.
    let mut names = vec![0u8];
    let mut name_offsets = vec![0u32; count];
    for (i, (_, _, name)) in entries.iter().enumerate() {
        if name.is_empty() {
            continue;
        }
        name_offsets[i] = names.len() as u32;
        names.extend_from_slice(name.as_bytes());
        names.push(0);
    }

    // The body, in the sample's order; the table, digest table and general digests are
    // placeholders until their inputs exist.
    let mut imagedigs = Vec::with_capacity(p.imagedigs.len() * 32);
    for digest in p.imagedigs {
        let mut reversed = *digest;
        reversed.reverse();
        imagedigs.extend_from_slice(&reversed);
    }
    let keys = keys_entry(p.content_id, p.passcode);
    let image_key = image_key_entry(&ekpfs);
    let general_placeholder = vec![0u8; GENERAL_LEN];
    let table_placeholder = vec![0u8; digest_table_len];
    let payload_of = |id: u32| -> &[u8] {
        match id {
            ids::ENTRY_KEYS => &keys,
            ids::IMAGE_KEY => &image_key,
            ids::GENERAL_DIGESTS => &general_placeholder,
            ids::METAS | ids::DIGESTS => &table_placeholder,
            ids::ENTRY_NAMES => &names,
            ids::PARAM_JSON => p.param_json,
            ids::IMAGE_DIGESTS => &imagedigs,
            ids::PLAYGO_CHUNK => p.playgo_chunk,
            ids::ICON0_PNG => p.icon_png,
            ids::ICON0_DDS => p.icon_dds,
            ids::PLAYGO_HASH_TABLE => p.playgo_hash_table,
            ids::PLAYGO_FICM => p.playgo_ficm,
            other => p
                .extras
                .iter()
                .find(|e| e.id == other)
                .map(|e| e.data.as_slice())
                .unwrap_or(&[]),
        }
    };
    let mut order: Vec<u32> = entries.iter().map(|(id, _, _)| *id).collect();
    order.sort_by_key(|id| body_rank(*id));
    let key_of = |id: u32| {
        p.extras
            .iter()
            .find(|e| e.id == id)
            .and_then(|e| e.key_index)
    };
    let mut body = Body::new();
    for id in order {
        match key_of(id) {
            // A protected payload is stored padded to 16 (the cipher's block); the table keeps
            // its real size, so the padding sits in the space the next entry's alignment leaves.
            Some(_) => {
                let data = payload_of(id);
                let mut padded = data.to_vec();
                padded.resize(data.len().next_multiple_of(16), 0);
                body.add_sized(id, &padded, data.len() as u32);
            }
            None => body.add(id, payload_of(id)),
        }
    }
    let body_end = body.bytes.len();
    // Every sample's install segment starts on a 64 KiB boundary — `webbrowser.pkg` carries
    // 42 KiB of zero padding after the container to reach one, and the container's own
    // descriptor records that padded end rather than its content end. The PlayGo CRC table
    // is one entry per block of everything before the segment, so the padding is what makes
    // its length exact.
    let padded_end = body_end.next_multiple_of(BLOCK as usize);

    // The entry table (`0x0100`'s payload), in entry-table order.
    let mut table = vec![0u8; digest_table_len];
    for (i, (id, flags1, _)) in entries.iter().enumerate() {
        let (at, size) = body.span(*id);
        let entry = &mut table[i * 32..(i + 1) * 32];
        be32_into(entry, 0x00, *id);
        be32_into(entry, 0x04, name_offsets[i]);
        be32_into(entry, 0x08, *flags1);
        be32_into(entry, 0x0C, key_of(*id).map_or(0, |k| u32::from(k) << 12));
        be32_into(entry, 0x10, at);
        be32_into(entry, 0x14, size);
    }
    // Protected entries are encrypted now, when their rows (which the key covers) are final.
    for (i, (id, _, _)) in entries.iter().enumerate() {
        let Some(k) = key_of(*id) else { continue };
        let row: [u8; 32] = table[i * 32..(i + 1) * 32].try_into().unwrap();
        let entry_key = derive_pfs_key(p.content_id, p.passcode, u32::from(k));
        let (at, size) = body.span(*id);
        let end = (at + size).next_multiple_of(16) as usize;
        crate::crypto::encrypt_entry(&row, &entry_key, &mut body.bytes[at as usize..end]);
    }
    let metas_at = body.span(ids::METAS).0;
    body.write_at(metas_at, &table);

    // Per-entry digests (the table's own slot stays zero; the general digests are only
    // final once their payload exists).
    let mut digests = vec![0u8; digest_table_len];
    for (i, (id, _, _)) in entries.iter().enumerate() {
        if *id == ids::DIGESTS || *id == ids::GENERAL_DIGESTS {
            continue;
        }
        // A protected entry's digest covers its stored ciphertext, padding included — as
        // LibProsperoPkg writes it, in a package that launches.
        let digest = match key_of(*id) {
            Some(_) => {
                let (at, size) = body.span(*id);
                sha3(&body.bytes[at as usize..(at + size).next_multiple_of(16) as usize])
            }
            None => sha3(body.payload(*id)),
        };
        digests[i * 32..(i + 1) * 32].copy_from_slice(&digest);
    }

    // The header's first 0x80 bytes: the prefix the header digest covers and the content
    // descriptor the content digest covers.
    let mut head = vec![0u8; 0x80];
    head[0..4].copy_from_slice(&[0x7F, b'C', b'N', b'T']);
    be32_into(&mut head, 0x04, 0x20001);
    be32_into(&mut head, 0x08, 0x8000_0000);
    be32_into(&mut head, 0x0C, 0xC);
    be32_into(&mut head, 0x10, count as u32);
    head[0x14..0x16].copy_from_slice(&SC_ENTRY_COUNT.to_be_bytes());
    head[0x16..0x18].copy_from_slice(&(count as u16).to_be_bytes());
    let metas_span = body.span(ids::METAS);
    let names_at = body.span(ids::ENTRY_NAMES).0;
    be32_into(&mut head, 0x18, metas_span.0);
    let rollup_size = names_at - BODY_AT as u32;
    be32_into(&mut head, 0x1C, rollup_size);
    be64_into(&mut head, 0x20, BODY_AT as u64);
    // The samples measure this from the *padded* region end, not the content end:
    // `webbrowser.pkg`'s container holds 307,325 bytes of content in a 0x50000 region and
    // the field reads 0x4E000.
    be64_into(&mut head, 0x28, (padded_end - BODY_AT) as u64);
    be64_into(&mut head, 0x30, body.span(ids::IMAGE_DIGESTS).0 as u64);
    head[0x40..0x64].copy_from_slice(p.content_id.as_bytes());
    be32_into(&mut head, 0x70, p.drm_type);
    be32_into(&mut head, 0x74, p.content_type);
    be32_into(&mut head, 0x78, p.content_flags);

    let mut descriptor = vec![0u8; 0x80];
    be32_into(&mut descriptor, 0x00, 1);
    be32_into(&mut descriptor, 0x04, 1);
    be32_into(&mut descriptor, 0x08, 0xA000_0000);
    descriptor[0x0E..0x10].copy_from_slice(&0x030Cu16.to_be_bytes());
    be64_into(&mut descriptor, 0x10, 0x1_0000);
    be64_into(&mut descriptor, 0x18, p.outer_size);
    // The mount image ends where the SI segment begins — recorded at both `0x28` and `0x30`
    // in every sample.
    let si_offset = p.cnt_offset + padded_end as u64;
    be64_into(&mut descriptor, 0x28, si_offset);
    be64_into(&mut descriptor, 0x30, si_offset);
    be32_into(&mut descriptor, 0x38, 0x1_0000);
    let entry_digest = |id: u32| -> Option<[u8; 32]> {
        let i = entries.iter().position(|(eid, _, _)| *eid == id)?;
        Some(digests[i * 32..(i + 1) * 32].try_into().unwrap())
    };
    // The general digests hash the container's own header bytes, so write the header and
    // descriptor first and hash those.
    body.write_at(0, &head);
    body.write_at(0x400, &descriptor);
    // These two slots sit inside the header-digest preimage, so they land before it.
    body.bytes[0x440..0x460].copy_from_slice(&p.game_digest);
    body.bytes[0x460..0x480].copy_from_slice(&sha3(p.fih_block));
    let head_final = body.bytes[0..0x80].to_vec();
    let descriptor_final = body.bytes[0x400..0x480].to_vec();
    let general = general_digests(
        &head_final,
        &descriptor_final,
        &p.game_digest,
        &entry_digest,
    );
    let general_at = body.span(ids::GENERAL_DIGESTS).0;
    body.write_at(general_at, &general);
    {
        let i = entries
            .iter()
            .position(|(id, _, _)| *id == ids::GENERAL_DIGESTS)
            .unwrap();
        digests[i * 32..(i + 1) * 32].copy_from_slice(&sha3(&general));
    }
    let digest_table_at = body.span(ids::DIGESTS).0;
    body.write_at(digest_table_at, &digests);

    // Header. Every span and payload digest is captured before the buffer moves.
    let imagedigs_span = body.span(ids::IMAGE_DIGESTS);
    let image_key_span = body.span(ids::IMAGE_KEY);
    let image_key_digest = sha3(body.payload(ids::IMAGE_KEY));
    let imagedigs_digest = sha3(body.payload(ids::IMAGE_DIGESTS));
    // The manifest lists the entries the name table names, in offset order — the same set
    // the samples show.
    let mut named: Vec<(u32, u32, &'static str)> = entries
        .iter()
        .filter(|(_, _, name)| !name.is_empty())
        .map(|(id, _, name)| {
            let (at, size) = body.span(*id);
            (at, size, *name)
        })
        .collect();
    named.sort_by_key(|(at, _, _)| *at);
    // The second system-entry rollup covers the key, image-key and general-digest entries and
    // the first SC_ENTRY_COUNT rows of the entry table.
    let sc_spans: Vec<(u32, u32)> = [ids::ENTRY_KEYS, ids::IMAGE_KEY, ids::GENERAL_DIGESTS]
        .iter()
        .map(|id| body.span(*id))
        .chain(std::iter::once((
            body.span(ids::METAS).0,
            u32::from(SC_ENTRY_COUNT) * ENTRY_ROW,
        )))
        .collect();
    let mut cnt = body.bytes;
    // Pad before the tail digests: the body digest covers the padded region, measured on the
    // sample (the region end matches its stored value, its content end does not).
    cnt.resize(padded_end, 0);
    // The container's own size, the quantity Sony's package records here (webbrowser: 327680,
    // exactly its CNT region). This held the inner image's size, which is a different quantity
    // and matches no working package; the scene packages leave the field zero.
    be32_into(&mut cnt, 0x7C, padded_end as u32);
    be32_into(&mut cnt, 0x80, 0x2024_0508);
    be32_into(&mut cnt, 0x84, 0x090F_BFC1);
    // `ekc_version`, 1 where the upgradable-application bit is set, as Publishing Tools
    // 2.79 and LibProsperoPkg write it.
    if p.content_flags & 0x0800_0000 != 0 && p.content_type == 0x20 {
        be32_into(&mut cnt, 0x9C, 1);
    }
    cnt[0x200..0x224].copy_from_slice(&head[0x40..0x64]);
    cnt[0x4A0..0x4B0].copy_from_slice(&p.seed);
    // The container's own absolute offset and its region size. Every sample fills both;
    // ours left them zeroed, which is what a reader uses to bound the container.
    be64_into(&mut cnt, 0x4B0, p.cnt_offset);
    be64_into(&mut cnt, 0x4B8, padded_end as u64);
    be32_into(&mut cnt, 0x510, image_key_span.0);
    be32_into(&mut cnt, 0x514, image_key_span.1);
    be32_into(&mut cnt, 0x518, imagedigs_span.0);
    be32_into(&mut cnt, 0x51C, imagedigs_span.1);
    cnt[0x520..0x540].copy_from_slice(&image_key_digest);
    cnt[0x540..0x560].copy_from_slice(&imagedigs_digest);

    // The digests over container regions.
    let rollup = sha3(&cnt[BODY_AT..BODY_AT + rollup_size as usize]);
    cnt[0x100..0x120].copy_from_slice(&rollup);
    // Every Sony package fills 0x120 (verified on ten: a game, an app, a patch, seven DLC);
    // ours left it zero.
    let mut sc2 = Vec::new();
    for (at, size) in &sc_spans {
        sc2.extend_from_slice(&cnt[*at as usize..(*at + *size) as usize]);
    }
    cnt[0x120..0x140].copy_from_slice(&sha3(&sc2));
    cnt[0x140..0x160].copy_from_slice(&sha3(&digests));
    let body_digest = sha3(&cnt[BODY_AT..padded_end]);
    cnt[0x160..0x180].copy_from_slice(&body_digest);
    let package_digest = sha3(&cnt[..PACKAGE_DIGEST_AT]);
    cnt[PACKAGE_DIGEST_AT..SIGNATURE_AT].copy_from_slice(&package_digest);
    let signature = rsa::pkcs1_encrypt(&keys::METADATA_MODULUS, &sha3(&cnt[..SIGNATURE_AT]));
    cnt[SIGNATURE_AT..SIGNATURE_AT + signature.len()].copy_from_slice(&signature);

    let slot = |i: usize| -> [u8; 32] { general[0x20 + i * 32..0x40 + i * 32].try_into().unwrap() };
    let facts = Facts {
        container_size: padded_end as u64,
        mandatory_size: imagedigs_span.0 as u64,
        body_offset: BODY_AT as u64,
        body_size: (padded_end - BODY_AT) as u64,
        body_digest,
        package_digest,
        fih_digest: sha3(p.fih_block),
        content_digest: slot(0),
        header_digest: slot(2),
        system_digest: slot(3),
        param_digest: slot(5),
        entries: named,
    };
    Ok(Container { bytes: cnt, facts })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::crypto::DEFAULT_PASSCODE;

    /// The pairs read from Publishing Tools packages: a game, an app, and a DLC, whose
    /// param.json (trimmed from Clair Obscur's Deluxe Edition Upgrade) names no category or
    /// DRM type.
    #[test]
    fn the_content_class_follows_the_param_json() {
        let game = br#"{"applicationCategoryType": 0, "applicationDrmType": "standard"}"#;
        let app = br#"{"applicationCategoryType": 65536, "applicationDrmType": "free"}"#;
        let dlc = br#"{"contentId": "EP7579-PPSA17599_00-EXP33DLC10000PS5", "contentVersion":
            "01.000.000", "masterVersion": "01.00", "titleId": "PPSA17599",
            "requiredSystemSoftwareVersion": "0x0000000000000000", "localizedParameters":
            {"defaultLanguage": "en-US", "en-US": {"titleName": "Deluxe Edition Upgrade"}}}"#;
        assert_eq!(content_class(game, true), (0x20, GAME_CONTENT_FLAGS));
        assert_eq!(content_class(app, true), (0x26, 0x0602_0000));
        assert_eq!(content_class(dlc, false), (0x21, 0x0a02_0000));
        // The same minimal param.json with an eboot.bin is a homebrew game, not DLC.
        assert_eq!(content_class(dlc, true), (0x20, GAME_CONTENT_FLAGS));
        // Either key alone keeps it an application; an unreadable file stays a game.
        assert_eq!(
            content_class(br#"{"applicationDrmType": "standard"}"#, false).0,
            0x20
        );
        assert_eq!(
            content_class(br#"{"applicationCategoryType": 0}"#, false).0,
            0x20
        );
        assert_eq!(content_class(b"not json", false).0, 0x20);
    }

    // A test fixture: every field of the parameters with defaults for the fixed ones.
    #[allow(clippy::too_many_arguments)]
    fn params<'a>(
        content_id: &'a str,
        param: &'a [u8],
        png: &'a [u8],
        dds: &'a [u8],
        chunk: &'a [u8],
        hash: &'a [u8],
        ficm: &'a [u8],
        digests: &'a [[u8; 32]],
        fih: &'a [u8],
    ) -> CntParams<'a> {
        CntParams {
            content_id,
            param_json: param,
            icon_png: png,
            icon_dds: dds,
            extras: &[],
            playgo_chunk: chunk,
            playgo_hash_table: hash,
            playgo_ficm: ficm,
            imagedigs: digests,
            game_digest: [3u8; 32],
            fih_block: fih,
            outer_size: 0xB0000,
            cnt_offset: 0xC0000,
            seed: [5u8; 16],
            passcode: DEFAULT_PASSCODE,
            content_type: 0x26,
            drm_type: 0,
            content_flags: 0x0602_0000,
            inner_size: 0x50000,
        }
    }

    #[test]
    fn container_passes_its_own_checks() {
        let id = "UP0000-PPSA01234_00-TESTGAME00000000";
        let param = br#"{"contentId":"UP0000-PPSA01234_00-TESTGAME00000000"}"#;
        let png = vec![0x89u8; 1000];
        let dds = vec![0x44u8; 2000];
        let pg =
            crate::playgo::build(id, &[("eboot.bin".into(), crate::BLOCK, 5)], 0xB0000, 1).unwrap();
        let (chunk, ficm, hash) = (pg.chunk_dat, pg.ficm, pg.hash_table);
        let digests = vec![[9u8; 32]; 11];
        let fih = vec![1u8; crate::BLOCK as usize];
        let cnt = write(&params(
            id, param, &png, &dds, &chunk, &hash, &ficm, &digests, &fih,
        ))
        .unwrap()
        .bytes;
        let parsed = crate::cnt::Cnt::from_bytes(cnt).unwrap();
        assert_eq!(parsed.content_id, id);
        assert_eq!(parsed.entries.len(), 13);
        assert!(parsed.package_digest_ok());
        assert!(parsed.digest_table_digest_ok());
        assert!(parsed.header_rollup_ok());
        assert!(parsed.sc_entries2_ok());
        assert!(parsed.body_digest_ok());
        assert!(parsed.descriptor_ok());
        assert!(parsed.fih_digest_ok(&fih));
        assert_eq!(
            parsed
                .entry_digests()
                .iter()
                .filter(|(_, v)| *v == crate::cnt::EntryDigest::Mismatch)
                .count(),
            0
        );
        assert_eq!(
            parsed.image_digests().unwrap(),
            digests,
            "imagedigs must come back in natural order"
        );
        let checks = parsed.general_digests(&[3u8; 32]);
        assert!(checks.iter().all(|(_, ok)| *ok), "{checks:?}");
        // The name table resolves every named entry.
        let names = parsed.entry(ids::ENTRY_NAMES).unwrap();
        let table = parsed.payload(names);
        for (i, (id, _, name)) in ENTRIES.iter().enumerate() {
            if name.is_empty() {
                continue;
            }
            let entry = parsed.entry(*id).unwrap();
            let at = entry.name_off as usize;
            let end = table[at..].iter().position(|b| *b == 0).unwrap() + at;
            assert_eq!(&table[at..end], name.as_bytes(), "entry {i}");
        }
    }

    /// The layout of a Publishing Tools package with every presentation entry: table in id
    /// order, payloads in its body order and on 16-byte boundaries, the system digest over
    /// all eight presentation entries.
    /// The document LibProsperoPkg writes, byte for byte (its Minecraft package: 2,293 bytes).
    #[test]
    fn playgo_scenario_matches_the_reference() {
        let json = playgo_scenario_json(None);
        assert_eq!(json.len(), 2293);
        let v: serde_json::Value = serde_json::from_slice(&json).unwrap();
        assert_eq!(v["scenarioCount"], 1);
        assert_eq!(v["scenarios"][0]["type"], "playmode");
        assert_eq!(v["chunkSupportedLanguages"].as_array().unwrap().len(), 31);
        assert_eq!(v["scenarios"][0]["en-US"]["title"], "Scenario #0");
    }

    /// A chosen language narrows the package to it, the shape Sony's own scenarios take (Spider-Man
    /// 2 lists its four): that language is the default and the only one supported.
    #[test]
    fn a_chosen_language_is_the_default_and_the_only_one() {
        let v: serde_json::Value =
            serde_json::from_slice(&playgo_scenario_json(Some("fr-FR"))).unwrap();
        assert_eq!(v["scenarioDefaultLanguage"], "fr-FR");
        assert_eq!(v["chunkDefaultLanguage"], "fr-FR");
        assert_eq!(v["chunkSupportedLanguages"], serde_json::json!(["fr-FR"]));
        let names: Vec<&String> = v["scenarios"][0]
            .as_object()
            .unwrap()
            .keys()
            .filter(|k| k.contains('-'))
            .collect();
        assert_eq!(names, ["fr-FR"]);
        // A code the console doesn't know leaves the package as it always was.
        assert_eq!(
            playgo_scenario_json(Some("xx-XX")),
            playgo_scenario_json(None)
        );
    }

    /// The scenario a package of `game` carries with `language` chosen (`None`: nothing).
    fn declared(language: Option<&str>, game: &GameLanguages) -> serde_json::Value {
        serde_json::from_slice(&playgo_scenario_extra(language, game).data).unwrap()
    }

    /// A chunk table as a dump carries it, supporting the languages in `mask`.
    fn chunk_table(mask: u64) -> Vec<u8> {
        let mut d = crate::playgo::chunk_dat(
            "UP0000-PPSA01234_00-TESTGAME00000000",
            &[vec![0]],
            &[(0, 0x10000)],
            false,
        );
        d[0x38..0x40].copy_from_slice(&mask.to_le_bytes());
        d
    }

    /// An EU dump's own scenario: the package keeps its languages and default (Discord report:
    /// an EU game converted from an image came up in Japanese, the package having declared all
    /// 31 languages, Japanese first, with en-US as the default).
    #[test]
    fn the_games_own_languages_are_kept() {
        let own = br#"{"scenarioCount":1,"scenarioDefaultId":0,"scenarioDefaultLanguage":"en-GB","scenarios":[{"id":0,"type":"playmode"}],"chunkDefaultLanguage":"en-GB","chunkSupportedLanguages":["en-GB","fr-FR","de-DE","xx-XX","fr-FR"]}"#;
        let param = br#"{"localizedParameters":{"defaultLanguage":"en-US"}}"#;
        // Its scenario wins over a chunk table that says something else.
        let game = game_languages(own, &chunk_table(0x4000_0000_0000_0000), param);
        assert_eq!(game.supported, ["en-GB", "fr-FR", "de-DE"]);
        assert_eq!(game.default, "en-GB");
        assert_eq!(game.declared_by, DeclaredBy::Scenario);
        let v = declared(None, &game);
        assert_eq!(v["scenarioDefaultLanguage"], "en-GB");
        assert_eq!(v["chunkDefaultLanguage"], "en-GB");
        assert_eq!(
            v["chunkSupportedLanguages"],
            serde_json::json!(["en-GB", "fr-FR", "de-DE"])
        );
        assert!(v["scenarios"][0].get("ja-JP").is_none());
        // A language chosen for the package still wins.
        let chosen = declared(Some("de-DE"), &game);
        assert_eq!(
            chosen["chunkSupportedLanguages"],
            serde_json::json!(["de-DE"])
        );
        // A default the game's list doesn't hold falls back to its first language.
        let odd = br#"{"chunkDefaultLanguage":"ja-JP","chunkSupportedLanguages":["fr-FR"]}"#;
        assert_eq!(game_languages(odd, b"", b"").default, "fr-FR");
    }

    /// A game that declares one language (its chunk table's mask, as read out of a real dump:
    /// `0x4000_0000_0000_0000` is `en-US`): the package declares that one, not 31 (#939).
    #[test]
    fn a_game_with_one_language_declares_that_one() {
        let param = br#"{"localizedParameters":{"defaultLanguage":"en-US","en-US":{"titleName":"X"},"ja-JP":{"titleName":"Y"}}}"#;
        let game = game_languages(b"", &chunk_table(0x4000_0000_0000_0000), param);
        assert_eq!(game.supported, ["en-US"]);
        assert_eq!(game.default, "en-US");
        assert_eq!(game.declared_by, DeclaredBy::ChunkTable);
        let v = declared(None, &game);
        assert_eq!(v["chunkSupportedLanguages"], serde_json::json!(["en-US"]));
        assert_eq!(v["chunkDefaultLanguage"], "en-US");
        assert_eq!(v["scenarioDefaultLanguage"], "en-US");
        let named: Vec<&String> = v["scenarios"][0]
            .as_object()
            .unwrap()
            .keys()
            .filter(|k| k.contains('-'))
            .collect();
        assert_eq!(named, ["en-US"]);
    }

    /// A game that declares several: exactly those, starting in `param.json`'s default when
    /// the game has it, else in the first. The mask of a real package with all 31
    /// (`0xFFFF_FFFE_0000_0000`) reads as the 31.
    #[test]
    fn a_game_with_several_languages_declares_those() {
        // ja-JP (bit 63), en-US (62), fr-FR (61) and de-DE (59).
        let mask = 0xE800_0000_0000_0000u64;
        let param = br#"{"localizedParameters":{"defaultLanguage":"fr-FR"}}"#;
        let game = game_languages(b"", &chunk_table(mask), param);
        assert_eq!(game.supported, ["ja-JP", "en-US", "fr-FR", "de-DE"]);
        assert_eq!(game.default, "fr-FR");
        let v = declared(None, &game);
        assert_eq!(
            v["chunkSupportedLanguages"],
            serde_json::json!(["ja-JP", "en-US", "fr-FR", "de-DE"])
        );
        assert_eq!(v["chunkDefaultLanguage"], "fr-FR");
        // The default is not one of them: the first.
        let other = br#"{"localizedParameters":{"defaultLanguage":"ko-KR"}}"#;
        assert_eq!(
            game_languages(b"", &chunk_table(mask), other).default,
            "ja-JP"
        );
        assert_eq!(
            languages_of_mask(0xFFFF_FFFE_0000_0000),
            SCENARIO_LANGUAGES.to_vec()
        );
        // The last language is the lowest bit used; nothing below it names one.
        assert_eq!(languages_of_mask(1 << 33), ["uk-UA"]);
        assert!(languages_of_mask(0xFFFF_FFFF).is_empty());
    }

    /// A game that declares none (no PlayGo file of its own, or a chunk table with every bit
    /// set, which names no language): all 31, starting in its `param.json` default or in
    /// `en-US`. One language is never guessed for it (a game that asks PlayGo for its languages
    /// would be locked to that one), and the languages `param.json` names the title in are not
    /// used either.
    #[test]
    fn a_game_that_declares_no_languages_keeps_them_all() {
        let param = br#"{"localizedParameters":{"defaultLanguage":"en-GB","en-GB":{"titleName":"X"},"fr-FR":{"titleName":"Y"},"de-DE":{"titleName":"Z"}}}"#;
        for chunk in [Vec::new(), chunk_table(u64::MAX), b"not a table".to_vec()] {
            let game = game_languages(b"", &chunk, param);
            assert_eq!(game.supported, SCENARIO_LANGUAGES.to_vec());
            assert_eq!(game.default, "en-GB");
            assert_eq!(game.declared_by, DeclaredBy::ParamDefault);
            let v = declared(None, &game);
            assert_eq!(v["chunkSupportedLanguages"].as_array().unwrap().len(), 31);
            assert_eq!(v["chunkDefaultLanguage"], "en-GB");
        }
        for param in [&b"{}"[..], b"not json", b""] {
            let game = game_languages(br#"{"chunkSupportedLanguages":[]}"#, b"", param);
            assert_eq!(game.supported, SCENARIO_LANGUAGES.to_vec());
            assert_eq!(game.default, "en-US");
            assert_eq!(game.declared_by, DeclaredBy::Nothing);
        }
    }

    /// The language option changes only what was asked: one language is that one alone, "all"
    /// is the 31 starting in the game's own default, and a code that is no language leaves the
    /// game's own.
    #[test]
    fn the_language_option_changes_only_what_was_asked() {
        let param = br#"{"localizedParameters":{"defaultLanguage":"en-GB"}}"#;
        let game = game_languages(b"", &chunk_table(0x6000_0000_0000_0000), param);
        assert_eq!(game.supported, ["en-US", "fr-FR"]);
        let one = declared(Some("ko-KR"), &game);
        assert_eq!(one["chunkSupportedLanguages"], serde_json::json!(["ko-KR"]));
        assert_eq!(one["chunkDefaultLanguage"], "ko-KR");
        assert_eq!(one["scenarioDefaultLanguage"], "ko-KR");
        let all = declared(Some(ALL_LANGUAGES), &game);
        assert_eq!(all["chunkSupportedLanguages"].as_array().unwrap().len(), 31);
        assert_eq!(all["chunkDefaultLanguage"], "en-US");
        let unknown = declared(Some("xx-XX"), &game);
        assert_eq!(unknown, declared(None, &game));
        // With nothing declared and every language asked for: the document packages used to
        // carry, byte for byte.
        let nothing = game_languages(b"", b"", b"");
        assert_eq!(
            playgo_scenario_extra(Some(ALL_LANGUAGES), &nothing).data,
            playgo_scenario_json(None)
        );
    }

    /// Publishing Tools 2.79's body order and names with the encrypted entries and the
    /// art it keeps in the container alone: the encrypted entries after `param.json`, the
    /// license and title entries unnamed, the art by id; a game's `ekc_version` 1.
    #[test]
    fn the_body_is_ordered_as_publishing_tools_2_79_orders_it() {
        let id = "UP0000-PPSA01234_00-TESTGAME00000000";
        let pg =
            crate::playgo::build(id, &[("eboot.bin".into(), crate::BLOCK, 5)], 0xB0000, 1).unwrap();
        let (chunk, ficm, hash) = (pg.chunk_dat, pg.ficm, pg.hash_table);
        let digests = vec![[9u8; 32]; 3];
        let fih = vec![1u8; crate::BLOCK as usize];
        let mut art = |path: &str| -> Option<Vec<u8>> {
            [
                "sce_sys/pic1.png",
                "sce_sys/icon0_10.png",
                "sce_sys/pic2_11.dds",
            ]
            .contains(&path)
            .then(|| vec![5u8; 100])
        };
        let mut extras = presentation_extras(&mut art);
        assert_eq!(
            extras.iter().map(|e| (e.id, e.name)).collect::<Vec<_>>(),
            [
                (0x1006, "pic1.png"),
                (0x120B, "icon0_10.png"),
                (0x206C, "pic2_11.dds")
            ]
        );
        extras.extend(license_extras(id));
        extras.push(ExtraEntry {
            id: 0x2020,
            name: "uds/npbind.dat",
            data: vec![1; 64],
            key_index: Some(3),
        });
        let mut p = params(
            id,
            b"{\"a\":1}",
            &[7; 333],
            &[8; 555],
            &chunk,
            &hash,
            &ficm,
            &digests,
            &fih,
        );
        p.extras = &extras;
        p.content_type = 0x20;
        p.content_flags = GAME_CONTENT_FLAGS;
        let bytes = write(&p).unwrap().bytes;
        assert_eq!(&bytes[0x78..0x7C], &[0x0a, 0x02, 0, 0]);
        assert_eq!(&bytes[0x9C..0xA0], &[0, 0, 0, 1]);
        let parsed = crate::cnt::Cnt::from_bytes(bytes).unwrap();
        let mut by_offset = parsed.entries.clone();
        by_offset.sort_by_key(|e| e.offset);
        let body: Vec<u32> = by_offset.iter().map(|e| e.id).collect();
        assert_eq!(
            body,
            [
                0x0010, 0x0020, 0x0080, 0x0100, 0x0001, 0x0200, 0x2000, 0x0400, 0x0401, 0x2020,
                0x040A, 0x1001, 0x1006, 0x1200, 0x120B, 0x1280, 0x2010, 0x2011, 0x206C,
            ]
        );
        let table = parsed
            .payload(parsed.entry(ids::ENTRY_NAMES).unwrap())
            .to_vec();
        let named = |needle: &[u8]| table.windows(needle.len()).any(|w| w == needle);
        assert!(!named(b"license.dat") && !named(b"license.info"));
        assert!(named(b"uds/npbind.dat\0") && named(b"pic2_11.dds\0"));
        assert!(parsed.body_digest_ok() && parsed.package_digest_ok());
        assert!(container_only("sce_sys/pic2_11.dds") && container_only("sce_sys/icon0.png"));
        assert!(!container_only("sce_sys/param.json"));
    }

    #[test]
    fn extras_take_the_publishing_tools_layout() {
        let id = "UP0000-PPSA01234_00-TESTGAME00000000";
        let pg =
            crate::playgo::build(id, &[("eboot.bin".into(), crate::BLOCK, 5)], 0xB0000, 1).unwrap();
        let (chunk, ficm, hash) = (pg.chunk_dat, pg.ficm, pg.hash_table);
        let digests = vec![[9u8; 32]; 3];
        let fih = vec![1u8; crate::BLOCK as usize];
        let extras: Vec<ExtraEntry> = PRESENTATION
            .iter()
            .enumerate()
            .map(|(i, (eid, _, name))| ExtraEntry {
                id: *eid,
                name,
                data: vec![i as u8 + 1; 1001 + i],
                key_index: None,
            })
            .collect();
        let mut p = params(
            id,
            b"{\"a\":1}",
            &[7; 333],
            &[8; 555],
            &chunk,
            &hash,
            &ficm,
            &digests,
            &fih,
        );
        p.extras = &extras;
        let parsed = crate::cnt::Cnt::from_bytes(write(&p).unwrap().bytes).unwrap();
        let table: Vec<u32> = parsed.entries.iter().map(|e| e.id).collect();
        let mut sorted = table.clone();
        sorted.sort();
        assert_eq!(table, sorted, "the entry table is in id order");
        assert_eq!(table.len(), 21);
        let mut by_offset = parsed.entries.clone();
        by_offset.sort_by_key(|e| e.offset);
        let body: Vec<u32> = by_offset.iter().map(|e| e.id).collect();
        assert_eq!(
            body,
            [
                0x0010, 0x0020, 0x0080, 0x0100, 0x0001, 0x0200, 0x2000, 0x040A, 0x1001, 0x100D,
                0x1200, 0x1220, 0x1240, 0x1280, 0x12A0, 0x12C0, 0x1480, 0x14A0, 0x2010, 0x2011,
                0x2060,
            ]
        );
        assert!(parsed.entries.iter().all(|e| e.offset % 16 == 0));
        let checks = parsed.general_digests(&[3u8; 32]);
        assert!(checks.iter().all(|(_, ok)| *ok), "{checks:?}");
        assert!(checks
            .iter()
            .any(|(n, _)| *n == "cnt general digest system"));
        assert!(parsed.body_digest_ok() && parsed.package_digest_ok());
        // Trophy and UDS data are digested but are not part of the system digest.
        let gd = parsed.payload(parsed.entry(ids::GENERAL_DIGESTS).unwrap());
        let mut pre = Vec::new();
        for eid in ids::SYSTEM_DIGEST_IDS {
            pre.extend_from_slice(&sha3(parsed.payload(parsed.entry(eid).unwrap())));
        }
        assert_eq!(&gd[0x20 + 3 * 32..0x40 + 3 * 32], &sha3(&pre));
        // A duplicate id is refused rather than written twice.
        let twice = [extras[0].clone(), extras[0].clone()];
        p.extras = &twice;
        assert!(write(&p).is_err());
    }

    #[test]
    fn signature_is_a_public_key_encryption_of_the_header_digest() {
        let id = "UP0000-PPSA01234_00-TESTGAME00000000";
        let digests = vec![[1u8; 32]; 2];
        let fih = vec![0u8; crate::BLOCK as usize];
        let cnt = write(&params(
            id,
            b"{}",
            &[1],
            &[2],
            &[3; 416],
            &[4; 96],
            &[5; 26],
            &digests,
            &fih,
        ))
        .unwrap()
        .bytes;
        let signature = &cnt[SIGNATURE_AT..SIGNATURE_AT + 384];
        // Applying the public exponent recovers the padded block only for a private-key
        // operation; here it must at least not be the zero block and must round-trip
        // through the writer's own inputs.
        assert_ne!(signature, &[0u8; 384]);
        let mut header = cnt[..SIGNATURE_AT].to_vec();
        header[..0x1000].copy_from_slice(&cnt[..0x1000]);
        let expected =
            crate::rsa::pkcs1_encrypt(&keys::METADATA_MODULUS, &sha3(&cnt[..SIGNATURE_AT]));
        assert_eq!(signature, expected.as_slice());
    }
}
