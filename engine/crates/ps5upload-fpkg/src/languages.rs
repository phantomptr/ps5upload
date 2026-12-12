//! Which of a game's files are for one language: voices, subtitles and text a player who
//! never uses that language could leave out to make the package or image smaller (#1221).
//!
//! Only names are read, never the files. A path names a language when one of its folders or
//! the file's name, split on `/ _ - .`, has a whole token for it:
//!
//! - a locale, a language code and a region as two tokens (`fr-FR`, `en_us`, `zh-Hans`,
//!   `es-419`): the code decides, the region only where it is a variant players tell apart
//!   (Brazilian Portuguese, Latin American Spanish, Simplified and Traditional Chinese);
//! - a language's English name (`french`, `japanese`), and a few names games use for their
//!   variants (`brazilian`, `schinese`, `tchinese`, `latam`);
//! - a bare code (`fr`, `de`): a whole folder or file name (`fr/`, `fr.pak`), or a token of a
//!   name (`lang_fr_voice`, `pakchunk1-fr.pak`). `it` and `no` count only as a whole name, in
//!   a locale, or after a language word (`lang_it`, `vo_no`): as plain tokens they are words.
//!
//! The first folder or name that names a language decides for the path. A token is never
//! matched inside a word, so `france`, `fresh` or `frame.bin` name nothing; a whole word can
//! still be a coincidence (`french_fries.dds`), which is why each group carries example
//! paths for the user to check.
//!
//! What every build needs is never offered: `sce_sys/`, `sce_module/`, `fakelib/`,
//! `fakelib2/`, `eboot.bin`, executables and libraries (`.prx`, `.sprx`, `.elf`, `.self`),
//! the AMPR index, and the engine's own locale data (`Internationalization/`, `icudt*`), which
//! every language reads.
//!
//! [`find`] lists the groups for the Workshop's "Find languages"; [`matching`] picks the
//! files a build leaves out for the codes the user ticked, with the same rules, so what the
//! preview showed is what the build leaves out.

use std::collections::BTreeMap;

use crate::source::SourceFile;

/// How many example paths a group carries.
pub const EXAMPLES: usize = 5;

/// The files of one language in a game.
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize)]
pub struct LanguageGroup {
    /// The language's code, as a build's `leave_out_languages` names it: `fr`, `pt-BR`,
    /// `zh-Hans`, …
    pub code: String,
    /// Its English name, for a log or a client with no name of its own for the code.
    pub name: String,
    /// How many files.
    pub files: u64,
    /// Their total size in bytes.
    pub bytes: u64,
    /// A few of the paths, the largest first, so the user can see what matched.
    pub examples: Vec<String>,
}

/// Every language this module knows: its code, English name, the bare codes (two letters)
/// and the whole words that name it.
struct Lang {
    code: &'static str,
    name: &'static str,
    codes: &'static [&'static str],
    words: &'static [&'static str],
}

