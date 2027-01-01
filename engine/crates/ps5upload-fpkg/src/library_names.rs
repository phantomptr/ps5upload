//! Does a game ask for one library by name?
//!
//! A module keeps the names of the libraries it loads in clear text, unless it is encrypted. The
//! places looked in are the ones [`crate::source::imports_ampr`] uses; what this adds is an exact
//! name (`libScePsml` is not `libScePsmlMfsr2b`) and an answer that says when it could not look.

use crate::source::{dynamic_segment, magic, SourceTree};

/// What a look for a library's name found.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Asks {
    /// This module names it.
    Yes(String),
    /// Every module was read and none names it.
    No,
    /// Not every module could be read (encrypted, or the read failed), and the rest don't name it.
    Unknown,
}

const WINDOW: usize = 1024 * 1024;
/// How far into a module its front is read, and the most read of the segment holding its names.
const HEAD_LIMIT: u64 = 16 * 1024 * 1024;
const SEGMENT_LIMIT: u64 = 64 * 1024 * 1024;
/// Every game's executable loads this one: not seeing it means the names were not readable.
const ALWAYS: &str = "libkernel";

fn name_char(b: u8) -> bool {
    b.is_ascii_alphanumeric() || b == b'_'
}

/// One name looked for in pieces of a file that arrive one after another.
struct Finder {
    name: Vec<u8>,
    found: bool,
}

impl Finder {
    fn new(name: &str) -> Self {
        Self {
            name: name.to_ascii_lowercase().into_bytes(),
            found: false,
        }
    }

    /// Looks in `window`. `first`: it starts where the range starts (later ones begin with the end
    /// of the one before, whose first byte was already judged). `last`: nothing follows it.
    fn look(&mut self, window: &[u8], first: bool, last: bool) {
        let n = self.name.len();
        if self.found || n == 0 || window.len() < n {
            return;
        }
        for at in usize::from(!first)..=window.len() - n {
            if window[at].to_ascii_lowercase() != self.name[0]
                || !window[at..at + n].eq_ignore_ascii_case(&self.name)
            {
                continue;
            }
            let starts = at == 0 || !name_char(window[at - 1]);
            // At the window's end the next byte is not here yet: the next window judges it.
            let ends = window.get(at + n).map_or(last, |b| !name_char(*b));
            if starts && ends {
                self.found = true;
                return;
            }
        }
    }
}

/// Looks for every one of `names` in `rel[start..start + len]`. `None`: a read failed.
fn scan(
    tree: &mut dyn SourceTree,
    rel: &str,
    start: u64,
    len: u64,
    names: &mut [Finder],
) -> Option<()> {
    let end = start.saturating_add(len);
    let keep = names.iter().map(|f| f.name.len()).max().unwrap_or(0) + 1;
    let (mut offset, mut carry, mut first) = (start, Vec::new(), true);
    while offset < end && names.iter().any(|f| !f.found) {
        let want = WINDOW.min(usize::try_from(end - offset).unwrap_or(WINDOW));
        let chunk = tree.read_range(rel, offset, want).ok()?;
        let last = chunk.len() < want || offset + chunk.len() as u64 >= end;
        offset += chunk.len() as u64;
        let mut window: Vec<u8> = carry;
        window.extend_from_slice(&chunk);
        for f in names.iter_mut() {
            f.look(&window, first, last);
        }
        if last {
            break;
        }
        first = window.len() <= keep && first;
        carry = window.split_off(window.len().saturating_sub(keep));
    }
    Some(())
}

/// A wrapped module with an encrypted or compressed segment: its names cannot be read.
fn sealed(head: &[u8]) -> bool {
    const ENCRYPTED: u64 = 0x2;
    const DEFLATED: u64 = 0x8;
    if !(head.starts_with(&magic::SELF_PS5) || head.starts_with(&magic::SELF_PS4)) {
        return false;
    }
    let count = head
        .get(0x18..0x1A)
        .map_or(0, |b| usize::from(u16::from_le_bytes([b[0], b[1]])));
    (0..count).any(|i| {
        let at = 0x20 + i * 0x20;
        head.get(at..at + 8)
            .and_then(|b| b.try_into().ok())
            .map(u64::from_le_bytes)
            .is_none_or(|props| props & (ENCRYPTED | DEFLATED) != 0)
    })
}

/// Does `rel` name the library `stem` (`libSceAgc`, no extension)? `None`: it could not be read.
/// `executable`: it is the game's own, which names `libkernel` whenever it is readable at all.
fn module_names(
    tree: &mut dyn SourceTree,
    rel: &str,
    stem: &str,
    executable: bool,
) -> Option<bool> {
    let head = tree.read_range(rel, 0, 0x1_0000).ok()?;
    let known = [magic::RAW_ELF, magic::SELF_PS5, magic::SELF_PS4];
    if !known.iter().any(|m| head.starts_with(m)) || sealed(&head) {
        return None;
    }
    let size = tree.files().iter().find(|f| f.path == rel)?.size;
    let mut names = [Finder::new(stem), Finder::new(ALWAYS)];
    // The segment with the names first: in a large module it is far from the front.
    let segment = dynamic_segment(tree, rel);
    if let Some((start, len)) = segment {
        if start < size {
            scan(tree, rel, start, len.min(SEGMENT_LIMIT), &mut names[..])?;
        }
    }
    if !names[0].found {
        scan(tree, rel, 0, HEAD_LIMIT, &mut names[..])?;
    }
    if names[0].found {
        return Some(true);
    }
    let read_all = size <= HEAD_LIMIT || segment.is_some_and(|(_, len)| len <= SEGMENT_LIMIT);
    (read_all && (!executable || names[1].found)).then_some(false)
}

