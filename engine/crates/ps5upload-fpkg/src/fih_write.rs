//! The finalized-image header block (`\x7FFIH`), 0x10000 bytes, little-endian.
//!
//! Field values are the ones measured on the samples; the digest-table slots are filled
//! with the game digest (the plaintext superblock's SHA3) at 0x30, 0x70 and 0xD0, and the
//! `0xB0` slot carries `SHA3-256(naps_pkg_layout.dat)`.

use crate::crypto::sha3;
use crate::BLOCK;

/// The header records the inner superblock's position at `0x50` in blocks of the header's own
/// `0x60` size: the console multiplies the two to get the byte offset it reads the inner PFS
/// superblock from, and passes that offset to the read that expects no ICV. A package whose
/// value is off by a factor reads the superblock out of the middle of the payloads, and the
/// mount's verification fails (`verifyImage` → `nmount` → `CE-100096-6`).
pub struct FihParams<'a> {
    /// The encrypted outer image's length in bytes (`0x18`).
    pub outer_size: u64,
    /// The outer superblock's block index, whose absolute offset goes to `0x20`.
    pub superblock_block: u64,
    /// `SHA3-256` of the superblock's plaintext block — the image digest.
    pub game_digest: [u8; 32],
    /// Absolute offset of the embedded container inside the finalized image.
    pub cnt_offset: u64,
    pub naps: &'a [u8],
    /// The header's `0xA0`. The two samples disagree about what it holds: PSVIETHOA's Minecraft
    /// carries 1,664,090,112 there against a 1,031,274,496-byte stored image, which is its mount
    /// size (25,392 blocks), while `webbrowser.pkg` carries 327,680, which is its stored size and
    /// not its 74-block mount. When they disagree, `naps_pkg_layout.dat`'s mount size wins.
    pub inner_size: u64,
    /// The inner mount's metadata base, in bytes; the header records it at `0x50` in mount
    /// blocks, which the console multiplies by `0x60` to find the superblock.
    pub meta_base: u64,
    /// The stored inner image's length in blocks (`0x90`). This is the *on-disk* count, which a
    /// compressed metadata region makes shorter than the mount.
    pub inner_blocks: u32,
    /// Directories below uroot plus every file (`0x94`/`0x98`).
    pub content_inodes: u32,
    /// The content version's 2-3-3 BCD word (`0x9C`).
    pub content_version: u32,
    /// App-payload file count (`0xF0`).
    pub app_file_count: u32,
    /// Non-empty flat-path-table count (`0xF8`).
    pub flt_count: u32,
    /// A compressed image's afid counts, which Publishing Tools 2.79's headers carry (see
    /// [`FihAfids`]). `None` keeps the directory-and-file counts.
    pub afids: Option<FihAfids>,
}

/// The afid counts in a Publishing Tools 2.79 header (It Takes Two: `0x94` 5929,
/// `0x98` 5942, `0xF4` 144, `0xFC` 13, against 5927 files and holes, 13 empty files and 144
/// holes in its layout). The writer used to write directories plus files at `0x94`/`0x98` and nothing at
/// `0xF4`/`0xFC`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct FihAfids {
    /// `0x94`: the `fidx` table's afids (files with bytes and holes) plus the two reserved.
    pub listed: u32,
    /// `0x98`: every afid, the empty files' included (the afid table's count).
    pub all: u32,
    /// `0xF4`: the holes ("sparse AFIDs").
    pub sparse: u32,
    /// `0xFC`: the empty files.
    pub empty: u32,
}