const LANGS: &[Lang] = &[
    Lang {
        code: "en",
        name: "English",
        codes: &["en"],
        words: &["english"],
    },
    Lang {
        code: "fr",
        name: "French",
        codes: &["fr"],
        words: &["french", "francais"],
    },
    Lang {
        code: "de",
        name: "German",
        codes: &["de"],
        words: &["german", "deutsch"],
    },
    Lang {
        code: "es",
        name: "Spanish",
        codes: &["es"],
        words: &["spanish", "espanol"],
    },
    Lang {
        code: "es-419",
        name: "Spanish (Latin America)",
        codes: &[],
        words: &["latam", "mexican"],
    },
    Lang {
        code: "it",
        name: "Italian",
        codes: &["it"],
        words: &["italian", "italiano"],
    },
    Lang {
        code: "ja",
        name: "Japanese",
        codes: &["ja", "jp"],
        words: &["japanese"],
    },
    Lang {
        code: "ko",
        name: "Korean",
        codes: &["ko", "kr"],
        words: &["korean"],
    },
    Lang {
        code: "pt",
        name: "Portuguese",
        codes: &["pt"],
        words: &["portuguese"],
    },
    Lang {
        code: "pt-BR",
        name: "Portuguese (Brazil)",
        codes: &[],
        words: &["brazilian"],
    },
    Lang {
        code: "ru",
        name: "Russian",
        codes: &["ru"],
        words: &["russian"],
    },
    Lang {
        code: "pl",
        name: "Polish",
        codes: &["pl"],
        words: &["polish"],
    },
    Lang {
        code: "zh",
        name: "Chinese",
        codes: &["zh"],
        words: &["chinese"],
    },
    Lang {
        code: "zh-Hans",
        name: "Chinese (Simplified)",
        codes: &["chs"],
        words: &["schinese", "simplifiedchinese"],
    },
    Lang {
        code: "zh-Hant",
        name: "Chinese (Traditional)",
        codes: &["cht"],
        words: &["tchinese", "traditionalchinese"],
    },
    Lang {
        code: "ar",
        name: "Arabic",
        codes: &["ar"],
        words: &["arabic"],
    },
    Lang {
        code: "nl",
        name: "Dutch",
        codes: &["nl"],
        words: &["dutch"],
    },
    Lang {
        code: "tr",
        name: "Turkish",
        codes: &["tr"],
        words: &["turkish"],
    },
    Lang {
        code: "th",
        name: "Thai",
        codes: &["th"],
        words: &["thai"],
    },
    Lang {
        code: "sv",
        name: "Swedish",
        codes: &["sv"],
        words: &["swedish"],
    },
    Lang {
        code: "da",
        name: "Danish",
        codes: &["da"],
        words: &["danish"],
    },
    Lang {
        code: "fi",
        name: "Finnish",
        codes: &["fi"],
        words: &["finnish"],
    },
    Lang {
        code: "no",
        name: "Norwegian",
        codes: &["no", "nb"],
        words: &["norwegian"],
    },
    Lang {
        code: "cs",
        name: "Czech",
        codes: &["cs"],
        words: &["czech"],
    },
    Lang {
        code: "hu",
        name: "Hungarian",
        codes: &["hu"],
        words: &["hungarian"],
    },
    Lang {
        code: "el",
        name: "Greek",
        codes: &["el"],
        words: &["greek"],
    },
    Lang {
        code: "uk",
        name: "Ukrainian",
        codes: &[],
        words: &["ukrainian"],
    },
    Lang {
        code: "vi",
        name: "Vietnamese",
        codes: &["vi"],
        words: &["vietnamese"],
    },
];

/// Codes that are also everyday words: only a whole name, a locale or a token after a
/// language word counts.
const WORDLIKE: &[&str] = &["it", "no"];

/// Tokens that say the next token is a language (`lang_it`, `vo_no`).
const MARKERS: &[&str] = &[
    "lang",
    "language",
    "languages",
    "loc",
    "locale",
    "vo",
    "voice",
    "voices",
    "audio",
    "text",
    "sub",
    "subs",
    "subtitle",
    "subtitles",
    "speech",
    "dub",
    "dubbing",
];

/// The code a path's language is filed under, or `None` when its names name no language or
/// the build always needs it.
pub fn language_of(path: &str) -> Option<&'static str> {
    if is_needed(path) {
        return None;
    }
    let components: Vec<String> = path
        .split('/')
        .filter(|c| !c.is_empty())
        .map(str::to_ascii_lowercase)
        .collect();
    let last = components.len().saturating_sub(1);
    components
        .iter()
        .enumerate()
        .find_map(|(i, c)| in_component(c, i == last))
}

/// The language one folder or file name names. A file's extension is not a token of its name
/// on its own (`readme.it` is not Italian), but a whole name before it is (`fr.pak`).
fn in_component(component: &str, is_file: bool) -> Option<&'static str> {
    let stem = if is_file {
        component.rsplit_once('.').map_or(component, |(s, _)| s)
    } else {
        component
    };
    if let Some(code) = bare(stem) {
        return Some(code);
    }
    let tokens: Vec<&str> = stem
        .split(['_', '-', '.'])
        .filter(|t| !t.is_empty())
        .collect();
    for (i, t) in tokens.iter().enumerate() {
        let next = tokens.get(i + 1).copied();
        // A locale: a code then its region.
        if let Some(code) = locale(t, next) {
            return Some(code);
        }
        // Chinese spelled with its script after it.
        if *t == "chinese" {
            match next {
                Some("simplified") => return Some("zh-Hans"),
                Some("traditional") => return Some("zh-Hant"),
                _ => {}
            }
        }
        if let Some(l) = LANGS.iter().find(|l| l.words.contains(t)) {
            return Some(l.code);
        }
        if let Some(code) = bare(t) {
            let after_marker = i > 0 && MARKERS.contains(&tokens[i - 1]);
            if !WORDLIKE.contains(t) || after_marker {
                return Some(code);
            }
        }
    }
    None
}

