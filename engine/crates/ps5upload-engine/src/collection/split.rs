//! Split packages: one package kept as several files. Two layouts exist, and the Collection, the
//! organizer and Move to Trash all treat either as one thing:
//! * `Game.pkg`, `Game.pkg.0`, `Game.pkg.1`… (what the engine's set parser reads);
//! * `Game_0.pkg`, `Game_1.pkg`, `Game_2.pkg`… (sets named by part).
//!
//! A name alone cannot tell the second layout from packages somebody happened to call
//! `Bloodborne_1.pkg` and `Bloodborne_2.pkg`. Only the first file of a set has a package header,
//! so a set is a part 0 and later parts that are not packages themselves. Some of these sets end
//! with a `Game_sc.pkg` (#1391), the package's container in a file of its own.

use std::collections::{BTreeMap, HashSet};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Layout {
    /// `Game_0.pkg`, `Game_1.pkg`…
    Named,
    /// `Game.pkg`, `Game.pkg.0`…
    Suffix,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SplitSet {
    pub layout: Layout,
    /// The file with the header: it names the set.
    pub lead: String,
    /// The later parts in order, each with its number.
    pub parts: Vec<(String, u32)>,
    /// The `Game_sc.pkg` that comes after them.
    pub container: Option<String>,
    /// The container is not whole, or not all that comes before it is there.
    pub cut: bool,
}

impl SplitSet {
    /// The names of every file after the lead, in order.
    pub fn later(&self) -> impl Iterator<Item = &str> {
        let numbered = self.parts.iter().map(|(n, _)| n.as_str());
        numbered.chain(self.container.as_deref())
    }

    /// A part is missing from the run (`_0`, `_2`), or before its container. Numbers start after
    /// the lead: `_1`, or `.0`.
    pub fn has_gap(&self) -> bool {
        let first = match self.layout {
            Layout::Named => 1,
            Layout::Suffix => 0,
        };
        let mut numbers = self.parts.iter().enumerate();
        self.cut || numbers.any(|(i, (_, n))| u64::from(*n) != i as u64 + first)
    }
}

/// `name_N.pkg`: the stem and the part number.
pub fn named_part(name: &str) -> Option<(&str, u32)> {
    let cut = name.len().checked_sub(4)?;
    let stem = name.get(..cut)?;
    if !name.get(cut..)?.eq_ignore_ascii_case(".pkg") {
        return None;
    }
    let (head, num) = stem.rsplit_once('_')?;
    if num.is_empty() || !num.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    Some((head, num.parse().ok()?))
}

/// `name.pkg.N`: the lead's name and the part number.
pub fn suffix_part(name: &str) -> Option<(&str, u32)> {
    let (lead, num) = name.rsplit_once('.')?;
    if num.is_empty() || !num.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    let cut = lead.len().checked_sub(4)?;
    if !lead.get(cut..)?.eq_ignore_ascii_case(".pkg") {
        return None;
    }
    Some((lead, num.parse().ok()?))
}

/// `name_sc.pkg` (`_sc.pkg` in any case): the stem.
pub use ps5upload_pkg::container_part_base as container_stem;

/// How many bytes [`split_sets`] wants of a file's start: up to the end of a container's content id.
pub const START_LEN: usize = 0x40 + 36;

/// A file that starts so is only a PS5 package's container: a whole PS5 package has a header of its
/// own before that.
pub fn is_ps5_container(start: &[u8]) -> bool {
    let id = String::from_utf8_lossy(start.get(0x40..).unwrap_or_default());
    start.starts_with(&ps5upload_pkg::PKG_MAGIC.to_be_bytes())
        && ps5upload_pkg::derive_platform(ps5upload_pkg::PKG_MAGIC, &id, "") == "ps5"
}

/// The first [`START_LEN`] bytes of `f`, fewer when it is shorter.
pub fn start_of(f: &mut dyn std::io::Read) -> Option<Vec<u8>> {
    use std::io::Read;
    let mut b = Vec::with_capacity(START_LEN);
    f.take(START_LEN as u64).read_to_end(&mut b).ok()?;
    Some(b)
}

/// Whether `name_sc.pkg`, which starts with `sc`, belongs after `end` bytes of numbered parts, the
/// first of which starts with `lead`: the package's header puts its container there. Further on, a
/// part before it can be missing or cut short, or it is a package of its own that is only named so:
/// then it has to say that it is a PS5 package's container. `Some(true)` when the set is not whole.
fn container_joins(lead: &[u8], sc: &[u8], end: u64) -> Option<bool> {
    let len = lead.len() as u64;
    let at = ps5upload_pkg::container_at(&mut std::io::Cursor::new(lead), len)?;
    let magic: [u8; 4] = sc.get(..4).map_or([0; 4], |m| m.try_into().unwrap());
    let container = magic == ps5upload_pkg::PKG_MAGIC.to_be_bytes();
    if at == end {
        return (container || !ps5upload_pkg::is_package_magic(magic)).then_some(!container);
    }
    (at > end && is_ps5_container(sc)).then_some(true)
}

/// The `stem_sc.pkg` among `names`, in the case it is spelled there; the usual one first.
pub fn container_named<'a>(names: &[&'a str], stem: &str) -> Option<&'a str> {
    let is = |n: &&&str| container_stem(n) == Some(stem);
    let usual = names.iter().filter(is).find(|n| n.ends_with("_sc.pkg"));
    usual.or_else(|| names.iter().find(is)).copied()
}

