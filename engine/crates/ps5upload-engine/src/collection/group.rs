//! Turning locations into games and games into a summary. Pure: no disk, no clock.

use std::collections::BTreeMap;

use super::{Game, Location, Summary};

/// A game's full copies, one set per release they are: copies are the same release only when
/// they carry the same content ID (`UP9000-CUSA00900_00-BLOODBORNE000000`) and the same
/// version. Two packages under one Game ID with different content IDs are different things (a
/// game and a DLC the reader could not tell apart, two DLCs), never a duplicate (#638); one
/// content ID at two versions is a game and an update built as a whole package (a backport's
/// 1.0.301 beside the game's 1.0.300), never a spare copy to remove (#1093). A copy that names
/// no version joins the largest version of its content ID, and one that names no content ID
/// (an archive) joins the largest set: a missed duplicate costs more than a spurious one.
/// An archive far smaller than the game's other copies (a 5 MB zip of add-ons beside a 200 GB
/// package) is not the game, so it is no copy at all (#1093): see [`archive_too_small`].
pub fn copy_sets(locations: &[Location]) -> Vec<Vec<&Location>> {
    let mut known: BTreeMap<String, Vec<&Location>> = BTreeMap::new();
    let mut unknown: Vec<&Location> = Vec::new();
    let biggest = locations
        .iter()
        .filter(|l| l.is_copy() && !is_archive(l))
        .map(|l| l.size_bytes)
        .max()
        .unwrap_or(0);
    for l in locations
        .iter()
        .filter(|l| l.is_copy() && !archive_too_small(l, biggest))
    {
        let cid = l
            .pkg
            .as_ref()
            .map(|p| p.content_id.trim().to_ascii_uppercase())
            .unwrap_or_default();
        if cid.is_empty() {
            unknown.push(l);
        } else {
            known.entry(cid).or_default().push(l);
        }
    }
    let mut sets: Vec<Vec<&Location>> = known.into_values().flat_map(by_version).collect();
    if !unknown.is_empty() {
        match largest(&sets) {
            Some(i) => sets[i].extend(unknown),
            None => sets.push(unknown),
        }
    }
    sets
}

/// An archive packs a game's files, so it is never read; `zip`, `7z` and `rar` locations.
fn is_archive(l: &Location) -> bool {
    l.pkg.is_none() && matches!(l.kind.as_str(), "zip" | "7z" | "rar")
}

/// An archive under a quarter of the game's largest other copy (`biggest`, 0 when it has none)
/// is not that game: game data barely compresses, so a packed game is never that much smaller.
/// It is an add-on pack, an unlock or a save kept beside the game, and "keep the largest copy"
/// must not offer it for removal.
fn archive_too_small(l: &Location, biggest: u64) -> bool {
    is_archive(l) && l.size_bytes < biggest / 4
}

/// The largest set, the first on a tie.
fn largest(sets: &[Vec<&Location>]) -> Option<usize> {
    sets.iter()
        .enumerate()
        .max_by(|a, b| a.1.len().cmp(&b.1.len()).then(b.0.cmp(&a.0)))
        .map(|(i, _)| i)
}

/// One content ID's copies, one set per version; those that name none join the largest.
fn by_version(copies: Vec<&Location>) -> Vec<Vec<&Location>> {
    let mut versions: BTreeMap<String, Vec<&Location>> = BTreeMap::new();
    let mut blank = Vec::new();
    for l in copies {
        let v = l
            .pkg
            .as_ref()
            .map(|p| ps5upload_pkg::kind::normalize_version(&p.version))
            .unwrap_or_default();
        if v.is_empty() {
            blank.push(l);
        } else {
            versions.entry(v).or_default().push(l);
        }
    }
    let mut sets: Vec<Vec<&Location>> = versions.into_values().collect();
    if !blank.is_empty() {
        match largest(&sets) {
            Some(i) => sets[i].extend(blank),
            None => sets.push(blank),
        }
    }
    sets
}

