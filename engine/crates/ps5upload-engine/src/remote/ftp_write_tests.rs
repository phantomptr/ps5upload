//! Copying many small files to an FTP server: what one file costs, and that being quick about it
//! loses nothing. Against a pretend server in this process that counts what it is asked, can answer
//! late (a round trip away), and can send its answers the way a server that never turned Nagle's
//! algorithm off does.

use std::collections::{BTreeMap, BTreeSet};
use std::io::{Read, Write};
use std::net::{TcpListener, TcpStream};
use std::path::Path;
use std::sync::atomic::AtomicBool;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use super::ftp_fs::FtpFs;
use super::store::{conn, Protocol, Secret};
use super::{PutProgress, RemoteError, RemoteFs};
use crate::download_relay::{copy_or_move, place, ConsoleSide};

#[derive(Clone, Copy)]
struct Kind {
    /// Added before every answer.
    rtt: Duration,
    /// Answers go out at once. Without it a second one waits until the first is acknowledged,
    /// which the other side puts off for 40 ms.
    nodelay: bool,
    mlsd: bool,
    probes: Probes,
    /// Names that differ only in capital letters are one file.
    caseless: bool,
    tls: bool,
}

/// What SIZE and MDTM are good for.
#[derive(Clone, Copy, PartialEq)]
enum Probes {
    Answer,
    Unknown,
    /// 550 for every file, there or not.
    Refuse,
}

const PLAIN: Kind = Kind {
    rtt: Duration::ZERO,
    nodelay: true,
    mlsd: true,
    probes: Probes::Answer,
    caseless: false,
    tls: false,
};

#[derive(Default)]
struct Held {
    files: BTreeMap<String, Vec<u8>>,
    dirs: BTreeSet<String>,
    commands: BTreeMap<String, usize>,
    controls: usize,
    /// Control connections open now, and the most there were at once.
    open: usize,
    most: usize,
    /// Every rename of a file: the new name, and how many bytes got it.
    renames: Vec<(String, usize)>,
    /// The control connection is closed instead of the next answer to this command.
    hang_up_on: Option<&'static str>,
}

impl Held {
    fn key(&self, kind: Kind, path: &str) -> Option<String> {
        self.files
            .keys()
            .find(|k| *k == path || (kind.caseless && k.eq_ignore_ascii_case(path)))
            .cloned()
    }

    fn asked(&self, command: &str) -> usize {
        self.commands.get(command).copied().unwrap_or(0)
    }

    fn all(&self) -> usize {
        self.commands.values().sum()
    }
}

struct Server {
    port: u16,
    kind: Kind,
    held: Arc<Mutex<Held>>,
}

trait Wire: Read + Write + Send {
    /// What is said before the connection is closed.
    fn bye(&mut self) {}
}
impl Wire for TcpStream {}
impl Wire for rustls::StreamOwned<rustls::ServerConnection, TcpStream> {
    fn bye(&mut self) {
        self.conn.send_close_notify();
        let _ = self.flush();
    }
}

fn tls_config() -> Arc<rustls::ServerConfig> {
    let key = rcgen::KeyPair::generate().unwrap();
    let cert = rcgen::CertificateParams::new(vec!["localhost".to_string()])
        .unwrap()
        .self_signed(&key)
        .unwrap();
    let key = rustls::pki_types::PrivateKeyDer::Pkcs8(key.serialize_der().into());
    let config = rustls::ServerConfig::builder_with_provider(Arc::new(crate::tls_provider::ring()))
        .with_protocol_versions(&[&rustls::version::TLS12])
        .unwrap()
        .with_no_client_auth()
        .with_single_cert(vec![cert.der().clone()], key)
        .unwrap();
    Arc::new(config)
}

fn secured(config: &Arc<rustls::ServerConfig>, sock: TcpStream) -> Box<dyn Wire> {
    let c = rustls::ServerConnection::new(Arc::clone(config)).unwrap();
    Box::new(rustls::StreamOwned::new(c, sock))
}

