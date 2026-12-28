//! A server that needs longer for the first piece of a file than the console waits for data
//! (SPEC.md §12.8, 36 s there): while its bytes come in here the console is told, and a read
//! that brings nothing is still ended. The console's limits are the process's: one test.
#![cfg(unix)]
mod common;

use std::io::{Cursor, Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use std::time::Duration;

use ava1::keys::Identity;
use ava1::peers::PeerStore;
use common::{dir, SECRET};
use ps5upload_ava1::upload::{upload_dir_skip_existing_in, SkipMode, UploadFailure};
use ps5upload_ava1::Pool;
use ps5upload_core::source_fs::{ReadSeek, SourceFs, SourceMeta};
use ps5upload_core::transfer::TransferConfig;
use ps5upload_ctest::CServer;

const FILE: &str = "/share/big.bin";
const SIZE: usize = 200_000;

/// The first read takes `ticks` times 100 ms, with `per_tick` bytes coming in each time.
#[derive(Debug)]
struct Slow {
    ticks: u32,
    per_tick: u64,
    arrived: Arc<AtomicU64>,
}

struct SlowFile {
    body: Cursor<Vec<u8>>,
    wait: Option<(u32, u64, Arc<AtomicU64>)>,
}

impl Read for SlowFile {
    fn read(&mut self, out: &mut [u8]) -> std::io::Result<usize> {
        if let Some((ticks, per_tick, arrived)) = self.wait.take() {
            for _ in 0..ticks {
                std::thread::sleep(Duration::from_millis(100));
                arrived.fetch_add(per_tick, Ordering::Relaxed);
            }
        }
        self.body.read(out)
    }
}

impl Seek for SlowFile {
    fn seek(&mut self, to: SeekFrom) -> std::io::Result<u64> {
        self.body.seek(to)
    }
}

impl SourceFs for Slow {
    fn open(&self, _p: &Path) -> std::io::Result<Box<dyn ReadSeek>> {
        Ok(Box::new(SlowFile {
            body: Cursor::new(vec![7; SIZE]),
            wait: Some((self.ticks, self.per_tick, self.arrived.clone())),
        }))
    }
    fn metadata(&self, p: &Path) -> std::io::Result<SourceMeta> {
        let is_file = p == Path::new(FILE);
        Ok(SourceMeta {
            len: if is_file { SIZE as u64 } else { 0 },
            is_dir: !is_file,
            is_file,
        })
    }
    fn read_dir(&self, _p: &Path) -> std::io::Result<Vec<(PathBuf, bool)>> {
        Ok(vec![(PathBuf::from(FILE), false)])
    }
    fn mtime(&self, _p: &Path) -> Option<u64> {
        Some(1_650_000_000)
    }
    fn arrived(&self) -> Option<Arc<AtomicU64>> {
        Some(self.arrived.clone())
    }
}

#[test]
fn a_server_that_sends_slowly_is_waited_for_and_one_that_hangs_is_not() {
    let t = dir("slow-source");
    let ava = t.join("ava");
    std::fs::create_dir_all(&ava).unwrap();
    let srv_peers = t.join("srv-peers");
    let me = Identity::load_or_create(&ava.join("identity")).unwrap();
    PeerStore::load(&srv_peers)
        .unwrap()
        .add(me.public(), "engine")
        .unwrap();
    PeerStore::load(&ava.join("peers"))
        .unwrap()
        .add(Identity::from_secret(SECRET).public(), "C receiver")
        .unwrap();
    let srv = CServer::start_data(SECRET, &srv_peers, &t.join("jobs"), 200, 2000, 2000, 0);
    let pool = Pool::new(ava).with_addr(srv.addr());
    srv.knob("progress_ms", 2000);
    ps5upload_ava1::upload::set_source_alive_for_tests(Duration::from_millis(200));

    let send = |id: u8, per_tick: u64| {
        let mut cfg = TransferConfig::new("127.0.0.1:9120");
        cfg.source_fs = Some(Arc::new(Slow {
            ticks: 80,
            per_tick,
            arrived: Arc::default(),
        }));
        let dest = t.join(format!("dest-{id}"));
        let r = upload_dir_skip_existing_in(
            &pool,
            &cfg,
            [id; 16],
            dest.to_str().unwrap(),
            Path::new("/share"),
            SkipMode::Fast,
        );
        (r, dest)
    };
    let (r, dest) = send(1, 5_000);
    r.unwrap_or_else(|e| panic!("the data was coming in: {e:#}"));
    assert_eq!(std::fs::read(dest.join("big.bin")).unwrap(), vec![7; SIZE]);

    let (r, _) = send(2, 0);
    let e = r.expect_err("a read that brings nothing");
    let f = e.downcast_ref::<UploadFailure>().expect("a typed failure");
    assert_eq!(f.reason, "ava1_stalled", "{e:#}");
    drop(srv);
}
