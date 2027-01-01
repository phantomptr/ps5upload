//! Read (and later write) PS5 debug FPKG packages.
//!
//! Written from the format as measured on real packages; see
//! docs/superpowers/specs/2026-09-13-fpkg-builder-design.md.

use std::io::{Read, Seek, SeekFrom};
use std::path::Path;

/// The most a reader reserves up front for a buffer whose length comes from an image's own
/// records (it still grows to the real size): a damaged image cannot make us reserve gigabytes.
pub const PREALLOC_CAP: usize = 8 << 20;

/// How much to reserve up front for a `len` read from an image's records: `len`, at most
/// [`PREALLOC_CAP`].
pub fn prealloc(len: usize) -> usize {
    if len <= PREALLOC_CAP {
        len
    } else {
        PREALLOC_CAP
    }
}

pub mod ampr_index;
pub mod ampr_pack;
pub mod app_pkg;
pub mod browse;
pub mod build;
pub mod cnt;
pub mod cnt_write;
pub mod crypto;
pub mod dlc_unlocker;
pub mod exfat;
pub mod exfat_write;
pub mod ffpfsc;
pub mod ffpfsc_block;
pub mod ffpfsc_compat;
pub mod fih;
pub mod fih_write;
pub mod finish;
pub mod flt;
pub mod fself;
pub mod inner;
pub mod keys;
pub mod kraken;
pub mod kraken_image;
pub mod languages;
pub mod library_names;
pub mod license;
pub mod lih;
pub mod module_case;
pub mod naps;
pub mod outer;
pub mod outer_write;
pub mod package_limit;
pub mod pfs_source;
pub mod pfsc;
pub mod pfsc_reader;
pub mod pfsimage;
pub mod pkg_name;
pub mod pkg_source;
pub mod plan;
pub mod playgo;
pub mod protected;
pub mod ps4_app_pkg;
pub mod ps4_merge;
pub mod ps4_param;
pub mod ps4_pkg;
pub mod ps4_pkg_write;
pub mod ps4_trophy;
pub mod remote_source;
pub mod rsa;
pub mod sample;
pub mod sdk_rules;
pub mod self_repair;
pub mod si;
pub mod si_write;
pub mod source;
pub mod stream;
pub mod ufs2_source;
pub mod verify;
pub mod workshop;
pub mod xts;

/// Every PFS and finalized-image block is 64 KiB.
pub const BLOCK: u64 = 0x10000;

/// The 16 bytes a plaintext package carries where a native one carries its random seed:
/// written at the outer superblock's seed slot (`0x370`) and at the container's (`0x4A0`).
///
/// It is a marker, not key material. The console mounts game data through `PfsMountGameData_PPR`,
/// the A53-served read path that drakmor's `ppr-patch` patches, and only an image *marked* this way
/// is served without authentication — a native image is verified against Sony's keys and fails for
/// anything not signed with them. Measured on a package the console mounts: those 16 bytes appear
/// in both slots, its outer blocks are stored in the clear, and its SHA3 digests and superblock ICV
/// are unchanged. `outer::open` reads the marker back, so the reader tells the two apart from the
/// package itself and needs no flag.
pub const PLAINTEXT_MARKER: [u8; 16] = *b"PPRPLAIN-NOAUTH!";

/// How the outer image's blocks are stored.
///
/// `PlaintextNoAuth` is the default because it is the only mode that mounts: the blocks are stored
/// in the clear and the seed slot carries [`PLAINTEXT_MARKER`]. `Native` AES-XTS encrypts every
/// block but the superblock with keys derived from a random seed — the shape Sony's own debug
/// packages have — and the console's A53 authenticates it, so a package built here cannot pass.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum ImageMode {
    #[default]
    PlaintextNoAuth,
    Native,
}

#[derive(Debug, thiserror::Error)]
pub enum Error {
    #[error(transparent)]
    Io(#[from] std::io::Error),
    #[error("{0}")]
    Format(String),
    /// The caller asked to stop (the image writers vendored from PS5 Dump Forge return it).
    #[error("cancelled")]
    Cancelled,
}

pub type Result<T> = std::result::Result<T, Error>;

pub(crate) fn be32(b: &[u8], at: usize) -> u32 {
    u32::from_be_bytes(b[at..at + 4].try_into().unwrap())
}

pub(crate) fn be64(b: &[u8], at: usize) -> u64 {
    u64::from_be_bytes(b[at..at + 8].try_into().unwrap())
}

pub(crate) fn le16(b: &[u8], at: usize) -> u16 {
    u16::from_le_bytes(b[at..at + 2].try_into().unwrap())
}

pub(crate) fn le32(b: &[u8], at: usize) -> u32 {
    u32::from_le_bytes(b[at..at + 4].try_into().unwrap())
}

pub(crate) fn i32le(b: &[u8], at: usize) -> i32 {
    i32::from_le_bytes(b[at..at + 4].try_into().unwrap())
}

pub(crate) fn le64(b: &[u8], at: usize) -> u64 {
    u64::from_le_bytes(b[at..at + 8].try_into().unwrap())
}

pub(crate) fn format_err<T>(msg: impl Into<String>) -> Result<T> {
    Err(Error::Format(msg.into()))
}

/// Bytes that can be read at any offset: a file, or a view into one (a `.ffpfsc`'s image).
pub trait ReadSeek: Read + Seek + Send {}
impl<T: Read + Seek + Send> ReadSeek for T {}

/// A package or image, read by offset.
pub struct PkgFile {
    file: Box<dyn ReadSeek>,
    len: u64,
}

impl PkgFile {
    pub fn open(path: &Path) -> Result<Self> {
        let file = std::fs::File::open(path)?;
        let len = file.metadata()?.len();
        Ok(Self::from_reader(Box::new(file), len))
    }

    /// Any seekable bytes of known length.
    pub fn from_reader(file: Box<dyn ReadSeek>, len: u64) -> Self {
        Self { file, len }
    }

    /// The reader this was made from, back.
    pub fn into_reader(self) -> Box<dyn ReadSeek> {
        self.file
    }

    pub fn len(&self) -> u64 {
        self.len
    }

    pub fn is_empty(&self) -> bool {
        self.len == 0
    }

    /// Exactly `len` bytes at `off`, or an error if the file is shorter.
    pub fn read_at(&mut self, off: u64, len: usize) -> Result<Vec<u8>> {
        let end = off.checked_add(len as u64);
        if end.is_none_or(|e| e > self.len) {
            return format_err(format!(
                "read of {len} bytes at {off:#x} past end {:#x}",
                self.len
            ));
        }
        self.file.seek(SeekFrom::Start(off))?;
        let mut buf = vec![0u8; len];
        self.file.read_exact(&mut buf)?;
        Ok(buf)
    }
}

#[cfg(test)]
mod prealloc_tests {
    use super::*;

    #[test]
    fn reserves_the_length_up_to_the_cap() {
        assert_eq!(prealloc(0), 0);
        assert_eq!(prealloc(4096), 4096);
        assert_eq!(prealloc(PREALLOC_CAP), PREALLOC_CAP);
        assert_eq!(prealloc(usize::MAX), PREALLOC_CAP);
    }
}

// Test scratch paths removed when the test process exits (engine/test-support/test_tmp.rs).
#[cfg(test)]
#[path = "../../../test-support/test_tmp.rs"]
mod test_tmp;
