//! A PS4 game's trophy files against the trophy sets its `sce_sys/npbind.dat` names (#1222).
//!
//! `npbind.dat` lists the game's NP communication IDs (`NPWR01234_00`), one per trophy set, and
//! the game's package carries one `sce_sys/trophy/trophyNN.trp` for each. A game with one set
//! has `trophy00.trp`; Uncharted: The Nathan Drake Collection (CUSA02320) names three and its
//! package has `trophy01.trp` to `trophy03.trp`, no `trophy00.trp`.
//!
//! A dump adds `trophy00.trp` whatever the game has: the dumper copies the trophy file the
//! console installed for the first ID it finds in `npbind.dat` to that name (our own
//! `ps4_dump` in `payload/src/app_dump_core.c` does the same). For a game whose sets start at
//! `trophy01.trp` that is one file too many, a second copy of `trophy01.trp`, and a package
//! carrying it is refused at start: trophyCheck `0x805516f7`, "The data is corrupted". Built
//! without it, the game starts (reported on a PS5 Pro, 13.60).
//!
//! So the extra file is left out only when it is exactly that: `npbind.dat` names `K` IDs, the
//! trophy files are `trophy00.trp` to `trophyK.trp` (`K + 1`), all of them trophy files, and
//! `trophy00.trp` is as big as `trophy01.trp`, the first set's file it was copied from. Any
//! other count that does not match is only a warning before the build: which file is extra
//! is not known then, and leaving out a game's real trophy file stops it as surely.

use crate::ps4_merge::{is_trophy_file, is_trp};
use crate::source::{read_small, SourceTree};

/// Where a PS4 game keeps the IDs of its trophy sets.
pub const NPBIND: &str = "sce_sys/npbind.dat";

/// What the trophy files are against `npbind.dat`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum TrophyFiles {
    /// As many as `npbind.dat` names, or nothing to compare (no `npbind.dat`, no ID in it).
    Match,
    /// One file the dump added (its path as listed): the package leaves it out.
    Extra(String),
    /// A count that does not match, with no way to tell which file is extra: words for a
    /// warning.
    Mismatch(String),
}

/// The NP communication IDs (`NPWR01234_00`) an `npbind.dat` names, in order, each once. The
/// file's layout around them (a header, then a type-length-value entry per ID with its
/// signature) is not needed: an ID is `NPWR`, five digits, `_` and two digits.
pub fn npbind_ids(bytes: &[u8]) -> Vec<String> {
    const LEN: usize = 12;
    let mut ids: Vec<String> = Vec::new();
    let mut i = 0;
    while i + LEN <= bytes.len() {
        let c = &bytes[i..i + LEN];
        let is_id = c.starts_with(b"NPWR")
            && c[4..9].iter().all(u8::is_ascii_digit)
            && c[9] == b'_'
            && c[10..12].iter().all(u8::is_ascii_digit);
        if is_id {
            let id = String::from_utf8_lossy(c).into_owned();
            if !ids.contains(&id) {
                ids.push(id);
            }
            i += LEN;
        } else {
            i += 1;
        }
    }
    ids
}