fn line_from(wire: &mut dyn Wire) -> Option<String> {
    let mut out = Vec::new();
    let mut b = [0u8];
    loop {
        match wire.read(&mut b) {
            Ok(1) if b[0] == b'\n' => break,
            Ok(1) => out.push(b[0]),
            _ => return None,
        }
    }
    Some(String::from_utf8(out).unwrap().trim_end().to_string())
}

impl Server {
    fn start(kind: Kind) -> Self {
        let ctl = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = ctl.local_addr().unwrap().port();
        let held = Arc::new(Mutex::new(Held::default()));
        held.lock().unwrap().dirs.insert("/".into());
        let tls = kind.tls.then(tls_config);
        let shared = Arc::clone(&held);
        // Ends with the test's process: nothing else waits for it.
        std::thread::spawn(move || {
            for sock in ctl.incoming().flatten() {
                let (held, tls) = (Arc::clone(&shared), tls.clone());
                std::thread::spawn(move || {
                    {
                        let mut h = held.lock().unwrap();
                        h.controls += 1;
                        h.open += 1;
                        h.most = h.most.max(h.open);
                    }
                    serve(kind, sock, &held, tls);
                    held.lock().unwrap().open -= 1;
                });
            }
        });
        Self { port, kind, held }
    }

    fn held(&self) -> std::sync::MutexGuard<'_, Held> {
        self.held.lock().unwrap()
    }

    /// Something else on the server's network puts a file there.
    fn put(&self, path: &str, body: &[u8]) {
        self.held().files.insert(path.into(), body.to_vec());
    }

    fn bytes(&self, path: &str) -> Option<Vec<u8>> {
        self.held().files.get(path).cloned()
    }

    async fn connect(&self) -> FtpFs {
        let tls = self.kind.tls;
        let mut c = conn("t", if tls { Protocol::Ftps } else { Protocol::Ftp });
        c.host = "127.0.0.1".into();
        c.port = self.port;
        c.user = "t".into();
        let secret = Secret::Password {
            password: "t".into(),
        };
        if tls {
            match FtpFs::connect(&c, &secret, true).await {
                Err(RemoteError::HostKey { fingerprint, .. }) => c.host_key = Some(fingerprint),
                Err(e) => panic!("{e}"),
                Ok(_) => panic!("an unknown certificate was trusted"),
            }
        }
        FtpFs::connect(&c, &secret, tls).await.unwrap()
    }

    /// Forgets what was counted so far.
    fn count_from_here(&self) {
        let mut h = self.held();
        h.commands.clear();
        h.controls = 0;
        h.renames.clear();
    }
}