/// The split sets among the file names of one folder. `is_package` says whether a `_N` file
/// (N ≥ 1) is a package of its own; it is asked only when that file has a part 0 to belong to.
/// `size` and `start` (its first [`START_LEN`] bytes, fewer when it is shorter) are asked only
/// where a part 0 has a `_sc.pkg` beside it.
pub fn split_sets(
    names: &[&str],
    is_package: &mut dyn FnMut(&str) -> bool,
    size: &dyn Fn(&str) -> u64,
    start: &mut dyn FnMut(&str) -> Option<Vec<u8>>,
) -> Vec<SplitSet> {
    let mut sets = Vec::new();

    // `Game.pkg` + `Game.pkg.N`: these names are never packages themselves.
    let leads: BTreeMap<String, &str> = names
        .iter()
        .filter(|n| n.len() >= 4 && n.is_char_boundary(n.len() - 4))
        .filter(|n| n[n.len() - 4..].eq_ignore_ascii_case(".pkg"))
        .map(|n| (n.to_ascii_lowercase(), *n))
        .collect();
    let mut suffixed: BTreeMap<&str, Vec<(String, u32)>> = BTreeMap::new();
    for n in names {
        if let Some((lead, k)) = suffix_part(n) {
            if let Some(found) = leads.get(&lead.to_ascii_lowercase()) {
                suffixed
                    .entry(*found)
                    .or_default()
                    .push(((*n).to_string(), k));
            }
        }
    }
    let with_suffix_parts: HashSet<&str> = suffixed.keys().copied().collect();
    for (lead, mut parts) in suffixed {
        parts.sort_by(|a, b| a.1.cmp(&b.1).then_with(|| a.0.cmp(&b.0)));
        sets.push(SplitSet {
            layout: Layout::Suffix,
            lead: lead.to_string(),
            parts,
            container: None,
            cut: false,
        });
    }

    // `Game_0.pkg` + `Game_N.pkg`.
    let mut named: BTreeMap<&str, BTreeMap<u32, &str>> = BTreeMap::new();
    for n in names.iter().filter(|n| !with_suffix_parts.contains(*n)) {
        if let Some((stem, k)) = named_part(n) {
            // Two spellings of one number (`_1`, `_01`): the first is the part, the other stays
            // a file of its own.
            named.entry(stem).or_default().entry(k).or_insert(*n);
        }
    }
    for (stem, numbered) in named {
        let Some(lead) = numbered.get(&0) else {
            continue;
        };
        let parts: Vec<(String, u32)> = numbered
            .iter()
            .filter(|(k, _)| **k > 0)
            .filter(|(_, n)| !is_package(n))
            .map(|(k, n)| ((*n).to_string(), *k))
            .collect();
        let sc = container_named(names, stem);
        let cut = sc.and_then(|sc| {
            let end = parts.iter().map(|(n, _)| size(n)).sum::<u64>() + size(lead);
            container_joins(&start(lead)?, &start(sc)?, end)
        });
        if !parts.is_empty() || cut.is_some() {
            sets.push(SplitSet {
                layout: Layout::Named,
                lead: (*lead).to_string(),
                parts,
                container: sc.filter(|_| cut.is_some()).map(str::to_string),
                cut: cut == Some(true),
            });
        }
    }
    sets
}