/// The language a bare code names.
fn bare(token: &str) -> Option<&'static str> {
    LANGS
        .iter()
        .find(|l| l.codes.contains(&token))
        .map(|l| l.code)
}

/// The language a code followed by a region names, `None` when `region` is not one.
fn locale(code: &str, region: Option<&str>) -> Option<&'static str> {
    let region = region?;
    let is_region = (region.len() == 2 && region.bytes().all(|b| b.is_ascii_alphabetic()))
        || matches!(region, "419" | "hans" | "hant" | "latam");
    if !is_region {
        return None;
    }
    let lang = bare(code)?;
    // `no_ui`, `it_is`: a word, not Norwegian or Italian.
    if WORDLIKE.contains(&code) && !matches!(region, "it" | "ch" | "no") {
        return None;
    }
    Some(match (lang, region) {
        ("pt", "br") => "pt-BR",
        ("es", "mx" | "419" | "latam" | "la" | "ar" | "co" | "cl" | "pe" | "us") => "es-419",
        ("zh", "cn" | "sg" | "hans") => "zh-Hans",
        ("zh", "tw" | "hk" | "mo" | "hant") => "zh-Hant",
        _ => lang,
    })
}

/// What every build needs, whatever its name says.
fn is_needed(path: &str) -> bool {
    let lower = path.trim_matches('/').to_ascii_lowercase();
    let mut parts = lower.split('/');
    let top = parts.next().unwrap_or("");
    // The PlayGo placeholders a build writes (one per language) are its own, never the game's.
    if matches!(
        top,
        "sce_sys" | "sce_module" | "fakelib" | "fakelib2" | "playgo-languages" | "playgo-chunks"
    ) {
        return true;
    }
    let name = lower.rsplit('/').next().unwrap_or(&lower);
    if name == "eboot.bin" || name == "ampr_emu.index" || name.starts_with("icudt") {
        return true;
    }
    if [".prx", ".sprx", ".elf", ".self"]
        .iter()
        .any(|ext| name.ends_with(ext))
    {
        return true;
    }
    lower
        .split('/')
        .any(|c| c == "internationalization" || c.starts_with("icudt"))
}

/// The English name of a code [`find`] can return.
pub fn name_of(code: &str) -> Option<&'static str> {
    LANGS
        .iter()
        .find(|l| l.code.eq_ignore_ascii_case(code))
        .map(|l| l.name)
}

/// The languages `files` hold, the largest first, each with its file count, size and a few
/// example paths.
pub fn find(files: &[SourceFile]) -> Vec<LanguageGroup> {
    let mut groups: BTreeMap<&'static str, (u64, u64, Vec<&SourceFile>)> = BTreeMap::new();
    for f in files {
        if let Some(code) = language_of(&f.path) {
            let g = groups.entry(code).or_default();
            g.0 += 1;
            g.1 += f.size;
            g.2.push(f);
        }
    }
    let mut out: Vec<LanguageGroup> = groups
        .into_iter()
        .map(|(code, (count, bytes, mut members))| {
            members.sort_by(|a, b| b.size.cmp(&a.size).then_with(|| a.path.cmp(&b.path)));
            LanguageGroup {
                code: code.to_string(),
                name: name_of(code).unwrap_or(code).to_string(),
                files: count,
                bytes,
                examples: members
                    .iter()
                    .take(EXAMPLES)
                    .map(|f| f.path.clone())
                    .collect(),
            }
        })
        .collect();
    out.sort_by(|a, b| b.bytes.cmp(&a.bytes).then_with(|| a.code.cmp(&b.code)));
    out
}

/// The codes in `asked` this module knows, as [`find`] spells them, or the first it doesn't.
pub fn known_codes(asked: &[String]) -> std::result::Result<Vec<&'static str>, String> {
    let mut out = Vec::new();
    for a in asked {
        let a = a.trim();
        match LANGS.iter().find(|l| l.code.eq_ignore_ascii_case(a)) {
            Some(l) if !out.contains(&l.code) => out.push(l.code),
            Some(_) => {}
            None => return Err(format!("\"{a}\" is not a language this app can leave out")),
        }
    }
    Ok(out)
}