fn serve(kind: Kind, sock: TcpStream, held: &Mutex<Held>, tls: Option<Arc<rustls::ServerConfig>>) {
    sock.set_nodelay(kind.nodelay).unwrap();
    let raw = sock.try_clone().unwrap();
    let mut wire: Box<dyn Wire> = Box::new(sock);
    let mut data: Option<TcpListener> = None;
    let mut cwd = "/".to_string();
    let mut from: Option<String> = None;
    let mut private = false;
    let say = |wire: &mut Box<dyn Wire>, text: &str| {
        std::thread::sleep(kind.rtt);
        let _ = wire.write_all(format!("{text}\r\n").as_bytes());
        let _ = wire.flush();
    };
    say(&mut wire, "220 ready");
    while let Some(l) = line_from(wire.as_mut()) {
        let (cmd, arg) = l.split_once(' ').unwrap_or((l.as_str(), ""));
        {
            let mut h = held.lock().unwrap();
            *h.commands.entry(cmd.to_string()).or_default() += 1;
            if h.hang_up_on == Some(cmd) {
                h.hang_up_on = None;
                let _ = raw.shutdown(std::net::Shutdown::Both);
                return;
            }
        }
        // The data connection, once the client was told to go on: it is a round trip of its own.
        let mut open = |wire: &mut Box<dyn Wire>| -> Box<dyn Wire> {
            std::thread::sleep(kind.rtt);
            let (d, _) = data.take().unwrap().accept().unwrap();
            say(wire, "150 go on");
            match &tls {
                Some(config) if private => secured(config, d),
                _ => Box::new(d),
            }
        };
        let reply = match cmd {
            "AUTH" => {
                say(&mut wire, "234 go on");
                wire = secured(tls.as_ref().unwrap(), raw.try_clone().unwrap());
                continue;
            }
            "USER" => "331 password".to_string(),
            "PASS" => "230 in".into(),
            "PROT" => {
                private = arg == "P";
                "200 fine".into()
            }
            "TYPE" | "NOOP" | "PBSZ" => "200 fine".into(),
            "PWD" => "257 \"/\" is the folder".into(),
            "FEAT" if kind.mlsd => "211-Features:\r\n MLST type*;size*;\r\n211 End".into(),
            "CWD" => {
                if held.lock().unwrap().dirs.contains(arg) {
                    cwd = arg.to_string();
                    "250 there".into()
                } else {
                    "550 no such folder".into()
                }
            }
            "PASV" => {
                let l = TcpListener::bind("127.0.0.1:0").unwrap();
                let p = l.local_addr().unwrap().port();
                data = Some(l);
                format!("227 Passive (127,0,0,1,{},{})", p / 256, p % 256)
            }
            "LIST" | "MLSD" => {
                let mut d = open(&mut wire);
                let base = format!("{}/", cwd.trim_end_matches('/'));
                let mut out = String::new();
                {
                    let h = held.lock().unwrap();
                    let inside = |p: &String| {
                        let n = p.strip_prefix(&base)?;
                        (!n.is_empty() && !n.contains('/')).then(|| n.to_string())
                    };
                    let dirs = h.dirs.iter().filter_map(inside).map(|n| (true, n, 0));
                    let files = h
                        .files
                        .iter()
                        .filter_map(|(p, b)| Some((false, inside(p)?, b.len())));
                    for (dir, name, size) in dirs.chain(files) {
                        out += &match (cmd, dir) {
                            ("MLSD", true) => format!("type=dir; {name}\r\n"),
                            ("MLSD", false) => format!("type=file;size={size}; {name}\r\n"),
                            (_, true) => format!("drwxr-xr-x 1 0 0 0 Nov 06 12:00 {name}\r\n"),
                            _ => format!("-rw-r--r-- 1 0 0 {size} Nov 06 12:00 {name}\r\n"),
                        };
                    }
                }
                let _ = d.write_all(out.as_bytes());
                let _ = d.flush();
                d.bye();
                drop(d);
                "226 done".into()
            }
            "STOR" => {
                let parent = arg.rsplit_once('/').map_or("", |(p, _)| p);
                let parent = if parent.is_empty() { "/" } else { parent };
                if !held.lock().unwrap().dirs.contains(parent) {
                    "550 no such folder".into()
                } else {
                    held.lock().unwrap().files.insert(arg.into(), Vec::new());
                    let mut d = open(&mut wire);
                    let mut buf = vec![0u8; 64 << 10];
                    while let Ok(n @ 1..) = d.read(&mut buf) {
                        let mut h = held.lock().unwrap();
                        // Removed meanwhile: a cancelled copy's.
                        if let Some(f) = h.files.get_mut(arg) {
                            f.extend_from_slice(&buf[..n]);
                        }
                    }
                    d.bye();
                    drop(d);
                    "226 done".into()
                }
            }
            "RETR" => match held.lock().unwrap().files.get(arg).cloned() {
                Some(body) => {
                    let mut d = open(&mut wire);
                    let _ = d.write_all(&body);
                    let _ = d.flush();
                    d.bye();
                    drop(d);
                    "226 done".into()
                }
                None => "550 no such file".into(),
            },
            "SIZE" | "MDTM" if kind.probes == Probes::Refuse => "550 not allowed".into(),
            "SIZE" if kind.probes == Probes::Answer => {
                let h = held.lock().unwrap();
                match h.key(kind, arg) {
                    Some(k) => format!("213 {}", h.files[&k].len()),
                    None => "550 no such file".into(),
                }
            }
            "MDTM" if kind.probes == Probes::Answer => match held.lock().unwrap().key(kind, arg) {
                Some(_) => "213 20261227120000".into(),
                None => "550 no such file".into(),
            },
            "MKD" => {
                let mut h = held.lock().unwrap();
                if !h.files.contains_key(arg) && h.dirs.insert(arg.into()) {
                    format!("257 \"{arg}\" made")
                } else {
                    "550 already there".into()
                }
            }
            "RMD" => {
                let mut h = held.lock().unwrap();
                let inside = format!("{arg}/");
                let full = h
                    .files
                    .keys()
                    .chain(&h.dirs)
                    .any(|p| p.starts_with(&inside));
                if !full && h.dirs.remove(arg) {
                    "250 gone".into()
                } else {
                    "550 no".into()
                }
            }
            "DELE" => {
                let mut h = held.lock().unwrap();
                match h.key(kind, arg).and_then(|k| h.files.remove(&k)) {
                    Some(_) => "250 gone".into(),
                    None => "550 no such file".into(),
                }
            }
            "RNFR" => {
                let h = held.lock().unwrap();
                from = h.key(kind, arg).or(h.dirs.get(arg).cloned());
                match from {
                    Some(_) => "350 and to".into(),
                    None => "550 no such file".into(),
                }
            }
            // Replaces what is there, as most servers do.
            "RNTO" => {
                let mut h = held.lock().unwrap();
                let old = from.take().unwrap();
                let parent = arg.rsplit_once('/').unwrap().0;
                if !parent.is_empty() && !h.dirs.contains(parent) {
                    "550 no such folder".into()
                } else if h.dirs.remove(&old) {
                    h.dirs.insert(arg.into());
                    "250 renamed".into()
                } else {
                    let body = h.files.remove(&old).unwrap();
                    if let Some(k) = h.key(kind, arg) {
                        h.files.remove(&k);
                    }
                    h.renames.push((arg.into(), body.len()));
                    h.files.insert(arg.into(), body);
                    "250 renamed".into()
                }
            }
            "QUIT" => {
                say(&mut wire, "221 bye");
                return;
            }
            _ => "500 what?".into(),
        };
        say(&mut wire, &reply);
    }
}

