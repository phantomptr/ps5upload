//! #1439 with stand-ins: a PS5 that keeps files in memory ([`Shelf`]), the engine's own pkg-host
//! on a real socket, and a console that pulls ranges from it the way the PS5's installer does.

use std::collections::HashMap;
use std::io::Read;
use std::sync::atomic::AtomicU32;

use axum::extract::State;
use axum::Json;

use super::super::certainly_a_game_tests::{ps4_pkg_with_id, ps5_pkg_with_id};
use super::super::status::{InstallStatus, Phase, Verdict};
use super::super::{create_serve_session_for, install_handler, reach, InstallRequest};
use super::*;
use crate::pkg_install::{PkgInstallState, PkgInstallStateHandle};

const MIB: usize = 1024 * 1024;
const PATH: &str = "/data/pkg/Game.pkg";
const CONTENT_ID: &str = "UP0000-CUSA01439_00-OTHERCONSOLE0000";

const QUICK: Limits = Limits {
    away: Duration::from_secs(30),
    refused: Duration::from_millis(200),
    pause: Duration::from_millis(20),
};

/// A file's bytes and time.
type File = (Arc<Vec<u8>>, u64);

/// The PS5 with the package.
#[derive(Default)]
struct Shelf {
    files: Mutex<HashMap<String, File>>,
    away: AtomicBool,
    /// Goes away by itself when this many reads are left; 0: never.
    away_after: AtomicU32,
    reads: Mutex<Vec<(u64, u64)>>,
    in_flight: AtomicU32,
    most_in_flight: AtomicU32,
    /// A PS5 on gigabit Ethernet: when its line is free again.
    line: Option<Mutex<Instant>>,
}

impl Shelf {
    fn with(files: &[(&str, &[u8])]) -> Arc<Self> {
        let s = Shelf::default();
        for (path, bytes) in files {
            s.put(path, bytes, 1000);
        }
        Arc::new(s)
    }

    fn put(&self, path: &str, bytes: &[u8], mtime: u64) {
        lock(&self.files).insert(path.into(), (Arc::new(bytes.to_vec()), mtime));
    }

    fn go(&self, away: bool) {
        self.away.store(away, Ordering::SeqCst);
    }

    fn reads(&self) -> usize {
        lock(&self.reads).len()
    }

    fn file(&self, path: &str) -> Result<File, Fault> {
        if self.away.load(Ordering::SeqCst) {
            return Err(Fault::Away("no answer".into()));
        }
        lock(&self.files).get(path).cloned().ok_or(Fault::Missing)
    }
}

impl SourceFiles for Shelf {
    fn stat(&self, path: &str) -> Result<(u64, u64), Fault> {
        self.file(path).map(|(b, t)| (b.len() as u64, t))
    }

    fn read(&self, path: &str, offset: u64, len: u64) -> Result<Vec<u8>, Fault> {
        let now = self.in_flight.fetch_add(1, Ordering::SeqCst) + 1;
        self.most_in_flight.fetch_max(now, Ordering::SeqCst);
        if self.away_after.load(Ordering::SeqCst) > 0
            && self.away_after.fetch_sub(1, Ordering::SeqCst) == 1
        {
            self.go(true);
        }
        let out = self.file(path).map(|(b, _)| {
            let a = (offset as usize).min(b.len());
            let z = (a + len as usize).min(b.len());
            b[a..z].to_vec()
        });
        if let Some(line) = &self.line {
            // The helper answers 256 KiB at a time, a round trip each; 118 MB/s for all of them.
            for _ in 0..len.div_ceil(256 * 1024) {
                let free = {
                    let mut l = lock(line);
                    *l = (*l).max(Instant::now()) + Duration::from_micros(2222);
                    *l
                };
                std::thread::sleep(
                    free.saturating_duration_since(Instant::now()) + Duration::from_millis(1),
                );
            }
        }
        lock(&self.reads).push((offset, len));
        self.in_flight.fetch_sub(1, Ordering::SeqCst);
        out
    }

