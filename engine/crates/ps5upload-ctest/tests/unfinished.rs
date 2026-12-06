//! Unfinished uploads (#1120), the engine's side against the C receiver: a stopped folder upload is
//! listed for this computer, taken up again from a copy in another folder (only what matches is
//! kept, a changed file is sent again), refused from a folder with other files, and discarded.
#![cfg(unix)]
mod common;

use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Arc;
use std::time::Duration;

use ava1::keys::Identity;
use ava1::peers::PeerStore;
use ava1_chaos::{ChaosConfig, ChaosProxy};
use common::{dir, SECRET};
use ps5upload_ava1::unfinished;
use ps5upload_ava1::upload::{upload_dir_in, upload_dir_recover_in, UploadFailure};
use ps5upload_ava1::Pool;
use ps5upload_core::transfer::TransferConfig;
use ps5upload_ctest::CServer;

const MIB: usize = 1 << 20;

fn cfg() -> TransferConfig {
    let mut c = TransferConfig::new("127.0.0.1:9120");
    c.progress_bytes = Some(Arc::new(AtomicU64::new(0)));
    c.progress_files = Some(Arc::new(AtomicU64::new(0)));
    c.progress_files_finalized = Some(Arc::new(AtomicU64::new(0)));
    c.progress_bytes_finalized = Some(Arc::new(AtomicU64::new(0)));
    c.progress_bytes_resumed = Some(Arc::new(AtomicU64::new(0)));
    c.progress_verify = Some(Arc::new(AtomicU64::new(0)));
    c.cancel = Some(Arc::new(AtomicBool::new(false)));
    c
}

fn bytes(n: usize, seed: u8) -> Vec<u8> {
    (0..n)
        .map(|j| (j as u8).wrapping_mul(13) ^ (j >> 9) as u8 ^ seed)
        .collect()
}

fn source(at: &Path) -> PathBuf {
    std::fs::create_dir_all(at.join("sce_sys")).unwrap();
    for i in 0..6u8 {
        std::fs::write(
            at.join(format!("sce_sys/s{i}.bin")),
            bytes(4000 + i as usize, i),
        )
        .unwrap();
    }
    for i in 0..3u8 {
        std::fs::write(
            at.join(format!("m{i}.bin")),
            bytes(MIB + i as usize, 0x20 + i),
        )
        .unwrap();
    }
    // Big enough that a stop requested at 4-6 MiB always lands before the end, also on a slow
    // runner (with 12 MiB the upload sometimes finished first under the stress gate's slow mode).
    std::fs::write(at.join("z.bin"), bytes(64 * MIB, 0x7a)).unwrap();
    at.to_path_buf()
}

fn copy_dir(src: &Path, dst: &Path) {
    std::fs::create_dir_all(dst).unwrap();
    for e in std::fs::read_dir(src).unwrap() {
        let e = e.unwrap();
        let to = dst.join(e.file_name());
        if e.file_type().unwrap().is_dir() {
            copy_dir(&e.path(), &to);
        } else {
            std::fs::write(&to, std::fs::read(e.path()).unwrap()).unwrap();
        }
    }
}

fn same(a: &Path, b: &Path) {
    for e in std::fs::read_dir(a).unwrap() {
        let e = e.unwrap();
        let other = b.join(e.file_name());
        if e.file_type().unwrap().is_dir() {
            same(&e.path(), &other);
        } else {
            assert!(
                std::fs::read(e.path()).unwrap() == std::fs::read(&other).unwrap(),
                "{} differs",
                other.display()
            );
        }
    }
}

struct Bench {
    _srv: CServer,
    _proxy: ChaosProxy,
    pool: Arc<Pool>,
    t: ps5upload_ctest::TempDir,
}

async fn bench(tag: &str) -> Bench {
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
    let srv = CServer::start_data(
        SECRET,
        &t.join("srv-peers"),
        &t.join("jobs"),
        200,
        2000,
        2000,
        0,
    );
    // A slow link, so a stop lands part-way.
    let proxy = ChaosProxy::start(
        srv.addr().parse().unwrap(),
        ChaosConfig {
            bytes_per_sec: Some(3 << 20),
            ..Default::default()
        },
    )
    .await
    .unwrap();
    let pool = Arc::new(Pool::new(ava).with_addr(proxy.addr.to_string()));
    Bench {
        _srv: srv,
        _proxy: proxy,
        pool,
        t,
    }
}

/// Starts an upload of `src` to `dest` under `id` and stops it once `at` bytes are on the wire.
async fn stopped_upload(pool: &Arc<Pool>, id: [u8; 16], src: &Path, dest: &str, at: u64) {
    let c = cfg();
    let (flag, sent) = (c.cancel.clone().unwrap(), c.progress_bytes.clone().unwrap());
    let (p, s, d) = (pool.clone(), src.to_path_buf(), dest.to_string());
    let run = tokio::task::spawn_blocking(move || upload_dir_in(&p, &c, id, &d, &s));
    let start = std::time::Instant::now();
    while sent.load(Ordering::Relaxed) < at {
        assert!(start.elapsed() < Duration::from_secs(60), "no progress");
        tokio::time::sleep(Duration::from_millis(5)).await;
    }
    flag.store(true, Ordering::Relaxed);
    let e = tokio::time::timeout(Duration::from_secs(60), run)
        .await
        .expect("the stopped upload never returned")
        .unwrap()
        .expect_err("stopped");
    assert!(e.to_string().contains("cancel"), "{e:#}");
}