pub fn write(p: &FihParams) -> Vec<u8> {
    let mut h = vec![0u8; BLOCK as usize];
    h[0..4].copy_from_slice(&[0x7F, b'F', b'I', b'H']);
    h[4] = 0x01;
    h[5] = 0x00; // debug
    h[6] = 0x03;
    h[0x08..0x0C].copy_from_slice(&1u32.to_le_bytes());
    h[0x10..0x18].copy_from_slice(&BLOCK.to_le_bytes());
    h[0x18..0x20].copy_from_slice(&p.outer_size.to_le_bytes());
    let sb_absolute = BLOCK + p.superblock_block * BLOCK;
    h[0x20..0x28].copy_from_slice(&sb_absolute.to_le_bytes());
    h[0x28..0x30].copy_from_slice(&BLOCK.to_le_bytes());
    let game_digest = p.game_digest;
    for at in [0x30usize, 0x70, 0xD0] {
        h[at..at + 32].copy_from_slice(&game_digest);
    }
    // The loader reads the inner superblock at this value times the header's block size
    // (`0x60`), so it is the metadata base in mount blocks.
    h[0x50..0x54].copy_from_slice(&((p.meta_base / BLOCK) as u32).to_le_bytes());
    h[0x58..0x60].copy_from_slice(&p.cnt_offset.to_le_bytes());
    h[0x60..0x68].copy_from_slice(&BLOCK.to_le_bytes());
    h[0x68..0x70].copy_from_slice(&0x0000_8000_0000_0000u64.to_le_bytes());
    h[0x90..0x94].copy_from_slice(&p.inner_blocks.to_le_bytes());
    h[0x94..0x98].copy_from_slice(&p.content_inodes.to_le_bytes());
    h[0x98..0x9C].copy_from_slice(&p.content_inodes.to_le_bytes());
    h[0x9C..0xA0].copy_from_slice(&p.content_version.to_le_bytes());
    h[0xA0..0xA8].copy_from_slice(&p.inner_size.to_le_bytes());
    h[0xA8..0xB0].copy_from_slice(&(p.naps.len() as u64).to_le_bytes());
    h[0xB0..0xD0].copy_from_slice(&sha3(p.naps));
    h[0xF0..0xF4].copy_from_slice(&p.app_file_count.to_le_bytes());
    h[0xF8..0xFC].copy_from_slice(&p.flt_count.to_le_bytes());
    if let Some(a) = p.afids {
        h[0x94..0x98].copy_from_slice(&a.listed.to_le_bytes());
        h[0x98..0x9C].copy_from_slice(&a.all.to_le_bytes());
        h[0xF4..0xF8].copy_from_slice(&a.sparse.to_le_bytes());
        h[0xFC..0x100].copy_from_slice(&a.empty.to_le_bytes());
    }
    h
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn header_carries_the_template_fields() {
        let naps = vec![7u8; 104];
        let fih = write(&FihParams {
            outer_size: 7 * BLOCK,
            superblock_block: 2,
            game_digest: [1u8; 32],
            cnt_offset: 7 * BLOCK,
            naps: &naps,
            inner_size: 4 * BLOCK,
            meta_base: 0x30000,
            inner_blocks: 4,
            content_inodes: 3,
            content_version: 0x0100_1000,
            app_file_count: 1,
            flt_count: 1,
            afids: None,
        });
        assert_eq!(fih.len(), BLOCK as usize);
        assert_eq!(&fih[0..5], &[0x7F, b'F', b'I', b'H', 0x01]);
        assert_eq!(fih[5], 0x00);
        assert_eq!(fih[6], 0x03);
        assert_eq!(
            u32::from_le_bytes(fih[0x50..0x54].try_into().unwrap()),
            0x30000u32 / BLOCK as u32
        );
        assert_eq!(&fih[0x58..0x60], &(7 * BLOCK).to_le_bytes());
        assert_eq!(&fih[0x30..0x50], &[1u8; 32]);
        assert_eq!(&fih[0xB0..0xD0], &sha3(&naps));
        assert_eq!(&fih[0x20..0x28], &(3 * BLOCK).to_le_bytes());
    }

    /// A compressed image's header carries its afid counts as Publishing Tools 2.79's does.
    #[test]
    fn afid_counts_take_the_sdk_fields() {
        let naps = vec![7u8; 104];
        let fih = write(&FihParams {
            outer_size: 7 * BLOCK,
            superblock_block: 2,
            game_digest: [1u8; 32],
            cnt_offset: 7 * BLOCK,
            naps: &naps,
            inner_size: 4 * BLOCK,
            meta_base: 0x30000,
            inner_blocks: 4,
            content_inodes: 3,
            content_version: 0x0100_1000,
            app_file_count: 1,
            flt_count: 2,
            afids: Some(FihAfids {
                listed: 5929,
                all: 5942,
                sparse: 144,
                empty: 13,
            }),
        });
        let at = |o: usize| u32::from_le_bytes(fih[o..o + 4].try_into().unwrap());
        assert_eq!((at(0x94), at(0x98)), (5929, 5942));
        assert_eq!((at(0xF0), at(0xF4), at(0xF8), at(0xFC)), (1, 144, 2, 13));
    }
}