    fn list(&self, dir: &str) -> Result<Vec<(String, u64)>, Fault> {
        self.file(PATH).or_else(|e| match e {
            Fault::Missing => Ok(Default::default()),
            e => Err(e),
        })?;
        let files = lock(&self.files);
        let in_dir = files.iter().filter_map(|(p, (b, _))| {
            let (d, n) = p.rsplit_once('/')?;
            (d == dir).then(|| (n.to_string(), b.len() as u64))
        });
        Ok(in_dir.collect())
    }
}

/// A PS4 package of `size` bytes, no two megabytes of it alike.
fn package(size: usize) -> Vec<u8> {
    let mut b = ps4_pkg_with_id(0x1A, CONTENT_ID);
    b.resize(size, 0);
    let mut x = 0x9E37_79B9_7F4A_7C15u64;
    for word in b[0x1000..].chunks_mut(8) {
        x ^= x << 13;
        x ^= x >> 7;
        x ^= x << 17;
        word.copy_from_slice(&x.to_le_bytes()[..word.len()]);
    }
    b
}

fn open_quick(shelf: &Arc<Shelf>, path: &str) -> Result<(Arc<ConsolePkg>, OpenedRemote), Refusal> {
    open_with(shelf.clone(), "10.9.9.9", path, QUICK)
}

fn opened(shelf: &Arc<Shelf>) -> Arc<ConsolePkg> {
    open_quick(shelf, PATH).unwrap().0
}

/// Waits for something another thread brings about.
fn until(what: &str, mut is: impl FnMut() -> bool) {
    let end = Instant::now() + Duration::from_secs(20);
    while !is() {
        assert!(Instant::now() < end, "never: {what}");
        std::thread::sleep(Duration::from_millis(5));
    }
}

/// The engine's pkg-host on a socket of its own.
async fn host(state: &PkgInstallStateHandle) -> u16 {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let app = crate::pkg_install::host_router(state.clone())
        .into_make_service_with_connect_info::<std::net::SocketAddr>();
    tokio::spawn(async move { axum::serve(listener, app).await });
    port
}

/// One range from the pkg-host; fewer bytes when the answer was cut short.
fn get(url: &str, from: usize, to: usize) -> Vec<u8> {
    let agent = ureq::Agent::new_with_defaults();
    let Ok(answer) = agent
        .get(url)
        .header("Range", format!("bytes={from}-{to}"))
        .call()
    else {
        return Vec::new();
    };
    assert_eq!(answer.status(), 206);
    let mut out = Vec::new();
    let mut body = answer.into_body().into_reader();
    let mut buf = vec![0u8; 256 * 1024];
    while let Ok(n @ 1..) = body.read(&mut buf) {
        out.extend_from_slice(&buf[..n]);
    }
    out
}

/// What the PS5's installer does: the header, the table at the end, then the package in ranges of
/// 18 MiB, asking again for the rest of one that was cut short, a few times.
fn pull(url: &str, size: usize) -> Result<Vec<u8>, usize> {
    let mut out = vec![0u8; size];
    let mut ranges = vec![(0, 0xFFF.min(size - 1)), (size - size.min(65536), size - 1)];
    ranges.extend(
        (0..size)
            .step_by(18 * MIB)
            .map(|a| (a, (a + 18 * MIB).min(size) - 1)),
    );
    for (from, to) in ranges {
        let (mut at, mut cut) = (from, 0);
        while at <= to {
            let got = get(url, at, to);
            out[at..at + got.len()].copy_from_slice(&got);
            at += got.len();
            if at <= to {
                cut += 1;
                if cut == 5 {
                    return Err(at);
                }
            }
        }
    }
    Ok(out)
}

/// A session serving `opened`, made by the handler every stream install goes through; its link.
async fn serve(state: &PkgInstallStateHandle, opened: OpenedRemote) -> (String, String) {
    let path = format!("ps5://10.9.9.9{PATH}");
    let ask = serde_json::json!({"ps5_addr": "127.0.0.1", "serve_only": true, "path": path});
    let (sid, url) = create_serve_session_for(state, ask, Some((path, opened)))
        .await
        .unwrap_or_else(|e| panic!("{}", e.message));
    let port = host(state).await;
    let rest = url.split("/pkg-host/").nth(1).unwrap();
    (sid, format!("http://127.0.0.1:{port}/pkg-host/{rest}"))
}