/// A console holding `files` (names in one folder, `game`), each with its own few bytes.
struct Console {
    files: usize,
}

fn name(i: usize) -> String {
    format!("f{i:05}.dat")
}

fn body(i: usize) -> Vec<u8> {
    format!("the bytes of {i} ").repeat(1 + i % 50).into_bytes()
}

impl ConsoleSide for Console {
    #[allow(clippy::type_complexity)]
    fn files(&self) -> anyhow::Result<(Vec<(String, String, u64)>, Vec<String>, Vec<String>)> {
        let files = (0..self.files)
            .map(|i| {
                let size = body(i).len() as u64;
                (
                    format!("/data/game/{}", name(i)),
                    format!("game/{}", name(i)),
                    size,
                )
            })
            .collect();
        Ok((files, vec!["game".into()], Vec::new()))
    }

    fn pull(
        &self,
        path: &str,
        staging: &Path,
        _: &ps5upload_ava1::download::Counters,
        _: &Arc<AtomicBool>,
    ) -> anyhow::Result<()> {
        let n = path.rsplit('/').next().unwrap();
        let i = n[1..6].parse().unwrap();
        std::fs::write(staging.join(n), body(i))?;
        Ok(())
    }

    fn delete(&self) -> anyhow::Result<()> {
        Ok(())
    }
}

struct Scratch(std::path::PathBuf);