/// Does the game in `tree` ask for the library `file` (`libSceAgc.sprx`)? Looks in `eboot.bin` and
/// in every `.prx`/`.sprx` `tree` lists.
pub fn asks_for(tree: &mut dyn SourceTree, file: &str) -> Asks {
    let stem = file.rsplit_once('.').map_or(file, |(stem, _)| stem);
    let eboot = |p: &str| p.eq_ignore_ascii_case("eboot.bin");
    let mut modules: Vec<String> = tree
        .files()
        .iter()
        .map(|f| f.path.clone())
        .filter(|p| {
            let lower = p.to_ascii_lowercase();
            eboot(p) || lower.ends_with(".prx") || lower.ends_with(".sprx")
        })
        .collect();
    modules.sort_by_key(|p| !eboot(p));
    let mut unread = !modules.first().is_some_and(|p| eboot(p));
    for rel in modules {
        match module_names(tree, &rel, stem, eboot(&rel)) {
            Some(true) => return Asks::Yes(rel),
            Some(false) => {}
            None => unread = true,
        }
    }
    if unread {
        Asks::Unknown
    } else {
        Asks::No
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::source::SourceFile;

    struct Mem(Vec<SourceFile>, Vec<(String, Option<Vec<u8>>)>);

    impl SourceTree for Mem {
        fn files(&self) -> &[SourceFile] {
            &self.0
        }
        fn read(&mut self, path: &str) -> crate::Result<Vec<u8>> {
            self.1
                .iter()
                .find(|(p, _)| p == path)
                .and_then(|(_, b)| b.clone())
                .ok_or_else(|| crate::Error::Format(format!("no {path}")))
        }
        fn describe(&self) -> String {
            "test".into()
        }
    }

    fn game(files: Vec<(&str, Option<Vec<u8>>)>) -> Mem {
        Mem(
            files
                .iter()
                .map(|(p, b)| SourceFile {
                    path: p.to_string(),
                    size: b.as_ref().map_or(1, |b| b.len() as u64),
                })
                .collect(),
            files.into_iter().map(|(p, b)| (p.to_string(), b)).collect(),
        )
    }

    fn elf(names: &str) -> Option<Vec<u8>> {
        let mut b = vec![0u8; 0x200];
        b[..4].copy_from_slice(&magic::RAW_ELF);
        b.extend_from_slice(names.as_bytes());
        b.push(0);
        Some(b)
    }

    #[test]
    fn a_game_that_names_the_library_asks_for_it() {
        let mut g = game(vec![(
            "eboot.bin",
            elf("libkernel.prx\0libScePsmlMfsr2b.prx"),
        )]);
        assert_eq!(
            asks_for(&mut g, "libScePsmlMfsr2b.sprx"),
            Asks::Yes("eboot.bin".into())
        );
        let mut g = game(vec![
            ("sce_module/up.prx", elf("libScePsmlMfsr2b.prx")),
            ("eboot.bin", elf("libkernel.prx")),
        ]);
        assert_eq!(
            asks_for(&mut g, "libScePsmlMfsr2b.sprx"),
            Asks::Yes("sce_module/up.prx".into())
        );
    }

    #[test]
    fn a_longer_or_shorter_name_is_another_library() {
        let mut g = game(vec![(
            "eboot.bin",
            elf("libkernel.prx\0libScePsmlMfsr2b.prx\0XlibSceAgc.prx"),
        )]);
        for other in ["libScePsml.sprx", "libSceAgc.sprx", "libScePsmlMfsr2.sprx"] {
            assert_eq!(asks_for(&mut g, other), Asks::No, "{other}");
        }
    }

    #[test]
    fn what_cannot_be_read_is_never_a_no() {
        // An encrypted segment.
        let mut sealed_self = vec![0u8; 0x200];
        sealed_self[..4].copy_from_slice(&magic::SELF_PS5);
        sealed_self[0x18] = 1;
        sealed_self[0x20] = 0x6;
        let mut cases = vec![Some(sealed_self)];
        // A signed wrapper, a file that does not open, one whose names do not show.
        cases.push(Some([&magic::SIGNED_SELF[..], &[0; 64]].concat()));
        cases.push(None);
        cases.push(elf("nothing to read here"));
        for eboot in cases {
            let mut g = game(vec![("eboot.bin", eboot)]);
            assert_eq!(asks_for(&mut g, "libSceAgc.sprx"), Asks::Unknown);
        }
        // No executable at all, and one module of several that is unreadable.
        let mut g = game(vec![("sce_module/a.prx", elf("libc.prx"))]);
        assert_eq!(asks_for(&mut g, "libSceAgc.sprx"), Asks::Unknown);
        let mut g = game(vec![
            ("eboot.bin", elf("libkernel.prx")),
            ("sce_module/a.prx", None),
        ]);
        assert_eq!(asks_for(&mut g, "libSceAgc.sprx"), Asks::Unknown);
    }

    #[test]
    fn a_name_across_two_windows_is_found_and_judged_once() {
        let at = |pad: usize, text: &str| {
            let mut b = elf("libkernel.prx").unwrap();
            b.resize(WINDOW - pad, 0);
            b.extend_from_slice(text.as_bytes());
            b.extend_from_slice(&[0; 64]);
            Some(b)
        };
        for pad in 0..18 {
            let mut g = game(vec![("eboot.bin", at(pad, "libSceAgc.prx"))]);
            assert_eq!(
                asks_for(&mut g, "libSceAgc.sprx"),
                Asks::Yes("eboot.bin".into()),
                "{pad}"
            );
            for near in ["XlibSceAgc.prx", "libSceAgcDriver.prx"] {
                let mut g = game(vec![("eboot.bin", at(pad, near))]);
                assert_eq!(asks_for(&mut g, "libSceAgc.sprx"), Asks::No, "{pad} {near}");
            }
        }
    }
}