async fn blocking<T: Send + 'static>(f: impl FnOnce() -> T + Send + 'static) -> T {
    tokio::task::spawn_blocking(f).await.unwrap()
}

#[tokio::test(flavor = "multi_thread")]
async fn the_console_gets_the_other_ps5s_package_byte_for_byte() {
    let data = package(45 * MIB + 4321);
    let shelf = Shelf::with(&[(PATH, &data)]);
    let (_, opened) = open_quick(&shelf, PATH).unwrap();
    assert_eq!(opened.2.content_id, CONTENT_ID);
    assert_eq!(opened.4, "Game.pkg");
    let state = Arc::new(PkgInstallState::default());
    let (sid, url) = serve(&state, opened).await;
    let size = data.len();
    let got = blocking(move || pull(&url, size)).await.unwrap();
    assert!(got == data, "the bytes differ");
    let covered = lock(&state.sessions)[&sid].transfer.bytes();
    assert_eq!(covered, size as u64, "the job sees it delivered");
    // The helper of the PS5 that is read keeps slots for everything else.
    assert!(shelf.most_in_flight.load(Ordering::SeqCst) <= PARALLEL as u32);
    const { assert!(PARALLEL < ps5upload_ava1::mgmt::GENERAL) };
}

/// Every size of read, anywhere: across windows, across parts, at both ends.
#[test]
fn any_range_is_the_files_bytes() {
    let data = package(20 * MIB + 77);
    let (a, b, c) = (3 * MIB + 5, 9 * MIB - 1, 0);
    let parts: [(&str, &[u8]); 3] = [
        ("/data/pkg/G_0.pkg", &data[..a]),
        ("/data/pkg/G_1.pkg", &data[a..b]),
        ("/data/pkg/G_2.pkg", &data[b..]),
    ];
    let set = open_quick(&Shelf::with(&parts), parts[0].0).unwrap().0;
    let one = opened(&Shelf::with(&[(PATH, &data)]));
    let w = WINDOW as usize;
    for at in [
        c,
        1,
        a - 1,
        a,
        b - 1,
        b,
        w - 1,
        w,
        2 * w - 3,
        data.len() - 1,
    ] {
        for len in [1, 2, 4096, MIB, 11 * MIB] {
            let end = (at + len).min(data.len());
            for pkg in [&one, &set] {
                let got = pkg.read_range(at as u64, end as u64 - 1).unwrap();
                assert!(got == data[at..end], "{at}+{len}");
            }
        }
    }
    assert!(one.read_range(0, data.len() as u64).is_err());
}

#[test]
fn small_reads_in_order_come_from_windows_and_a_jump_reads_nothing_ahead() {
    let data = package(64 * MIB);
    let shelf = Shelf::with(&[(PATH, &data)]);
    let pkg = opened(&shelf);
    let before = shelf.reads();
    // 64 KiB at a time through three windows: 384 ranges.
    for i in 0..384u64 {
        let end = (i + 1) * 65536 - 1;
        pkg.read_range(i * 65536, end).unwrap();
        ConsolePkg::prefetch_after(&pkg, end);
    }
    until("the read-ahead ends", || lock(&pkg.ahead).is_empty());
    let calls = shelf.reads() - before;
    assert!(calls <= 5 * 8, "{calls} calls for 5 windows of 8 pieces");
    let before = shelf.reads();
    let far = 7 * WINDOW + 10;
    pkg.read_range(far, far + 100).unwrap();
    ConsolePkg::prefetch_after(&pkg, far + 100);
    assert!(lock(&pkg.ahead).is_empty());
    assert!(shelf.reads() - before <= 8, "one window at most");
}