/// In every set of copies of one release, every copy but the largest. Add-ons never count.
pub fn redundant_bytes(locations: &[Location]) -> u64 {
    copy_sets(locations)
        .iter()
        .map(|set| {
            let total: u64 = set.iter().map(|l| l.size_bytes).sum();
            total - set.iter().map(|l| l.size_bytes).max().unwrap_or(0)
        })
        .sum()
}

/// A platform from a Game ID, when nothing better is known.
pub fn platform_of_id(id: &str) -> &'static str {
    if id.starts_with("PP") {
        "PS5"
    } else if id.starts_with("CU") {
        "PS4"
    } else if is_ps3_id(id) {
        "PS3"
    } else {
        "PlayStation"
    }
}

/// PS3 disc (`BLUS`, `BCES`…) and PSN (`NPUB`, `NPEA`…) title IDs. `NPXS` is a console
/// system application, not PS3.
pub fn is_ps3_id(id: &str) -> bool {
    let b = id.as_bytes();
    if b.len() < 4 {
        return false;
    }
    let region = matches!(b[2], b'U' | b'E' | b'J' | b'H' | b'K' | b'A');
    match &b[..2] {
        b"BL" | b"BC" => region && matches!(b[3], b'S' | b'M' | b'X'),
        b"NP" => region && matches!(b[3], b'A' | b'B' | b'C' | b'D' | b'X' | b'Z'),
        _ => false,
    }
}

/// Adds a location to its game, creating the game the first time.
pub fn place(games: &mut BTreeMap<String, Game>, game_id: &str, loc: Location) {
    let g = games.entry(game_id.to_string()).or_insert_with(|| Game {
        game_id: game_id.to_string(),
        title: game_id.to_string(),
        platform: platform_of_id(game_id).to_string(),
        ..Game::default()
    });
    if let Some(p) = &loc.pkg {
        // A base game (or its patch) names the title; a DLC carries its own name.
        let rank = if p.kind == "dlc" { 1 } else { 2 };
        if !p.title.is_empty() && rank > g.title_rank {
            g.title = p.title.clone();
            g.title_rank = rank;
            g.title_source = if rank == 2 { "package" } else { "dlc" }.to_string();
        }
        g.app |= p.app;
        if !p.platform.is_empty() && g.platform == "PlayStation" {
            g.platform = p.platform.to_ascii_uppercase();
        }
    }
    let source = loc.kind.split('.').next().unwrap_or("").to_string();
    if !g.sources.contains(&source) {
        g.sources.push(source);
    }
    g.total_size_bytes += loc.size_bytes;
    g.locations.push(loc);
}

/// Sorts a game's locations newest first and fills its totals and dates.
pub fn finish(g: &mut Game) {
    g.locations.sort_by(|a, b| a.path.cmp(&b.path));
    g.locations.sort_by_key(|l| std::cmp::Reverse(l.added_ts));
    let newest = g.locations.iter().max_by_key(|l| l.added_ts);
    let oldest = g
        .locations
        .iter()
        .filter(|l| l.added_at.is_some())
        .min_by_key(|l| l.added_ts);
    g.added_at = newest.and_then(|l| l.added_at.clone());
    g.added_ts = newest.map(|l| l.added_ts).unwrap_or(0);
    g.first_added_at = oldest.and_then(|l| l.added_at.clone());
    g.modified_at = g
        .locations
        .iter()
        .filter_map(|l| l.modified_at.clone())
        .max();
    // The most copies of any one release; more than one is a duplicate.
    g.copies = copy_sets(&g.locations)
        .iter()
        .map(Vec::len)
        .max()
        .unwrap_or(0);
    g.is_duplicate = g.copies > 1;
    g.total_size_bytes = g.locations.iter().map(|l| l.size_bytes).sum();
}

pub fn summarize(games: &BTreeMap<String, Game>) -> Summary {
    let mut s = Summary {
        total_games: games.len(),
        ..Summary::default()
    };
    for g in games.values() {
        s.total_locations += g.locations.len();
        s.total_size_bytes += g.total_size_bytes;
        if g.is_duplicate {
            s.duplicates_count += 1;
            s.reclaimable_bytes += redundant_bytes(&g.locations);
        }
    }
    s
}

