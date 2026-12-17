//! A PS4 repack's DLC unlocker that may crash a PS5 (kernel panic) when the game starts.
//!
//! The PS4 eboot DLC patcher puts `dlcldr.prx` at the game's root and patches `eboot.bin` to
//! load it in place of `libSceAppContent`. Its first releases built the module with OpenOrbis.
//! With kstuff on 13.42 and 13.60, a game that loads that build crashes the console as it
//! starts; the patcher's later "7.x-fix" module, built with Sony's SDK, runs.
//!
//! The OpenOrbis build carries `create-fself`'s program authority id for a library,
//! `0x3800000000000011`, and the `OPENORBIS-HOMEBREW` string. No Sony-built module has either.

use crate::source::{magic, SourceTree};

/// The module's name, as the patched eboot loads it (`/app0/dlcldr.prx`).
const NAME: &str = "dlcldr.prx";
/// OpenOrbis `create-fself`'s program authority id for a library.
const OPENORBIS_PAID: u64 = 0x3800_0000_0000_0011;
/// The content id string OpenOrbis links into every module.
const OPENORBIS_MARK: &[u8] = b"OPENORBIS-HOMEBREW";
/// The module is about 180 KiB; anything far bigger is something else.
const MAX_BYTES: u64 = 4 << 20;

/// The warning for a game whose `dlcldr.prx` is the OpenOrbis build; `None` otherwise.
pub fn check(tree: &mut dyn SourceTree) -> Option<String> {
    let paths: Vec<String> = tree
        .files()
        .iter()
        .filter(|f| f.size <= MAX_BYTES && is_dlcldr(&f.path))
        .map(|f| f.path.clone())
        .collect();
    let path = paths
        .into_iter()
        .find(|p| tree.read(p).is_ok_and(|b| is_openorbis(&b)))?;
    Some(format!(
        "This game's DLC unlocker (the OpenOrbis build of {path}) may crash the PS5 (kernel \
         panic) when the game starts. Use the game, update and DLC packages instead, or a \
         repack made with the unlocker's 7.x-fix build"
    ))
}

fn is_dlcldr(path: &str) -> bool {
    path.rsplit('/')
        .next()
        .is_some_and(|n| n.eq_ignore_ascii_case(NAME))
}

/// Whether a module is an OpenOrbis build: a fake SELF with its program authority id, or any
/// executable that carries its content id string.
fn is_openorbis(bytes: &[u8]) -> bool {
    let Some(m) = bytes.get(..4) else {
        return false;
    };
    if m != magic::SELF_PS4 && m != magic::SELF_PS5 && m != magic::RAW_ELF {
        return false;
    }
    self_paid(bytes) == Some(OPENORBIS_PAID)
        || bytes
            .windows(OPENORBIS_MARK.len())
            .any(|w| w == OPENORBIS_MARK)
}

/// A SELF's program authority id, from the extended info after its program headers.
fn self_paid(b: &[u8]) -> Option<u64> {
    if b.get(..4)? != magic::SELF_PS4 && b.get(..4)? != magic::SELF_PS5 {
        return None;
    }
    let entries = usize::from(u16_at(b, 0x18)?);
    let elf = 0x20 + entries * 0x20;
    let phoff = usize::try_from(u64_at(b, elf + 0x20)?).ok()?;
    let phnum = usize::from(u16_at(b, elf + 0x38)?);
    let ex = elf.checked_add(phoff)?.checked_add(phnum * 0x38)?;
    u64_at(b, ex.checked_add(15)? & !15)
}

fn u16_at(b: &[u8], at: usize) -> Option<u16> {
    Some(u16::from_le_bytes(
        b.get(at..at.checked_add(2)?)?.try_into().ok()?,
    ))
}

fn u64_at(b: &[u8], at: usize) -> Option<u64> {
    Some(u64::from_le_bytes(
        b.get(at..at.checked_add(8)?)?.try_into().ok()?,
    ))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::source::SourceFile;

    struct Mem(Vec<SourceFile>, Vec<Vec<u8>>);

    impl Mem {
        fn new(files: Vec<(&str, Vec<u8>)>) -> Self {
            let list = files
                .iter()
                .map(|(p, b)| SourceFile {
                    path: p.to_string(),
                    size: b.len() as u64,
                })
                .collect();
            Mem(list, files.into_iter().map(|(_, b)| b).collect())
        }
    }

    impl SourceTree for Mem {
        fn files(&self) -> &[SourceFile] {
            &self.0
        }
        fn read(&mut self, path: &str) -> crate::Result<Vec<u8>> {
            let i = self.0.iter().position(|f| f.path == path).unwrap();
            Ok(self.1[i].clone())
        }
        fn describe(&self) -> String {
            "mem".into()
        }
    }

    /// A fake SELF laid out as the patcher's module is: 8 entries, 7 program headers.
    fn fself(paid: u64) -> Vec<u8> {
        let mut b = vec![0u8; 0x800];
        b[..4].copy_from_slice(&magic::SELF_PS4);
        b[0x18..0x1A].copy_from_slice(&8u16.to_le_bytes());
        let elf = 0x20 + 8 * 0x20;
        b[elf..elf + 4].copy_from_slice(&magic::RAW_ELF);
        b[elf + 0x20..elf + 0x28].copy_from_slice(&0x40u64.to_le_bytes());
        b[elf + 0x38..elf + 0x3A].copy_from_slice(&7u16.to_le_bytes());
        let ex = (elf + 0x40 + 7 * 0x38 + 15) & !15;
        b[ex..ex + 8].copy_from_slice(&paid.to_le_bytes());
        b
    }

    #[test]
    fn the_openorbis_module_is_flagged() {
        let mut t = Mem::new(vec![
            ("eboot.bin", fself(0x3100_0000_0000_0001)),
            ("dlcldr.prx", fself(OPENORBIS_PAID)),
        ]);
        let w = check(&mut t).expect("flagged");
        assert!(w.contains("OpenOrbis build of dlcldr.prx"), "{w}");
    }

    #[test]
    fn the_openorbis_mark_is_enough() {
        let mut b = fself(0x3100_0000_0000_0002);
        b[0x700..0x700 + OPENORBIS_MARK.len()].copy_from_slice(OPENORBIS_MARK);
        let mut t = Mem::new(vec![("DLCLDR.PRX", b)]);
        assert!(check(&mut t).is_some());
    }

    #[test]
    fn the_sdk_built_module_and_other_libraries_are_not() {
        let mut t = Mem::new(vec![
            ("dlcldr.prx", fself(0x3100_0000_0000_0002)),
            ("sce_module/libc.prx", fself(OPENORBIS_PAID)),
        ]);
        assert_eq!(check(&mut t), None);
    }
}