#[tokio::test(flavor = "multi_thread")]
async fn a_ps5_that_goes_away_and_comes_back_is_waited_for() {
    let data = package(30 * MIB);
    let shelf = Shelf::with(&[(PATH, &data)]);
    let (source, opened) = open_quick(&shelf, PATH).unwrap();
    let state = Arc::new(PkgInstallState::default());
    let (_, url) = serve(&state, opened).await;
    shelf.away_after.store(12, Ordering::SeqCst);
    let size = data.len();
    let pulling = tokio::task::spawn_blocking(move || pull(&url, size));
    {
        let (s, src) = (shelf.clone(), source.clone());
        blocking(move || {
            until("it goes away", || s.away.load(Ordering::SeqCst));
            until("said", || src.is_away());
            assert_eq!(src.trouble(), None, "waited for, not given up");
            s.go(false);
        })
        .await;
    }
    assert!(pulling.await.unwrap().unwrap() == data);
    assert!(!source.is_away());
}

#[test]
fn a_ps5_that_stays_away_ends_the_wait_with_that_reason() {
    let shelf = Shelf::with(&[(PATH, &package(20 * MIB))]);
    let pkg = opened(&shelf);
    lock(&pkg.limits).away = Duration::from_millis(300);
    shelf.go(true);
    let e = pkg.read_range(9 * MIB as u64, 10 * MIB as u64).unwrap_err();
    assert!(e.to_string().contains("did not come back"), "{e}");
    let t = pkg.trouble().unwrap();
    assert_eq!(t.reason(), FailReason::SourceConsoleAway);
    // A console that asks again at once is answered at once.
    let asked = Instant::now();
    assert!(pkg.read_range(9 * MIB as u64, 10 * MIB as u64).is_err());
    assert!(asked.elapsed() < Duration::from_millis(300));
    // Back after all: a download still waiting on the PS5 can go on.
    shelf.go(false);
    until("it reads again", || {
        pkg.read_range(9 * MIB as u64, 9 * MIB as u64).is_ok()
    });
    assert_eq!(pkg.trouble(), None);
}

/// The drive is mounted a while after the helper answers again.
#[test]
fn a_file_missing_right_after_the_ps5_came_back_is_waited_for() {
    let data = package(20 * MIB);
    let shelf = Shelf::with(&[(PATH, &data)]);
    let pkg = opened(&shelf);
    shelf.go(true);
    let (p, at) = (pkg.clone(), 9 * MIB as u64);
    let read = std::thread::spawn(move || p.read_range(at, at + 9));
    until("noticed", || lock(&pkg.state).was_away);
    lock(&shelf.files).clear();
    shelf.go(false);
    std::thread::sleep(QUICK.refused * 2);
    assert_eq!(pkg.trouble(), None);
    shelf.put(PATH, &data, 1000);
    assert_eq!(read.join().unwrap().unwrap(), data[9 * MIB..9 * MIB + 10]);
}