/// The order covers are tried in: a folder is a plain file read, an image a short walk, a
/// package a seek into a file that can exceed 100 GB; a base game carries the game's own art,
/// a patch or DLC may not.
pub fn cover_rank(l: &Location) -> (u8, u8) {
    let source = match l.kind.split('.').next().unwrap_or("") {
        "folder" => 0,
        "mount" => 1,
        "pkg" => 2,
        _ => 9,
    };
    let kind = match l.pkg.as_ref().map(|p| p.kind.as_str()) {
        None | Some("base") | Some("") => 0,
        _ => 1,
    };
    (source, kind)
}

#[cfg(test)]
mod tests {
    use super::super::PkgInfo;
    use super::*;

    fn loc(path: &str, kind: &str, size: u64, pkg_kind: Option<&str>, ts: i64) -> Location {
        Location {
            path: path.into(),
            name: path.rsplit('/').next().unwrap().into(),
            kind: kind.into(),
            size_bytes: size,
            added_ts: ts,
            added_at: Some(super::super::iso_utc(ts)),
            pkg: pkg_kind.map(|k| PkgInfo {
                kind: k.into(),
                title: format!("T-{k}"),
                ..PkgInfo::default()
            }),
            ..Location::default()
        }
    }

    #[test]
    fn add_ons_are_never_copies_or_duplicates() {
        let mut games = BTreeMap::new();
        place(
            &mut games,
            "CUSA00900",
            loc("a/base.pkg", "pkg", 26, Some("base"), 3),
        );
        place(
            &mut games,
            "CUSA00900",
            loc("a/patch.pkg", "pkg", 8, Some("patch"), 5),
        );
        place(
            &mut games,
            "CUSA00900",
            loc("a/dlc.pkg", "pkg", 1, Some("dlc"), 1),
        );
        let g = games.get_mut("CUSA00900").unwrap();
        finish(g);
        assert_eq!((g.copies, g.is_duplicate), (1, false));
        assert_eq!(g.total_size_bytes, 35);
        assert_eq!(g.locations[0].path, "a/patch.pkg", "newest first");
        assert_eq!(g.added_ts, 5);
        assert_eq!(g.first_added_at, Some(super::super::iso_utc(1)));
        assert_eq!(g.title, "T-base", "the base names the game, not the DLC");
        assert_eq!(summarize(&games).reclaimable_bytes, 0);
    }

    #[test]
    fn full_copies_in_any_form_are_duplicates_and_all_but_the_largest_is_reclaimable() {
        let mut games = BTreeMap::new();
        place(
            &mut games,
            "PPSA01234",
            loc("app/X-app", "folder", 100, None, 1),
        );
        place(
            &mut games,
            "PPSA01234",
            loc("mount/X.exfat", "mount.exfat", 90, None, 2),
        );
        place(
            &mut games,
            "PPSA01234",
            loc("zip/X.zip", "zip", 40, None, 3),
        );
        place(
            &mut games,
            "PPSA01234",
            loc("fpkg/X-patch.pkg", "pkg", 7, Some("patch"), 4),
        );
        finish(games.get_mut("PPSA01234").unwrap());
        let g = &games["PPSA01234"];
        assert_eq!((g.copies, g.is_duplicate), (3, true));
        assert_eq!(g.sources, vec!["folder", "mount", "zip", "pkg"]);
        let s = summarize(&games);
        assert_eq!((s.duplicates_count, s.reclaimable_bytes), (1, 130));
    }

    fn with_cid(mut l: Location, cid: &str) -> Location {
        if let Some(p) = l.pkg.as_mut() {
            p.content_id = cid.into();
        }
        l
    }

    const GAME: &str = "EP0700-CUSA12345_00-GAME000000000000";

