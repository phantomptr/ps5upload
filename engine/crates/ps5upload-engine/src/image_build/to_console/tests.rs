//! Convert to the console against AVA1's loopback receiver (a folder host on 127.0.0.1): every
//! format arrives byte for byte as a local build of the same game, a cancel commits nothing, a
//! dropped connection and a second try both go on and give the same bytes.

use super::*;
use crate::image_build::DEFAULT_VERIFY_CHUNK;
use ava1::host::FolderHost;
use ava1::keys::Identity;
use ava1::peers::PeerStore;
use ava1::server::{self, ServerCtx};
use ps5upload_ava1::Pool;
use ps5upload_core::transfer::TransferConfig;
use ps5upload_fpkg::source::FolderSource;
use ps5upload_fpkg::ReadSeek;
use std::path::{Path, PathBuf};
use std::sync::atomic::AtomicU64;

/// The console's files as the loopback receiver holds them.
pub(crate) struct ShareFiles(pub PathBuf);

impl RemoteFiles for ShareFiles {
    fn open(&self, path: &str) -> io::Result<Box<dyn ReadSeek>> {
        Ok(Box::new(std::fs::File::open(self.0.join(path))?))
    }
    fn stat(&self, path: &str) -> io::Result<(u64, bool)> {
        let m = std::fs::metadata(self.0.join(path))?;
        Ok((m.len(), m.is_dir()))
    }
    fn list(&self, _dir: &str) -> io::Result<Vec<(String, bool, u64)>> {
        Ok(Vec::new())
    }
    fn label(&self) -> String {
        "the test receiver".into()
    }
}

/// A folder host on 127.0.0.1 that trusts this engine's key, optionally behind a chaos proxy.
pub(crate) struct Loopback {
    pub dir: PathBuf,
    pub pool: Pool,
    pub proxy: Option<Arc<ava1_chaos::ChaosProxy>>,
}

impl Loopback {
    pub(crate) async fn start(tag: &str, chaos: Option<ava1_chaos::ChaosConfig>) -> Self {
        let dir =
            crate::test_tmp::temp_path(format!("ps5upload-tocon-{tag}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let ava = dir.join("engine");
        let key = Identity::load_or_create(&ava.join("identity"))
            .unwrap()
            .public();
        std::fs::create_dir_all(dir.join("host/share")).unwrap();
        let mut peers = PeerStore::in_memory();
        peers.add(key, "engine").unwrap();
        let rpc: ava1::server::RpcHandler = Box::new(|_, _| ava1::session::RpcReply {
            status: ps5upload_ava1::gen::ERR_UNKNOWN_METHOD,
            body: Vec::new(),
        });
        let ctx = ServerCtx::new(
            Identity::load_or_create(&dir.join("host-id")).unwrap(),
            "host",
            peers,
            rpc,
        )
        .with_jobs(Arc::new(FolderHost {
            root: dir.join("host/share"),
            jobs_dir: dir.join("host/jobs"),
        }));
        let l = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = l.local_addr().unwrap();
        tokio::spawn(server::serve(l, Arc::new(ctx)));
        let proxy = match chaos {
            Some(c) => Some(Arc::new(
                ava1_chaos::ChaosProxy::start(addr, c).await.unwrap(),
            )),
            None => None,
        };
        let via = proxy
            .as_ref()
            .map_or(addr.to_string(), |p| p.addr.to_string());
        let pool = Pool::new(ava)
            .with_addr(via)
            .with_room_probe(Arc::new(|_, _| None));
        Self { dir, pool, proxy }
    }

    pub(crate) fn share(&self) -> PathBuf {
        self.dir.join("host/share")
    }

    /// Runs `f` with a target for `path` on the receiver.
    pub(crate) fn with_target<R>(
        &self,
        cfg: &TransferConfig,
        path: &str,
        f: impl FnOnce(&ConsoleTarget) -> R,
    ) -> R {
        let send = |m: Manifest, src: Arc<dyn Source>, seq: Arc<dyn SeqSource>, job: [u8; 16]| {
            let mut opts = ava1::send::SendOptions::upload(path);
            opts.flags = ps5upload_ava1::gen::JF_SINGLE_FILE;
            ps5upload_ava1::upload::upload_with_seq_in(
                &self.pool,
                "127.0.0.1",
                job,
                m,
                src,
                Some(seq),
                opts,
                cfg,
            )
        };
        let share = self.share();
        let remove = move |p: &str| -> anyhow::Result<()> {
            std::fs::remove_file(share.join(p))?;
            Ok(())
        };
        let target = ConsoleTarget {
            console: "127.0.0.1".into(),
            path: path.into(),
            send: &send,
            files: Arc::new(ShareFiles(self.share())),
            remove: &remove,
            room: None,
            data: Some(self.dir.join("data")),
        };
        f(&target)
    }
}

impl Drop for Loopback {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.dir);
    }
}