#[test]
fn a_file_taken_away_while_the_ps5_is_there_is_gone() {
    let shelf = Shelf::with(&[(PATH, &package(20 * MIB))]);
    let pkg = opened(&shelf);
    lock(&shelf.files).clear();
    assert!(pkg.read_range(9 * MIB as u64, 10 * MIB as u64).is_err());
    assert_eq!(pkg.trouble().unwrap(), Trouble::Gone);
    assert_eq!(pkg.trouble().unwrap().reason(), FailReason::SourceGone);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_file_that_changes_is_never_served_as_two_halves() {
    let (old, mut new) = (package(30 * MIB), package(30 * MIB));
    new[0x1000..].iter_mut().for_each(|b| *b = !*b);
    // Same size and another time; the same time and another size.
    for (bytes, mtime) in [(&new[..], 1001), (&new[..30 * MIB - 1], 1000)] {
        let shelf = Shelf::with(&[(PATH, &old)]);
        let (source, opened) = open_quick(&shelf, PATH).unwrap();
        let state = Arc::new(PkgInstallState::default());
        let (_, url) = serve(&state, opened).await;
        let (u, want) = (url.clone(), old.clone());
        blocking(move || assert!(get(&u, 0, MIB - 1) == want[..MIB])).await;
        shelf.put(PATH, bytes, mtime);
        let stopped_at = blocking(move || pull(&url, 30 * MIB)).await.unwrap_err();
        assert!(stopped_at < 30 * MIB);
        assert_eq!(source.trouble(), Some(Trouble::Changed));
        assert_eq!(
            source.trouble().unwrap().reason(),
            FailReason::SourceConsoleChanged
        );
        // Nor from memory, nor when the old file is put back.
        shelf.put(PATH, &old, 1000);
        assert!(source.read_range(0, 10).is_err());
    }
}

#[test]
fn a_stop_ends_a_wait_at_once() {
    let shelf = Shelf::with(&[(PATH, &package(20 * MIB))]);
    let pkg = opened(&shelf);
    shelf.go(true);
    let p = pkg.clone();
    let read = std::thread::spawn(move || p.read_range(9 * MIB as u64, 10 * MIB as u64));
    until("waiting", || lock(&pkg.state).was_away);
    RemotePkg::OtherConsole(pkg.clone()).stop();
    let asked = Instant::now();
    assert!(read.join().unwrap().is_err());
    assert!(asked.elapsed() < Duration::from_secs(5));
    let reads = shelf.reads();
    shelf.go(false);
    assert!(pkg.read_range(0, 1).is_err());
    assert_eq!(
        shelf.reads(),
        reads,
        "nothing is asked of that PS5 any more"
    );
}

#[test]
fn a_package_in_parts_is_one_package_or_is_refused() {
    let data = package(5 * MIB);
    let (a, b) = data.split_at(2 * MIB);
    let (b, c) = b.split_at(2 * MIB);
    for names in [
        ["G_0.pkg", "G_1.pkg", "G_2.pkg"],
        ["G.pkg", "G.pkg.0", "G.pkg.1"],
    ] {
        let at = names.map(|n| format!("/data/pkg/{n}"));
        let shelf = Shelf::with(&[(&at[0], a), (&at[1], b), (&at[2], c)]);
        shelf.put("/data/pkg/Other_1.pkg", b"else", 1);
        let (pkg, _) = open_quick(&shelf, &at[0]).unwrap();
        assert!(pkg.read_range(0, data.len() as u64 - 1).unwrap() == data);
        let why = open_quick(&shelf, &at[1]).unwrap_err().0;
        assert_eq!(why, FailReason::LaterPart, "{}", at[1]);
        // Any part that changes ends it, not only the first.
        lock(&pkg.windows).clear();
        shelf.put(&at[2], c, 2000);
        assert!(pkg
            .read_range(data.len() as u64 - 5, data.len() as u64 - 1)
            .is_err());
        assert_eq!(pkg.trouble(), Some(Trouble::Changed));
        // The middle one is not there.
        lock(&shelf.files).remove(&at[1]);
        let why = open_quick(&shelf, &at[0]).unwrap_err().0;
        assert_eq!(why, FailReason::PartMissing, "{}", at[0]);
    }
    // A PS5 package whose container belongs in a file that is not there.
    let whole = ps5_pkg_with_id(0x20, 0, "UP0000-PPSA01439_00-OTHERCONSOLE0000");
    let at = [
        "/data/pkg/P_0.pkg",
        "/data/pkg/P_1.pkg",
        "/data/pkg/P_sc.pkg",
    ];
    let shelf = Shelf::with(&[
        (at[0], &whole[..0x800]),
        (at[1], &whole[0x800..0x1000]),
        (at[2], &whole[0x1000..]),
    ]);
    let (pkg, _) = open_quick(&shelf, at[0]).unwrap();
    assert!(pkg.read_range(0, whole.len() as u64 - 1).unwrap() == whole);
    assert_eq!(
        open_quick(&shelf, at[2]).unwrap_err().0,
        FailReason::LaterPart
    );
    lock(&shelf.files).remove(at[2]);
    let why = open_quick(&shelf, at[0]).unwrap_err().0;
    assert!(matches!(
        why,
        FailReason::PartMissing | FailReason::Unfinished
    ));
}

#[test]
fn what_cannot_be_installed_is_said_before_anything_starts() {
    let good = package(MIB);
    let why = |shelf: &Arc<Shelf>| open_quick(shelf, PATH).unwrap_err();
    assert_eq!(why(&Shelf::with(&[])).0, FailReason::SourceGone);
    assert_eq!(
        why(&Shelf::with(&[(PATH, &[7u8; 5000])])).0,
        FailReason::NotAPackage
    );
    assert_eq!(
        why(&Shelf::with(&[(PATH, &[0u8; 5000])])).0,
        FailReason::Unfinished
    );
    let away = Shelf::with(&[(PATH, &good)]);
    away.go(true);
    assert_eq!(why(&away).0, FailReason::SourceConsoleAway);
}

#[test]
fn the_helpers_answers_are_told_apart() {
    use ps5upload_core::mgmt::{helper_not_ava1, MgmtError};
    let refused = |status, cause: &str| {
        fault_of(anyhow::Error::new(MgmtError {
            label: "FS_READ(/x)".into(),
            status,
            cause: cause.into(),
        }))
    };
    assert_eq!(refused(7, "fs_stat_failed_errno_2"), Fault::Missing);
    assert!(matches!(
        refused(7, "fs_read_failed_errno_5"),
        Fault::Refused(_)
    ));
    assert!(matches!(fault_of(helper_not_ava1("X")), Fault::Away(_)));
    assert!(matches!(
        fault_of(anyhow::anyhow!("timed out")),
        Fault::Away(_)
    ));
}

#[tokio::test]
async fn a_request_that_makes_no_sense_is_refused_before_a_job() {
    let state = Arc::new(PkgInstallState::default());
    for (console, path, says) in [
        ("192.0.2.7:9114", "/data/a.pkg", "use console_path"),
        ("", "/data/a.pkg", "absolute path"),
        ("192.0.2.8", "data/a.pkg", "absolute path"),
        ("192.0.2.8", "/data/../a.pkg", "absolute path"),
        ("192.0.2.8", "/user/app/CUSA01439/app.pkg", "own copy"),
    ] {
        let answer = ask(&state, "192.0.2.7", console, path).await;
        assert_eq!(answer.0, 400, "{console} {path}");
        assert!(
            answer.1["error"].as_str().unwrap().contains(says),
            "{}",
            answer.1
        );
    }
    assert!(!state.jobs.any_active());
}

async fn ask(
    state: &PkgInstallStateHandle,
    ps5: &str,
    console: &str,
    path: &str,
) -> (u16, serde_json::Value) {
    let req: InstallRequest = serde_json::from_value(serde_json::json!({
        "ps5_addr": ps5,
        "source": {"other_console": {"console": console, "path": path}},
        "options": {"allow_destructive_reinstall": true},
    }))
    .unwrap();
    let r = install_handler(State(state.clone()), Json(req)).await;
    let status = r.status().as_u16();
    let body = axum::body::to_bytes(r.into_body(), 1 << 20).await.unwrap();
    (status, serde_json::from_slice(&body).unwrap())
}

/// The whole job against a stand-in installer daemon. Loopback addresses other than 127.0.0.1
/// only exist by themselves on Linux.
#[cfg(target_os = "linux")]
mod whole_job {
    use super::*;
    use std::io::{BufRead, BufReader, Write};

    /// The PS5 that installs: its daemon takes one install, says yes, and the PS5 pulls the
    /// package. What it got. With `holds` the answer comes only once the PS5 has got what it
    /// could, as Sony's call does for a large package, and is a refusal.
    fn daemon(
        ip: &str,
        port: u16,
        size: usize,
        holds: bool,
    ) -> std::sync::mpsc::Receiver<Result<Vec<u8>, usize>> {
        let listener = std::net::TcpListener::bind((ip, 9115)).unwrap();
        let (tx, rx) = std::sync::mpsc::channel();
        std::thread::spawn(move || {
            for conn in listener.incoming() {
                let mut conn = conn.unwrap();
                let mut line = String::new();
                let _ = BufReader::new(conn.try_clone().unwrap()).read_line(&mut line);
                let ask: serde_json::Value = serde_json::from_str(&line).unwrap_or_default();
                let answer = match ask["op"].as_str() {
                    Some("hello") => serde_json::json!({"ok": true, "state": "ready",
                        "version": ps5upload_core::installer_client::INSTALLER_VERSION}),
                    Some("install") => {
                        let rest = ask["url"].as_str().unwrap().split("/pkg-host/").nth(1);
                        let url = format!("http://127.0.0.1:{port}/pkg-host/{}", rest.unwrap());
                        let tx = tx.clone();
                        let pulling = std::thread::spawn(move || tx.send(pull(&url, size)));
                        if holds {
                            let _ = pulling.join();
                            // As Sony's installer does when it can't get the package.
                            let _ = writeln!(conn, r#"{{"ok":false,"code":2159158276}}"#);
                            continue;
                        }
                        serde_json::json!({"ok": true, "job": "1", "via": "url"})
                    }
                    _ => serde_json::json!({"ok": true}),
                };
                let _ = writeln!(conn, "{answer}");
            }
        });
        rx
    }

    async fn job_until(
        state: &PkgInstallStateHandle,
        job: &str,
        is: impl Fn(&InstallStatus) -> bool,
    ) -> InstallStatus {
        for _ in 0..600 {
            let st = state.jobs.get(job).unwrap();
            if is(&st) {
                return st;
            }
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
        // Or its wait for the installed game would keep the test from ending.
        state.jobs.request_cancel(job);
        panic!("still {:?}", state.jobs.get(job));
    }

    struct Run {
        state: PkgInstallStateHandle,
        job: String,
        got: std::sync::mpsc::Receiver<Result<Vec<u8>, usize>>,
    }

    async fn start(source: &'static str, dest: &str, shelf: &Arc<Shelf>, limits: Limits) -> Run {
        start_with(source, dest, shelf, limits, false).await
    }

    async fn start_with(
        source: &'static str,
        dest: &str,
        shelf: &Arc<Shelf>,
        limits: Limits,
        holds: bool,
    ) -> Run {
        lock(&STAND_INS).push((source.into(), shelf.clone(), limits));
        let state = Arc::new(PkgInstallState::default());
        let port = host(&state).await;
        let size = lock(&shelf.files)[PATH].0.len();
        let got = daemon(dest, port, size, holds);
        let (status, answer) = ask(&state, dest, source, PATH).await;
        assert_eq!(status, 200, "{answer}");
        let job = answer["job"].as_str().unwrap().to_string();
        Run { state, job, got }
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn it_delivers_the_package_and_leaves_the_other_ps5_usable() {
        let data = package(40 * MIB);
        let shelf = Shelf::with(&[(PATH, &data)]);
        let (from, to) = ("192.0.2.141", "127.14.39.1");
        let run = start(from, to, &shelf, QUICK).await;
        // Its helper is not stopped under the install, and its queue goes on.
        assert!(crate::helper_stop::is_busy(from));
        assert!(crate::helper_stop::is_busy_on(from, "/data"));
        assert!(!crate::helper_stop::holds_queue(from));
        let st = job_until(&run.state, &run.job, |s| {
            matches!(s.phase, Phase::Verify | Phase::Done | Phase::Failed)
        })
        .await;
        assert_ne!(st.phase, Phase::Failed, "{st:?}");
        assert_eq!(st.content_id, CONTENT_ID, "read from the package itself");
        assert_eq!(st.metrics.total_bytes, data.len() as u64);
        let got = blocking(move || run.got.recv().unwrap()).await;
        assert!(got.unwrap() == data);
        run.state.jobs.request_cancel(&run.job);
        job_until(&run.state, &run.job, |_| !run.state.jobs.active_for(to)).await;
        for _ in 0..100 {
            if !crate::helper_stop::is_busy(from) {
                return;
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        panic!("the other PS5 is still held");
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn a_source_that_never_comes_back_fails_the_job_with_the_reason() {
        let shelf = Shelf::with(&[(PATH, &package(40 * MIB))]);
        let limits = Limits {
            away: Duration::from_secs(7),
            ..QUICK
        };
        shelf.away_after.store(25, Ordering::SeqCst);
        let run = start("192.0.2.142", "127.14.39.2", &shelf, limits).await;
        let waits = |s: &InstallStatus| s.waiting == Some(reach::Waiting::SourceConsole);
        let st = job_until(&run.state, &run.job, waits).await;
        assert_ne!(st.phase, Phase::Failed);
        let st = job_until(&run.state, &run.job, |s| s.phase == Phase::Failed).await;
        assert_eq!(st.reason, Some(FailReason::SourceConsoleAway));
        assert_eq!(st.verdict, Some(Verdict::Failed));
        assert_eq!(st.waiting, None);
    }

    /// The same while Sony's call is still out, which can be for hours.
    #[tokio::test(flavor = "multi_thread")]
    async fn a_source_lost_during_sonys_call_is_the_reason_whatever_sony_says() {
        let shelf = Shelf::with(&[(PATH, &package(40 * MIB))]);
        let limits = Limits {
            away: Duration::from_secs(7),
            ..QUICK
        };
        shelf.away_after.store(25, Ordering::SeqCst);
        let run = start_with("192.0.2.144", "127.14.39.4", &shelf, limits, true).await;
        let st = job_until(&run.state, &run.job, |s| {
            s.waiting.is_some() && s.waiting == Some(reach::Waiting::SourceConsole)
        })
        .await;
        assert_eq!(st.phase, Phase::Install);
        let st = job_until(&run.state, &run.job, |s| s.phase == Phase::Failed).await;
        assert_eq!(st.reason, Some(FailReason::SourceConsoleAway));
        let sessions = lock(&run.state.sessions);
        assert!(
            sessions.values().all(|s| s.cancelled),
            "a retry is not refused"
        );
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn a_source_that_changes_fails_the_job_with_the_reason() {
        let data = package(40 * MIB);
        let shelf = Shelf::with(&[(PATH, &data)]);
        shelf.away_after.store(25, Ordering::SeqCst);
        let run = start("192.0.2.143", "127.14.39.3", &shelf, QUICK).await;
        {
            let s = shelf.clone();
            blocking(move || until("away", || s.away.load(Ordering::SeqCst))).await;
        }
        // Copied anew while it was away: every byte the same, another time.
        shelf.put(PATH, &data, 5000);
        shelf.go(false);
        let st = job_until(&run.state, &run.job, |s| s.phase == Phase::Failed).await;
        assert_eq!(st.reason, Some(FailReason::SourceConsoleChanged));
        assert!(blocking(move || run.got.recv().unwrap()).await.is_err());
    }
}

/// How fast the engine's part is. By hand:
/// cargo test --release -p ps5upload-engine --lib other_console_speed -- --ignored --nocapture
#[tokio::test(flavor = "multi_thread")]
#[ignore]
async fn other_console_speed() {
    for (what, line) in [
        ("no network at all", None),
        ("gigabit, 1 ms a call", Some(Mutex::new(Instant::now()))),
    ] {
        let data = package(512 * MIB);
        let shelf = Shelf {
            line,
            ..Default::default()
        };
        shelf.put(PATH, &data, 1);
        let (_, opened) = open_quick(&Arc::new(shelf), PATH).unwrap();
        let state = Arc::new(PkgInstallState::default());
        let (_, url) = serve(&state, opened).await;
        let began = Instant::now();
        let got = blocking(move || pull(&url, 512 * MIB)).await.unwrap();
        let s = began.elapsed().as_secs_f64();
        assert!(got == data);
        println!("{what}: {:.0} MB/s", data.len() as f64 / 1e6 / s);
    }
}