    #[test]
    fn only_the_same_release_twice_is_a_duplicate() {
        // #638: a game, its update, two DLCs, and a package read as a game whose content ID
        // is not the game's (a DLC the header could not name): one copy, no duplicate.
        let mut games = BTreeMap::new();
        for (path, size, kind, cid) in [
            ("g.pkg", 50, "base", GAME),
            ("u.pkg", 9, "patch", "EP0700-CUSA12345_00-GAME000000000000"),
            ("d1.pkg", 2, "dlc", "EP0700-CUSA12345_00-SEASONPASS000001"),
            ("d2.pkg", 3, "dlc", "EP0700-CUSA12345_00-COSTUMEPACK00002"),
            ("odd.pkg", 1, "base", "EP0700-CUSA12345_00-UNLOCKKEY0000003"),
        ] {
            place(
                &mut games,
                "CUSA12345",
                with_cid(loc(path, "pkg", size, Some(kind), 1), cid),
            );
        }
        finish(games.get_mut("CUSA12345").unwrap());
        let g = &games["CUSA12345"];
        assert_eq!((g.copies, g.is_duplicate), (1, false));
        assert_eq!(summarize(&games).reclaimable_bytes, 0);

        // The same game stored twice (a package and its folder, case aside) still is one.
        place(
            &mut games,
            "CUSA12345",
            with_cid(
                loc("CUSA12345-app", "folder", 60, Some("base"), 2),
                &GAME.to_ascii_lowercase(),
            ),
        );
        // An archive names no content ID: it joins the game's own copies.
        place(&mut games, "CUSA12345", loc("g.rar", "rar", 40, None, 3));
        finish(games.get_mut("CUSA12345").unwrap());
        let g = &games["CUSA12345"];
        assert_eq!((g.copies, g.is_duplicate), (3, true));
        let s = summarize(&games);
        assert_eq!((s.duplicates_count, s.reclaimable_bytes), (1, 90));
    }

    #[test]
    fn two_copies_of_one_dlc_are_not_a_duplicate_game() {
        let mut games = BTreeMap::new();
        for p in ["a/dlc.pkg", "b/dlc.pkg"] {
            place(
                &mut games,
                "CUSA12345",
                with_cid(
                    loc(p, "pkg", 2, Some("dlc"), 1),
                    "EP0700-CUSA12345_00-SEASONPASS000001",
                ),
            );
        }
        finish(games.get_mut("CUSA12345").unwrap());
        assert_eq!(
            (games["CUSA12345"].copies, games["CUSA12345"].is_duplicate),
            (0, false)
        );
    }

    #[test]
    fn an_item_of_no_known_kind_is_no_copy_but_an_archive_is() {
        // #1093: a package not read (a dropped connection), cut short, or no package at all
        // is not known to be the game: it never makes the game a duplicate.
        let l = Location {
            kind: "pkg".into(),
            pkg: Some(PkgInfo {
                error: Some("unreadable".into()),
                ..PkgInfo::default()
            }),
            ..Location::default()
        };
        assert!(!l.is_copy());
        let short = Location {
            kind: "pkg".into(),
            pkg: Some(PkgInfo {
                complete: false,
                ..PkgInfo::default()
            }),
            ..Location::default()
        };
        assert!(!short.is_copy());
        assert!(loc("g.rar", "rar", 4, None, 0).is_copy());
        assert!(loc("g.pkg", "pkg", 4, Some("base"), 0).is_copy());

        let mut games = BTreeMap::new();
        place(
            &mut games,
            "PPSA25063",
            loc("g.pkg", "pkg", 50, Some("base"), 1),
        );
        place(&mut games, "PPSA25063", l);
        finish(games.get_mut("PPSA25063").unwrap());
        let g = &games["PPSA25063"];
        assert_eq!((g.copies, g.is_duplicate), (1, false));
        assert_eq!(summarize(&games).reclaimable_bytes, 0);
    }