async fn list(pool: &Arc<Pool>) -> Vec<unfinished::Unfinished> {
    let p = pool.clone();
    tokio::task::spawn_blocking(move || unfinished::list_in(&p, "127.0.0.1:9120"))
        .await
        .unwrap()
        .unwrap()
        .expect("the receiver lists unfinished uploads")
}

#[tokio::test(flavor = "multi_thread")]
async fn a_stopped_upload_is_taken_up_from_another_folder_and_only_what_matches_is_kept() {
    let b = bench("unfinished-recover").await;
    let src = source(&b.t.join("src"));
    let dest = b.t.join("dest").to_str().unwrap().to_string();
    let id = [0x4b; 16];
    assert!(list(&b.pool).await.is_empty());
    stopped_upload(&b.pool, id, &src, &dest, 6 * MIB as u64).await;

    let found = list(&b.pool).await;
    assert_eq!(found.len(), 1);
    let u = &found[0];
    assert_eq!(u.tx_id, ava1::hex::encode(&id));
    assert_eq!(u.dest, dest);
    assert!(!u.running && !u.single_file && u.staged);
    assert!(u.bytes_done > 0 && u.bytes_done < u.bytes_total, "{u:?}");

    // The same files somewhere else, one changed in place (same size).
    let src2 = b.t.join("other-drive/src");
    copy_dir(&src, &src2);
    std::fs::write(src2.join("m1.bin"), bytes(MIB + 1, 0xEE)).unwrap();

    let c = cfg();
    let hashed = c.progress_verify.clone().unwrap();
    let (p, s) = (b.pool.clone(), src2.clone());
    let r = tokio::task::spawn_blocking(move || upload_dir_recover_in(&p, &c, id, &s))
        .await
        .unwrap()
        .unwrap_or_else(|e| panic!("resume from another folder: {e:#}"));
    same(&src2, Path::new(&dest));
    let total = u.bytes_total;
    assert!(
        r.bytes_sent < total,
        "kept nothing: sent {} of {total} (done before {})",
        r.bytes_sent,
        u.bytes_done
    );
    assert_eq!(
        hashed.load(Ordering::Relaxed),
        total,
        "every file was hashed here first"
    );
    assert!(
        list(&b.pool).await.is_empty(),
        "a finished upload is not listed"
    );
}

#[tokio::test(flavor = "multi_thread")]
async fn a_folder_with_other_files_is_refused_and_discard_removes_the_upload() {
    let b = bench("unfinished-refuse").await;
    let src = source(&b.t.join("src"));
    let dest = b.t.join("dest").to_str().unwrap().to_string();
    let id = [0x4c; 16];
    stopped_upload(&b.pool, id, &src, &dest, 4 * MIB as u64).await;

    let src2 = b.t.join("not-the-same");
    copy_dir(&src, &src2);
    std::fs::write(src2.join("extra.txt"), b"one more").unwrap();
    let c = cfg();
    let sent = c.progress_bytes.clone().unwrap();
    let (p, s) = (b.pool.clone(), src2.clone());
    let e = tokio::task::spawn_blocking(move || upload_dir_recover_in(&p, &c, id, &s))
        .await
        .unwrap()
        .expect_err("another set of files");
    let f = e.downcast_ref::<UploadFailure>().expect("an UploadFailure");
    assert_eq!(f.reason, "unfinished_mismatch", "{}", f.detail);
    assert_eq!(sent.load(Ordering::Relaxed), 0, "nothing was sent");
    assert_eq!(list(&b.pool).await.len(), 1, "the upload is still there");

    // An id the console does not have for this computer.
    let c = cfg();
    let (p, s) = (b.pool.clone(), src.clone());
    let e = tokio::task::spawn_blocking(move || upload_dir_recover_in(&p, &c, [0x99; 16], &s))
        .await
        .unwrap()
        .expect_err("unknown id");
    assert_eq!(
        e.downcast_ref::<UploadFailure>().unwrap().reason,
        "unfinished_not_found"
    );

    let p = b.pool.clone();
    let mut gone = false;
    for _ in 0..100 {
        let p = p.clone();
        match tokio::task::spawn_blocking(move || unfinished::discard_in(&p, "127.0.0.1:9120", id))
            .await
            .unwrap()
        {
            Ok(()) => {
                gone = true;
                break;
            }
            Err(e) if e.downcast_ref() == Some(&unfinished::DiscardError::Running) => {
                tokio::time::sleep(Duration::from_millis(50)).await
            }
            Err(e) => panic!("discard: {e:#}"),
        }
    }
    assert!(gone, "the discard was refused as running for 5 s");
    assert!(list(&b.pool).await.is_empty());
    assert!(
        !b.t.join("dest.ava-part").exists(),
        "the part-written copy is gone"
    );
    let p = b.pool.clone();
    let again =
        tokio::task::spawn_blocking(move || unfinished::discard_in(&p, "127.0.0.1:9120", id))
            .await
            .unwrap()
            .expect_err("already gone");
    assert_eq!(
        again.downcast_ref(),
        Some(&unfinished::DiscardError::NotFound)
    );
}