impl Scratch {
    fn new() -> Self {
        let n: [u8; 8] = ava1::keys::random_bytes().unwrap();
        let hex: String = n.iter().map(|b| format!("{b:02x}")).collect();
        let p = std::env::temp_dir().join(format!("ftp-write-{hex}"));
        std::fs::create_dir_all(&p).unwrap();
        Self(p)
    }
}

impl Drop for Scratch {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

/// Copies (or moves) `n` files into `/shared` through the relay, as a job does.
fn copy(rt: &tokio::runtime::Runtime, fs: &FtpFs, n: usize, remove: bool) -> anyhow::Result<u64> {
    let tmp = Scratch::new();
    copy_or_move(
        rt.handle(),
        fs,
        None,
        &Console { files: n },
        "/shared",
        remove,
        &ps5upload_ava1::download::Counters::default(),
        &Arc::new(AtomicBool::new(false)),
        &tmp.0,
    )
}

/// `cargo nextest run -p ps5upload-engine --run-ignored all --no-capture -E 'test(ftp_small_file_cost)'`
#[test]
#[ignore = "a measurement; prints a table"]
fn ftp_small_file_cost() {
    const FILES: usize = 30;
    let rt = tokio::runtime::Runtime::new().unwrap();
    let mut cases = Vec::new();
    for nodelay in [true, false] {
        for ms in [0, 1, 10] {
            cases.push((false, nodelay, ms, 0, false));
        }
        cases.push((true, nodelay, 0, 0, false));
    }
    // A folder that holds much already, and a move (which checks every file at the end).
    cases.push((false, true, 0, 5000, false));
    cases.push((false, true, 1, 0, true));
    for (tls, nodelay, ms, there, remove) in cases {
        let server = Server::start(Kind {
            rtt: Duration::from_millis(ms),
            nodelay,
            tls,
            ..PLAIN
        });
        for i in 0..there {
            server.put(&format!("/shared/game/there{i}.dat"), b"x");
        }
        let fs = rt.block_on(server.connect());
        server.count_from_here();
        let t0 = Instant::now();
        copy(&rt, &fs, FILES, remove).unwrap();
        let took = t0.elapsed().as_secs_f64() * 1000.0 / FILES as f64;
        let h = server.held();
        println!(
            "MEASURED tls={tls} server nodelay={nodelay} delay={ms} ms, {there} files there, \
             move={remove}: {took:.1} ms and {:.1} commands per file, {} new sign-ins, {:?}",
            h.all() as f64 / FILES as f64,
            h.controls,
            h.commands
        );
    }
}

fn server_dir(server: &Server) {
    let mut h = server.held();
    h.dirs.insert("/shared".into());
    h.dirs.insert("/shared/game".into());
}

fn no_progress() -> PutProgress {
    PutProgress {
        add: Box::new(|_| {}),
        cancel: Arc::default(),
    }
}

/// Puts `body` at `path` on the server the way a copy does.
async fn put(fs: &FtpFs, path: &str, body: &[u8]) -> anyhow::Result<()> {
    let tmp = Scratch::new();
    let staged = tmp.0.join("staged");
    std::fs::write(&staged, body).unwrap();
    place(fs, &staged, path, &no_progress()).await
}

/// Every one of the `n` files is there and whole, got its name only when it was, and nothing else
/// is left.
fn all_there(server: &Server, n: usize) {
    let h = server.held();
    for i in 0..n {
        let path = format!("/shared/game/{}", name(i));
        assert_eq!(h.files.get(&path), Some(&body(i)), "{path}");
    }
    assert_eq!(h.files.len(), n, "{:?}", h.files.keys());
    for (to, size) in h.renames.iter().filter(|(to, _)| !to.ends_with("-old")) {
        let i = to.rsplit_once("/f").unwrap().1[..5].parse().unwrap();
        assert_eq!(
            *size,
            body(i).len(),
            "{to} got its name before it was whole"
        );
    }
}

/// A small file cost 15 commands, two of them listings of the whole folder.
#[test]
fn a_small_file_costs_few_commands_and_no_listing() {
    const FILES: usize = 60;
    let rt = tokio::runtime::Runtime::new().unwrap();
    for (tls, mlsd) in [(false, true), (false, false), (true, true)] {
        let server = Server::start(Kind { tls, mlsd, ..PLAIN });
        let fs = rt.block_on(server.connect());
        // The second time over the files of the first.
        for per_file in [10, 18] {
            server.count_from_here();
            copy(&rt, &fs, FILES, true).unwrap();
            all_there(&server, FILES);
            let h = server.held();
            let listings = h.asked("LIST") + h.asked("MLSD");
            assert!(listings <= 4, "{listings} listings, tls={tls} mlsd={mlsd}");
            assert!(h.all() <= FILES * per_file + 30, "{:?}", h.commands);
            // Pure-FTPd makes a client that keeps asking for folders that are not there wait.
            assert!(h.asked("CWD") <= 8, "{:?}", h.commands);
            assert_eq!(h.asked("STOR"), FILES);
            assert!(h.controls <= 1, "one more connection, for the files");
            assert_eq!(h.most, 2, "the one for commands and the one for files");
        }
    }
}

/// A server that holds an answer until the one before it was acknowledged took 124 ms over every
/// file.
#[test]
fn a_server_that_waits_for_acknowledgements_is_not_waited_for() {
    const FILES: usize = 40;
    let rt = tokio::runtime::Runtime::new().unwrap();
    let server = Server::start(Kind {
        nodelay: false,
        ..PLAIN
    });
    let fs = rt.block_on(server.connect());
    let t0 = Instant::now();
    copy(&rt, &fs, FILES, false).unwrap();
    // It was 5 s. Where no acknowledgement can be asked for, one wait of 40 ms a file is left.
    assert!(
        t0.elapsed() < Duration::from_millis(3500),
        "{:?}",
        t0.elapsed()
    );
    all_there(&server, FILES);
}

/// The same server, read from: its "done" after every file waited for its "go on" to be
/// acknowledged. Only Linux and Android can ask for that.
#[cfg(any(target_os = "linux", target_os = "android"))]
#[test]
fn reading_from_a_server_that_waits_for_acknowledgements_is_not_slow_either() {
    const FILES: usize = 60;
    let rt = tokio::runtime::Runtime::new().unwrap();
    let server = Server::start(Kind {
        nodelay: false,
        ..PLAIN
    });
    let fs = rt.block_on(server.connect());
    for n in 0..FILES {
        server.put(&format!("/{n}.dat"), format!("file {n}").as_bytes());
    }
    let t0 = Instant::now();
    rt.block_on(async {
        for n in 0..FILES {
            let f = fs.open(&format!("/{n}.dat")).await.unwrap();
            let got = f.read_at(0, 100).await.unwrap();
            assert_eq!(got, format!("file {n}").as_bytes());
        }
    });
    // 40 ms a file is 2.4 s.
    let took = t0.elapsed();
    assert!(took < Duration::from_millis(1800), "{took:?}");
}

/// Servers with no SIZE, or one that says the same about every file, are listed as before.
#[test]
fn servers_that_cannot_tell_about_one_name_are_still_listed() {
    let rt = tokio::runtime::Runtime::new().unwrap();
    for probes in [Probes::Unknown, Probes::Refuse] {
        let server = Server::start(Kind { probes, ..PLAIN });
        let fs = rt.block_on(server.connect());
        copy(&rt, &fs, 5, true).unwrap();
        all_there(&server, 5);
        assert!(server.held().asked("MLSD") >= 10);
        // Put there by somebody else after the folder was last listed.
        server.put("/shared/game/new", b"theirs");
        rt.block_on(async {
            let e = fs
                .rename("/shared/game/f00000.dat", "/shared/game/new")
                .await;
            assert!(matches!(e, Err(RemoteError::Exists(_))), "{e:?}");
        });
        assert_eq!(server.bytes("/shared/game/new").unwrap(), b"theirs");
    }
}

/// A rename on FTP replaces what is there, so a name somebody else took since the folder was
/// last listed must be seen, whatever its capital letters.
#[tokio::test]
async fn a_name_taken_meanwhile_is_never_replaced() {
    for (caseless, theirs) in [(false, "/shared/game/new"), (true, "/shared/game/NEW")] {
        let server = Server::start(Kind { caseless, ..PLAIN });
        server_dir(&server);
        let fs = server.connect().await;
        for i in 0..3 {
            put(&fs, &format!("/shared/game/{i}"), b"ours")
                .await
                .unwrap();
        }
        server.count_from_here();
        assert!(fs.stat_target("/shared/game/other").await.is_err());
        assert_eq!(
            server.held().asked("MLSD"),
            0,
            "the remembered listing is used"
        );
        server.held().dirs.insert("/shared/game/folder".into());
        assert!(fs.stat("/shared/game/folder").await.unwrap().is_dir);
        server.put(theirs, b"theirs");
        assert!(fs.stat(theirs).await.is_ok());
        put(&fs, "/shared/game/3", b"ours").await.unwrap();
        server.held().files.remove(theirs);
        assert!(fs.stat(theirs).await.is_err());
        server.put(theirs, b"theirs");
        let e = fs.rename("/shared/game/0", "/shared/game/new").await;
        assert!(matches!(e, Err(RemoteError::Exists(_))), "{e:?}");
        assert_eq!(server.bytes(theirs).unwrap(), b"theirs");
        assert_eq!(server.bytes("/shared/game/0").unwrap(), b"ours");
        // One of ours under other capital letters: as taken as ever.
        put(&fs, "/shared/game/Mine", b"first").await.unwrap();
        let e = fs.rename("/shared/game/0", "/shared/game/mine").await;
        assert!(matches!(e, Err(RemoteError::Exists(_))), "{e:?}");
    }
}

/// Copying over what is there replaces it, and a size is the server's word now.
#[tokio::test]
async fn a_file_already_there_is_replaced_and_its_size_is_the_one_now() {
    let server = Server::start(PLAIN);
    server_dir(&server);
    let fs = server.connect().await;
    for (body, times) in [(&b"one"[..], 2), (b"longer", 2), (b"", 1)] {
        for _ in 0..times {
            put(&fs, "/shared/game/x", body).await.unwrap();
            assert_eq!(server.bytes("/shared/game/x").unwrap(), body);
            let size = fs.file_size("/shared/game/x").await.unwrap();
            assert_eq!(size, Some(body.len() as u64));
        }
    }
    assert_eq!(server.held().files.len(), 1);
    server.put("/shared/game/x", b"changed meanwhile");
    assert_eq!(fs.file_size("/shared/game/x").await.unwrap(), Some(17));
    assert_eq!(fs.stat("/shared/game/x").await.unwrap().size, 17);
    server.held().files.clear();
    assert!(matches!(
        fs.file_size("/shared/game/x").await,
        Err(RemoteError::NotFound(_))
    ));
    assert_eq!(fs.file_size("/shared/game").await.unwrap(), None);
}

/// The control connection goes at each step of a file: nothing half is under a final name, and
/// going on over a new sign-in ends with every file.
#[test]
fn a_connection_lost_at_any_step_leaves_no_half_file() {
    let rt = tokio::runtime::Runtime::new().unwrap();
    for step in ["PASV", "STOR", "SIZE", "MDTM", "RNFR", "RNTO"] {
        let server = Server::start(PLAIN);
        server_dir(&server);
        let fs = rt.block_on(async {
            let fs = server.connect().await;
            for i in 0..3 {
                let path = format!("/shared/game/{}", name(i));
                put(&fs, &path, &body(i)).await.unwrap();
            }
            fs
        });
        server.held().hang_up_on = Some(step);
        let path = format!("/shared/game/{}", name(3));
        let lost = rt.block_on(put(&fs, &path, &body(3)));
        if lost.is_ok() {
            assert_eq!(server.bytes(&path).unwrap(), body(3), "{step}");
        } else {
            assert_eq!(server.bytes(&path), None, "{step}");
        }
        assert_eq!(server.held().hang_up_on, None, "{step} was never asked");
        let fs = rt.block_on(server.connect());
        copy(&rt, &fs, 8, true).unwrap();
        all_there(&server, 8);
    }
}

#[tokio::test]
async fn a_cancelled_file_leaves_nothing_behind() {
    let server = Server::start(PLAIN);
    server_dir(&server);
    let fs = server.connect().await;
    put(&fs, "/shared/game/small", b"small").await.unwrap();
    let tmp = Scratch::new();
    let staged = tmp.0.join("staged");
    std::fs::write(&staged, vec![7u8; 8 << 20]).unwrap();
    let cancel = Arc::new(AtomicBool::new(false));
    let set = Arc::clone(&cancel);
    let progress = PutProgress {
        add: Box::new(move |_| set.store(true, std::sync::atomic::Ordering::Relaxed)),
        cancel,
    };
    let e = place(&fs, &staged, "/shared/game/big", &progress).await;
    assert_eq!(e.unwrap_err().to_string(), "transfer_cancelled");
    let left: Vec<_> = server.held().files.keys().cloned().collect();
    assert_eq!(left, ["/shared/game/small"]);
    put(&fs, "/shared/game/big", b"the next one").await.unwrap();
}

/// The rules every server's writes keep, on each kind of FTP server.
#[tokio::test]
async fn the_write_contract_holds() {
    let kinds = [
        PLAIN,
        Kind {
            mlsd: false,
            ..PLAIN
        },
        Kind { tls: true, ..PLAIN },
        Kind {
            caseless: true,
            ..PLAIN
        },
        Kind {
            probes: Probes::Unknown,
            ..PLAIN
        },
        Kind {
            probes: Probes::Refuse,
            ..PLAIN
        },
    ];
    for kind in kinds {
        let server = Server::start(kind);
        server_dir(&server);
        let fs = server.connect().await;
        put(&fs, "/shared/a", b"abc").await.unwrap();
        put(&fs, "/shared/b", b"other").await.unwrap();
        super::contract::check_writes(&fs, "/shared").await;
    }
}

/// The same against a real server, as `ftp_meets_the_remote_contract` sets one up: files that are
/// moved there, and copied over, are there whole; prints what one took.
#[test]
#[ignore = "needs an FTP server; see ftp_meets_the_remote_contract"]
fn many_small_files_onto_a_real_server() {
    const FILES: usize = 100;
    let Ok(addr) = std::env::var("PS5UPLOAD_FTP_TEST") else {
        return;
    };
    let (host, port) = addr.split_once(':').unwrap();
    let mut c = conn("t", Protocol::Ftp);
    c.host = host.into();
    c.port = port.parse().unwrap();
    c.user = "t".into();
    let secret = Secret::Password {
        password: "t".into(),
    };
    let rt = tokio::runtime::Runtime::new().unwrap();
    let fs = rt.block_on(FtpFs::connect(&c, &secret, false)).unwrap();
    for _ in 0..2 {
        let t0 = Instant::now();
        copy(&rt, &fs, FILES, true).unwrap();
        println!("MEASURED {:?} per file", t0.elapsed() / FILES as u32);
    }
    rt.block_on(async {
        let there = fs.list("/shared/game", None).await.unwrap().entries;
        assert_eq!(there.len(), FILES, "nothing but the files is left");
        for i in 0..FILES {
            let path = format!("/shared/game/{}", name(i));
            let f = fs.open(&path).await.unwrap();
            assert_eq!(f.read_at(0, f.size()).await.unwrap(), body(i));
            fs.remove_file(&path).await.unwrap();
        }
        fs.remove_dir("/shared/game").await.unwrap();
    });
}
