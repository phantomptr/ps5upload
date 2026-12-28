//! The cases the PS5's own reader of a package in parts runs (`payload/tests/pkg_parts_selftest.c`),
//! here through [`ps5upload_pkg::parse_split_pkg`]: both recognise the same sets.

use std::io::Read;
use std::path::{Path, PathBuf};

/// `kind`: the letter before the count in the cases, 0 for a PS4 package.
fn package(kind: u8) -> Vec<u8> {
    let mut b: Vec<u8> = (0..100_000u32).map(|i| ((i * 31) >> 3) as u8).collect();
    b[..0x500].fill(0);
    if kind == b's' || kind == b'l' {
        // The container is the last 10000 bytes.
        let at = 90_000usize;
        if kind == b's' {
            b[..4].copy_from_slice(b"\x7fFIH");
            b[5] = 0x80;
            b[0x58..0x60].copy_from_slice(&(at as u64).to_le_bytes());
        } else {
            b[..4].copy_from_slice(b"\x7fLIH");
            b[0x18..0x20].copy_from_slice(&100_000u64.to_le_bytes());
            b[0x20..0x28].copy_from_slice(&0x10000u64.to_le_bytes());
            b[0x30..0x38].copy_from_slice(&(at as u64).to_le_bytes());
            b[0x10000..0x10004].copy_from_slice(b"\x7fFIH");
        }
        b[at..at + 0xA0].fill(0);
        b[at..at + 4].copy_from_slice(b"\x7fCNT");
        b[at + 0x20..at + 0x28].copy_from_slice(&0x1000u64.to_be_bytes());
        b[at + 0x28..at + 0x30].copy_from_slice(&(10_000u64 - 0x1000).to_be_bytes());
    } else if kind == b'f' {
        b[..4].copy_from_slice(b"\x7fFIH");
        b[0x10..0x18].copy_from_slice(&0x100u64.to_le_bytes());
        b[0x18..0x20].copy_from_slice(&50_000u64.to_le_bytes());
        b[0x58..0x60].copy_from_slice(&0x200u64.to_le_bytes());
        b[0x200..0x204].copy_from_slice(b"\x7fCNT");
    } else {
        b[..4].copy_from_slice(b"\x7fCNT");
        b[0x20..0x28].copy_from_slice(&0x2000u64.to_be_bytes());
        b[0x28..0x30].copy_from_slice(&0x1000u64.to_be_bytes());
        b[0x77] = 0x1A;
        b[0x430..0x438].copy_from_slice(&100_000u64.to_be_bytes());
    }
    b
}

struct Dir(PathBuf);

impl Dir {
    fn new(n: usize) -> Self {
        let p = std::env::temp_dir().join(format!("ps5u-split-cases-{}-{n}", std::process::id()));
        let _ = std::fs::remove_dir_all(&p);
        std::fs::create_dir_all(&p).unwrap();
        Self(p)
    }
}

impl Drop for Dir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

#[test]
fn the_ps5_and_the_computer_see_the_same_sets() {
    let cases = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../../tests/pkg-parts-cases.txt");
    let text = std::fs::read_to_string(cases).unwrap();
    let mut ran = 0;
    for line in text
        .lines()
        .filter(|l| !l.is_empty() && !l.starts_with('#'))
    {
        let f: Vec<&str> = line.split('|').collect();
        let whole = package(
            f[2].bytes()
                .next()
                .filter(u8::is_ascii_lowercase)
                .unwrap_or(0),
        );
        let want: usize = f[2]
            .trim_start_matches(|c: char| c.is_ascii_lowercase())
            .parse()
            .unwrap();
        let dir = Dir::new(ran);
        for file in f[3].split_whitespace() {
            let (name, cut) = file.split_once('=').unwrap();
            let own = cut.ends_with('!');
            let empty = cut.ends_with('~');
            let (from, len) = cut.trim_end_matches(['!', '~']).split_once('+').unwrap();
            let (from, len): (usize, usize) = (from.parse().unwrap(), len.parse().unwrap());
            let mut bytes = whole[from..from + len].to_vec();
            if own {
                bytes[..4].copy_from_slice(b"\x7fCNT");
            }
            if empty {
                bytes.fill(0);
            }
            std::fs::write(dir.0.join(name), bytes).unwrap();
        }
        let (parts, sizes) = ps5upload_pkg::split_pkg_files(&dir.0.join(f[0])).unwrap();
        assert_eq!(parts.len(), want, "{line}");
        let cut = f[1].strip_prefix("pkg_part_size: ");
        // In an "f" image the container does not show that a part after it is short: only the PS5
        // refuses that, by the sizes.
        if !f[2].starts_with('f') {
            let named = ps5upload_pkg::unfinished_part(&parts, &sizes);
            assert_eq!(named.as_deref(), cut, "{line}");
        }
        match ps5upload_pkg::parse_split_pkg(&dir.0.join(f[0])) {
            Ok(set) => {
                assert_eq!((&set.parts, &set.part_sizes), (&parts, &sizes), "{line}");
                assert!(
                    !f[1].to_lowercase().contains("_sc.pkg") || f[1].contains("size"),
                    "{line}"
                );
                // Read as one file, it is the package that was cut.
                if f[1] == "ok" && set.total_size == 100_000 {
                    let (mut r, _) = ps5upload_pkg::SplitReader::open(&set.parts).unwrap();
                    let mut read = Vec::new();
                    r.read_to_end(&mut read).unwrap();
                    assert!(read == whole, "{line}");
                }
            }
            Err(ps5upload_pkg::PkgError::PartMissing(name)) => {
                assert_eq!(f[1], format!("pkg_part_missing: {name}"), "{line}")
            }
            Err(ps5upload_pkg::PkgError::PartUnfinished(name)) => {
                assert_eq!(cut, Some(name.as_str()), "{line}")
            }
            // A PS5 package whose container is not among the parts found has no details to read.
            Err(e) => assert!(f[1] != "ok" && f[2].starts_with(['s', 'l']), "{line}: {e}"),
        }
        ran += 1;
    }
    assert!(ran >= 10);
}