pub(crate) fn cfg() -> TransferConfig {
    let mut c = TransferConfig::new("127.0.0.1");
    c.progress_bytes = Some(Arc::new(AtomicU64::new(0)));
    c.progress_files = Some(Arc::new(AtomicU64::new(0)));
    c.progress_files_finalized = Some(Arc::new(AtomicU64::new(0)));
    c.progress_bytes_finalized = Some(Arc::new(AtomicU64::new(0)));
    c.cancel = Some(Arc::new(AtomicBool::new(false)));
    c
}

/// A small game with `big` bytes of data that do not repeat, a zero-filled file, an empty file
/// and an empty folder.
fn game(root: &Path, big: usize) -> PathBuf {
    let game = root.join("PPSA99999-app");
    let _ = std::fs::remove_dir_all(&game);
    std::fs::create_dir_all(game.join("sce_sys")).unwrap();
    std::fs::create_dir_all(game.join("data/sub")).unwrap();
    std::fs::create_dir_all(game.join("empty")).unwrap();
    let mut x = 0x9E37_79B9_7F4A_7C15u64;
    let data: Vec<u8> = (0..big)
        .map(|_| {
            x ^= x << 13;
            x ^= x >> 7;
            x ^= x << 17;
            x as u8
        })
        .collect();
    std::fs::write(game.join("eboot.bin"), &data[..data.len().min(300_000)]).unwrap();
    std::fs::write(game.join("data/sub/big.bin"), &data).unwrap();
    std::fs::write(
        game.join("sce_sys/param.json"),
        b"{\"titleId\":\"PPSA99999\"}",
    )
    .unwrap();
    std::fs::write(game.join("data/sub/a.bin"), b"").unwrap();
    std::fs::write(game.join("data/zeros.bin"), vec![0u8; 200_000]).unwrap();
    game
}

const TIME: i64 = 1_700_000_000;

/// The same game built on this computer, as Convert writes it today.
fn local_build(src: &Path, format: ImageFormat, out: &Path) -> Vec<u8> {
    local_build_as(src, format, None, out)
}

/// [`local_build`], in a `.ffpfsc` holding `inner` when given.
fn local_build_as(src: &Path, format: ImageFormat, inner: Option<&str>, out: &Path) -> Vec<u8> {
    let _ = std::fs::remove_file(out);
    let mut tree = FolderSource::open(src).unwrap();
    super::super::build_any(
        format,
        inner,
        Level::default(),
        Some(TIME),
        &mut tree,
        out,
        VerifyMode::Full,
        DEFAULT_VERIFY_CHUNK,
        &AtomicBool::new(false),
        &mut |_, _, _| {},
        None,
    )
    .unwrap_or_else(|e| panic!("local {format:?}: {e}"));
    std::fs::read(out).unwrap()
}

fn stream(
    lb: &Loopback,
    cfg: &TransferConfig,
    src: &Path,
    format: ImageFormat,
    path: &str,
    stage: &mut dyn FnMut(&str, u64, u64),
) -> anyhow::Result<Streamed> {
    stream_as(lb, cfg, src, format, None, path, stage)
}

