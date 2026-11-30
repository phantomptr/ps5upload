//! Payload files known not to run on a PS5, told by their exact bytes, so a send of one is
//! refused before it reaches the console with words that say which file to get instead (#990).
//!
//! #990: np-fake-signin crashed (SIGILL) on every send. The console's crash record (the faulting
//! address and the last branches) matched, instruction for instruction, the PS5 build of
//! np-fake-signin 1.1 from the project's old, archived location: its start-up code traps when it
//! cannot find the system functions it expects. 1.4 (the current release, rebuilt on the current
//! SDK) does not. Each release also ships a PS4 build under a near-identical name.
//!
//! Only exact files are listed (sha256 of the whole file, with its size as a cheap first check),
//! so a file that is not one of them is never refused here.

use sha2::{Digest, Sha256};

/// Why a known file is refused.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum WrongBuild {
    /// Built for the PS4: it never runs on a PS5.
    Ps4,
    /// An old PS5 build that a newer release replaces.
    Outdated,
}

impl WrongBuild {
    /// The refusal code a send answers with (the client keys its sentence on it).
    pub fn code(self) -> &'static str {
        match self {
            WrongBuild::Ps4 => "payload_ps4_build",
            WrongBuild::Outdated => "payload_outdated",
        }
    }
}

/// One known file.
#[derive(Clone, Copy, Debug)]
pub struct KnownFile {
    pub payload: &'static str,
    pub version: &'static str,
    pub size: u64,
    pub sha256: &'static str,
    pub why: WrongBuild,
}

const fn np(version: &'static str, size: u64, sha256: &'static str, why: WrongBuild) -> KnownFile {
    KnownFile {
        payload: "np-fake-signin",
        version,
        size,
        sha256,
        why,
    }
}

/// np-fake-signin's release files that do not work on a PS5 (sizes and hashes as published).
/// 1.4's PS5 build (121552 bytes) is the one to use and is not listed.
pub const KNOWN_WRONG: &[KnownFile] = &[
    // The current release's PS4 build.
    np(
        "1.4",
        118_336,
        "d375e0ad450ef6b030baa4390e8450b29517e6e7144cdcdf834dc2bb4f9bc126",
        WrongBuild::Ps4,
    ),
    // The old location's releases (archived), PS5 builds.
    np(
        "1.1",
        119_872,
        "6a38ee251b2252ae6752bf23f4f22d970d449731cfe69c1f513f18670efd5314",
        WrongBuild::Outdated,
    ),
    np(
        "1.0",
        119_816,
        "f143d6d3558eca7d52f4edb7482789bc1beb198438b554066cb87e89d04fc503",
        WrongBuild::Outdated,
    ),
    np(
        "0.2",
        119_856,
        "4e8230459d8fed3505ce119856c4e40f3a194d7195cdd630e297460944af0354",
        WrongBuild::Outdated,
    ),
    np(
        "0.1",
        120_264,
        "ac4f014fca0c464991eb12b11939ffa84d55f59f1446965b52f0502cb4d2dad1",
        WrongBuild::Outdated,
    ),
    // ... and their PS4 builds.
    np(
        "1.1",
        101_120,
        "78f25ae8cc7aa29b7ed9e2e3433a38bfaab57e1f1079b055988d4e71c2d7a7c9",
        WrongBuild::Ps4,
    ),
    np(
        "1.0",
        101_064,
        "a1d4e20cae8ddbd4187007ae367fc81c2ab7682889ce797d50d94bcb747f5f4f",
        WrongBuild::Ps4,
    ),
    np(
        "0.2",
        101_152,
        "5256c515e8698eb6aaccd0814660b4069df6dd996efa1a1b0aabdca2dc230610",
        WrongBuild::Ps4,
    ),
    np(
        "0.1",
        101_064,
        "1f9223109879a7d04e9fbd61dcea773a7d29511590c642c89411d140555dd4b4",
        WrongBuild::Ps4,
    ),
];