/// Whether `path` is one of the languages `codes` names ([`known_codes`]).
pub fn is_left_out(path: &str, codes: &[&str]) -> bool {
    !codes.is_empty() && language_of(path).is_some_and(|c| codes.contains(&c))
}

/// The files of `files` in the languages `codes` names.
pub fn matching<'a>(files: &'a [SourceFile], codes: &[&str]) -> Vec<&'a SourceFile> {
    if codes.is_empty() {
        return Vec::new();
    }
    files
        .iter()
        .filter(|f| is_left_out(&f.path, codes))
        .collect()
}

/// One line for a build's log: how much was left out, of which languages.
pub fn summary(left: &[&SourceFile], codes: &[&str]) -> String {
    let bytes: u64 = left.iter().map(|f| f.size).sum();
    let names: Vec<&str> = codes.iter().map(|c| name_of(c).unwrap_or(c)).collect();
    format!(
        "left out {} file(s), {} of {}",
        left.len(),
        human(bytes),
        names.join(", ")
    )
}

/// `tree` without the files of the languages `asked` names, as an image or folder build reads
/// it, and the lines saying what went (one per language, then the total). Nothing asked: the
/// tree as it is and no lines, with nothing looked at.
pub fn without(
    tree: Box<dyn crate::source::SourceTree>,
    asked: &[String],
) -> std::result::Result<(Box<dyn crate::source::SourceTree>, Vec<String>), String> {
    if asked.is_empty() {
        return Ok((tree, Vec::new()));
    }
    let codes = known_codes(asked)?;
    let mut lines = Vec::new();
    for code in &codes {
        let one = matching(tree.files(), std::slice::from_ref(code));
        let bytes: u64 = one.iter().map(|f| f.size).sum();
        lines.push(format!(
            "leaving out {}: {} file(s), {}",
            name_of(code).unwrap_or(code),
            one.len(),
            human(bytes)
        ));
    }
    let left = matching(tree.files(), &codes);
    lines.push(summary(&left, &codes));
    let files: Vec<SourceFile> = tree
        .files()
        .iter()
        .filter(|f| !is_left_out(&f.path, &codes))
        .cloned()
        .collect();
    if files.is_empty() {
        return Err("leaving out those languages would leave no files".to_string());
    }
    Ok((Box::new(Without { inner: tree, files }), lines))
}

/// A source without some languages' files.
struct Without {
    inner: Box<dyn crate::source::SourceTree>,
    files: Vec<SourceFile>,
}

impl crate::source::SourceTree for Without {
    fn files(&self) -> &[SourceFile] {
        &self.files
    }

    fn read(&mut self, path: &str) -> crate::Result<Vec<u8>> {
        self.inner.read(path)
    }

    fn read_range(&mut self, path: &str, offset: u64, len: usize) -> crate::Result<Vec<u8>> {
        self.inner.read_range(path, offset, len)
    }

    fn read_heads(
        &mut self,
        paths: &[String],
        len: usize,
        progress: &mut dyn FnMut(usize) -> bool,
    ) -> crate::Result<Vec<Vec<u8>>> {
        self.inner.read_heads(paths, len, progress)
    }

    fn empty_dirs(&self) -> &[String] {
        self.inner.empty_dirs()
    }

    fn describe(&self) -> String {
        format!("{} without some languages", self.inner.describe())
    }

    fn notes(&self) -> Vec<String> {
        self.inner.notes()
    }

    fn release(&mut self) {
        self.inner.release();
    }
}

