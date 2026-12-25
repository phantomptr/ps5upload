//! Data that is damaged between this computer and the console (AVA1 1.0.28), and files that are
//! written to while they are sent (1.0.27), through the engine's upload to the C receiver. A 198 GB
//! upload used to start over at 100 % for one damaged block, without a word (2026-12-24).
#![cfg(unix)]
mod common;

use std::io::{Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::{Duration, Instant};

use ava1::keys::Identity;
use ava1::peers::PeerStore;
use common::{dir, SECRET};
use ps5upload_ava1::upload::{upload_dir_in, upload_zip_in, UploadFailure};
use ps5upload_ava1::Pool;
use ps5upload_core::transfer::{LiveNotes, TransferConfig, TransferResult};
use ps5upload_ctest::CServer;

const MIB: usize = 1 << 20;

/// The fault is the process's: one test at a time.
static SERIAL: Mutex<()> = Mutex::new(());

struct Rig {
    _serial: MutexGuard<'static, ()>,
    t: ps5upload_ctest::TempDir,
    pool: Pool,
    _srv: CServer,
}

impl Rig {
    fn new(tag: &str) -> Rig {
        let serial = SERIAL.lock().unwrap_or_else(|e| e.into_inner());
        let t = dir(tag);
        let ava = t.join("ava");
        std::fs::create_dir_all(&ava).unwrap();
        let me = Identity::load_or_create(&ava.join("identity")).unwrap();
        PeerStore::load(&t.join("srv-peers"))
            .unwrap()
            .add(me.public(), "engine")
            .unwrap();
        PeerStore::load(&ava.join("peers"))
            .unwrap()
            .add(Identity::from_secret(SECRET).public(), "C receiver")
            .unwrap();
        let (peers, jobs) = (t.join("srv-peers"), t.join("jobs"));
        let srv = CServer::start_data(SECRET, &peers, &jobs, 200, 5000, 5000, 0);
        let pool = Pool::new(ava).with_addr(srv.addr());
        Rig {
            _serial: serial,
            t,
            pool,
            _srv: srv,
        }
    }

    fn big(&self, size: usize) -> PathBuf {
        let src = self.t.join("src");
        std::fs::create_dir_all(&src).unwrap();
        let b: Vec<u8> = (0..size)
            .map(|i| (i as u8).wrapping_mul(7) ^ (i >> 16) as u8)
            .collect();
        std::fs::write(src.join("big.bin"), b).unwrap();
        src
    }

    fn upload(&self, src: &Path, c: &TransferConfig, job: u8) -> anyhow::Result<TransferResult> {
        let dest = self.t.join("dest");
        upload_dir_in(&self.pool, c, [job; 16], dest.to_str().unwrap(), src)
    }
}

impl Drop for Rig {
    fn drop(&mut self) {
        ava1::damage::test::set(None);
    }
}

/// Changes a byte of block `block` on its way, `times` times; the answer counts how often.
fn damage(block: usize, times: u64) -> Arc<AtomicU64> {
    let (at, done) = (block * MIB + 3, Arc::new(AtomicU64::new(0)));
    let count = done.clone();
    ava1::damage::test::set(Some(Box::new(move |_, off, data: &mut [u8]| {
        let hit = (off as usize..off as usize + data.len()).contains(&at);
        if hit && count.load(Ordering::SeqCst) < times {
            count.fetch_add(1, Ordering::SeqCst);
            data[at - off as usize] ^= 0x10;
        }
    })));
    done
}

#[test]
fn one_damaged_block_costs_one_block_and_the_job_says_so() {
    let rig = Rig::new("dmg-one");
    let src = rig.big(24 * MIB + 5);
    let live = Arc::new(LiveNotes::default());
    let mut c = TransferConfig::new("127.0.0.1:9120");
    c.progress_live = Some(live.clone());
    let done = damage(7, 1);
    let r = rig.upload(&src, &c, 0x91).expect("the upload ends OK");
    assert_eq!(done.load(Ordering::SeqCst), 1, "a block was damaged");
    let (a, b) = (src.join("big.bin"), rig.t.join("dest/big.bin"));
    assert!(std::fs::read(a).unwrap() == std::fs::read(b).unwrap());
    let ack: serde_json::Value = serde_json::from_str(&r.commit_ack_body).unwrap();
    assert_eq!(
        (&ack["damaged_blocks"], &ack["files_restarted"]),
        (&1.into(), &0.into())
    );
    assert_eq!(ack["rechecked_bytes"], 0, "not blamed on the drive: {ack}");
    assert_eq!(
        ack["resent"], MIB,
        "one block went again, not the file: {ack}"
    );
    assert!(ack.get("changed_count").is_none(), "{ack}");
    assert_eq!(live.damaged_blocks.load(Ordering::Relaxed), 1);
}

/// Six damaged blocks in one compressed entry of a zip: each is unpacked and sent again. The
/// reader used to refuse the fourth step back, which ended the whole upload.
#[test]
fn damaged_blocks_of_a_compressed_zip_entry_are_sent_again() {
    let rig = Rig::new("dmg-zip");
    let src = rig.big(40 * MIB + 5);
    let want = std::fs::read(src.join("big.bin")).unwrap();
    for (method, job) in [
        (zip::CompressionMethod::Deflated, 0x94),
        (zip::CompressionMethod::Stored, 0x95),
    ] {
        let path = rig.t.join(format!("{job}.zip"));
        let mut z = zip::ZipWriter::new(std::fs::File::create(&path).unwrap());
        let o = zip::write::SimpleFileOptions::default().compression_method(method);
        z.start_file("big.bin", o).unwrap();
        z.write_all(&want).unwrap();
        z.finish().unwrap();
        let hit = Arc::new(Mutex::new(std::collections::BTreeSet::new()));
        let seen = hit.clone();
        ava1::damage::test::set(Some(Box::new(move |_, off, data: &mut [u8]| {
            for block in [0usize, 7, 12, 17, 22, 40] {
                let at = block * MIB + 3;
                let here = (off as usize..off as usize + data.len()).contains(&at);
                if here && seen.lock().unwrap().insert(block) {
                    data[at - off as usize] ^= 0x10;
                }
            }
        })));
        let c = TransferConfig::new("127.0.0.1:9120");
        let dest = rig.t.join(format!("dest-{job}"));
        let r = upload_zip_in(&rig.pool, &c, [job; 16], dest.to_str().unwrap(), &path)
            .unwrap_or_else(|e| panic!("{method:?}: {e:#}"));
        ava1::damage::test::set(None);
        assert!(
            std::fs::read(dest.join("big.bin")).unwrap() == want,
            "{method:?}"
        );
        let ack: serde_json::Value = serde_json::from_str(&r.commit_ack_body).unwrap();
        let damaged = hit.lock().unwrap().len();
        assert!(damaged >= 5, "{damaged} blocks were damaged");
        assert_eq!(
            (&ack["damaged_blocks"], &ack["files_restarted"]),
            (&damaged.into(), &0.into()),
            "{method:?}: {ack}"
        );
    }
}

#[test]
fn a_block_that_is_damaged_every_time_ends_the_upload_with_its_own_reason() {
    let rig = Rig::new("dmg-always");
    let src = rig.big(6 * MIB);
    damage(2, u64::MAX);
    let c = TransferConfig::new("127.0.0.1:9120");
    let e = rig.upload(&src, &c, 0x92).expect_err("the job fails");
    let f = e
        .downcast_ref::<UploadFailure>()
        .unwrap_or_else(|| panic!("a typed failure: {e:#}"));
    assert_eq!(f.reason, "ava1_damaged", "{}", f.detail);
    assert!(!rig.t.join("dest/big.bin").exists());
    // Once the fault is gone the same job goes through.
    ava1::damage::test::set(None);
    rig.upload(&src, &c, 0x92).expect("the next try ends OK");
}

/// The end of the file is written to while its beginning is on its way: the upload is done, and
/// says which file may be a mix. (Bigger than the 96 MiB the sender reads ahead.) The sender is held
/// at the file's first bytes until the write is done, so a slow disk can't let it finish first.
#[test]
fn a_file_written_to_while_it_is_sent_is_named() {
    let rig = Rig::new("dmg-changed");
    let src = rig.big(160 * MIB);
    let c = TransferConfig::new("127.0.0.1:9120");
    let file = src.join("big.bin");
    let writes = Arc::new(AtomicU64::new(0));
    let done = writes.clone();
    ava1::damage::test::set(Some(Box::new(move |_, off, _: &mut [u8]| {
        if off != 0 || done.load(Ordering::SeqCst) != 0 {
            return;
        }
        let modified = || std::fs::metadata(&file).unwrap().modified().unwrap();
        let before = modified();
        let t = Instant::now();
        // Again until the file's time moves on: some disks count it in steps.
        while modified() == before {
            assert!(
                t.elapsed() < Duration::from_secs(30),
                "the time stands still"
            );
            let mut f = std::fs::OpenOptions::new().write(true).open(&file).unwrap();
            f.seek(SeekFrom::End(-4096)).unwrap();
            f.write_all(&[9u8; 4096]).unwrap();
            f.sync_all().unwrap();
        }
        done.fetch_add(1, Ordering::SeqCst);
    })));
    let r = rig.upload(&src, &c, 0x93).expect("the upload ends OK");
    assert_eq!(
        writes.load(Ordering::SeqCst),
        1,
        "written to on the way, once"
    );
    let ack: serde_json::Value = serde_json::from_str(&r.commit_ack_body).unwrap();
    assert_eq!(ack["changed_count"], 1, "{ack}");
    assert_eq!(ack["changed_files"], serde_json::json!(["big.bin"]));
}
