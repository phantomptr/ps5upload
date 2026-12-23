//! The cases the PS5's own reader of a package in parts runs (`payload/tests/pkg_parts_selftest.c`),
//! here through [`ps5upload_pkg::parse_split_pkg`]: both recognise the same sets.

use std::path::{Path, PathBuf};

fn package(ps5: bool) -> Vec<u8> {
    let mut b: Vec<u8> = (0..100_000u32).map(|i| ((i * 31) >> 3) as u8).collect();
    b[..0x500].fill(0);
    if ps5 {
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
        let whole = package(f[2].starts_with('f'));
        let want: usize = f[2].trim_start_matches('f').parse().unwrap();
        let dir = Dir::new(ran);
        for file in f[3].split_whitespace() {
            let (name, cut) = file.split_once('=').unwrap();
            let own = cut.ends_with('!');
            let (from, len) = cut.trim_end_matches('!').split_once('+').unwrap();
            let (from, len): (usize, usize) = (from.parse().unwrap(), len.parse().unwrap());
            let mut bytes = whole[from..from + len].to_vec();
            if own {
                bytes[..4].copy_from_slice(b"\x7fCNT");
            }
            std::fs::write(dir.0.join(name), bytes).unwrap();
        }
        let set = ps5upload_pkg::parse_split_pkg(&dir.0.join(f[0]))
            .unwrap_or_else(|e| panic!("{line}: {e}"));
        assert_eq!(set.parts.len(), want, "{line}");
        ran += 1;
    }
    assert!(ran >= 10);
}