/// [`stream`], in a `.ffpfsc` when `ffpfsc` says so.
fn stream_as(
    lb: &Loopback,
    cfg: &TransferConfig,
    src: &Path,
    format: ImageFormat,
    ffpfsc: Option<FfpfscOut>,
    path: &str,
    stage: &mut dyn FnMut(&str, u64, u64),
) -> anyhow::Result<Streamed> {
    let cancel = cfg.cancel.clone().unwrap();
    let mut tree = FolderSource::open(src).unwrap();
    lb.with_target(cfg, path, |t| {
        stream_to_console(
            format,
            ffpfsc,
            Some(TIME),
            "",
            &mut tree,
            t,
            VerifyMode::Full,
            DEFAULT_VERIFY_CHUNK,
            &cancel,
            stage,
        )
    })
}

#[tokio::test(flavor = "multi_thread")]
async fn every_format_arrives_as_the_local_build_would_write_it() {
    let lb = Loopback::start("formats", None).await;
    let src = game(&lb.dir, 3 << 20);
    for format in [ImageFormat::Exfat, ImageFormat::Ffpkg, ImageFormat::Ffpfs] {
        let want = local_build(
            &src,
            format,
            &lb.dir.join(format!("local.{}", format.extension())),
        );
        let path = format!("dst/G.{}", format.extension());
        let mut stages: Vec<String> = Vec::new();
        let (lb2, src2) = (&lb, src.clone());
        let r = tokio::task::block_in_place(|| {
            stream(lb2, &cfg(), &src2, format, &path, &mut |s, _, _| {
                if stages.last().map(String::as_str) != Some(s) {
                    stages.push(s.to_string());
                }
            })
        })
        .unwrap_or_else(|e| panic!("{format:?}: {e:#}"));
        assert_eq!(stages, ["plan", "write", "verify"], "{format:?}");
        assert_eq!(r.passes, 1, "{format:?}");
        assert_eq!(r.built.image_bytes, want.len() as u64, "{format:?}");
        let got = std::fs::read(lb.share().join(&path)).unwrap();
        assert!(
            got == want,
            "{format:?}: the console's image differs from the local build"
        );
        assert!(!lb.share().join(format!("{path}.ava-part")).exists());
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn a_cancel_midway_commits_nothing() {
    let lb = Loopback::start("cancel", None).await;
    let src = game(&lb.dir, 8 << 20);
    let c = cfg();
    let cancel = c.cancel.clone().unwrap();
    let path = "dst/G.exfat";
    let e = tokio::task::block_in_place(|| {
        stream(&lb, &c, &src, ImageFormat::Exfat, path, &mut |s, d, t| {
            if s == "write" && t > 0 && d > t / 2 {
                cancel.store(true, Ordering::Relaxed);
            }
        })
    })
    .err()
    .expect("a cancelled stream fails");
    assert!(format!("{e:#}").contains("cancel"), "{e:#}");
    assert!(
        !lb.share().join(path).exists(),
        "a cancelled image was committed"
    );
}

/// The connection drops while the image streams: the job reconnects, the writer runs again from
/// the start and the console ends up with the very bytes a local build writes.
#[tokio::test(flavor = "multi_thread")]
async fn a_dropped_connection_goes_on_and_gives_the_same_bytes() {
    let lb = Loopback::start(
        "drop",
        Some(ava1_chaos::ChaosConfig {
            bytes_per_sec: Some(3 << 20),
            ..Default::default()
        }),
    )
    .await;
    let src = game(&lb.dir, 14 << 20);
    let want = local_build(&src, ImageFormat::Ffpkg, &lb.dir.join("local.ffpkg"));
    let c = cfg();
    let durable = c.progress_bytes_finalized.clone().unwrap();
    let proxy = lb.proxy.clone().unwrap();
    let killer = std::thread::spawn(move || {
        let deadline = std::time::Instant::now() + Duration::from_secs(60);
        while durable.load(Ordering::Relaxed) == 0 {
            assert!(
                std::time::Instant::now() < deadline,
                "nothing became durable"
            );
            std::thread::sleep(Duration::from_millis(2));
        }
        proxy.kill_all();
        // The drop landed mid-stream, which is all the cap was for: the pass after the
        // reconnect goes at full speed.
        proxy.set_bytes_per_sec(None);
    });
    let path = "dst/G.ffpkg";
    let r = tokio::task::block_in_place(|| {
        stream(&lb, &c, &src, ImageFormat::Ffpkg, path, &mut |_, _, _| {})
    })
    .unwrap_or_else(|e| panic!("{e:#}"));
    killer.join().unwrap();
    assert!(r.passes >= 2, "the writer ran {} time(s)", r.passes);
    assert!(lb.pool.attempts() >= 2, "the pool never reconnected");
    let got = std::fs::read(lb.share().join(path)).unwrap();
    assert!(
        got == want,
        "the resumed image differs from the local build"
    );
}

/// A first try that stops partway (an engine closed, a cable pulled for good) and the same
/// conversion started again: the same job id finds what the console holds, and the image is
/// whole and right.
#[tokio::test(flavor = "multi_thread")]
async fn starting_again_goes_on_from_what_the_console_holds() {
    let lb = Loopback::start(
        "again",
        Some(ava1_chaos::ChaosConfig {
            bytes_per_sec: Some(3 << 20),
            ..Default::default()
        }),
    )
    .await;
    let src = game(&lb.dir, 14 << 20);
    let want = local_build(&src, ImageFormat::Ffpfs, &lb.dir.join("local.ffpfs"));
    let path = "dst/G.ffpfs";
    let first = cfg();
    let (durable, cancel) = (
        first.progress_bytes_finalized.clone().unwrap(),
        first.cancel.clone().unwrap(),
    );
    let stopper = std::thread::spawn(move || {
        let deadline = std::time::Instant::now() + Duration::from_secs(60);
        while durable.load(Ordering::Relaxed) < 4 << 20 {
            assert!(
                std::time::Instant::now() < deadline,
                "too little became durable"
            );
            std::thread::sleep(Duration::from_millis(2));
        }
        cancel.store(true, Ordering::Relaxed);
    });
    let e = tokio::task::block_in_place(|| {
        stream(
            &lb,
            &first,
            &src,
            ImageFormat::Ffpfs,
            path,
            &mut |_, _, _| {},
        )
    });
    stopper.join().unwrap();
    assert!(e.is_err(), "the first try was meant to stop partway");
    assert!(!lb.share().join(path).exists());
    // Only the first try had to be slow (so it stops partway); the second goes at full speed.
    lb.proxy.as_ref().unwrap().set_bytes_per_sec(None);

    let second = cfg();
    let r = tokio::task::block_in_place(|| {
        stream(
            &lb,
            &second,
            &src,
            ImageFormat::Ffpfs,
            path,
            &mut |_, _, _| {},
        )
    })
    .unwrap_or_else(|e| panic!("{e:#}"));
    let got = std::fs::read(lb.share().join(path)).unwrap();
    assert!(got == want, "the image differs from the local build");
    let ack: serde_json::Value = serde_json::from_str(&r.transfer.commit_ack_body).unwrap();
    // What was durable when the first try stopped is what the console kept for the second.
    let resumed = ack["resumed_bytes"].as_u64().unwrap_or(0);
    assert!(
        resumed >= 4 << 20,
        "the second try did not go on from the first: {ack}"
    );
}

#[test]
fn the_pipe_writer_only_moves_forward_and_keeps_to_the_plan() {
    let (tx, rx) = mpsc::sync_channel(64);
    let abort = AtomicBool::new(false);
    let mut w = PipeWriter::new(&tx, &abort, 3 * PIECE as u64);
    w.write_all(b"abc").unwrap();
    assert_eq!(
        w.seek(SeekFrom::Start(PIECE as u64 + 5)).unwrap(),
        PIECE as u64 + 5
    );
    assert_eq!(w.seek(SeekFrom::End(0)).unwrap(), PIECE as u64 + 5);
    assert!(w.seek(SeekFrom::Start(4)).is_err());
    assert!(w.seek(SeekFrom::End(-1)).is_err());
    w.write_all(b"z").unwrap();
    assert!(w.finish().is_err(), "short of the planned size");
    w.seek(SeekFrom::Start(3 * PIECE as u64)).unwrap();
    assert!(w.write_all(b"!").is_err(), "past the planned size");
    w.finish().unwrap();
    drop(w);
    drop(tx);
    let mut all = Vec::new();
    for p in rx {
        if let Piece::Data(b) = p {
            assert!(b.len() <= PIECE);
            all.extend_from_slice(&b);
        }
    }
    assert_eq!(all.len(), 3 * PIECE);
    assert_eq!(&all[..3], b"abc");
    assert_eq!(all[PIECE + 5], b'z');
    assert!(all[3..PIECE + 5].iter().all(|b| *b == 0));
    // A stopped pass ends the writer at its next piece.
    let (tx, rx) = mpsc::sync_channel(1);
    drop(rx);
    let mut w = PipeWriter::new(&tx, &abort, 4 * PIECE as u64);
    assert!(w.write_all(&vec![1u8; 2 * PIECE]).is_err());
}

#[test]
fn not_enough_room_is_refused_with_the_consoles_figures() {
    let room = ps5upload_ava1::space::Room {
        volume: "/data".into(),
        dev: None,
        free_bytes: 1000,
        reserve_bytes: 100,
        allocatable_bytes: 900,
        total_bytes: 10_000,
        image: false,
    };
    assert!(room_check(900, 0, &room).is_ok());
    let r = room_check(1500, 0, &room).unwrap_err();
    assert_eq!((r.need_bytes, r.avail_bytes), (1500, 900));
    // What the console already holds of this image counts.
    assert!(room_check(1500, 700, &room).is_ok());
    let e = no_room(r);
    let f = e
        .downcast_ref::<ps5upload_ava1::upload::UploadFailure>()
        .unwrap();
    assert_eq!(f.reason, "preflight_insufficient_space");
    assert!(e
        .downcast_ref::<ps5upload_ava1::space::SpaceRefusal>()
        .is_some());
}

#[test]
fn a_second_try_keeps_the_first_tries_time_until_the_image_is_done() {
    let data = crate::test_tmp::temp_path(format!("ps5upload-tocon-stamp-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&data);
    let first = console_stamp(Some(&data), "10.0.0.2", "/data/g.exfat");
    std::thread::sleep(Duration::from_millis(1100));
    assert_eq!(
        console_stamp(Some(&data), "10.0.0.2:9021", "/data/g.exfat"),
        first
    );
    assert_ne!(
        console_stamp(Some(&data), "10.0.0.2", "/data/h.exfat"),
        first
    );
    forget_console_stamp(Some(&data), "10.0.0.2", "/data/g.exfat");
    assert_ne!(
        console_stamp(Some(&data), "10.0.0.2", "/data/g.exfat"),
        first
    );
    let _ = std::fs::remove_dir_all(&data);
}

#[test]
fn the_job_id_follows_the_plan_the_console_and_the_path() {
    let a = job_id("192.168.1.5", "/data/x.exfat", "k");
    assert_eq!(a, job_id("192.168.1.5:9021", "/data/x.exfat", "k"));
    assert_ne!(a, job_id("192.168.1.6", "/data/x.exfat", "k"));
    assert_ne!(a, job_id("192.168.1.5", "/data/y.exfat", "k"));
    assert_ne!(a, job_id("192.168.1.5", "/data/x.exfat", "k2"));
}

/// A game with a stretch that compresses, so a `.ffpfsc` holds every kind of block.
fn compressible(src: &Path) {
    let text: Vec<u8> = (0..900_000u32)
        .map(|i| b"ps5upload "[(i % 10) as usize])
        .collect();
    std::fs::write(src.join("data/text.bin"), text).unwrap();
}

/// A `.ffpfsc` streamed to the console: measured, then written front to back, it is the very
/// file a local build of it makes, for every image inside it.
#[tokio::test(flavor = "multi_thread")]
async fn a_ffpfsc_arrives_as_the_local_build_would_write_it() {
    let lb = Loopback::start("ffpfsc", None).await;
    let src = game(&lb.dir, 2 << 20);
    compressible(&src);
    for format in [ImageFormat::Exfat, ImageFormat::Ffpkg, ImageFormat::Ffpfs] {
        let inner = format!("PPSA99999.{}", format.extension());
        let want = local_build_as(
            &src,
            format,
            Some(&inner),
            &lb.dir.join(format!("local-{}.ffpfsc", format.extension())),
        );
        let path = format!("dst/G-{}.ffpfsc", format.extension());
        let mut stages: Vec<String> = Vec::new();
        let ffpfsc = FfpfscOut {
            inner: &inner,
            level: Level::default(),
        };
        let r = tokio::task::block_in_place(|| {
            stream_as(
                &lb,
                &cfg(),
                &src,
                format,
                Some(ffpfsc),
                &path,
                &mut |s, _, _| {
                    if stages.last().map(String::as_str) != Some(s) {
                        stages.push(s.to_string());
                    }
                },
            )
        })
        .unwrap_or_else(|e| panic!("{format:?}: {e:#}"));
        assert_eq!(
            stages,
            ["plan", "compress", "write", "verify"],
            "{format:?}"
        );
        assert_eq!(r.built.image_bytes, want.len() as u64, "{format:?}");
        assert!(
            r.built.detail.contains("in a .ffpfsc"),
            "{}",
            r.built.detail
        );
        let got = std::fs::read(lb.share().join(&path)).unwrap();
        assert!(
            got == want,
            "{format:?}: the console's .ffpfsc differs from the local build"
        );
        assert!(!lb.share().join(format!("{path}.ava-part")).exists());
    }
}

/// The connection drops while a `.ffpfsc` streams: the write pass runs again from the start
/// (the measure is not made again), and the console ends up with the local build's bytes.
#[tokio::test(flavor = "multi_thread")]
async fn a_ffpfsc_goes_on_after_a_dropped_connection() {
    let lb = Loopback::start(
        "ffpfsc-drop",
        Some(ava1_chaos::ChaosConfig {
            bytes_per_sec: Some(3 << 20),
            ..Default::default()
        }),
    )
    .await;
    let src = game(&lb.dir, 14 << 20);
    compressible(&src);
    let inner = "PPSA99999.exfat";
    let want = local_build_as(
        &src,
        ImageFormat::Exfat,
        Some(inner),
        &lb.dir.join("local.ffpfsc"),
    );
    let c = cfg();
    let durable = c.progress_bytes_finalized.clone().unwrap();
    let proxy = lb.proxy.clone().unwrap();
    let killer = std::thread::spawn(move || {
        let deadline = std::time::Instant::now() + Duration::from_secs(60);
        while durable.load(Ordering::Relaxed) == 0 {
            assert!(
                std::time::Instant::now() < deadline,
                "nothing became durable"
            );
            std::thread::sleep(Duration::from_millis(2));
        }
        proxy.kill_all();
        // The drop landed mid-stream, which is all the cap was for: the pass after the
        // reconnect goes at full speed.
        proxy.set_bytes_per_sec(None);
    });
    let path = "dst/G.ffpfsc";
    let mut stages: Vec<String> = Vec::new();
    let r = tokio::task::block_in_place(|| {
        stream_as(
            &lb,
            &c,
            &src,
            ImageFormat::Exfat,
            Some(FfpfscOut {
                inner,
                level: Level::default(),
            }),
            path,
            &mut |s, _, _| {
                if stages.last().map(String::as_str) != Some(s) {
                    stages.push(s.to_string());
                }
            },
        )
    })
    .unwrap_or_else(|e| panic!("{e:#}"));
    killer.join().unwrap();
    assert!(r.passes >= 2, "the writer ran {} time(s)", r.passes);
    assert_eq!(
        stages.iter().filter(|s| *s == "compress").count(),
        1,
        "measured once: {stages:?}"
    );
    let got = std::fs::read(lb.share().join(path)).unwrap();
    assert!(
        got == want,
        "the resumed .ffpfsc differs from the local build"
    );
}

/// The console's files with a connection that fails: the next `fail` reads return an error, and
/// with `flip` every byte past the first 2 MiB of a file reads back wrong (with no error at all).
struct Flaky {
    inner: ShareFiles,
    fail: Arc<std::sync::atomic::AtomicUsize>,
    flip: bool,
}

struct FlakyReader {
    inner: Box<dyn ReadSeek>,
    fail: Arc<std::sync::atomic::AtomicUsize>,
    /// Bytes from here on read back wrong.
    flip_from: Option<u64>,
    pos: u64,
}

impl io::Read for FlakyReader {
    fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        let failing = self
            .fail
            .try_update(Ordering::Relaxed, Ordering::Relaxed, |n| n.checked_sub(1))
            .is_ok();
        if failing {
            return Err(io::Error::new(
                io::ErrorKind::ConnectionReset,
                "the connection to the console dropped (test)",
            ));
        }
        let n = self.inner.read(buf)?;
        if let Some(from) = self.flip_from {
            for (i, b) in buf[..n].iter_mut().enumerate() {
                if self.pos + i as u64 >= from {
                    *b ^= 0xFF;
                }
            }
        }
        self.pos += n as u64;
        Ok(n)
    }
}

impl Seek for FlakyReader {
    fn seek(&mut self, to: SeekFrom) -> io::Result<u64> {
        self.pos = self.inner.seek(to)?;
        Ok(self.pos)
    }
}

impl RemoteFiles for Flaky {
    fn open(&self, path: &str) -> io::Result<Box<dyn ReadSeek>> {
        let size = self.inner.stat(path)?.0;
        Ok(Box::new(FlakyReader {
            inner: self.inner.open(path)?,
            fail: self.fail.clone(),
            flip_from: self.flip.then_some(size.min(2 << 20)),
            pos: 0,
        }))
    }
    fn stat(&self, path: &str) -> io::Result<(u64, bool)> {
        self.inner.stat(path)
    }
    fn list(&self, dir: &str) -> io::Result<Vec<(String, bool, u64)>> {
        self.inner.list(dir)
    }
    fn label(&self) -> String {
        self.inner.label()
    }
}

/// [`stream`], with the console's files read through [`Flaky`].
fn stream_flaky(
    lb: &Loopback,
    src: &Path,
    path: &str,
    fail: usize,
    flip: bool,
) -> anyhow::Result<Streamed> {
    let c = cfg();
    let cancel = c.cancel.clone().unwrap();
    let mut tree = FolderSource::open(src).unwrap();
    tokio::task::block_in_place(|| {
        lb.with_target(&c, path, |t| {
            let flaky = ConsoleTarget {
                console: t.console.clone(),
                path: t.path.clone(),
                send: t.send,
                files: Arc::new(Flaky {
                    inner: ShareFiles(lb.share()),
                    fail: Arc::new(std::sync::atomic::AtomicUsize::new(fail)),
                    flip,
                }),
                remove: t.remove,
                room: None,
                data: t.data.clone(),
            };
            stream_to_console(
                ImageFormat::Exfat,
                None,
                Some(TIME),
                "",
                &mut tree,
                &flaky,
                VerifyMode::Full,
                DEFAULT_VERIFY_CHUNK,
                &cancel,
                &mut |_, _, _| {},
            )
        })
    })
}

/// The connection drops while the image is read back and stays away: the image is whole on the
/// console and nothing is known against it, so it stays (it used to be deleted as if its bytes
/// were wrong). Starting the same conversion again checks the image that is there, without
/// sending it again.
#[tokio::test(flavor = "multi_thread")]
async fn a_read_back_that_cannot_be_made_keeps_the_image_and_is_made_next_time() {
    let lb = Loopback::start("unchecked", None).await;
    let src = game(&lb.dir, 3 << 20);
    let want = local_build(&src, ImageFormat::Exfat, &lb.dir.join("local.exfat"));
    let path = "dst/G.exfat";
    let data = lb.dir.join("data");
    let e = stream_flaky(&lb, &src, path, usize::MAX, false)
        .err()
        .expect("an image that could not be read back is not reported as checked");
    let said = format!("{e:#}");
    assert!(
        said.contains("was written to the PS5 but could not be checked")
            && said.contains("It is kept there")
            && said.contains("the connection to the console dropped"),
        "{said}"
    );
    assert!(
        std::fs::read(lb.share().join(path)).unwrap() == want,
        "the image was removed or changed"
    );
    assert!(console_written(Some(&data), "127.0.0.1", path));

    // Again, with the console reachable: checked where it is, every byte, nothing sent.
    let r = stream_flaky(&lb, &src, path, 0, false).unwrap_or_else(|e| panic!("{e:#}"));
    assert_eq!(r.passes, 0, "the image was sent again");
    assert_eq!(r.transfer.bytes_sent, 0);
    assert!(
        r.built.detail.contains("already on the PS5"),
        "{}",
        r.built.detail
    );
    assert!(std::fs::read(lb.share().join(path)).unwrap() == want);
}

/// A connection that drops during the read-back and comes back: the check is made again within
/// the job.
#[tokio::test(flavor = "multi_thread")]
async fn a_read_back_cut_off_once_is_made_again_within_the_job() {
    let lb = Loopback::start("recheck", None).await;
    let src = game(&lb.dir, 3 << 20);
    let want = local_build(&src, ImageFormat::Exfat, &lb.dir.join("local.exfat"));
    let path = "dst/G.exfat";
    let r = stream_flaky(&lb, &src, path, 2, false).unwrap_or_else(|e| panic!("{e:#}"));
    assert_eq!(r.passes, 1);
    assert!(std::fs::read(lb.share().join(path)).unwrap() == want);
}

/// Bytes that read back wrong, with every read answered: that is a mismatch, and the image goes.
#[tokio::test(flavor = "multi_thread")]
async fn bytes_that_read_back_wrong_still_remove_the_image() {
    let lb = Loopback::start("mismatch", None).await;
    let src = game(&lb.dir, 3 << 20);
    let path = "dst/G.exfat";
    let e = stream_flaky(&lb, &src, path, 0, true)
        .err()
        .expect("a damaged image fails its read-back");
    assert!(
        format!("{e:#}").contains("it was removed from the PS5"),
        "{e:#}"
    );
    assert!(!lb.share().join(path).exists());
    assert!(!console_written(
        Some(&lb.dir.join("data")),
        "127.0.0.1",
        path
    ));
}

/// The note of an unchecked image never lets another file be removed: something else under the
/// name (even at the same size) fails the check and is left as it is.
#[tokio::test(flavor = "multi_thread")]
async fn another_file_under_an_unchecked_images_name_is_left_alone() {
    let lb = Loopback::start("notours", None).await;
    let src = game(&lb.dir, 3 << 20);
    let path = "dst/G.exfat";
    stream_flaky(&lb, &src, path, usize::MAX, false)
        .err()
        .expect("not checked");
    let there = lb.share().join(path);
    let size = std::fs::metadata(&there).unwrap().len() as usize;
    std::fs::write(&there, vec![7u8; size]).unwrap();
    let e = stream_flaky(&lb, &src, path, 0, false)
        .err()
        .expect("another file is not this image");
    let said = format!("{e:#}");
    assert!(said.contains("it was left as it is"), "{said}");
    assert!(std::fs::read(&there).unwrap() == vec![7u8; size]);
    // A different size: refused as any name that is taken.
    stream_flaky(&lb, &src, "dst/H.exfat", usize::MAX, false)
        .err()
        .expect("not checked");
    std::fs::write(lb.share().join("dst/H.exfat"), b"mine").unwrap();
    let e = stream_flaky(&lb, &src, "dst/H.exfat", 0, false)
        .err()
        .expect("a name that is taken");
    assert!(
        format!("{e:#}").contains("already exists on the PS5"),
        "{e:#}"
    );
    assert_eq!(
        std::fs::read(lb.share().join("dst/H.exfat")).unwrap(),
        b"mine"
    );
}