/// The trophy files of the game in `tree` against its `npbind.dat` (module docs).
pub fn check(tree: &mut dyn SourceTree) -> TrophyFiles {
    let Some(npbind) = tree
        .files()
        .iter()
        .find(|f| f.path.eq_ignore_ascii_case(NPBIND))
        .map(|f| f.path.clone())
    else {
        return TrophyFiles::Match;
    };
    let ids = read_small(tree, &npbind, 1 << 20)
        .map(|b| npbind_ids(&b))
        .unwrap_or_default();
    if ids.is_empty() {
        return TrophyFiles::Match;
    }
    // (number, path, size), by number.
    let mut trophies: Vec<(u32, String, u64)> = tree
        .files()
        .iter()
        .filter(|f| is_trophy_file(&f.path))
        .filter_map(|f| {
            let low = f.path.to_ascii_lowercase();
            let n = low
                .strip_prefix("sce_sys/trophy/trophy")?
                .strip_suffix(".trp")?
                .parse()
                .ok()?;
            Some((n, f.path.clone(), f.size))
        })
        .collect();
    trophies.sort();
    let k = ids.len();
    if trophies.is_empty() || trophies.len() == k {
        return TrophyFiles::Match;
    }
    let numbered_from_zero = trophies
        .iter()
        .enumerate()
        .all(|(i, (n, _, _))| *n as usize == i);
    let paths: Vec<String> = trophies.iter().map(|(_, p, _)| p.clone()).collect();
    let all_trp = paths.iter().all(|p| is_trp(tree, p));
    if trophies.len() == k + 1 && numbered_from_zero && all_trp && trophies[0].2 == trophies[1].2 {
        return TrophyFiles::Extra(trophies[0].1.clone());
    }
    let names: Vec<&str> = trophies
        .iter()
        .map(|(_, p, _)| p.rsplit('/').next().unwrap_or(p))
        .collect();
    TrophyFiles::Mismatch(format!(
        "{NPBIND} names {k} trophy set{} ({}) but sce_sys/trophy has {} trophy file{} ({}). A \
         trophy file the game doesn't list can make the console refuse to start it with \"The \
         data is corrupted\": if the game's own package doesn't have one of them, remove that \
         file before building.",
        if k == 1 { "" } else { "s" },
        ids.join(", "),
        trophies.len(),
        if trophies.len() == 1 { "" } else { "s" },
        names.join(", "),
    ))
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    use crate::source::FolderSource;

    /// An `npbind.dat` laid out as the console's: a big-endian header (magic `D2 94 A0 18`,
    /// version 1, file size, entry size, entry count) and per ID a type-length-value entry,
    /// type 0x10 with the 12-byte ID, then type 0x11 with a 160-byte signature, padded.
    pub(crate) fn npbind(ids: &[&str]) -> Vec<u8> {
        const ENTRY: usize = 0x4C0;
        let mut out = Vec::new();
        out.extend_from_slice(&0xD294_A018u32.to_be_bytes());
        out.extend_from_slice(&1u32.to_be_bytes());
        out.extend_from_slice(&((0x60 + ENTRY * ids.len() + 0x14) as u64).to_be_bytes());
        out.extend_from_slice(&(ENTRY as u64).to_be_bytes());
        out.extend_from_slice(&(ids.len() as u64).to_be_bytes());
        out.resize(0x60, 0);
        for id in ids {
            let start = out.len();
            out.extend_from_slice(&0x10u16.to_be_bytes());
            out.extend_from_slice(&12u16.to_be_bytes());
            out.extend_from_slice(id.as_bytes());
            out.extend_from_slice(&[0; 4]);
            out.extend_from_slice(&0x11u16.to_be_bytes());
            out.extend_from_slice(&160u16.to_be_bytes());
            // A signature: bytes that look like nothing in particular, "NPWR" among them.
            out.extend((0..160u32).map(|i| b"NPWR9"[i as usize % 5] ^ (i as u8 & 0x40)));
            out.resize(start + ENTRY, 0);
        }
        out.extend_from_slice(&[0xAB; 0x14]);
        out
    }

    pub(crate) fn trp(len: usize, fill: u8) -> Vec<u8> {
        let mut b = crate::ps4_merge::TRP_MAGIC.to_vec();
        b.resize(len, fill);
        b
    }

    fn game(dir: &std::path::Path, ids: &[&str], trophies: &[(&str, Vec<u8>)]) -> FolderSource {
        std::fs::create_dir_all(dir.join("sce_sys/trophy")).unwrap();
        std::fs::write(dir.join("sce_sys/param.sfo"), b"sfo").unwrap();
        if !ids.is_empty() {
            std::fs::write(dir.join(NPBIND), npbind(ids)).unwrap();
        }
        for (name, bytes) in trophies {
            std::fs::write(dir.join("sce_sys/trophy").join(name), bytes).unwrap();
        }
        FolderSource::open(dir).unwrap()
    }

    fn scratch(name: &str) -> std::path::PathBuf {
        crate::test_tmp::temp_path(format!("ps4-trophy-{}-{name}", std::process::id()))
    }

    const UNCHARTED: [&str; 3] = ["NPWR08924_00", "NPWR08925_00", "NPWR08926_00"];

    #[test]
    fn npbind_names_its_ids_in_order_once_each() {
        let mut b = npbind(&UNCHARTED);
        b.extend_from_slice(b"NPWR08924_00NPWR1234_00NPWRABCDE_00");
        assert_eq!(npbind_ids(&b), UNCHARTED);
        assert!(npbind_ids(b"").is_empty());
        assert!(npbind_ids(&[0u8; 64]).is_empty());
    }

    /// #1222: Uncharted's dump, three IDs and trophy00 to trophy03, trophy00 a copy of
    /// trophy01: trophy00 is the extra one.
    #[test]
    fn the_dumps_added_trophy00_is_the_extra_one() {
        let dir = scratch("trophy-extra");
        let mut t = game(
            &dir,
            &UNCHARTED,
            &[
                ("trophy00.trp", trp(900, 1)),
                ("trophy01.trp", trp(900, 1)),
                ("trophy02.trp", trp(700, 2)),
                ("trophy03.trp", trp(800, 3)),
            ],
        );
        assert_eq!(
            check(&mut t),
            TrophyFiles::Extra("sce_sys/trophy/trophy00.trp".into())
        );
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn a_game_with_as_many_files_as_ids_is_left_alone() {
        let dir = scratch("trophy-match");
        let mut one = game(&dir, &["NPWR01234_00"], &[("trophy00.trp", trp(64, 1))]);
        assert_eq!(check(&mut one), TrophyFiles::Match);
        std::fs::remove_dir_all(&dir).ok();
        // No npbind.dat, or one with no ID: nothing to compare.
        let mut none = game(
            &dir,
            &[],
            &[("trophy00.trp", trp(64, 1)), ("trophy01.trp", trp(64, 1))],
        );
        assert_eq!(check(&mut none), TrophyFiles::Match);
        std::fs::write(dir.join(NPBIND), [0u8; 128]).unwrap();
        let mut unreadable = FolderSource::open(&dir).unwrap();
        assert_eq!(check(&mut unreadable), TrophyFiles::Match);
        std::fs::remove_dir_all(&dir).ok();
    }

    /// When which file is extra isn't certain, nothing is left out: a warning names them.
    #[test]
    fn an_uncertain_count_is_only_a_warning() {
        let dir = scratch("trophy-unsure");
        // trophy00 is not the size of trophy01: not a copy of it.
        let mut t = game(
            &dir,
            &UNCHARTED,
            &[
                ("trophy00.trp", trp(500, 1)),
                ("trophy01.trp", trp(900, 1)),
                ("trophy02.trp", trp(700, 2)),
                ("trophy03.trp", trp(800, 3)),
            ],
        );
        let TrophyFiles::Mismatch(words) = check(&mut t) else {
            panic!("a mismatch");
        };
        assert!(words.contains("names 3 trophy sets"), "{words}");
        assert!(
            words.contains("trophy00.trp, trophy01.trp, trophy02.trp, trophy03.trp"),
            "{words}"
        );
        std::fs::remove_dir_all(&dir).ok();
        // Two files beyond the IDs, or a gap in the numbers.
        let mut t = game(
            &dir,
            &["NPWR01234_00"],
            &[
                ("trophy00.trp", trp(64, 1)),
                ("trophy01.trp", trp(64, 1)),
                ("trophy02.trp", trp(64, 1)),
            ],
        );
        assert!(matches!(check(&mut t), TrophyFiles::Mismatch(_)));
        std::fs::remove_dir_all(&dir).ok();
        let mut t = game(
            &dir,
            &["NPWR01234_00"],
            &[("trophy00.trp", trp(64, 1)), ("trophy02.trp", trp(64, 1))],
        );
        assert!(matches!(check(&mut t), TrophyFiles::Mismatch(_)));
        std::fs::remove_dir_all(&dir).ok();
        // A trophy file that is no trophy file (encrypted): not certain either.
        let mut enc = vec![0u8; 900];
        enc[0] = 0x55;
        let mut t = game(
            &dir,
            &["NPWR01234_00"],
            &[("trophy00.trp", enc), ("trophy01.trp", trp(900, 1))],
        );
        assert!(matches!(check(&mut t), TrophyFiles::Mismatch(_)));
        std::fs::remove_dir_all(&dir).ok();
    }
}