    #[test]
    fn a_small_archive_beside_the_game_is_no_copy() {
        // #1093: "Game [PPSA38500]_ALL DLC_(v.01.002).zip" (5 MB) beside the game's 205 GB
        // package said Duplicate, and "keep the largest copy" offered to remove the zip.
        let mut games = BTreeMap::new();
        place(
            &mut games,
            "PPSA38500",
            with_cid(
                loc(
                    "GTA/GTA [PPSA38500] [v01.002].pkg",
                    "pkg",
                    205_000,
                    Some("base"),
                    1,
                ),
                "EP1004-PPSA38500_00-GRANDTHEFTAUTO00",
            ),
        );
        place(
            &mut games,
            "PPSA38500",
            loc(
                "GTA/GTA[PPSA38500]_ALL DLC_(v.01.002).zip",
                "zip",
                5,
                None,
                2,
            ),
        );
        finish(games.get_mut("PPSA38500").unwrap());
        let g = &games["PPSA38500"];
        assert_eq!((g.copies, g.is_duplicate), (1, false));
        assert_eq!(summarize(&games).reclaimable_bytes, 0);

        // A packed copy of the game (most of its size) still is one, and two archives of a
        // game with no other copy are two copies.
        place(
            &mut games,
            "PPSA38500",
            loc("GTA/GTA [PPSA38500].7z", "7z", 180_000, None, 3),
        );
        finish(games.get_mut("PPSA38500").unwrap());
        assert_eq!(games["PPSA38500"].copies, 2);
        let mut only = BTreeMap::new();
        place(&mut only, "PPSA00001", loc("a.zip", "zip", 3, None, 1));
        place(&mut only, "PPSA00001", loc("b.rar", "rar", 90, None, 2));
        finish(only.get_mut("PPSA00001").unwrap());
        assert_eq!(only["PPSA00001"].copies, 2);
    }

    fn versioned(path: &str, size: u64, version: &str) -> Location {
        let mut l = with_cid(loc(path, "pkg", size, Some("base"), 1), GAME);
        l.pkg.as_mut().unwrap().version = version.into();
        l
    }

    #[test]
    fn one_content_id_at_two_versions_is_not_a_duplicate() {
        // #1093: a backport built as a whole package (1.0.301, small) beside the game
        // (1.0.300): not a spare copy, and never offered for removal.
        let mut games = BTreeMap::new();
        place(
            &mut games,
            "CUSA12345",
            versioned("g.pkg", 4890, "01.000.300"),
        );
        place(
            &mut games,
            "CUSA12345",
            versioned("bp.pkg", 238, "01.000.301"),
        );
        finish(games.get_mut("CUSA12345").unwrap());
        let g = &games["CUSA12345"];
        assert_eq!((g.copies, g.is_duplicate), (1, false));
        assert_eq!(summarize(&games).reclaimable_bytes, 0);

        // The same version again is a duplicate ("1.0.300" and "01.000.300" are one), and a
        // copy that names no version joins the version stored most.
        place(
            &mut games,
            "CUSA12345",
            versioned("again.pkg", 4890, "1.0.300"),
        );
        place(&mut games, "CUSA12345", versioned("old.pkg", 4000, ""));
        finish(games.get_mut("CUSA12345").unwrap());
        let g = &games["CUSA12345"];
        assert_eq!((g.copies, g.is_duplicate), (3, true));
        assert_eq!(summarize(&games).reclaimable_bytes, 4890 + 4000);
    }