/// Whether a file of `len` bytes could be a listed one: only then is it worth reading whole.
pub fn may_be_known_wrong(len: u64) -> bool {
    KNOWN_WRONG.iter().any(|k| k.size == len)
}

/// The listed file `bytes` is, if any.
pub fn known_wrong(bytes: &[u8]) -> Option<&'static KnownFile> {
    known_wrong_in(KNOWN_WRONG, bytes)
}

fn known_wrong_in(table: &'static [KnownFile], bytes: &[u8]) -> Option<&'static KnownFile> {
    let len = bytes.len() as u64;
    if !table.iter().any(|k| k.size == len) {
        return None;
    }
    let digest = Sha256::digest(bytes);
    let hex: String = digest.iter().map(|b| format!("{b:02x}")).collect();
    table.iter().find(|k| k.size == len && k.sha256 == hex)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sha(bytes: &[u8]) -> &'static str {
        let hex: String = Sha256::digest(bytes)
            .iter()
            .map(|b| format!("{b:02x}"))
            .collect();
        Box::leak(hex.into_boxed_str())
    }

    #[test]
    fn a_listed_file_is_told_by_its_bytes_and_another_is_not() {
        let ps4 = b"\x7fELF a ps4 build".to_vec();
        let old = b"\x7fELF an old ps5 build".to_vec();
        let table: &'static [KnownFile] = Box::leak(Box::new([
            np("9.9", ps4.len() as u64, sha(&ps4), WrongBuild::Ps4),
            np("9.8", old.len() as u64, sha(&old), WrongBuild::Outdated),
        ]));
        let hit = known_wrong_in(table, &ps4).unwrap();
        assert_eq!((hit.version, hit.why.code()), ("9.9", "payload_ps4_build"));
        let hit = known_wrong_in(table, &old).unwrap();
        assert_eq!((hit.version, hit.why.code()), ("9.8", "payload_outdated"));
        // Same size, other bytes (a newer build that happens to be as long): not refused.
        let mut other = ps4.clone();
        other[10] ^= 1;
        assert!(known_wrong_in(table, &other).is_none());
        assert!(known_wrong_in(table, b"\x7fELF").is_none());
    }

    #[test]
    fn the_table_is_well_formed() {
        for k in KNOWN_WRONG {
            assert_eq!(k.sha256.len(), 64, "{} {}", k.payload, k.version);
            assert!(k
                .sha256
                .bytes()
                .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase()));
            assert!(may_be_known_wrong(k.size));
        }
        let mut hashes: Vec<_> = KNOWN_WRONG.iter().map(|k| k.sha256).collect();
        hashes.sort_unstable();
        hashes.dedup();
        assert_eq!(hashes.len(), KNOWN_WRONG.len());
        // The current PS5 build (121552 bytes) is never refused by size alone.
        assert!(!may_be_known_wrong(121_552));
    }

    /// The real release files, when a folder of them is given (`NP_SIGNIN_SAMPLES`): every
    /// listed one is found, and the current PS5 build (`*1.4*ps5*` / `v14-ps5.elf`) is not.
    #[test]
    fn real_release_files_when_given() {
        let Ok(dir) = std::env::var("NP_SIGNIN_SAMPLES") else {
            return;
        };
        let mut found = 0;
        for entry in std::fs::read_dir(dir).unwrap() {
            let path = entry.unwrap().path();
            let name = path.file_name().unwrap().to_string_lossy().to_string();
            let bytes = std::fs::read(&path).unwrap();
            let hit = known_wrong(&bytes);
            if name.contains("14") && name.contains("ps5") {
                assert!(hit.is_none(), "{name} is the build to use");
            } else if name.ends_with(".elf") {
                let hit = hit.unwrap_or_else(|| panic!("{name} not recognised"));
                assert_eq!(hit.why == WrongBuild::Ps4, name.contains("ps4"), "{name}");
                found += 1;
            }
        }
        assert_eq!(found, KNOWN_WRONG.len());
    }
}