/// A file's first bytes: is this the start of a package (PS4, PS5 or PS3)?
pub fn is_package_head(head: &[u8; 4]) -> bool {
    let magic = u32::from_be_bytes(*head);
    magic == ps5upload_pkg::PKG_MAGIC
        || magic == ps5upload_pkg::PKG_MAGIC_FIH
        || *head == ps5upload_pkg::ps3::PS3_MAGIC
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sets(names: &[&str], packages: &[&str]) -> Vec<SplitSet> {
        split_sets(names, &mut |n| packages.contains(&n), &|_| 0, &mut |_| None)
    }

    /// A PS5 package's start, which puts its container at `at`.
    fn ps5_start(at: u64) -> Vec<u8> {
        let mut b = vec![0u8; START_LEN];
        b[..4].copy_from_slice(&ps5upload_pkg::PKG_MAGIC_FIH.to_be_bytes());
        b[0x58..0x60].copy_from_slice(&at.to_le_bytes());
        b
    }

    /// Every file is 10 bytes long; `lead` and `sc` are how the first and the `_sc.pkg` start.
    fn with_container(names: &[&str], lead: &[u8], sc: &[u8]) -> Vec<SplitSet> {
        split_sets(names, &mut |_| false, &|_| 10, &mut |n| {
            Some(
                if container_stem(n).is_some() {
                    sc
                } else {
                    lead
                }
                .to_vec(),
            )
        })
    }

    #[test]
    fn a_container_file_belongs_to_the_set_its_header_says() {
        let files = ["G_0.pkg", "G_1.pkg", "G_sc.pkg"];
        let look = |names: &[&str], lead: &[u8], sc: &[u8]| {
            let got = with_container(names, lead, sc);
            got.first()
                .map(|s| (s.later().map(str::to_string).collect(), s.has_gap()))
        };
        let both = || vec!["G_1.pkg".to_string(), "G_sc.pkg".to_string()];
        assert_eq!(
            look(&files, &ps5_start(20), b"\x7fCNT"),
            Some((both(), false))
        );
        // Still being copied, or a part before it is missing or cut short: its own set all the same.
        assert_eq!(look(&files, &ps5_start(20), &[0; 8]), Some((both(), true)));
        assert_eq!(look(&files, &ps5_start(20), b""), Some((both(), true)));
        let named = |id: &str| {
            let mut b = vec![0u8; START_LEN];
            b[..4].copy_from_slice(b"\x7fCNT");
            b[0x40..0x40 + 16].copy_from_slice(format!("UP0000-{id}").as_bytes());
            b
        };
        let ps5 = named("PPSA01234");
        assert_eq!(look(&files, &ps5_start(30), &ps5), Some((both(), true)));
        // The container is in the parts already, the first file is no PS5 package, or the other
        // is a package of its own.
        let one = || vec!["G_1.pkg".to_string()];
        // Not where the header says, and it does not say it is a PS5 package's: left alone.
        for other in [&named("CUSA01234")[..], b"\x7fCNT", &[0; 8], b""] {
            assert_eq!(look(&files, &ps5_start(30), other), Some((one(), false)));
        }
        assert_eq!(
            look(&files, &ps5_start(19), b"\x7fCNT"),
            Some((one(), false))
        );
        assert_eq!(look(&files, b"\x7fCNT", b"\x7fCNT"), Some((one(), false)));
        assert_eq!(
            look(&files, &ps5_start(20), b"\x7fFIH"),
            Some((one(), false))
        );
        // Spelled in another case it is the same file, and keeps its name.
        let shout = ["G_0.pkg", "G_SC.PKG"];
        assert_eq!(
            look(&shout, &ps5_start(10), b"\x7fCNT"),
            Some((vec!["G_SC.PKG".to_string()], false))
        );
        assert_eq!(
            container_named(&["G_SC.pkg", "G_sc.pkg"], "G"),
            Some("G_sc.pkg")
        );
        assert_eq!(container_named(&["g_sc.pkg"], "G"), None);
        // With no numbered part after the first, and with no first part at all.
        let two = ["G_0.pkg", "G_sc.pkg"];
        let only = vec!["G_sc.pkg".to_string()];
        assert_eq!(look(&two, &ps5_start(10), b"\x7fCNT"), Some((only, false)));
        for lone in [
            &["G_sc.pkg"][..],
            &["G_1.pkg", "G_sc.pkg"],
            &["G.pkg", "G_sc.pkg"],
        ] {
            assert_eq!(look(lone, &ps5_start(10), b"\x7fCNT"), None, "{lone:?}");
        }
    }

    #[test]
    fn a_set_named_by_part_is_a_part_zero_and_files_with_no_header() {
        let got = sets(&["Big_0.pkg", "Big_1.pkg", "Big_2.pkg", "Other.pkg"], &[]);
        assert_eq!(
            got,
            vec![SplitSet {
                layout: Layout::Named,
                lead: "Big_0.pkg".into(),
                parts: vec![("Big_1.pkg".into(), 1), ("Big_2.pkg".into(), 2)],
                container: None,
                cut: false,
            }]
        );
        assert!(!got[0].has_gap());
    }

    #[test]
    fn packages_that_only_look_like_parts_stay_apart() {
        // No part 0: two packages somebody named this way.
        assert!(sets(&["Bloodborne_1.pkg", "Bloodborne_2.pkg"], &[]).is_empty());
        // A part 0, and a later file with a header of its own.
        assert!(sets(&["Game_0.pkg", "Game_1.pkg"], &["Game_1.pkg"]).is_empty());
        // One real part beside one package: the set holds only the real part.
        let got = sets(&["G_0.pkg", "G_1.pkg", "G_2.pkg"], &["G_2.pkg"]);
        assert_eq!(got[0].parts, vec![("G_1.pkg".to_string(), 1)]);
    }

    #[test]
    fn a_missing_part_shows_as_a_gap_and_keeps_its_numbering() {
        let got = sets(&["Big_0.pkg", "Big_2.pkg"], &[]);
        assert_eq!(got[0].parts, vec![("Big_2.pkg".to_string(), 2)]);
        assert!(got[0].has_gap());
        let got = sets(&["Big.pkg", "Big.pkg.1"], &[]);
        assert!(got[0].has_gap());
    }

    #[test]
    fn a_set_with_numbered_suffixes_belongs_to_its_lead() {
        let got = sets(&["Game.PKG", "Game.PKG.1", "Game.PKG.0", "Lone.pkg.0"], &[]);
        assert_eq!(
            got,
            vec![SplitSet {
                layout: Layout::Suffix,
                lead: "Game.PKG".into(),
                parts: vec![("Game.PKG.0".into(), 0), ("Game.PKG.1".into(), 1)],
                container: None,
                cut: false,
            }]
        );
        assert!(!got[0].has_gap());
    }

    #[test]
    fn two_spellings_of_one_number_leave_the_second_alone() {
        let got = sets(&["X_0.pkg", "X_01.pkg", "X_1.pkg"], &[]);
        assert_eq!(got[0].parts, vec![("X_01.pkg".to_string(), 1)]);
    }

    #[test]
    fn names_are_cut_on_character_boundaries() {
        for odd in [
            "é_0.pkg",
            "日本語.pkg.0",
            "é",
            "_",
            ".pkg",
            "_0.pkg",
            "a_.pkg",
        ] {
            let _ = named_part(odd);
            let _ = suffix_part(odd);
        }
        assert_eq!(named_part("日本語_3.PKG"), Some(("日本語", 3)));
        assert_eq!(suffix_part("日本語.pkg.7"), Some(("日本語.pkg", 7)));
        assert_eq!(named_part("a_x.pkg"), None);
        assert_eq!(suffix_part("a.txt.0"), None);
    }

    #[test]
    fn the_three_package_magics_are_packages_and_anything_else_is_not() {
        assert!(is_package_head(&ps5upload_pkg::PKG_MAGIC.to_be_bytes()));
        assert!(is_package_head(&ps5upload_pkg::PKG_MAGIC_FIH.to_be_bytes()));
        assert!(is_package_head(&ps5upload_pkg::ps3::PS3_MAGIC));
        assert!(!is_package_head(&[7, 7, 7, 7]));
        assert!(!is_package_head(&[0, 0, 0, 0]));
    }
}