    /// #1093: Pragmata's page said "7 copies": the reporter's seven items, as their screenshots
    /// list them. The game's package (1.300) and folder (1.200) are full copies, and so is the
    /// 26.68 GB 7z of the game; the update, the DLC unlocker and the two 46 MB backport 7z
    /// files are not. One release (1.200) is stored twice: two copies.
    #[test]
    fn pragmata_counts_only_its_full_copies() {
        const MB: u64 = 1 << 20;
        const CID: &str = "UP0102-PPSA02530_00-PRAGMATA00000000";
        let pkg = |path: &str, size: u64, kind: &str, cid: &str, version: &str| {
            let mut l = with_cid(loc(path, "pkg", size, Some(kind), 1), cid);
            l.pkg.as_mut().unwrap().version = version.into();
            l
        };
        let mut folder = loc(
            "folders_images/Pragmata PPSA02530-app",
            "folder",
            0,
            None,
            1,
        );
        folder.size_bytes = 83_750 * MB;
        folder.pkg = Some(PkgInfo {
            kind: "base".into(),
            content_id: CID.into(),
            version: "01.200".into(),
            ..PkgInfo::default()
        });
        let bp = "folders_images/[PS5] PRAGMATA (2026) (PPSA02530) (US) v1.200/[5.xx+] [BestPig] Backport(backpork) for v1.200";
        let items = vec![
            pkg(
                "PKGs/PRAGMATA PPSA02530-Compressed/original files (11.xx+)/UP0102-PPSA02530_00-PRAGMATA00000000-original.pkg",
                371 * MB,
                "patch",
                CID,
                "01.300.001",
            ),
            pkg(
                "PKGs/PRAGMATA PPSA02530-Compressed/UP0102-PPSA02530_00-PRAGMATA00000000.pkg",
                31_290 * MB,
                "base",
                CID,
                "01.300.000",
            ),
            folder,
            loc(&format!("{bp}/Original_files(before backport(backpork)) for v1.200.7z"), "7z", 46 * MB, None, 1),
            loc(&format!("{bp}/[5.xx+] Backport(backpork) for v1.200.7z"), "7z", 46 * MB, None, 1),
            loc(
                "folders_images/[PS5] PRAGMATA (2026) (PPSA02530) (US) v1.200/Pragmata [PPSA02530].7z",
                "7z",
                26_680 * MB,
                None,
                1,
            ),
            pkg(
                "folders_images/Deluxe Edition/3. Unlock/Deluxe.Edition.pkg",
                MB,
                "dlc",
                "UP0102-PPSA02530_00-PRGMATADLCDUPLEX",
                "01.000",
            ),
        ];
        let mut games = BTreeMap::new();
        for l in items {
            place(&mut games, "PPSA02530", l);
        }
        finish(games.get_mut("PPSA02530").unwrap());
        let g = &games["PPSA02530"];
        assert_eq!(g.locations.len(), 7);
        let full: Vec<&str> = copy_sets(&g.locations)
            .into_iter()
            .flatten()
            .map(|l| l.name.as_str())
            .collect();
        assert_eq!(full.len(), 3, "{full:?}");
        assert!(
            full.iter().all(|n| !n.contains("ackport")
                && !n.contains("original")
                && !n.contains("Deluxe")),
            "{full:?}"
        );
        assert_eq!((g.copies, g.is_duplicate), (2, true));
        assert_eq!(summarize(&games).reclaimable_bytes, 26_680 * MB);
    }

    #[test]
    fn covers_come_from_folders_then_images_then_base_packages() {
        let mut ls = [
            loc("p.pkg", "pkg", 1, Some("base"), 0),
            loc("d.pkg", "pkg", 1, Some("dlc"), 0),
            loc("i.exfat", "mount.exfat", 1, None, 0),
            loc("f-app", "folder", 1, None, 0),
        ];
        ls.sort_by_key(cover_rank);
        let order: Vec<&str> = ls.iter().map(|l| l.path.as_str()).collect();
        assert_eq!(order, ["f-app", "i.exfat", "p.pkg", "d.pkg"]);
    }

    #[test]
    fn platforms_follow_the_id_prefix() {
        assert_eq!(platform_of_id("PPSA01234"), "PS5");
        assert_eq!(platform_of_id("CUSA00900"), "PS4");
        assert_eq!(platform_of_id("NPUB30001"), "PS3");
        assert_eq!(platform_of_id("BLES01234"), "PS3");
        assert_eq!(
            platform_of_id("NPXS39041"),
            "PlayStation",
            "a system app, not PS3"
        );
        assert_eq!(platform_of_id("WEBB00002"), "PlayStation");
    }
}