/// A size as a person reads it: `1.5 GB`, `320 MB`, `12 KB`.
pub fn human(bytes: u64) -> String {
    const UNITS: [&str; 5] = ["bytes", "KB", "MB", "GB", "TB"];
    let mut v = bytes as f64;
    let mut unit = 0;
    while v >= 1000.0 && unit < UNITS.len() - 1 {
        v /= 1000.0;
        unit += 1;
    }
    if unit == 0 {
        format!("{bytes} bytes")
    } else if v < 10.0 {
        format!("{v:.1} {}", UNITS[unit])
    } else {
        format!("{v:.0} {}", UNITS[unit])
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn f(path: &str, size: u64) -> SourceFile {
        SourceFile {
            path: path.to_string(),
            size,
        }
    }

    #[test]
    fn cyberpunk_style_archives_are_grouped_by_language() {
        assert_eq!(
            language_of("archive/pc/content/lang_fr_voice.archive"),
            Some("fr")
        );
        assert_eq!(
            language_of("archive/pc/content/lang_de_text.archive"),
            Some("de")
        );
        assert_eq!(
            language_of("archive/pc/content/lang_pt-br_voice.archive"),
            Some("pt-BR")
        );
        assert_eq!(
            language_of("archive/pc/content/lang_it_voice.archive"),
            Some("it")
        );
        assert_eq!(
            language_of("archive/pc/content/basegame_1_engine.archive"),
            None
        );
    }

    #[test]
    fn unreal_language_paks_and_their_companions_match() {
        for ext in ["pak", "utoc", "ucas", "sig"] {
            assert_eq!(
                language_of(&format!("Game/Content/Paks/pakchunk1-fr.{ext}")),
                Some("fr")
            );
        }
        assert_eq!(language_of("Game/Content/Paks/pakchunk0-ps5.pak"), None);
        assert_eq!(
            language_of("Game/Content/Localization/Game/fr-FR/Game.locres"),
            Some("fr")
        );
        assert_eq!(
            language_of("Game/Content/Localization/Game/zh-Hans/Game.locres"),
            Some("zh-Hans")
        );
        assert_eq!(
            language_of("Game/Content/Localization/Game/zh-TW/Game.locres"),
            Some("zh-Hant")
        );
        assert_eq!(
            language_of("Game/Content/Localization/Game/es-MX/Game.locres"),
            Some("es-419")
        );
        assert_eq!(
            language_of("Game/Content/Localization/Game/es-ES/Game.locres"),
            Some("es")
        );
        assert_eq!(
            language_of("Game/Content/Localization/Game/Game.locmeta"),
            None
        );
    }

    #[test]
    fn folders_full_names_and_underscore_forms_match() {
        assert_eq!(language_of("Localization/fr-FR/strings.bin"), Some("fr"));
        assert_eq!(language_of("sound/English/vo_001.wem"), Some("en"));
        assert_eq!(language_of("sound/Japanese/vo_001.wem"), Some("ja"));
        assert_eq!(language_of("data/vo_de/line.wem"), Some("de"));
        assert_eq!(language_of("data/fr_voice.pck"), Some("fr"));
        assert_eq!(language_of("data/en_us/text.dat"), Some("en"));
        assert_eq!(language_of("data/ko/ui.dat"), Some("ko"));
        assert_eq!(language_of("data/fr.pak"), Some("fr"));
        assert_eq!(language_of("text/Chinese_Simplified.bin"), Some("zh-Hans"));
        assert_eq!(language_of("text/schinese/ui.txt"), Some("zh-Hans"));
        assert_eq!(language_of("text/brazilian/ui.txt"), Some("pt-BR"));
    }

    #[test]
    fn words_that_only_contain_a_language_do_not_match() {
        for path in [
            "maps/france/level.bin",
            "textures/fresh_paint.dds",
            "data/frame.bin",
            "data/rues.bin",
            "data/demo.bin",
            "data/item_list.bin",
            "data/no_shadow.dds",
            "docs/how_it_works.txt",
            "data/readme.it",
            "data/italic_font.ttf",
            "data/germany_map.bin",
        ] {
            assert_eq!(language_of(path), None, "{path}");
        }
        // A whole word is a match even when it is a coincidence; the examples show it.
        assert_eq!(language_of("textures/french_fries_texture.dds"), Some("fr"));
        // A word-like code counts after a language word or as a whole name.
        assert_eq!(language_of("data/lang_it.pak"), Some("it"));
        assert_eq!(language_of("data/it/strings.bin"), Some("it"));
        assert_eq!(language_of("data/it-IT/strings.bin"), Some("it"));
        assert_eq!(language_of("data/vo_no.pck"), Some("no"));
        assert_eq!(language_of("data/no_ui.dds"), None);
        assert_eq!(language_of("data/nb-NO/ui.dat"), Some("no"));
    }

    #[test]
    fn what_every_build_needs_is_never_offered() {
        for path in [
            "sce_sys/param.json",
            "sce_sys/lang_fr/icon0.png",
            "sce_module/libfr.prx",
            "fakelib/fr/libSceAmpr.sprx",
            "eboot.bin",
            "bin/french.prx",
            "bin/lang_fr.sprx",
            "bin/lang_fr.elf",
            "ampr_emu.index",
            "playgo-languages/03-fr-FR.bin",
            "Engine/Content/Internationalization/icudt64l/fr.res",
            "Engine/Content/Internationalization/icudt64l/zh.res",
        ] {
            assert_eq!(language_of(path), None, "{path}");
        }
    }

    #[test]
    fn find_groups_sorts_by_size_and_shows_examples() {
        let files = vec![
            f("eboot.bin", 100),
            f("archive/pc/content/lang_fr_voice.archive", 3_000),
            f("archive/pc/content/lang_fr_text.archive", 200),
            f("archive/pc/content/lang_de_voice.archive", 5_000),
            f("textures/french_fries_texture.dds", 10),
            f("archive/pc/content/basegame.archive", 99_999),
        ];
        let groups = find(&files);
        assert_eq!(groups.len(), 2);
        assert_eq!(groups[0].code, "de");
        assert_eq!(groups[0].name, "German");
        assert_eq!((groups[0].files, groups[0].bytes), (1, 5_000));
        assert_eq!(groups[1].code, "fr");
        assert_eq!((groups[1].files, groups[1].bytes), (3, 3_210));
        assert_eq!(
            groups[1].examples,
            [
                "archive/pc/content/lang_fr_voice.archive",
                "archive/pc/content/lang_fr_text.archive",
                "textures/french_fries_texture.dds",
            ]
        );
    }

    #[test]
    fn matching_takes_only_the_picked_languages_and_nothing_when_none() {
        let files = vec![
            f("eboot.bin", 1),
            f("Localization/fr-FR/a.bin", 2),
            f("Localization/de-DE/a.bin", 3),
            f("Localization/en-US/a.bin", 4),
        ];
        assert!(matching(&files, &[]).is_empty());
        let codes = known_codes(&["FR".into(), "de".into(), "fr".into()]).unwrap();
        assert_eq!(codes, ["fr", "de"]);
        let left: Vec<&str> = matching(&files, &codes)
            .iter()
            .map(|f| f.path.as_str())
            .collect();
        assert_eq!(
            left,
            ["Localization/fr-FR/a.bin", "Localization/de-DE/a.bin"]
        );
        assert_eq!(
            summary(&matching(&files, &codes), &codes),
            "left out 2 file(s), 5 bytes of French, German"
        );
        assert!(known_codes(&["xx".into()]).is_err());
    }

    #[test]
    fn a_tree_without_languages_hides_only_their_files() {
        let root = std::env::temp_dir().join(format!("fpkg-lang-without-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        for (path, len) in [
            ("eboot.bin", 10usize),
            ("Localization/fr-FR/a.bin", 20),
            ("Localization/de-DE/a.bin", 30),
        ] {
            let full = root.join(path);
            std::fs::create_dir_all(full.parent().unwrap()).unwrap();
            std::fs::write(full, vec![1u8; len]).unwrap();
        }
        let tree = crate::source::open(&root).unwrap();
        let (tree, lines) = without(tree, &[]).unwrap();
        assert_eq!(tree.files().len(), 3);
        assert!(lines.is_empty());
        let (mut tree, lines) = without(tree, &["fr".into()]).unwrap();
        let mut paths: Vec<&str> = tree.files().iter().map(|f| f.path.as_str()).collect();
        paths.sort();
        assert_eq!(paths, ["Localization/de-DE/a.bin", "eboot.bin"]);
        assert_eq!(
            lines,
            [
                "leaving out French: 1 file(s), 20 bytes",
                "left out 1 file(s), 20 bytes of French"
            ]
        );
        assert_eq!(tree.read("eboot.bin").unwrap().len(), 10);
        assert!(without(tree, &["xx".into()]).is_err());
        std::fs::remove_dir_all(&root).ok();
    }

    #[test]
    fn sizes_read_plainly() {
        assert_eq!(human(512), "512 bytes");
        assert_eq!(human(1_500), "1.5 KB");
        assert_eq!(human(320_000_000), "320 MB");
        assert_eq!(human(12_300_000_000), "12 GB");
    }
}
