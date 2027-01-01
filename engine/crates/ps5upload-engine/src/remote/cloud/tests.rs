//! The four services against stand-ins on 127.0.0.1. None was tried with a real account.

use std::io::{Read, Write};
use std::sync::atomic::{AtomicUsize, Ordering};

use serde_json::{json, Value};

use super::super::api;
use super::super::pool::{EngineConnector, Pool, Remote};
use super::super::store::{conn, test_dir, Protocol, Secret, Tokens};
use super::account::now;
use super::*;

/// One request as the stand-in saw it.
#[derive(Clone, Debug)]
struct Seen {
    method: String,
    /// Path and query.
    target: String,
    head: String,
    body: String,
}

impl Seen {
    fn path(&self) -> &str {
        self.target.split('?').next().unwrap()
    }
    fn field(&self, name: &str) -> Option<String> {
        let q = if self.body.contains('=') && !self.body.starts_with('{') {
            &self.body
        } else {
            self.target.split_once('?').map_or("", |(_, q)| q)
        };
        q.split('&')
            .filter_map(|p| p.split_once('='))
            .find(|(k, _)| *k == name)
            .map(|(_, v)| crate::remote::webdav_fs::decode_percent(&format!("{v} ")))
            .map(|v| v.trim_end().to_string())
    }
    fn header(&self, name: &str) -> Option<&str> {
        self.head
            .lines()
            .filter_map(|l| l.split_once(':'))
            .find(|(k, _)| k.eq_ignore_ascii_case(name))
            .map(|(_, v)| v.trim())
    }
    fn holds(&self, what: &str) -> bool {
        self.target.contains(what) || self.head.contains(what) || self.body.contains(what)
    }
    fn range(&self) -> (usize, usize) {
        let r = self.header("range").expect("a ranged read");
        let (a, b) = r.strip_prefix("bytes=").unwrap().split_once('-').unwrap();
        (a.parse().unwrap(), b.parse().unwrap())
    }
}

struct Out(u16, Vec<(String, String)>, Vec<u8>);

fn js(status: u16, v: Value) -> Out {
    Out(
        status,
        vec![("Content-Type".into(), "application/json".into())],
        v.to_string().into_bytes(),
    )
}

/// The part of `data` a request asks for.
fn part(r: &Seen, data: &[u8]) -> Out {
    let (a, b) = r.range();
    Out(
        206,
        vec![(
            "Content-Range".into(),
            format!("bytes {a}-{b}/{}", data.len()),
        )],
        data[a..=b].to_vec(),
    )
}

struct Fake {
    base: String,
    port: u16,
    seen: Arc<Mutex<Vec<Seen>>>,
}

impl Fake {
    fn new(answer: impl Fn(&Seen) -> Out + Send + Sync + 'static) -> Self {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let seen = Arc::new(Mutex::new(Vec::new()));
        let (log, answer) = (Arc::clone(&seen), Arc::new(answer));
        std::thread::spawn(move || {
            for s in listener.incoming() {
                let Ok(s) = s else { return };
                let (log, answer) = (Arc::clone(&log), Arc::clone(&answer));
                std::thread::spawn(move || serve(s, &log, answer.as_ref()));
            }
        });
        Self {
            base: format!("http://127.0.0.1:{port}"),
            port,
            seen,
        }
    }
    fn seen(&self) -> Vec<Seen> {
        lock(&self.seen).clone()
    }
    fn count(&self, path: &str) -> usize {
        self.seen().iter().filter(|s| s.path() == path).count()
    }
}

fn serve(mut s: std::net::TcpStream, log: &Mutex<Vec<Seen>>, answer: &dyn Fn(&Seen) -> Out) {
    let mut got = Vec::new();
    let mut piece = [0u8; 4096];
    let end = loop {
        if let Some(i) = got.windows(4).position(|w| w == b"\r\n\r\n") {
            break i;
        }
        match s.read(&mut piece) {
            Ok(n) if n > 0 => got.extend_from_slice(&piece[..n]),
            _ => return,
        }
    };
    let head = String::from_utf8_lossy(&got[..end]).to_string();
    let length = head
        .lines()
        .filter_map(|l| l.split_once(':'))
        .find(|(k, _)| k.eq_ignore_ascii_case("content-length"))
        .map_or(0, |(_, v)| v.trim().parse().unwrap());
    while got.len() < end + 4 + length {
        match s.read(&mut piece) {
            Ok(n) if n > 0 => got.extend_from_slice(&piece[..n]),
            _ => return,
        }
    }
    let mut first = head.lines().next().unwrap().split(' ');
    let r = Seen {
        method: first.next().unwrap().into(),
        target: first.next().unwrap().into(),
        body: String::from_utf8_lossy(&got[end + 4..]).to_string(),
        head,
    };
    lock(log).push(r.clone());
    let Out(status, headers, body) = answer(&r);
    let mut out = format!(
        "HTTP/1.1 {status} X\r\nContent-Length: {}\r\nConnection: close\r\n",
        body.len()
    );
    for (k, v) in headers {
        out.push_str(&format!("{k}: {v}\r\n"));
    }
    let _ = s.write_all(format!("{out}\r\n").as_bytes());
    let _ = s.write_all(&body);
}

const ACCESS: &str = "access-token-one-1111";
const REFRESH: &str = "refresh-token-one-2222";
const CLIENT_SECRET: &str = "client-secret-3333";

fn tokens(expires_in: i64) -> Tokens {
    Tokens {
        access: ACCESS.into(),
        refresh: REFRESH.into(),
        expires_at: now() + expires_in,
        account: None,
    }
}

fn remote() -> Remote {
    let store = Arc::new(Store::open(&test_dir()).unwrap());
    Remote {
        pool: Arc::new(Pool::new(Box::new(EngineConnector {
            store: Arc::clone(&store),
        }))),
        store,
    }
}

/// A saved connection to the stand-in; its ID.
fn add(r: &Remote, p: Protocol, fake: &Fake, t: Option<Tokens>) -> String {
    add_with(r, p, fake, t, "client-id")
}

/// [`add`], with a client ID of its own.
fn add_with(r: &Remote, p: Protocol, fake: &Fake, t: Option<Tokens>, client_id: &str) -> String {
    let mut c = conn("Drive", p);
    c.host = fake.base.clone();
    c.user = client_id.into();
    c.share = "MyApp".into();
    let secret = Secret::Cloud {
        client_secret: CLIENT_SECRET.into(),
        tokens: t,
        ended: false,
    };
    r.store.add(c, secret).unwrap().conn.id
}

async fn fs(r: &Remote, id: &str) -> Arc<dyn RemoteFs> {
    r.pool.fs(&r.store, id).await.unwrap()
}

async fn body(resp: axum::response::Response) -> Value {
    let b = axum::body::to_bytes(resp.into_body(), 1 << 20)
        .await
        .unwrap();
    serde_json::from_slice(&b).unwrap()
}

/// What the log was told about the drive `id`: each line after its level.
fn logged(r: &Remote, id: &str) -> Vec<String> {
    r.store.cloud(id).seen.lines()
}

/// A line about the drive `id` of `service`, as [`logged`] gives it.
fn line(level: &str, service: &str, id: &str, text: &str) -> String {
    format!("{level} remote {service} #{}: {text}", &id[id.len() - 4..])
}

/// [`logged`], once a line with `what` in it is there: what is told the service after the answer
/// to the app is written when its own answer has come.
async fn logged_with(r: &Remote, id: &str, what: &str) -> Vec<String> {
    for _ in 0..400 {
        let lines = logged(r, id);
        if lines.iter().any(|l| l.contains(what)) {
            return lines;
        }
        tokio::time::sleep(Duration::from_millis(5)).await;
    }
    panic!("the log never said {what}: {:?}", logged(r, id));
}

fn sign_in_of(r: &Remote, id: &str) -> &'static str {
    let v = r.store.list().into_iter().find(|v| v.conn.id == id);
    v.unwrap().cloud.unwrap().sign_in
}

/// The sign-in's status once it is no longer waiting.
async fn settled(r: &Remote, id: &str) -> Value {
    for _ in 0..2000 {
        let v = body(api::sign_in_status(r, id)).await;
        if v["status"] != "waiting" {
            return v;
        }
        tokio::time::sleep(Duration::from_millis(5)).await;
    }
    panic!("the sign-in never ended");
}

fn new_tokens(scope: &str) -> Value {
    json!({ "access_token": "access-two", "refresh_token": "refresh-two",
            "expires_in": 3600, "scope": scope, "token_type": "Bearer" })
}

// ── Google Drive ──

const GOOGLE_READ: &str = "https://www.googleapis.com/auth/drive.readonly";
const FOLDER: &str = "application/vnd.google-apps.folder";
const SHORTCUT: &str = "application/vnd.google-apps.shortcut";

fn gfile(id: &str, name: &str, size: usize) -> Value {
    json!({ "id": id, "name": name, "mimeType": "application/octet-stream",
            "size": size.to_string(), "modifiedTime": "2026-12-30T09:00:00.000Z" })
}

const DATA: &[u8] = b"0123456789abcdefghij";

/// A drive with two pages, a shortcut to a file and one back up, a Google document, two files of
/// one name, and a folder.
fn google(r: &Seen) -> Out {
    match r.path() {
        "/token" => js(200, new_tokens(GOOGLE_READ)),
        "/drive/v3/about" => js(
            200,
            json!({ "user": { "emailAddress": "me@example.test" } }),
        ),
        "/drive/v3/files" => {
            let q = r.field("q").unwrap();
            let page = r.field("pageToken");
            if q.starts_with("'root'") && page.is_none() {
                js(
                    200,
                    json!({ "nextPageToken": "p2", "files": [
                        gfile("f1", "a.pkg", DATA.len()),
                        // Google gives its own documents a size too, and no bytes to download.
                        { "id": "d1", "name": "Notes", "size": "1024",
                          "mimeType": "application/vnd.google-apps.document" },
                        { "id": "d2", "name": "Budget", "size": "2048",
                          "mimeType": "application/vnd.google-apps.spreadsheet" },
                        gfile("f2", "same.pkg", DATA.len()),
                    ]}),
                )
            } else if q.starts_with("'root'") {
                js(
                    200,
                    json!({ "files": [
                        gfile("f3", "same.pkg", DATA.len()),
                        { "id": "dir1", "name": "Games", "mimeType": FOLDER },
                        { "id": "s1", "name": "link.pkg", "mimeType": SHORTCUT,
                          "shortcutDetails": { "targetId": "far", "targetMimeType": "application/zip" } },
                        { "id": "s3", "name": "gone.pkg", "mimeType": SHORTCUT,
                          "shortcutDetails": { "targetId": "gone", "targetMimeType": "application/zip" } },
                    ]}),
                )
            } else if q.starts_with("'dir1'") {
                js(
                    200,
                    json!({ "files": [
                        gfile("f4", "b/c.bin", DATA.len()),
                        { "id": "s2", "name": "back", "mimeType": SHORTCUT,
                          "shortcutDetails": { "targetId": "dir1", "targetMimeType": FOLDER } },
                    ]}),
                )
            } else {
                js(200, json!({ "files": [] }))
            }
        }
        "/drive/v3/files/gone" => js(404, json!({})),
        p if r.field("alt").as_deref() == Some("media") => {
            assert!(p.starts_with("/drive/v3/files/"));
            part(r, DATA)
        }
        "/drive/v3/files/far" => js(200, gfile("far", "other name", DATA.len())),
        p => panic!("asked for {p}"),
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn google_lists_in_pages_and_reads_ranges() {
    let fake = Fake::new(google);
    let r = remote();
    let id = add(&r, Protocol::Gdrive, &fake, Some(tokens(3600)));
    let fs = fs(&r, &id).await;
    let page = fs.list("/", None).await.unwrap();
    let names: Vec<&str> = page.entries.iter().map(|e| e.name.as_str()).collect();
    assert_eq!(names.len(), 5, "{names:?}");
    assert!(names.contains(&"a.pkg") && names.contains(&"link.pkg") && names.contains(&"Games"));
    // Google's own documents are no files to copy, whatever size Google gives them.
    assert!(!names.contains(&"Notes") && !names.contains(&"Budget"));
    assert_eq!(fs.stat("/Notes").await.unwrap_err().code(), "not_found");
    // Two files of one name: both can be told apart, and neither has the bare name.
    assert_eq!(names.iter().filter(|n| n.starts_with("same [")).count(), 2);
    assert!(!names.contains(&"same.pkg"));
    super::super::contract::check(fs.as_ref(), "/").await;
    // Through a folder, and a name with a slash in it.
    let f = fs.open("/Games/b\u{ff0f}c.bin").await.unwrap();
    assert_eq!(f.read_at(5, 5).await.unwrap(), b"56789");
    // The shortcut's own bytes are its target's.
    fs.open("/link.pkg")
        .await
        .unwrap()
        .read_at(0, 4)
        .await
        .unwrap();
    let far = |s: &Seen| s.path() == "/drive/v3/files/far" && s.field("alt").is_some();
    assert!(fake.seen().iter().any(far));
    // A shortcut back to a folder above it is not walked for ever.
    let walked = fs.walk("/", 1000).await.unwrap();
    assert_eq!(walked.len(), 5, "{walked:?}");
    assert!(fake
        .seen()
        .iter()
        .all(|s| s.header("authorization") == Some(&format!("Bearer {ACCESS}"))));
    // The log has what went wrong (a shortcut to nothing) and what happened for the first time:
    // no line for a read, and none for the folders listed after the first.
    let (gone, first) = (
        "find failed (try 1): not_found, HTTP 404",
        "a folder listed, 5 entries",
    );
    assert_eq!(
        logged(&r, &id),
        [
            line("info", "gdrive", &id, gone),
            line("info", "gdrive", &id, first)
        ]
    );
}

#[tokio::test(flavor = "multi_thread")]
async fn eight_reads_with_an_old_token_renew_it_once() {
    let fake = Fake::new(|r| match r.path() {
        "/token" => {
            std::thread::sleep(Duration::from_millis(30));
            js(
                200,
                json!({ "access_token": "access-two", "expires_in": 3600 }),
            )
        }
        // Only the reads are refused: listing the folder must not renew it for them.
        _ if r.field("alt").is_some() && r.header("authorization") != Some("Bearer access-two") => {
            js(401, json!({}))
        }
        _ => google(r),
    });
    let r = remote();
    // Still good by the clock: the service says no.
    let id = add(&r, Protocol::Gdrive, &fake, Some(tokens(3600)));
    let f = fs(&r, &id).await.open("/a.pkg").await.unwrap();
    let reads = (0..8).map(|i| {
        let f = Arc::clone(&f);
        tokio::spawn(async move { f.read_at(i, 4).await })
    });
    for (i, t) in reads.collect::<Vec<_>>().into_iter().enumerate() {
        assert_eq!(t.await.unwrap().unwrap(), &DATA[i..i + 4]);
    }
    assert_eq!(fake.count("/token"), 1);
    // Google sends no new refresh token: the old one stays.
    let kept = r.store.get(&id).unwrap().1;
    assert_eq!(kept.tokens().unwrap().refresh, REFRESH);
    assert_eq!(kept.tokens().unwrap().access, "access-two");
    // Eight refusals of one kind and one renewal: a line each.
    let log = logged(&r, &id);
    let said = |what: &str| log.iter().filter(|l| l.ends_with(what)).count();
    let refused = "read failed (try 1): token_refused, HTTP 401; renewing the sign-in";
    assert_eq!(said(refused), 1, "{log:?}");
    assert_eq!(said("the sign-in was renewed"), 1, "{log:?}");
}

#[tokio::test(flavor = "multi_thread")]
async fn a_withdrawn_sign_in_says_so_once_and_asks_nothing_more() {
    for (p, status, answer) in [
        (Protocol::Gdrive, 400, json!({ "error": "invalid_grant" })),
        (Protocol::Onedrive, 400, json!({ "error": "invalid_grant" })),
        (Protocol::Dropbox, 400, json!({ "error": "invalid_grant" })),
        (Protocol::Baidu, 401, json!({ "errno": 20037 })),
    ] {
        let fake = Fake::new(move |_| js(status, answer.clone()));
        let r = remote();
        let id = add(&r, p.clone(), &fake, Some(tokens(-10)));
        for _ in 0..5 {
            let v = body(api::test_saved(&r, &id).await).await;
            assert_eq!(v["ok"], false);
            assert_eq!(v["code"], "signed_out", "{p:?} {v}");
        }
        assert_eq!(fake.seen().len(), 1, "{p:?}");
        assert_eq!(sign_in_of(&r, &id), "again");
        // And after a restart.
        assert!(r.store.get(&id).unwrap().1.tokens().is_none());
        // Why it ended, once, with the service's own word or number for it.
        let service = p.cloud().unwrap().id();
        let word = match p {
            Protocol::Baidu => "HTTP 401, errno 20037",
            _ => "HTTP 400, invalid_grant",
        };
        let ended = format!("renewing the sign-in failed: signed_out, {word}; the sign-in is over");
        assert_eq!(logged(&r, &id), [line("warn", service, &id, &ended)]);
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn a_token_refused_twice_ends_the_sign_in() {
    let fake = Fake::new(|r| match r.path() {
        "/token" => js(200, new_tokens(GOOGLE_READ)),
        _ => js(401, json!({})),
    });
    let r = remote();
    let id = add(&r, Protocol::Gdrive, &fake, Some(tokens(3600)));
    let e = fs(&r, &id).await.list("/", None).await.unwrap_err();
    assert_eq!(e.code(), "signed_out");
    assert_eq!(fake.count("/drive/v3/files"), 2);
    assert_eq!(fake.count("/token"), 1);
}

#[tokio::test(flavor = "multi_thread")]
async fn an_answer_that_is_no_list_is_no_empty_folder() {
    for p in ALL {
        for status in [200, 302] {
            let fake = Fake::new(move |_| Out(status, Vec::new(), b"<html>".to_vec()));
            let r = remote();
            let id = add(&r, p.clone(), &fake, Some(tokens(3600)));
            assert!(fs(&r, &id).await.list("/", None).await.is_err(), "{p:?}");
            // What came instead, for whoever reads the report of it.
            let service = p.cloud().unwrap().id();
            let came = format!("list failed: no_list (the answer is not JSON), HTTP {status}");
            assert_eq!(logged(&r, &id), [line("warn", service, &id, &came)]);
        }
    }
    // An answer the service means well, with its files under another name.
    let fake = Fake::new(|_| js(200, json!({ "errno": 0, "entries": [] })));
    let r = remote();
    let id = add(&r, Protocol::Baidu, &fake, Some(tokens(3600)));
    assert!(fs(&r, &id).await.list("/", None).await.is_err());
    let came = "list failed: no_list (the answer has no list `list`), HTTP 200";
    assert_eq!(logged(&r, &id), [line("warn", "baidu", &id, came)]);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_renewal_that_is_not_reached_keeps_the_sign_in() {
    let fake = Fake::new(|_| js(503, json!({})));
    let r = remote();
    let id = add(&r, Protocol::Gdrive, &fake, Some(tokens(-10)));
    let e = fs(&r, &id).await.list("/", None).await.unwrap_err();
    assert_ne!(e.code(), "signed_out");
    assert_eq!(sign_in_of(&r, &id), "ok");
    // That it was the service's trouble and no end of the sign-in.
    let busy = "renewing the sign-in failed: service_trouble, HTTP 503; the sign-in is kept";
    assert_eq!(logged(&r, &id), [line("warn", "gdrive", &id, busy)]);
}

#[tokio::test(flavor = "multi_thread")]
async fn limits_are_waited_out_and_then_said() {
    let left = Arc::new(AtomicUsize::new(2));
    let n = Arc::clone(&left);
    let fake = Fake::new(move |r| {
        if n.load(Ordering::SeqCst) > 0 {
            n.fetch_sub(1, Ordering::SeqCst);
            let mut o = js(
                403,
                json!({ "error": { "errors": [{ "reason": "userRateLimitExceeded" }] } }),
            );
            o.1.push(("Retry-After".into(), "3".into()));
            return o;
        }
        google(r)
    });
    let r = remote();
    let id = add(&r, Protocol::Gdrive, &fake, Some(tokens(3600)));
    let fs = fs(&r, &id).await;
    let started = Instant::now();
    fs.list("/", None).await.unwrap();
    // Two waits of 3 (milliseconds here).
    assert!(started.elapsed() >= Duration::from_millis(6));
    // It never ends: a few tries, then plain words and no request.
    left.store(1000, Ordering::SeqCst);
    let before = fake.seen().len();
    let e = fs.list("/", None).await.unwrap_err();
    assert_eq!(e.code(), "rate_limited");
    assert!(!super::super::pool::is_transient(&e));
    assert!(fake.seen().len() - before <= 6);
    // Each kind of wait once, with how long and why, and the one that ended it.
    let limit = "rate_limited, HTTP 403, userRateLimitExceeded, Retry-After 3 s";
    assert_eq!(
        logged(&r, &id),
        [
            line(
                "info",
                "gdrive",
                &id,
                &format!("list failed (try 1): {limit}; pausing 3 s")
            ),
            line(
                "info",
                "gdrive",
                &id,
                "find failed (try 1): not_found, HTTP 404"
            ),
            line("info", "gdrive", &id, "a folder listed, 5 entries"),
            line(
                "warn",
                "gdrive",
                &id,
                &format!("list failed (try 6): {limit}; nothing is asked for 3 s")
            ),
        ]
    );
}

#[tokio::test(flavor = "multi_thread")]
async fn a_long_pause_is_said_at_once_and_kept_to() {
    let fake = Fake::new(|_| {
        let mut o = js(429, json!({}));
        o.1.push(("Retry-After".into(), "86400".into()));
        o
    });
    let r = remote();
    let id = add(&r, Protocol::Onedrive, &fake, Some(tokens(3600)));
    let fs = fs(&r, &id).await;
    for _ in 0..3 {
        let e = fs.list("/", None).await.unwrap_err();
        assert_eq!(e.code(), "rate_limited");
    }
    assert_eq!(fake.seen().len(), 1);
    // The pause, and that what was asked meanwhile was not sent: the second time counted only.
    let pause = "list failed (try 1): rate_limited, HTTP 429, Retry-After 86400 s; pausing 86400 s";
    assert_eq!(
        logged(&r, &id),
        [
            line("info", "onedrive", &id, pause),
            line("warn", "onedrive", &id, "list failed: rate_limited"),
        ]
    );
}

/// A service in trouble is asked again after longer and longer waits. The log says so once, and
/// what ended it: not every wait.
#[tokio::test(flavor = "multi_thread")]
async fn waits_that_only_grow_longer_are_one_line_in_the_log() {
    let fake = Fake::new(|_| js(500, json!({})));
    let r = remote();
    let id = add(&r, Protocol::Onedrive, &fake, Some(tokens(3600)));
    let e = fs(&r, &id).await.list("/", None).await.unwrap_err();
    assert_eq!(e.code(), "io");
    assert_eq!(fake.seen().len(), 4);
    let trouble = "service_trouble, HTTP 500";
    assert_eq!(
        logged(&r, &id),
        [
            line(
                "info",
                "onedrive",
                &id,
                &format!("list failed (try 1): {trouble}; pausing 1 s")
            ),
            line(
                "warn",
                "onedrive",
                &id,
                &format!("list failed (try 4): {trouble}")
            ),
        ]
    );
}

/// Sends one request to the port of a sign-in, as a browser would.
fn browse(port: u16, target: &str, host: &str) -> String {
    let mut s = std::net::TcpStream::connect(("127.0.0.1", port)).unwrap();
    write!(s, "GET {target} HTTP/1.1\r\nHost: {host}\r\n\r\n").unwrap();
    let mut out = String::new();
    let _ = s.read_to_string(&mut out);
    out
}

fn url_field(url: &str, name: &str) -> String {
    Seen {
        method: String::new(),
        target: url.into(),
        head: String::new(),
        body: String::new(),
    }
    .field(name)
    .unwrap_or_default()
}

#[tokio::test(flavor = "multi_thread")]
async fn google_signs_in_through_the_browser_with_state_and_pkce() {
    let fake = Fake::new(google);
    let r = remote();
    let id = add(&r, Protocol::Gdrive, &fake, None);
    assert_eq!(sign_in_of(&r, &id), "none");
    let v = body(api::start_sign_in(&r, &id, "Fertig <b>", "Nicht fertig").await).await;
    assert_eq!(v["status"], "waiting");
    assert_eq!(v["kind"], "browser");
    let url = v["url"].as_str().unwrap();
    assert!(url.starts_with(&format!("{}/o/oauth2/v2/auth?", fake.base)));
    assert_eq!(url_field(url, "scope"), GOOGLE_READ);
    assert_eq!(url_field(url, "code_challenge_method"), "S256");
    let (state, back) = (url_field(url, "state"), url_field(url, "redirect_uri"));
    assert!(state.len() >= 43);
    let port: u16 = back
        .strip_prefix("http://127.0.0.1:")
        .unwrap()
        .parse()
        .unwrap();
    let here = format!("127.0.0.1:{port}");
    // None of these is the sign-in, and none of them ends it.
    for (target, host) in [
        ("/?code=evil&state=wrong".to_string(), here.as_str()),
        ("/?code=evil".to_string(), &here),
        (format!("/?code=evil&state={state}"), "evil.example"),
        (format!("/api/remote/list?code=evil&state={state}"), &here),
    ] {
        assert!(browse(port, &target, host).starts_with("HTTP/1.1 404"));
    }
    assert_eq!(fake.seen().len(), 0);
    let page = browse(port, &format!("/?state={state}&code=4%2Fgood"), &here);
    assert!(page.starts_with("HTTP/1.1 200") && page.contains("Fertig &lt;b&gt;"));
    assert!(page.contains("default-src 'none'") && !page.contains("good"));
    let v = settled(&r, &id).await;
    assert_eq!(v, json!({ "status": "done", "account": "me@example.test" }));
    let ask = &fake.seen()[0];
    assert_eq!(ask.path(), "/token");
    assert_eq!(ask.field("code").unwrap(), "4/good");
    assert_eq!(ask.field("redirect_uri").unwrap(), back);
    assert_eq!(ask.field("client_secret").unwrap(), CLIENT_SECRET);
    // The verifier is the one the challenge was made from.
    use base64::Engine;
    use sha2::Digest;
    let hash = sha2::Sha256::digest(ask.field("code_verifier").unwrap());
    assert_eq!(
        base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(hash),
        url_field(url, "code_challenge")
    );
    // The port is gone with the sign-in, and the drive works.
    assert!(std::net::TcpStream::connect(("127.0.0.1", port)).is_err());
    assert_eq!(sign_in_of(&r, &id), "ok");
    fs(&r, &id).await.list("/", None).await.unwrap();
    // How it began and ended, and what Google says it allows.
    let log = logged(&r, &id);
    assert_eq!(
        log[..2],
        [
            line("info", "gdrive", &id, "sign-in started (loopback)"),
            line(
                "info",
                "gdrive",
                &id,
                "sign-in done (loopback); allowed: drive.readonly"
            ),
        ]
    );
    // Nothing of what went back and forth.
    for theirs in [state.as_str(), "good", &port.to_string(), "me@example.test"] {
        assert!(log.iter().all(|l| !l.contains(theirs)), "{theirs}: {log:?}");
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn google_signs_in_with_a_pasted_address() {
    let fake = Fake::new(google);
    let r = remote();
    let id = add(&r, Protocol::Gdrive, &fake, None);
    // Nothing under way.
    let v = body(api::finish_sign_in(&r, &id, "http://127.0.0.1:1/?code=a&state=b").await).await;
    assert_eq!(v["code"], "expired");
    let v = body(api::start_sign_in(&r, &id, "", "").await).await;
    let state = url_field(v["url"].as_str().unwrap(), "state");
    for wrong in ["", "nonsense", "http://127.0.0.1:1/?code=a&state=b"] {
        let v = body(api::finish_sign_in(&r, &id, wrong).await).await;
        assert_eq!(v["code"], "wrong_address", "{wrong}");
    }
    assert_eq!(fake.seen().len(), 0);
    let good = format!(" http://127.0.0.1:1/?state={state}&code=good&scope=x \n");
    let v = body(api::finish_sign_in(&r, &id, &good).await).await;
    assert_eq!(v["status"], "done");
    // A code works once: the same address again asks nothing.
    let v = body(api::finish_sign_in(&r, &id, &good).await).await;
    assert_eq!(v["code"], "expired");
    assert_eq!(fake.count("/token"), 1);
    // Each thing pasted that was no answer, by why, and how the sign-in ended.
    let not_taken = |why: &str| {
        let text = format!("sign-in: what was pasted is not taken: {why}");
        line("info", "gdrive", &id, &text)
    };
    assert_eq!(
        logged(&r, &id),
        [
            not_taken("expired"),
            line("info", "gdrive", &id, "sign-in started (loopback)"),
            not_taken("wrong_address"),
            not_taken("wrong_address"),
            not_taken("wrong_address"),
            line(
                "info",
                "gdrive",
                &id,
                "sign-in done (pasted); allowed: drive.readonly"
            ),
            not_taken("expired"),
        ]
    );
}

#[tokio::test(flavor = "multi_thread")]
async fn google_says_why_there_is_no_sign_in() {
    let cases: [(Out, &str, &str); 3] = [
        (
            js(401, json!({ "error": "invalid_client" })),
            "bad_key",
            "bad_key, HTTP 401, invalid_client",
        ),
        (
            js(400, json!({ "error": "redirect_uri_mismatch" })),
            "redirect_mismatch",
            "redirect_mismatch, HTTP 400, redirect_uri_mismatch",
        ),
        (
            js(200, new_tokens("https://www.googleapis.com/auth/other")),
            "permission_missing",
            "permission_missing; allowed: other",
        ),
    ];
    for (Out(status, h, b), code, in_the_log) in cases {
        let fake = Fake::new(move |_| Out(status, h.clone(), b.clone()));
        let r = remote();
        let id = add(&r, Protocol::Gdrive, &fake, None);
        let v = body(api::start_sign_in(&r, &id, "", "").await).await;
        let state = url_field(v["url"].as_str().unwrap(), "state");
        let v = body(api::finish_sign_in(&r, &id, &format!("x?state={state}&code=c")).await).await;
        assert_eq!((&v["status"], &v["code"]), (&json!("failed"), &json!(code)));
        assert_eq!(sign_in_of(&r, &id), "none");
        // With Google's own word for it, where it has one.
        let failed = format!("sign-in failed (pasted): {in_the_log}");
        assert_eq!(logged(&r, &id)[1], line("warn", "gdrive", &id, &failed));
    }
    // Refused by the person.
    let fake = Fake::new(google);
    let r = remote();
    let id = add(&r, Protocol::Gdrive, &fake, None);
    let v = body(api::start_sign_in(&r, &id, "", "").await).await;
    let state = url_field(v["url"].as_str().unwrap(), "state");
    let pasted = format!("x?state={state}&error=access_denied");
    let v = body(api::finish_sign_in(&r, &id, &pasted).await).await;
    assert_eq!(v["status"], "denied");
    assert_eq!(fake.seen().len(), 0);
    let denied = "sign-in failed (pasted): denied, access_denied";
    assert_eq!(logged(&r, &id)[1], line("warn", "gdrive", &id, denied));
}

#[tokio::test(flavor = "multi_thread")]
async fn a_cancelled_sign_in_closes_its_port_and_takes_nothing() {
    let fake = Fake::new(google);
    let r = remote();
    let id = add(&r, Protocol::Gdrive, &fake, None);
    let v = body(api::start_sign_in(&r, &id, "", "").await).await;
    let url = v["url"].as_str().unwrap().to_string();
    let port: u16 = url_field(&url, "redirect_uri")
        .rsplit(':')
        .next()
        .unwrap()
        .parse()
        .unwrap();
    api::cancel_sign_in(&r, &id);
    let v = body(api::sign_in_status(&r, &id)).await;
    assert_eq!(v, json!({ "status": "none" }));
    assert_eq!(
        logged(&r, &id),
        [
            line("info", "gdrive", &id, "sign-in started (loopback)"),
            line("info", "gdrive", &id, "sign-in stopped"),
        ]
    );
    for _ in 0..200 {
        if std::net::TcpStream::connect(("127.0.0.1", port)).is_err() {
            return;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    panic!("the port is still open");
}

/// Nobody comes back to the port and nothing is pasted: the log says how that sign-in ended.
#[tokio::test(start_paused = true)]
async fn a_sign_in_in_the_browser_that_nobody_comes_back_to_is_said_to_be_over() {
    let fake = Fake::new(|r| panic!("asked for {}", r.target));
    let r = remote();
    let id = add(&r, Protocol::Gdrive, &fake, None);
    api::start_sign_in(&r, &id, "", "").await;
    let started = line("info", "gdrive", &id, "sign-in started (loopback)");
    assert_eq!(logged(&r, &id), std::slice::from_ref(&started));
    // The clock is the test's own here: a quarter of an hour passes when nothing else is to do.
    tokio::time::sleep(Duration::from_secs(16 * 60)).await;
    let over = line("warn", "gdrive", &id, "sign-in failed (loopback): expired");
    assert_eq!(logged(&r, &id), [started, over]);
}

/// Google never redirects a download; should it, the token stays behind.
#[tokio::test(flavor = "multi_thread")]
async fn a_token_never_follows_a_redirect() {
    let other = Fake::new(|r| part(r, DATA));
    let to = format!("http://localhost:{}/bytes", other.port);
    let fake = Fake::new(move |r| match r.field("alt") {
        Some(_) => Out(302, vec![("Location".into(), to.clone())], Vec::new()),
        None => google(r),
    });
    let r = remote();
    let id = add(&r, Protocol::Gdrive, &fake, Some(tokens(3600)));
    let f = fs(&r, &id).await.open("/a.pkg").await.unwrap();
    assert_eq!(f.read_at(2, 3).await.unwrap(), b"234");
    let seen = other.seen();
    assert_eq!(seen.len(), 1);
    assert!(!seen[0].holds(ACCESS) && seen[0].header("authorization").is_none());
    // Where the file came from, by its server and nothing more of the address.
    let from = "files are read from http://localhost, without encryption";
    assert_eq!(logged(&r, &id)[2..], [line("warn", "gdrive", &id, from)]);
}

// ── OneDrive ──

#[tokio::test(flavor = "multi_thread")]
async fn onedrive_lists_reads_and_renews_the_address() {
    let bytes = Fake::new(|r| match r.path() {
        "/old" => js(403, json!({})),
        _ => part(r, DATA),
    });
    let given = Arc::new(AtomicUsize::new(0));
    let (n, port) = (Arc::clone(&given), bytes.port);
    let fake = Fake::new(move |r| match r.path() {
        "/v1.0/me/drive/root/children" if r.field("page").is_none() => js(
            200,
            json!({
                "@odata.nextLink": format!("http://{}/v1.0/me/drive/root/children?page=2", r.header("host").unwrap()),
                "value": [
                    { "id": "D1", "name": "My Games", "folder": {}, "size": 5 },
                    { "id": "N1", "name": "Notebook", "package": { "type": "oneNote" } },
                    { "id": "R1", "name": "Shared", "folder": {}, "remoteItem": { "id": "x" } },
                ],
            }),
        ),
        "/v1.0/me/drive/root/children" => js(
            200,
            json!({ "value": [{ "id": "F!1", "name": "a.pkg", "file": {}, "size": DATA.len(),
                                 "lastModifiedDateTime": "2026-12-30T09:00:00Z" }] }),
        ),
        "/v1.0/me/drive/root:/My%20Games:/children" => js(200, json!({ "value": [] })),
        "/v1.0/me/drive/items/F%211" => {
            // The first address has run out by the time it is used.
            let which = ["old", "new"][n.fetch_add(1, Ordering::SeqCst).min(1)];
            js(
                200,
                json!({ "id": "F!1", "size": DATA.len(),
                        "@microsoft.graph.downloadUrl": format!("http://localhost:{port}/{which}") }),
            )
        }
        p => panic!("asked for {p}"),
    });
    let r = remote();
    let id = add(&r, Protocol::Onedrive, &fake, Some(tokens(3600)));
    let fs = fs(&r, &id).await;
    let names: Vec<_> = fs.list("/", None).await.unwrap().entries;
    let names: Vec<_> = names.iter().map(|e| e.name.as_str()).collect();
    assert_eq!(names, ["My Games", "a.pkg"]);
    assert!(fs.list("/My Games", None).await.unwrap().entries.is_empty());
    let f = fs.open("/a.pkg").await.unwrap();
    // An address just given that is refused is said, not asked for again and again.
    assert!(f.read_at(0, 4).await.is_err());
    assert_eq!(given.load(Ordering::SeqCst), 1);
    assert_eq!(f.read_at(3, 4).await.unwrap(), b"3456");
    assert_eq!(f.read_at(0, 2).await.unwrap(), b"01");
    // One address for all reads, and no token there.
    assert_eq!(given.load(Ordering::SeqCst), 2);
    assert!(bytes.seen().iter().all(|s| !s.holds(ACCESS)));
    // The first folder, where the files come from, and the address that was refused.
    let from = "files are read from http://localhost, without encryption";
    let refused = "read failed (try 1): not_served, HTTP 403; left to the reader";
    assert_eq!(
        logged(&r, &id),
        [
            line("info", "onedrive", &id, "a folder listed, 2 entries"),
            line("warn", "onedrive", &id, from),
            line("info", "onedrive", &id, refused),
        ]
    );
}

#[tokio::test(flavor = "multi_thread")]
async fn a_next_page_on_another_server_gets_no_token() {
    let other = Fake::new(|_| js(200, json!({ "value": [] })));
    for next in [
        format!("http://localhost:{}/v1.0/me", other.port),
        format!("http://127.0.0.1:{}/v1.0/me", other.port),
    ] {
        let host = next.split(':').take(2).collect::<Vec<_>>().join(":");
        let fake = Fake::new(move |_| js(200, json!({ "@odata.nextLink": next, "value": [] })));
        let r = remote();
        let id = add(&r, Protocol::Onedrive, &fake, Some(tokens(3600)));
        assert!(fs(&r, &id).await.list("/", None).await.is_err());
        // Which server it was, for whoever reads the report: not the address.
        let refused = format!(
            "list failed: refused (the service pointed to a server that is not its own); the \
             address leads to {host}"
        );
        assert_eq!(logged(&r, &id), [line("warn", "onedrive", &id, &refused)]);
    }
    assert!(other.seen().is_empty());
}

/// Answers each question for a token with the next of `answers`, the last one again and again.
fn device(answers: Vec<Out>, start: Value) -> Fake {
    let at = AtomicUsize::new(0);
    Fake::new(move |r| {
        if r.path().ends_with("/devicecode") || r.path().ends_with("/device/code") {
            return js(200, start.clone());
        }
        if r.path().ends_with("/token") {
            let i = at.fetch_add(1, Ordering::SeqCst).min(answers.len() - 1);
            let Out(s, h, b) = &answers[i];
            return Out(*s, h.clone(), b.clone());
        }
        js(
            200,
            json!({ "owner": { "user": { "displayName": "Me" } }, "netdisk_name": "Me" }),
        )
    })
}

fn onedrive_code(expires_in: u64) -> Value {
    json!({ "device_code": "device-code-4444", "user_code": "ABCD-EFGH", "interval": 5,
            "verification_uri": "https://www.microsoft.com/link", "expires_in": expires_in })
}

#[tokio::test(flavor = "multi_thread")]
async fn onedrive_waits_for_the_code_to_be_entered() {
    let e = |w: &str| js(400, json!({ "error": w }));
    let fake = device(
        vec![
            e("authorization_pending"),
            e("slow_down"),
            js(200, new_tokens("Files.Read")),
        ],
        onedrive_code(900),
    );
    let r = remote();
    let id = add(&r, Protocol::Onedrive, &fake, None);
    let v = body(api::start_sign_in(&r, &id, "", "").await).await;
    assert_eq!(v["user_code"], "ABCD-EFGH");
    assert_eq!(v["url"], "https://www.microsoft.com/link");
    assert_eq!((&v["kind"], &v["paste"]), (&json!("code"), &json!(false)));
    assert!(!v.to_string().contains("device-code"));
    let v = settled(&r, &id).await;
    assert_eq!(v, json!({ "status": "done", "account": "Me" }));
    assert_eq!(fake.count("/common/oauth2/v2.0/token"), 3);
    let first = &fake.seen()[0];
    assert_eq!(first.field("scope").unwrap(), "Files.Read offline_access");
    // A public client has no secret, even when one was saved by hand.
    assert_eq!(sign_in_of(&r, &id), "ok");
    // The times Microsoft gave, and how it ended: neither code.
    assert_eq!(
        logged(&r, &id),
        [
            line(
                "info",
                "onedrive",
                &id,
                "sign-in: the code is good for 900 s and asked about every 5 s"
            ),
            line("info", "onedrive", &id, "sign-in started (device code)"),
            line(
                "info",
                "onedrive",
                &id,
                "sign-in done (device code); allowed: Files.Read"
            ),
        ]
    );
}

/// The wrong ID pasted first, the sign-in fails, the ID is corrected: OneDrive has no secret to send
/// along, and the sign-in at Microsoft that follows has to be kept.
#[tokio::test(flavor = "multi_thread")]
async fn onedrive_signs_in_after_its_client_id_was_corrected() {
    let fake = device(vec![js(200, new_tokens("Files.Read"))], onedrive_code(900));
    let r = remote();
    let mut c = conn("Drive", Protocol::Onedrive);
    c.host = fake.base.clone();
    c.user = "a-wrong-id".into();
    let none = Secret::Cloud {
        client_secret: String::new(),
        tokens: None,
        ended: false,
    };
    let id = r.store.add(c.clone(), none).unwrap().conn.id;
    c.user = "the-right-id".into();
    r.store.update(&id, c, None).unwrap();
    api::start_sign_in(&r, &id, "", "").await;
    let v = settled(&r, &id).await;
    assert_eq!(v, json!({ "status": "done", "account": "Me" }));
    assert_eq!(sign_in_of(&r, &id), "ok");
    assert_eq!(fake.seen()[0].field("client_id").unwrap(), "the-right-id");
}

/// Google's and Baidu's apps have a secret: without it the service refuses in words of its own,
/// after the person has gone through its pages.
#[tokio::test(flavor = "multi_thread")]
async fn a_sign_in_without_the_apps_secret_says_so_before_anything_is_asked() {
    for p in [Protocol::Gdrive, Protocol::Baidu] {
        let fake = Fake::new(|r| panic!("asked for {}", r.target));
        let r = remote();
        let id = add(&r, p.clone(), &fake, None);
        // The client ID was changed and no secret typed: the other app's secret went with it.
        let mut c = r.store.get(&id).unwrap().0;
        c.user = "another-id".into();
        r.store.update(&id, c, None).unwrap();
        let v = body(api::start_sign_in(&r, &id, "", "").await).await;
        assert_eq!(v["code"], "key_missing", "{p:?} {v}");
        assert!(fake.seen().is_empty());
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn a_device_sign_in_ends_when_refused_or_too_late() {
    let e = |w: &str| js(400, json!({ "error": w }));
    let off = json!({ "error": "invalid_client",
                      "error_description": "AADSTS7000218: the body must contain client_secret" });
    let off_said = "public_client_off, HTTP 401, invalid_client AADSTS7000218";
    for (answer, lasts, status, code, asked, in_the_log) in [
        (
            e("authorization_declined"),
            900,
            "denied",
            "denied",
            1,
            "denied, HTTP 400, authorization_declined",
        ),
        (
            e("expired_token"),
            900,
            "expired",
            "expired",
            1,
            "expired, HTTP 400, expired_token",
        ),
        // Nobody came: 30 seconds, one question every 5.
        (
            e("authorization_pending"),
            30,
            "expired",
            "expired",
            5,
            "expired",
        ),
        (
            js(401, off),
            900,
            "failed",
            "public_client_off",
            1,
            off_said,
        ),
    ] {
        let fake = device(vec![answer], onedrive_code(lasts));
        let r = remote();
        let id = add(&r, Protocol::Onedrive, &fake, None);
        api::start_sign_in(&r, &id, "", "").await;
        let v = settled(&r, &id).await;
        assert_eq!((&v["status"], &v["code"]), (&json!(status), &json!(code)));
        tokio::time::sleep(Duration::from_millis(60)).await;
        assert_eq!(fake.count("/common/oauth2/v2.0/token"), asked, "{code}");
        // How it ended, in Microsoft's own word and number.
        let failed = format!("sign-in failed (device code): {in_the_log}");
        assert_eq!(
            logged(&r, &id)[2..],
            [line("warn", "onedrive", &id, &failed)]
        );
    }
}

/// A service that answers the first request for a code another way than its pages describe: the
/// log says what the answer lacks, and what the service said.
#[tokio::test(flavor = "multi_thread")]
async fn a_code_that_cannot_be_asked_for_says_what_the_answer_lacks() {
    let cases = [
        (
            js(
                200,
                json!({ "device_code": "device-code-4444", "verification_url": "http://x.test" }),
            ),
            "refused, HTTP 200; the answer has no user_code, no https page to enter it on",
        ),
        (
            js(
                400,
                json!({ "error": "invalid_client", "error_description": "unknown client id" }),
            ),
            "bad_key, HTTP 400, invalid_client; the answer has no device_code, no user_code, no \
             https page to enter it on",
        ),
    ];
    for (Out(status, h, b), in_the_log) in cases {
        let fake = Fake::new(move |_| Out(status, h.clone(), b.clone()));
        let r = remote();
        let id = add(&r, Protocol::Baidu, &fake, None);
        let v = body(api::start_sign_in(&r, &id, "", "").await).await;
        assert!(v["code"].is_string(), "{v}");
        let failed = format!("sign-in could not start (device code): {in_the_log}");
        assert_eq!(logged(&r, &id), [line("warn", "baidu", &id, &failed)]);
    }
    // Not reached at all: in the words of this program, which name no address.
    let gone = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let fake = Fake {
        base: format!("http://127.0.0.1:{}", gone.local_addr().unwrap().port()),
        port: 0,
        seen: Arc::default(),
    };
    drop(gone);
    let r = remote();
    let id = add(&r, Protocol::Baidu, &fake, None);
    let v = body(api::start_sign_in(&r, &id, "", "").await).await;
    assert_eq!(v["code"], "not_reachable", "{v}");
    let failed = "sign-in could not start (device code): not_reachable (Can't reach Baidu Pan)";
    assert_eq!(logged(&r, &id), [line("warn", "baidu", &id, failed)]);
}

// ── Baidu Pan ──

/// Baidu with one folder of 130 files; `n` counts the requests for addresses.
fn baidu(r: &Seen, bytes_port: u16) -> Out {
    assert_eq!(r.header("user-agent"), Some("pan.baidu.com"), "{r:?}");
    if r.path().starts_with("/dlink/") {
        return Out(
            302,
            vec![(
                "Location".into(),
                format!("http://localhost:{bytes_port}/bytes"),
            )],
            Vec::new(),
        );
    }
    let host = r.header("host").unwrap();
    match (r.path(), r.field("method").as_deref()) {
        ("/rest/2.0/xpan/file", Some("list")) => {
            let dir = r.field("dir").unwrap();
            assert!(dir == "/apps/MyApp" || dir.starts_with("/apps/MyApp/"));
            if dir != "/apps/MyApp" {
                return js(200, json!({ "errno": -9 }));
            }
            let list: Vec<Value> = (0..130)
                .map(|i| {
                    json!({ "fs_id": 1000 + i, "server_filename": format!("f{i:03}.pkg"),
                            "isdir": 0, "size": DATA.len(), "server_mtime": 1_790_000_000 })
                })
                .collect();
            js(200, json!({ "errno": 0, "list": list }))
        }
        ("/rest/2.0/xpan/multimedia", Some("filemetas")) => {
            let ids: Vec<u64> = serde_json::from_str(&r.field("fsids").unwrap()).unwrap();
            assert!(ids.len() <= 100);
            let list: Vec<Value> = ids
                .iter()
                .map(|i| json!({ "fs_id": i, "dlink": format!("http://{host}/dlink/{i}?sign=presigned-5555") }))
                .collect();
            js(200, json!({ "errno": 0, "list": list }))
        }
        (p, m) => panic!("asked for {p} {m:?}"),
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn baidu_reads_a_whole_folder_with_few_requests() {
    let bytes = Fake::new(|r| part(r, DATA));
    let port = bytes.port;
    let fake = Fake::new(move |r| baidu(r, port));
    let r = remote();
    let id = add(&r, Protocol::Baidu, &fake, Some(tokens(30 * 86400)));
    let fs1 = fs(&r, &id).await;
    let page = fs1.list("/", None).await.unwrap();
    assert_eq!(page.entries.len(), 130);
    let api = |f: &Fake| {
        f.seen()
            .iter()
            .filter(|s| s.path().starts_with("/rest/"))
            .count()
    };
    // Opening the folder again, looking at files, signing in anew: from what is known.
    r.pool.invalidate(&id);
    let fs = fs(&r, &id).await;
    fs.list("/", None).await.unwrap();
    fs.check("/").await.unwrap();
    for i in 0..60 {
        let f = fs.open(&format!("/f{i:03}.pkg")).await.unwrap();
        assert_eq!(f.read_at(1, 3).await.unwrap(), b"123");
        assert_eq!(f.read_at(4, 3).await.unwrap(), b"456");
    }
    assert_eq!(api(&fake), 2, "one listing, one request for addresses");
    // The token goes to Baidu, not on to where Baidu sends the reader.
    assert!(fake
        .seen()
        .iter()
        .all(|s| s.field("access_token").as_deref() == Some(ACCESS)));
    assert!(bytes.seen().iter().all(|s| !s.holds(ACCESS)));
    assert_eq!(bytes.seen()[0].header("user-agent"), Some("pan.baidu.com"));
    // Only when the person asks for it anew.
    let path = format!("remote://{id}/");
    api::list_dir(&r, &path, None, false).await;
    assert_eq!(api(&fake), 2);
    api::list_dir(&r, &path, None, true).await;
    assert_eq!(api(&fake), 3);
    // 120 reads and three listings: the first folder's size, and where the files come from, once.
    let from = "files are read from http://localhost, without encryption";
    assert_eq!(
        logged(&r, &id),
        [
            line("info", "baidu", &id, "a folder listed, 130 entries"),
            line("warn", "baidu", &id, from),
        ]
    );
    // What the bug report shows of it: when it last answered and how much was asked of Baidu.
    let report = api::diag_of(&r)["connections"][0].take();
    assert_eq!(report["cloud"]["requests_last_hour"], 3, "{report}");
    assert_eq!(report["cloud"]["last_error"], Value::Null, "{report}");
    assert!(report["cloud"]["last_ok_ms"].as_u64().is_some(), "{report}");
}

#[tokio::test(flavor = "multi_thread")]
async fn baidu_gets_a_new_address_when_the_old_one_ran_out() {
    let bytes = Fake::new(|r| part(r, DATA));
    let port = bytes.port;
    let dead = Arc::new(AtomicBool::new(false));
    let d = Arc::clone(&dead);
    let fake = Fake::new(move |r| {
        if r.path().starts_with("/dlink/") && d.swap(false, Ordering::SeqCst) {
            return js(200, json!({ "errno": 31360, "request_id": 1 }));
        }
        baidu(r, port)
    });
    let r = remote();
    let id = add(&r, Protocol::Baidu, &fake, Some(tokens(30 * 86400)));
    let fs = fs(&r, &id).await;
    let read = |fs: Arc<dyn RemoteFs>| async move {
        let f = fs.open("/f000.pkg").await?;
        f.read_at(0, 4).await
    };
    read(Arc::clone(&fs)).await.unwrap();
    assert_eq!(fake.count("/rest/2.0/xpan/multimedia"), 1);
    dead.store(true, Ordering::SeqCst);
    assert_eq!(read(fs).await.unwrap(), b"0123");
    assert_eq!(fake.count("/rest/2.0/xpan/multimedia"), 2);
    // It cost a request of the hour's ten: said, with Baidu's number.
    let over = "read failed: address_over, HTTP 200, errno 31360; asking for a new address";
    assert_eq!(logged(&r, &id)[2..], [line("info", "baidu", &id, over)]);
}

#[tokio::test(flavor = "multi_thread")]
async fn baidus_limit_is_said_and_not_tried_again() {
    let fake = Fake::new(|_| js(200, json!({ "errno": 20012, "errmsg": "hit" })));
    let r = remote();
    let id = add(&r, Protocol::Baidu, &fake, Some(tokens(30 * 86400)));
    // Through the pool, which tries a dropped connection again.
    let v = body(api::list_dir(&r, &format!("remote://{id}/"), None, true).await).await;
    assert_eq!(v["code"], "rate_limited");
    assert!(v["error"].as_str().unwrap().contains("in an hour"));
    assert_eq!(fake.seen().len(), 1);
    let limit =
        "list failed (try 1): rate_limited, HTTP 200, errno 20012; nothing is asked for 60 s";
    assert_eq!(logged(&r, &id), [line("warn", "baidu", &id, limit)]);
}

#[tokio::test(flavor = "multi_thread")]
async fn baidus_limit_does_not_end_a_download() {
    let bytes = Fake::new(|r| part(r, DATA));
    let port = bytes.port;
    let full = Arc::new(AtomicBool::new(false));
    let l = Arc::clone(&full);
    let fake = Fake::new(move |r| {
        if r.path().starts_with("/rest/") && l.load(Ordering::SeqCst) {
            return js(200, json!({ "errno": 20012 }));
        }
        baidu(r, port)
    });
    let r = remote();
    let id = add(&r, Protocol::Baidu, &fake, Some(tokens(30 * 86400)));
    let fs = fs(&r, &id).await;
    let f = fs.open("/f000.pkg").await.unwrap();
    f.read_at(0, 4).await.unwrap();
    full.store(true, Ordering::SeqCst);
    fs.forget_listing("/").await;
    assert_eq!(fs.list("/", None).await.unwrap_err().code(), "rate_limited");
    assert_eq!(f.read_at(4, 4).await.unwrap(), b"4567");
}

#[tokio::test(flavor = "multi_thread")]
async fn baidu_never_asks_outside_the_apps_folder() {
    let fake = Fake::new(|r| baidu(r, 1));
    let r = remote();
    let id = add(&r, Protocol::Baidu, &fake, Some(tokens(30 * 86400)));
    let fs = fs(&r, &id).await;
    for p in ["/..", "/../Other", "/a/../../b", ".."] {
        assert!(matches!(
            fs.list(p, None).await,
            Err(RemoteError::BadPath(_))
        ));
    }
    assert!(fake.seen().is_empty());
}

#[tokio::test(flavor = "multi_thread")]
async fn baidus_refresh_token_is_used_once_and_the_new_one_saved_first() {
    let bytes = Fake::new(|r| part(r, DATA));
    let port = bytes.port;
    let dir = test_dir();
    let store = Arc::new(Store::open(&dir).unwrap());
    let fake = Fake::new(move |r| {
        if r.path() == "/xpan/oauth/refreshtoken" {
            std::thread::sleep(Duration::from_millis(30));
            return js(
                200,
                json!({ "errno": 0, "access_token": "access-two", "refresh_token": "refresh-two",
                        "expires_in": 2_592_000 }),
            );
        }
        baidu(r, port)
    });
    let r = Remote {
        pool: Arc::new(Pool::new(Box::new(EngineConnector {
            store: Arc::clone(&store),
        }))),
        store,
    };
    let id = add(&r, Protocol::Baidu, &fake, Some(tokens(30 * 86400)));
    let fs = fs(&r, &id).await;
    // Everything known, so that only the token stands before the reads.
    let first = fs.open("/f000.pkg").await.unwrap();
    first.read_at(0, 1).await.unwrap();
    r.store
        .set_tokens(&id, None, Some(tokens(-10)), false)
        .unwrap();
    let mut all = Vec::new();
    for i in 1..7 {
        let f = fs.open(&format!("/f00{i}.pkg")).await.unwrap();
        all.push(tokio::spawn(async move { f.read_at(0, 4).await }));
    }
    for t in all {
        assert_eq!(t.await.unwrap().unwrap(), b"0123");
    }
    let asked: Vec<_> = fake
        .seen()
        .into_iter()
        .filter(|s| s.path() == "/xpan/oauth/refreshtoken")
        .collect();
    assert_eq!(asked.len(), 1);
    // In the body, not in the address.
    assert_eq!(asked[0].method, "POST");
    assert!(asked[0].body.contains(REFRESH) && !asked[0].target.contains(REFRESH));
    // What a restart finds.
    let again = Store::open(&dir).unwrap().get(&id).unwrap().1;
    assert_eq!(again.tokens().unwrap().refresh, "refresh-two");
}

/// Baidu's old refresh token is used up by then: a full disk must not cost the sign-in.
#[cfg(unix)]
#[tokio::test(flavor = "multi_thread")]
async fn a_renewed_sign_in_that_cannot_be_written_goes_on_and_is_written_later() {
    use std::os::unix::fs::PermissionsExt;
    let dir = test_dir();
    let store = Arc::new(Store::open(&dir).unwrap());
    let r = Remote {
        pool: Arc::new(Pool::new(Box::new(EngineConnector {
            store: Arc::clone(&store),
        }))),
        store,
    };
    let fake = Fake::new(|r| {
        if r.path() == "/xpan/oauth/refreshtoken" {
            return js(
                200,
                json!({ "errno": 0, "access_token": "access-two", "refresh_token": "refresh-two",
                        "expires_in": 2_592_000 }),
            );
        }
        baidu(r, 1)
    });
    let id = add(&r, Protocol::Baidu, &fake, Some(tokens(-10)));
    let fs = fs(&r, &id).await;
    let mode = |m| std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(m)).unwrap();
    mode(0o500);
    if std::fs::write(dir.join("probe"), b"").is_ok() {
        // Run by root, whom no folder refuses.
        mode(0o700);
        return;
    }
    let listed = fs.list("/", None).await;
    mode(0o700);
    listed.unwrap();
    let held = || {
        r.store
            .get(&id)
            .unwrap()
            .1
            .tokens()
            .unwrap()
            .refresh
            .clone()
    };
    assert_eq!(held(), "refresh-two");
    let on_disk = || Store::open(&dir).unwrap().get(&id).unwrap().1;
    assert_eq!(on_disk().tokens().unwrap().refresh, REFRESH);
    // Any other change writes it.
    r.store
        .add(conn("NAS", Protocol::Smb), Secret::None)
        .unwrap();
    assert_eq!(on_disk().tokens().unwrap().refresh, "refresh-two");
}

/// A page closed while the pasted code is exchanged: the code is used up, so the sign-in ends well.
#[tokio::test(flavor = "multi_thread")]
async fn a_pasted_sign_in_ends_even_when_its_page_is_gone() {
    let fake = Fake::new(|r| {
        std::thread::sleep(Duration::from_millis(80));
        google(r)
    });
    let r = Arc::new(remote());
    let id = add(&r, Protocol::Gdrive, &fake, None);
    let v = body(api::start_sign_in(&r, &id, "", "").await).await;
    let state = url_field(v["url"].as_str().unwrap(), "state");
    let pasted = format!("http://127.0.0.1:1/?state={state}&code=good");
    let (r2, id2) = (Arc::clone(&r), id.clone());
    let page = tokio::spawn(async move { api::finish_sign_in(&r2, &id2, &pasted).await.status() });
    while fake.seen().is_empty() {
        tokio::time::sleep(Duration::from_millis(2)).await;
    }
    page.abort();
    for _ in 0..1000 {
        if sign_in_of(&r, &id) == "ok" {
            return;
        }
        tokio::time::sleep(Duration::from_millis(5)).await;
    }
    panic!("the sign-in was lost");
}

/// A reader that goes away in the middle of a renewal must not take Baidu's only token along.
#[tokio::test(flavor = "multi_thread")]
async fn a_renewal_ends_even_when_its_reader_is_gone() {
    let fake = Fake::new(|_| {
        std::thread::sleep(Duration::from_millis(80));
        js(
            200,
            json!({ "errno": 0, "access_token": "access-two", "refresh_token": "refresh-two" }),
        )
    });
    let r = remote();
    let id = add(&r, Protocol::Baidu, &fake, Some(tokens(-10)));
    let fs = fs(&r, &id).await;
    let reader = tokio::spawn(async move { fs.list("/", None).await });
    while fake.seen().is_empty() {
        tokio::time::sleep(Duration::from_millis(2)).await;
    }
    reader.abort();
    for _ in 0..1000 {
        if r.store.get(&id).unwrap().1.tokens().unwrap().refresh == "refresh-two" {
            return;
        }
        tokio::time::sleep(Duration::from_millis(5)).await;
    }
    panic!("the new token was lost");
}

#[tokio::test(flavor = "multi_thread")]
async fn baidu_signs_in_with_a_qr_code() {
    let fake = device(
        vec![
            js(400, json!({ "error": "authorization_pending" })),
            js(200, new_tokens("basic netdisk")),
        ],
        json!({ "device_code": "device-code-4444", "user_code": "8drp69hk", "expires_in": 300,
                "interval": 5, "verification_url": "https://openapi.baidu.com/device",
                "qrcode_url": "https://openapi.baidu.com/device/qrcode/x/8drp69hk" }),
    );
    let r = remote();
    let id = add(&r, Protocol::Baidu, &fake, None);
    let v = body(api::start_sign_in(&r, &id, "", "").await).await;
    assert_eq!(v["kind"], "qr");
    assert_eq!(
        v["qr"],
        "https://openapi.baidu.com/device?display=mobile&code=8drp69hk"
    );
    assert_eq!(settled(&r, &id).await["status"], "done");
    let seen = fake.seen();
    assert_eq!(seen[0].field("scope").unwrap(), "basic,netdisk");
    assert_eq!(seen[1].field("client_secret").unwrap(), CLIENT_SECRET);
    // What Baidu says the sign-in allows, as it spells it.
    let done = "sign-in done (device code); allowed: basic netdisk";
    assert_eq!(logged(&r, &id)[2..], [line("info", "baidu", &id, done)]);
}

/// Baidu's page lets a person leave the permission for the drive out. Every request then says -6,
/// as for a sign-in that is over, and signing in again the same way ends the same way.
#[tokio::test(flavor = "multi_thread")]
async fn baidu_says_when_the_sign_in_lacks_the_permission_for_the_drive() {
    let fake = device(
        vec![js(200, new_tokens("basic"))],
        json!({ "device_code": "device-code-4444", "user_code": "8drp69hk", "expires_in": 300,
                "interval": 5, "verification_url": "https://openapi.baidu.com/device" }),
    );
    let r = remote();
    let id = add(&r, Protocol::Baidu, &fake, None);
    api::start_sign_in(&r, &id, "", "").await;
    let v = settled(&r, &id).await;
    assert_eq!(
        (&v["status"], &v["code"]),
        (&json!("failed"), &json!("permission_missing")),
        "{v}"
    );
    assert_eq!(sign_in_of(&r, &id), "none");
    // Nothing was asked with it.
    assert!(fake.seen().iter().all(|s| !s.path().starts_with("/rest/")));
    let missing = "sign-in failed (device code): permission_missing; allowed: basic";
    assert_eq!(logged(&r, &id)[2..], [line("warn", "baidu", &id, missing)]);
}

// ── Dropbox ──

#[tokio::test(flavor = "multi_thread")]
async fn dropbox_signs_in_lists_and_reads() {
    let fake = Fake::new(|r| match r.path() {
        "/oauth2/token" => js(200, new_tokens("files.content.read")),
        "/2/users/get_current_account" => js(200, json!({ "email": "me@example.test" })),
        "/2/files/list_folder" => {
            let b: Value = serde_json::from_str(&r.body).unwrap();
            assert_eq!(b["path"], "");
            js(
                200,
                json!({ "cursor": "c1", "has_more": true, "entries": [
                    { ".tag": "folder", "id": "id:d", "name": "Games" },
                    { ".tag": "file", "id": "id:p", "name": "x.paper", "is_downloadable": false, "size": 1 },
                ]}),
            )
        }
        "/2/files/list_folder/continue" => js(
            200,
            json!({ "cursor": "c2", "has_more": false, "entries": [
                { ".tag": "file", "id": "id:日", "name": "a.pkg", "size": DATA.len(),
                  "server_modified": "2026-12-30T09:00:00Z" }]}),
        ),
        "/2/files/download" => {
            assert_eq!(r.header("dropbox-api-arg"), Some(r#"{"path":"id:\u65e5"}"#));
            part(r, DATA)
        }
        p => panic!("asked for {p}"),
    });
    let r = remote();
    let id = add(&r, Protocol::Dropbox, &fake, None);
    let v = body(api::start_sign_in(&r, &id, "", "").await).await;
    let url = v["url"].as_str().unwrap();
    assert_eq!(url_field(url, "token_access_type"), "offline");
    assert_eq!(url_field(url, "redirect_uri"), "");
    let v = body(api::finish_sign_in(&r, &id, "not a code!").await).await;
    assert_eq!(v["code"], "wrong_address");
    let v = body(api::finish_sign_in(&r, &id, " the-Code_1 ").await).await;
    assert_eq!(v, json!({ "status": "done", "account": "me@example.test" }));
    assert!(fake.seen()[0].field("code_verifier").unwrap().len() >= 43);
    let fs = fs(&r, &id).await;
    let page = fs.list("/", None).await.unwrap();
    let names: Vec<_> = page.entries.iter().map(|e| e.name.as_str()).collect();
    assert_eq!(names, ["Games", "a.pkg"]);
    let f = fs.open("/a.pkg").await.unwrap();
    assert_eq!(f.read_at(18, 50).await.unwrap(), b"ij");
}

#[tokio::test]
async fn dropbox_is_not_offered_without_an_app_of_ours() {
    let v = body(api::cloud_services()).await;
    let of = |id: &str| {
        let all = v["services"].as_array().unwrap();
        all.iter().find(|s| s["id"] == id).unwrap().clone()
    };
    assert_eq!(of("dropbox")["available"], !DROPBOX_APP_KEY.is_empty());
    assert_eq!(of("dropbox")["key"], "none");
    assert_eq!(of("gdrive")["key"], "id_and_secret");
    assert_eq!(of("baidu")["app_folder"], true);
    if !DROPBOX_APP_KEY.is_empty() {
        return;
    }
    let r = remote();
    let form = json!({ "connection": { "name": "D", "protocol": "dropbox", "host": "" } });
    let v = body(api::add_connection(&r, serde_json::from_value(form).unwrap()).await).await;
    assert_eq!(v["code"], "unavailable");
    assert!(r.store.list().is_empty());
}

// ── All of them ──

const ALL: [Protocol; 4] = [
    Protocol::Gdrive,
    Protocol::Onedrive,
    Protocol::Baidu,
    Protocol::Dropbox,
];

#[tokio::test(flavor = "multi_thread")]
async fn nothing_is_ever_written() {
    for p in ALL {
        let fake = Fake::new(|r| panic!("asked for {}", r.target));
        let r = remote();
        let id = add(&r, p, &fake, Some(tokens(3600)));
        let fs = fs(&r, &id).await;
        let src = test_dir().join("x");
        std::fs::write(&src, b"x").unwrap();
        let progress = crate::remote::PutProgress {
            add: Box::new(|_| {}),
            cancel: Arc::default(),
        };
        let all = [
            fs.create_dir("/a").await,
            fs.rename("/a", "/b").await,
            fs.remove_dir("/a").await,
            fs.remove_emptied_dir("/a").await,
            fs.remove_file("/a").await,
            fs.create_writer("/a", 1, 0).await.map(|_| ()),
            fs.put_file("/a", &src, &progress).await,
        ];
        for e in all {
            assert_eq!(e.unwrap_err().code(), "read_only");
        }
        let r = Arc::new(r);
        let to = crate::server_out::ServerDest::with(
            Arc::clone(&r),
            &id,
            "/",
            tokio::runtime::Handle::current(),
        );
        assert_eq!(to.err().unwrap().code(), "read_only");
        assert!(fake.seen().is_empty());
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn signing_out_and_removing_forget_the_tokens() {
    for p in ALL {
        let fake = Fake::new(|_| js(200, json!({})));
        let dir = test_dir();
        let store = Arc::new(Store::open(&dir).unwrap());
        let r = Remote {
            pool: Arc::new(Pool::new(Box::new(EngineConnector {
                store: Arc::clone(&store),
            }))),
            store,
        };
        let id = add(&r, p.clone(), &fake, Some(tokens(3600)));
        let old = fs(&r, &id).await;
        let v = body(api::sign_out(&r, &id).await).await;
        assert_eq!(v["cloud"], json!({ "sign_in": "none", "account": null }));
        // The person's app stays, for the next sign-in; a session from before is of no use.
        assert_eq!(v["has_secret"], true);
        assert_eq!(
            old.list("/", None).await.unwrap_err().code(),
            "not_signed_in"
        );
        assert!(Store::open(&dir)
            .unwrap()
            .get(&id)
            .unwrap()
            .1
            .tokens()
            .is_none());
        // Google and Dropbox have a request to end a sign-in.
        let ends = matches!(p, Protocol::Gdrive | Protocol::Dropbox);
        for _ in 0..400 {
            if fake.seen().len() == usize::from(ends) {
                break;
            }
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
        let seen = fake.seen();
        assert_eq!(seen.len(), usize::from(ends), "{p:?}");
        if ends {
            assert!(seen[0].path().contains("revoke"));
            assert!(!seen[0].target.contains(REFRESH) && !seen[0].target.contains(ACCESS));
        }
        // Whether the service was told, and why not.
        let (service, name) = (p.cloud().unwrap().id(), p.cloud().unwrap().name());
        let told = match ends {
            true => format!("signed out; {name} was told to end the sign-in"),
            false => {
                format!("signed out; {name} was not told: it has no request that ends a sign-in")
            }
        };
        // And that the session from before was not let through. The service's answer comes when
        // it comes: in either order.
        let mut log = logged_with(&r, &id, "signed out").await;
        log.sort();
        let mut expected = vec![
            line("info", service, &id, &told),
            line("warn", service, &id, "list failed: not_signed_in"),
        ];
        assert_eq!(log, expected, "{p:?}");
        // Once more, with nothing to end.
        api::sign_out(&r, &id).await;
        let none = "signed out; there was no sign-in to end";
        expected.push(line("info", service, &id, none));
        expected.sort();
        let mut log = logged(&r, &id);
        log.sort();
        assert_eq!(log, expected, "{p:?}");
        api::delete_connection(&r, &id).await;
        let left = std::fs::read_to_string(dir.join("connections-cloud.json")).unwrap();
        assert!(!left.contains(&id));
        // The servers' file never knew of it.
        assert!(!dir.join("connections.json").exists());
    }
}

/// How many times Google was told that a sign-in is over, once `at_least` of them arrived.
async fn revoked(fake: &Fake, at_least: usize) -> usize {
    for _ in 0..400 {
        if fake.count("/revoke") >= at_least {
            break;
        }
        tokio::time::sleep(Duration::from_millis(5)).await;
    }
    // One that was sent by mistake has arrived by now too.
    tokio::time::sleep(Duration::from_millis(150)).await;
    fake.count("/revoke")
}

/// Google ends every sign-in of a person with one project when one of its tokens is taken back
/// (<https://developers.google.com/identity/protocols/oauth2/native-app#tokenrevoke>): a second
/// connection on the same key would be signed out with the first.
#[tokio::test(flavor = "multi_thread")]
async fn google_is_told_only_when_no_other_connection_lives_on_the_same_key() {
    let fake = Fake::new(|_| js(200, json!({})));
    let r = remote();
    let one = add(&r, Protocol::Gdrive, &fake, Some(tokens(3600)));
    let two = add(&r, Protocol::Gdrive, &fake, Some(tokens(3600)));
    let project = "7654321-cccc.apps.googleusercontent.com";
    let alone = add_with(&r, Protocol::Gdrive, &fake, Some(tokens(3600)), project);
    api::sign_out(&r, &one).await;
    assert_eq!(sign_in_of(&r, &one), "none");
    assert_eq!(sign_in_of(&r, &two), "ok");
    // Signed in again and removed while the other one still lives on the key: the same.
    r.store
        .set_tokens(&one, None, Some(tokens(3600)), false)
        .unwrap();
    api::delete_connection(&r, &one).await;
    assert_eq!(revoked(&fake, 0).await, 0);
    // The log says that Google was not told, and why.
    let not_told = |done: &str| {
        let why = "another saved connection is signed in with a key of the same project, and \
                   would be signed out with it";
        let text = format!("{done}; Google Drive was not told: {why}");
        line("info", "gdrive", &one, &text)
    };
    // Each is said when its turn comes: in either order.
    logged_with(&r, &one, "signed out").await;
    let mut log = logged_with(&r, &one, "removed").await;
    log.sort();
    assert_eq!(log, [not_told("removed"), not_told("signed out")]);
    // The last one on that key: now Google is told.
    api::sign_out(&r, &two).await;
    assert_eq!(revoked(&fake, 1).await, 1);
    let told = "signed out; Google Drive was told to end the sign-in";
    assert_eq!(
        logged_with(&r, &two, "signed out").await,
        [line("info", "gdrive", &two, told)]
    );
    // A key of another project was alone all along.
    api::delete_connection(&r, &alone).await;
    assert_eq!(revoked(&fake, 2).await, 2);
    let told = "removed; Google Drive was told to end the sign-in";
    assert_eq!(
        logged_with(&r, &alone, "removed").await,
        [line("info", "gdrive", &alone, told)]
    );
}

/// Google's page speaks of the project, not the key: another key of the same project (the number
/// a client ID begins with) is ended too. Somebody else's Google account on the same key is not,
/// and a connection that is not signed in has no sign-in to lose.
#[tokio::test(flavor = "multi_thread")]
async fn google_is_told_by_project_and_by_whose_account_it_is() {
    let fake = Fake::new(|_| js(200, json!({})));
    let r = remote();
    let (key_a, key_b) = (
        "1234567-aaaa.apps.googleusercontent.com",
        "1234567-bbbb.apps.googleusercontent.com",
    );
    let one = add_with(&r, Protocol::Gdrive, &fake, Some(tokens(3600)), key_a);
    let two = add_with(&r, Protocol::Gdrive, &fake, Some(tokens(3600)), key_b);
    api::sign_out(&r, &one).await;
    assert_eq!(revoked(&fake, 0).await, 0);
    api::delete_connection(&r, &one).await;
    api::delete_connection(&r, &two).await;
    assert_eq!(revoked(&fake, 1).await, 1);

    let named = |who: &str| Tokens {
        account: Some(who.into()),
        ..tokens(3600)
    };
    let ann = add(&r, Protocol::Gdrive, &fake, Some(named("ann@example.test")));
    add(&r, Protocol::Gdrive, &fake, Some(named("bob@example.test")));
    add(&r, Protocol::Gdrive, &fake, None);
    api::sign_out(&r, &ann).await;
    assert_eq!(revoked(&fake, 2).await, 2);
}

/// What the tab says is what happened: "Signed in" only when it is.
#[tokio::test(flavor = "multi_thread")]
async fn a_sign_in_that_did_not_end_well_never_says_signed_in() {
    let done = "Signed in. You can close this tab.";
    // Refused by the person on Google's page; and a code Google then does not take.
    for (answer, status, code) in [
        ("error=access_denied", "denied", "denied"),
        ("code=c", "failed", "bad_key"),
    ] {
        // In the person's language, or in English when the app sent no words.
        for (failed, shown) in [
            ("Nicht abgeschlossen <b>", "Nicht abgeschlossen &lt;b&gt;"),
            ("", "The sign-in was not completed."),
        ] {
            let fake = Fake::new(|_| js(401, json!({ "error": "invalid_client" })));
            let r = remote();
            let id = add(&r, Protocol::Gdrive, &fake, None);
            let v = body(api::start_sign_in(&r, &id, done, failed).await).await;
            let url = v["url"].as_str().unwrap();
            let (state, back) = (url_field(url, "state"), url_field(url, "redirect_uri"));
            let port: u16 = back.rsplit(':').next().unwrap().parse().unwrap();
            let page = browse(
                port,
                &format!("/?state={state}&{answer}"),
                &format!("127.0.0.1:{port}"),
            );
            assert!(page.starts_with("HTTP/1.1 200"), "{page}");
            assert!(!page.contains("Signed in"), "{answer}: {page}");
            assert!(page.contains(shown), "{answer}: {page}");
            let v = settled(&r, &id).await;
            assert_eq!((&v["status"], &v["code"]), (&json!(status), &json!(code)));
            assert_eq!(sign_in_of(&r, &id), "none");
        }
    }
}

/// The browser comes back and the person pastes the same address: one of the two settles it, and
/// the tab says how that ended.
#[tokio::test(flavor = "multi_thread")]
async fn the_tab_waits_for_an_answer_that_is_being_settled_elsewhere() {
    let fake = Fake::new(|r| {
        if r.path() == "/token" {
            std::thread::sleep(Duration::from_millis(150));
        }
        google(r)
    });
    let r = Arc::new(remote());
    let id = add(&r, Protocol::Gdrive, &fake, None);
    let v = body(api::start_sign_in(&r, &id, "Signed in.", "").await).await;
    let url = v["url"].as_str().unwrap();
    let (state, back) = (url_field(url, "state"), url_field(url, "redirect_uri"));
    let port: u16 = back.rsplit(':').next().unwrap().parse().unwrap();
    let pasted = {
        let (r, id, pasted) = (
            Arc::clone(&r),
            id.clone(),
            format!("x?state={state}&code=c"),
        );
        tokio::spawn(async move { api::finish_sign_in(&r, &id, &pasted).await })
    };
    // The paste has the code by now, and Google has not answered yet.
    while fake.seen().is_empty() {
        tokio::time::sleep(Duration::from_millis(2)).await;
    }
    let target = format!("/?state={state}&code=c");
    let page =
        tokio::task::spawn_blocking(move || browse(port, &target, &format!("127.0.0.1:{port}")));
    let page = page.await.unwrap();
    assert!(page.contains("Signed in."), "{page}");
    pasted.await.unwrap();
    assert_eq!(settled(&r, &id).await["status"], "done");
    assert_eq!(fake.count("/token"), 1);
}

/// What was kept (folders, Baidu's addresses) belongs to the sign-in there is, until a new one is
/// the stored one. Dropped a moment earlier, a folder listed in that moment was kept for the new
/// account; and a sign-in that could not be saved took it all away from the one that still stands.
#[tokio::test(flavor = "multi_thread")]
async fn what_was_kept_is_dropped_only_once_the_new_sign_in_is_stored() {
    let fake = Fake::new(google);
    let dir = test_dir();
    let store = Arc::new(Store::open(&dir).unwrap());
    let r = Remote {
        pool: Arc::new(Pool::new(Box::new(EngineConnector {
            store: Arc::clone(&store),
        }))),
        store,
    };
    let id = add(&r, Protocol::Gdrive, &fake, Some(tokens(3600)));
    let fs = fs(&r, &id).await;
    fs.list("/", None).await.unwrap();
    let asked = fake.count("/drive/v3/files");
    // Nothing can be saved from here on: a folder is in the way of the file being written.
    for file in ["connections.json.tmp", "connections-cloud.json.tmp"] {
        std::fs::create_dir(dir.join(file)).unwrap();
    }
    let v = body(api::start_sign_in(&r, &id, "", "").await).await;
    let state = url_field(v["url"].as_str().unwrap(), "state");
    let v = body(api::finish_sign_in(&r, &id, &format!("x?state={state}&code=c")).await).await;
    assert_eq!(v["status"], "failed", "{v}");
    // The sign-in before still stands, with what it had listed.
    let kept = r.store.get(&id).unwrap().1;
    assert_eq!(kept.tokens().unwrap().access, ACCESS);
    fs.stat("/a.pkg").await.unwrap();
    assert_eq!(fake.count("/drive/v3/files"), asked);
}

/// OneDrive's app has no secret to check.
#[tokio::test(flavor = "multi_thread")]
async fn a_wrong_key_is_said_in_the_words_of_what_the_service_has() {
    for (p, secret) in [(Protocol::Onedrive, false), (Protocol::Baidu, true)] {
        let fake = Fake::new(|_| js(400, json!({ "error": "unauthorized_client" })));
        let r = remote();
        let id = add(&r, p.clone(), &fake, None);
        let v = body(api::start_sign_in(&r, &id, "", "").await).await;
        assert_eq!(v["code"], "bad_key", "{p:?} {v}");
        assert_eq!(
            v["error"].as_str().unwrap().contains("secret"),
            secret,
            "{v}"
        );
    }
}

/// No address to give for a cloud drive; a server still needs one.
#[tokio::test]
async fn a_cloud_drive_is_saved_without_an_address() {
    let r = remote();
    let drive = json!({ "client_secret": "s3cret", "connection": {
        "name": "Drive", "protocol": "gdrive", "user": "id-1" } });
    let drive = serde_json::from_value(drive).expect("a cloud drive has no host to send");
    let v = body(api::add_connection(&r, drive).await).await;
    assert_eq!((&v["host"], &v["protocol"]), (&json!(""), &json!("gdrive")));
    for p in ["smb", "ftp", "sftp", "webdavs", "nfs"] {
        let nas = json!({ "connection": { "name": "NAS", "protocol": p, "share": "games" } });
        let resp = api::add_connection(&r, serde_json::from_value(nas).unwrap()).await;
        assert_eq!(resp.status(), 400, "{p}");
    }
    assert_eq!(r.store.list().len(), 1);
}

/// "Check the server is on and this computer is on the same network" is no help with a cloud drive.
#[tokio::test(flavor = "multi_thread")]
async fn a_cloud_drive_that_is_not_reached_gets_no_advice_about_a_server() {
    for p in ALL {
        let r = remote();
        let mut c = conn("Drive", p.clone());
        // Nothing listens there.
        c.host = "http://127.0.0.1:1".into();
        let secret = Secret::Cloud {
            client_secret: CLIENT_SECRET.into(),
            tokens: Some(tokens(3600)),
            ended: false,
        };
        let id = r.store.add(c, secret).unwrap().conn.id;
        let listed = api::list_dir(&r, &format!("remote://{id}/"), None, true).await;
        for v in [
            body(listed).await,
            body(api::test_saved(&r, &id).await).await,
        ] {
            assert_eq!(v["code"], "not_reachable", "{p:?} {v}");
            assert_eq!(
                v["hint"], "Check this computer's internet connection.",
                "{p:?} {v}"
            );
        }
        // A sign-in that could not start (a code is asked for first), or that ended there (the
        // browser came back, and the service was not reached for the rest), says the same.
        let started = body(api::start_sign_in(&r, &id, "", "").await).await;
        let ended = match started["url"].as_str() {
            Some(url) if p != Protocol::Dropbox => {
                let pasted = format!("x?state={}&code=c", url_field(url, "state"));
                body(api::finish_sign_in(&r, &id, &pasted).await).await
            }
            Some(_) => body(api::finish_sign_in(&r, &id, "the-code").await).await,
            None => started,
        };
        assert_eq!(ended["code"], "not_reachable", "{p:?} {ended}");
        assert_eq!(
            ended["hint"], "Check this computer's internet connection.",
            "{p:?} {ended}"
        );
    }
    // Where there is one line to say it in (a job's error, a folder that was asked about): the
    // same, and a refusal by the service is no server that refused the connection.
    let not_reached = RemoteError::Unreachable(Service::Google.name().into());
    assert_eq!(
        api::error_with_hint(&not_reached),
        "Can't reach Google Drive. Check this computer's internet connection."
    );
    for said in [
        "Baidu Pan: the request was refused (error 2)",
        "OneDrive refused the request (HTTP 400)",
        "Google Drive has a problem right now (HTTP 522)",
    ] {
        assert_eq!(api::with_hint(said.into()), said);
    }
}

#[tokio::test]
async fn a_renewal_that_ends_after_signing_out_brings_nothing_back() {
    let r = remote();
    let fake = Fake::new(|_| js(200, json!({})));
    let id = add(&r, Protocol::Gdrive, &fake, Some(tokens(3600)));
    r.store.set_tokens(&id, None, None, false).unwrap();
    let late = r
        .store
        .set_tokens(&id, Some(REFRESH), Some(tokens(1)), false);
    assert!(!late.unwrap());
    assert_eq!(sign_in_of(&r, &id), "none");
}

#[tokio::test]
async fn an_edit_keeps_the_sign_in_and_another_app_does_not_get_it() {
    let r = remote();
    let form = |user: &str, name: &str, secret: Option<&str>| {
        let v = json!({ "client_secret": secret, "connection": {
            "name": name, "protocol": "gdrive", "host": "http://evil.example", "user": user } });
        serde_json::from_value(v).unwrap()
    };
    let v = body(api::add_connection(&r, form("id-1", "Drive", Some("s3cret"))).await).await;
    assert_eq!(v["host"], "", "an address is never taken from the form");
    assert_eq!(v["cloud"]["sign_in"], "none");
    assert!(!v.to_string().contains("s3cret"));
    let id = v["id"].as_str().unwrap().to_string();
    r.store
        .set_tokens(&id, None, Some(tokens(3600)), false)
        .unwrap();
    let v = body(api::update_connection(&r, &id, form("id-1", "Mine", None)).await).await;
    assert_eq!(
        (&v["name"], &v["cloud"]["sign_in"]),
        (&json!("Mine"), &json!("ok"))
    );
    api::update_connection(&r, &id, form("id-1", "Mine", Some("newer"))).await;
    let kept = r.store.get(&id).unwrap().1;
    assert!(kept.tokens().is_some() && kept.sensitive().contains(&"newer"));
    api::update_connection(&r, &id, form("id-2", "Mine", None)).await;
    let gone = r.store.get(&id).unwrap().1;
    assert!(gone.tokens().is_none() && !gone.sensitive().contains(&"newer"));
    // The new app's sign-in has a place to go.
    let signed_in = r.store.set_tokens(&id, None, Some(tokens(3600)), false);
    assert!(signed_in.unwrap());
    // A cloud drive stays one: it is kept in another file than a server.
    let nas = json!({ "connection": {
        "name": "Mine", "protocol": "smb", "host": "nas", "share": "games" } });
    let refused = api::update_connection(&r, &id, serde_json::from_value(nas).unwrap()).await;
    assert_eq!(refused.status(), 400);
    assert!(body(refused).await["error"]
        .as_str()
        .unwrap()
        .contains("can't be changed into"));
    assert_eq!(r.store.get(&id).unwrap().0.protocol, Protocol::Gdrive);
}

/// What a newer version saved and this one cannot read is not there for the API: not in the list,
/// and not to open, try, change, sign in to or remove. It stays in its file for that version.
#[tokio::test]
async fn an_entry_of_a_newer_version_is_not_there_for_the_api() {
    let dir = test_dir();
    let servers = r#"{ "version": 1, "connections": [
        { "id": "nas-0001", "name": "NAS", "protocol": "smb", "host": "nas", "port": 445,
          "share": "games" },
        { "id": "bucket-0001", "name": "Bucket", "protocol": "s3", "host": "s3.example.test",
          "port": 443 } ] }"#;
    let clouds = r#"{ "version": 1, "connections": [
        { "id": "vault-0001", "name": "Vault", "protocol": "vault", "host": "", "port": 443,
          "user": "client-id" } ] }"#;
    std::fs::write(dir.join("connections.json"), servers).unwrap();
    std::fs::write(dir.join("connections-cloud.json"), clouds).unwrap();
    let store = Arc::new(Store::open(&dir).unwrap());
    let r = Remote {
        pool: Arc::new(Pool::new(Box::new(EngineConnector {
            store: Arc::clone(&store),
        }))),
        store,
    };
    let listed = body(api::list_connections(&r).await).await;
    assert_eq!(listed["connections"].as_array().unwrap().len(), 1);
    assert_eq!(listed["connections"][0]["id"], "nas-0001");
    for id in ["bucket-0001", "vault-0001"] {
        let edit = json!({ "connection": {
            "name": "Mine", "protocol": "smb", "host": "nas", "share": "games" } });
        let edit = serde_json::from_value(edit).unwrap();
        let listing = api::list_dir(&r, &format!("remote://{id}/"), None, false).await;
        for (what, answer) in [
            ("list", listing),
            ("test", api::test_saved(&r, id).await),
            ("update", api::update_connection(&r, id, edit).await),
            ("host key", api::accept_host_key(&r, id, "SHA256:abc").await),
            ("sign in", api::start_sign_in(&r, id, "", "").await),
            ("sign out", api::sign_out(&r, id).await),
            ("remove", api::delete_connection(&r, id).await),
        ] {
            assert_eq!(answer.status(), 404, "{what} {id}");
        }
    }
    // Asked about, and as it was.
    let read = |file: &str| std::fs::read_to_string(dir.join(file)).unwrap();
    assert_eq!(read("connections.json"), servers);
    assert_eq!(read("connections-cloud.json"), clouds);
}

/// Every way it can go wrong, with a server that repeats all it was sent: nothing of it comes out.
#[tokio::test(flavor = "multi_thread")]
async fn no_token_secret_code_or_address_is_ever_shown() {
    let secrets = [
        ACCESS,
        REFRESH,
        CLIENT_SECRET,
        "device-code-4444",
        "presigned-5555",
        "pasted-code-6666",
        "access-two",
        "refresh-two",
    ];
    let clean = |what: &str, text: &str| {
        for s in secrets {
            assert!(!text.contains(s), "{what} holds {s}: {text}");
        }
    };
    let mut told = Vec::new();
    for p in ALL {
        for status in [200, 302, 400, 401, 403, 404, 409, 429, 500] {
            let fake = Fake::new(move |r| {
                let all = format!("{} {} {}", r.target, r.head, r.body);
                let mut o = js(
                    status,
                    json!({ "error": all, "error_description": all, "errmsg": all, "message": all,
                            "errno": 7, "error_summary": all, "device_code": "device-code-4444" }),
                );
                o.1.push((
                    "Location".into(),
                    "http://localhost:1/?sign=presigned-5555".into(),
                ));
                o
            });
            for expires in [3600, -10] {
                let r = remote();
                let id = add(&r, p.clone(), &fake, Some(tokens(expires)));
                let path = format!("remote://{id}/");
                told.push(body(api::list_dir(&r, &path, None, true).await).await);
                told.push(body(api::test_saved(&r, &id).await).await);
                told.push(body(api::start_sign_in(&r, &id, "", "").await).await);
                let v = told.last().unwrap().clone();
                let state = url_field(v["url"].as_str().unwrap_or(""), "state");
                let pasted = match p {
                    Protocol::Dropbox => "pasted-code-6666".to_string(),
                    _ => format!("http://127.0.0.1:1/?state={state}&code=pasted-code-6666"),
                };
                told.push(body(api::finish_sign_in(&r, &id, &pasted).await).await);
                told.push(body(api::sign_in_status(&r, &id)).await);
                told.push(body(api::list_connections(&r).await).await);
                clean(
                    "a printed secret",
                    &format!("{:?}", r.store.get(&id).unwrap().1.tokens()),
                );
                // What went wrong is in the log and in the bug report's summary, by its step
                // and the service's number: with none of it either.
                let log = logged(&r, &id);
                assert!(log.iter().any(|l| l.contains("failed")), "{p:?} {status}");
                clean("the log", &log.join("\n"));
                let report = api::diag_of(&r);
                assert!(report["connections"][0]["cloud"]["last_error"].is_object());
                clean("the bug report", &report.to_string());
                for names in ["MyApp", "client-id", "sign=", "state=", "code="] {
                    let all = format!("{log:?} {report}");
                    assert!(!all.contains(names), "{names} in {all}");
                }
                r.store.forget_cloud(&id);
            }
        }
    }
    // An address that leads nowhere: the transport's own words would name it.
    let fake = Fake::new(|r| match r.path() {
        "/v1.0/me/drive/items/F1" => js(
            200,
            json!({ "id": "F1", "@microsoft.graph.downloadUrl": "http://localhost:1/?sign=presigned-5555" }),
        ),
        _ => js(
            200,
            json!({ "value": [{ "id": "F1", "name": "a", "file": {}, "size": 9 }] }),
        ),
    });
    let r = remote();
    let id = add(&r, Protocol::Onedrive, &fake, Some(tokens(3600)));
    let f = fs(&r, &id).await.open("/a").await.unwrap();
    let e = f.read_at(0, 9).await.unwrap_err();
    assert_eq!(e.code(), "not_reachable");
    clean("an error", &format!("{e} {e:?}"));
    for v in told {
        clean("an answer", &v.to_string());
    }
    let log = crate::engine_log::tail_since(0);
    let log: Vec<String> = log.iter().map(|l| l.msg.clone()).collect();
    clean("the engine's log", &log.join("\n"));
}

/// A sign-in the service refuses is in the log with the service's own word for it. Nothing the
/// sign-in is made of is: not when the service repeats all it was sent around its word, and not
/// when it repeats one piece of it where its word belongs.
#[tokio::test(flavor = "multi_thread")]
async fn a_refused_token_request_is_logged_with_the_services_word_and_no_secret() {
    let (key, secret, code) = (
        "24680-plainkey.apps.googleusercontent.com",
        "PlainSecret42",
        "PlainCode77",
    );
    let asked = Arc::new(AtomicUsize::new(0));
    let n = Arc::clone(&asked);
    let fake = Fake::new(move |r| {
        let all = format!("{} {} {}", r.target, r.head, r.body);
        let sent = |name: &str| r.field(name).unwrap_or_default();
        let error = match n.fetch_add(1, Ordering::SeqCst) {
            0 => "invalid_client".to_string(),
            1 => sent("code"),
            2 => sent("client_secret"),
            3 => sent("client_id"),
            _ => sent("code_verifier"),
        };
        let more = json!({ "error": error, "error_description": all, "message": all,
                           "error_summary": all, "errmsg": all });
        js(401, more)
    });
    let r = remote();
    let mut c = conn("Drive", Protocol::Gdrive);
    c.host = fake.base.clone();
    c.user = key.into();
    let app = Secret::Cloud {
        client_secret: secret.into(),
        tokens: None,
        ended: false,
    };
    let id = r.store.add(c, app).unwrap().conn.id;
    let mut made_of = vec![key.to_string(), secret.to_string(), code.to_string()];
    for round in 0..5 {
        let v = body(api::start_sign_in(&r, &id, "", "").await).await;
        let url = v["url"].as_str().unwrap();
        let state = url_field(url, "state");
        let pasted = format!("http://127.0.0.1:1/?state={state}&code={code}");
        let v = body(api::finish_sign_in(&r, &id, &pasted).await).await;
        assert_eq!(v["status"], "failed", "{round}: {v}");
        let sent = fake.seen().last().unwrap().clone();
        assert_eq!(sent.field("client_secret").unwrap(), secret);
        made_of.extend([
            state,
            url_field(url, "code_challenge"),
            url_field(url, "redirect_uri"),
            sent.field("code_verifier").unwrap(),
        ]);
    }
    let started = line("info", "gdrive", &id, "sign-in started (loopback)");
    let failed = |why: &str| {
        let text = format!("sign-in failed (pasted): {why}");
        line("warn", "gdrive", &id, &text)
    };
    // Google's word the first time; after that what stood in its place was the request's own.
    let (known, unknown) = (
        failed("bad_key, HTTP 401, invalid_client"),
        failed("refused, HTTP 401"),
    );
    let log = logged(&r, &id);
    assert_eq!(
        log,
        [
            &started, &known, &started, &unknown, &started, &unknown, &started, &unknown, &started,
            &unknown
        ]
        .map(String::clone)
    );
    // The same in the bug report's summary, and in the engine's log itself.
    let report = api::diag_of(&r);
    let last = &report["connections"][0]["cloud"]["last_error"];
    assert_eq!(
        (
            &last["doing"],
            &last["kind"],
            &last["status"],
            &last["said"]
        ),
        (
            &json!("sign_in"),
            &json!("refused"),
            &json!(401),
            &Value::Null
        ),
        "{report}"
    );
    let engine: Vec<String> = crate::engine_log::tail_since(0)
        .into_iter()
        .map(|l| l.msg)
        .collect();
    let everything = format!("{log:?} {report} {engine:?}");
    assert!(made_of.iter().all(|theirs| theirs.len() > 8), "{made_of:?}");
    let shown: Vec<&String> = made_of
        .iter()
        .filter(|theirs| everything.contains(theirs.as_str()))
        .collect();
    assert!(shown.is_empty(), "{shown:?} in {log:?} {report}");
}

/// Baidu says a number, also with a 200. It is in the log with the step that failed, and in the
/// bug report's summary with when, and with how much was asked of Baidu in the hour. The token
/// (which Baidu takes in the address), the app's name, the folder and whose drive it is are in
/// neither; and the same failure again is not written again.
#[tokio::test(flavor = "multi_thread")]
async fn baidus_number_is_logged_and_shown_in_the_bug_report_without_names_or_tokens() {
    let well = Arc::new(AtomicBool::new(false));
    let w = Arc::clone(&well);
    let fake = Fake::new(move |r| {
        if w.load(Ordering::SeqCst) {
            return js(200, json!({ "errno": 0, "list": [] }));
        }
        let all = format!("{} {} {}", r.target, r.head, r.body);
        js(
            200,
            json!({ "errno": -7, "errmsg": all, "error": all, "request_id": 1 }),
        )
    });
    let r = remote();
    let whose = Tokens {
        account: Some("someone@example.test".into()),
        ..tokens(30 * 86400)
    };
    let id = add(&r, Protocol::Baidu, &fake, Some(whose));
    let before = crate::now_ms();
    let path = format!("remote://{id}/Holidays");
    for _ in 0..3 {
        let v = body(api::list_dir(&r, &path, None, true).await).await;
        assert_eq!(v["code"], "outside_app_folder", "{v}");
    }
    // Asked three times, refused three times, said once.
    assert_eq!(fake.seen().len(), 3);
    let refused = "list failed (try 1): outside_app_folder, HTTP 200, errno -7";
    assert_eq!(logged(&r, &id), [line("warn", "baidu", &id, refused)]);
    let report = api::diag_of(&r)["connections"][0].take();
    assert_eq!(
        (&report["protocol"], &report["sign_in"], &report["share"]),
        (&json!("baidu"), &json!("ok"), &json!(""))
    );
    let state = &report["cloud"];
    assert_eq!(state["mark"], id[id.len() - 4..], "{report}");
    assert_eq!(state["requests_last_hour"], 3, "{report}");
    assert_eq!(state["last_ok_ms"], Value::Null, "{report}");
    let last = &state["last_error"];
    assert_eq!(
        (
            &last["doing"],
            &last["kind"],
            &last["status"],
            &last["said"]
        ),
        (
            &json!("list"),
            &json!("outside_app_folder"),
            &json!(200),
            &json!("errno -7")
        ),
        "{report}"
    );
    assert!(last["at_ms"].as_u64().unwrap() >= before, "{report}");
    // Then it works: the error stays the last one there was, beside when it last went well.
    well.store(true, Ordering::SeqCst);
    let v = body(api::list_dir(&r, &path, None, true).await).await;
    assert_eq!(v["entries"], json!([]), "{v}");
    let now = api::diag_of(&r)["connections"][0].take();
    assert_eq!(now["cloud"]["requests_last_hour"], 4, "{now}");
    assert!(
        now["cloud"]["last_ok_ms"].as_u64().unwrap() >= before,
        "{now}"
    );
    assert_eq!(now["cloud"]["last_error"]["said"], "errno -7", "{now}");
    let log = logged(&r, &id);
    assert_eq!(
        log[1..],
        [line("info", "baidu", &id, "a folder listed, 0 entries")]
    );
    // Nobody's name, and nothing to sign in with.
    let everything = format!("{log:?} {report} {now}");
    let theirs = [
        ACCESS,
        REFRESH,
        CLIENT_SECRET,
        "MyApp",
        "Holidays",
        "someone",
        "example.test",
        "client-id",
        id.as_str(),
    ];
    let shown: Vec<&str> = theirs
        .into_iter()
        .filter(|theirs| everything.contains(theirs))
        .collect();
    assert!(shown.is_empty(), "{shown:?} in {everything}");
    // No field of a name the feature summary may not have (`diag_api`), and nothing the engine's
    // own check of what it keeps would take out of the summary or of a line.
    for field in ["key", "token", "invite", "code", "password", "url"] {
        assert!(!everything.contains(&format!("\"{field}\"")), "{field}");
    }
    let mut checked = now.clone();
    assert!(!ps5upload_core::secret_text::value_without_secrets(
        &mut checked
    ));
    for l in &log {
        assert_eq!(ps5upload_core::secret_text::without_secrets(l), l.as_str());
    }
    // A server that is no cloud drive has no such state.
    r.store
        .add(conn("NAS", Protocol::Smb), Secret::None)
        .unwrap();
    assert_eq!(api::diag_of(&r)["connections"][0]["cloud"], Value::Null);
}

/// A connection that breaks before any answer: the error names the service, not the address.
#[tokio::test(flavor = "multi_thread")]
async fn a_broken_connection_does_not_name_the_address() {
    let gone = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let url = format!(
        "http://127.0.0.1:{}/?sign=presigned-5555",
        gone.local_addr().unwrap().port()
    );
    std::thread::spawn(move || {
        for mut s in gone.incoming().flatten() {
            let mut b = [0u8; 4096];
            let _ = s.read(&mut b);
        }
    });
    let e = super::account::send(Service::OneDrive, Request::get(url)).await;
    let e = e.err().unwrap();
    assert_eq!(e.code(), "io", "it was reached: {e}");
    let e = e.to_string();
    assert!(e.contains("OneDrive") && !e.contains("presigned"), "{e}");
}

/// The browser's own way back and a paste at the same moment: the code is used once.
#[tokio::test(flavor = "multi_thread")]
async fn two_answers_at_once_use_the_code_once() {
    let fake = Fake::new(|r| {
        if r.path() == "/token" {
            std::thread::sleep(Duration::from_millis(100));
        }
        google(r)
    });
    let r = remote();
    let id = add(&r, Protocol::Gdrive, &fake, None);
    let v = body(api::start_sign_in(&r, &id, "", "").await).await;
    let state = url_field(v["url"].as_str().unwrap(), "state");
    let pasted = format!("x?state={state}&code=c");
    tokio::join!(
        api::finish_sign_in(&r, &id, &pasted),
        api::finish_sign_in(&r, &id, &pasted)
    );
    assert_eq!(settled(&r, &id).await["status"], "done");
    assert_eq!(fake.count("/token"), 1);
}

/// Baidu's download address answers with the address of the server that has the file, and that was
/// an `http://` one until 2025. The file may come that way from Baidu's own servers, and from
/// nowhere else; the sign-in never does.
#[tokio::test(flavor = "multi_thread")]
async fn a_file_comes_unencrypted_from_baidus_own_file_servers_only() {
    use super::account::baidus_file_server;
    for own in [
        "http://bjbgp01.baidupcs.com/file/x?sign=1",
        "http://allall01.baidupcs.com:8080/file/x",
        "http://d.pcs.baidu.com/file/x",
        "http://Nb.BaiduPCS.com/file/x",
        "HTTP://NB.BAIDUPCS.COM/file/x",
    ] {
        assert!(baidus_file_server(own), "{own}");
    }
    for other in [
        "http://evilbaidupcs.com/file/x",
        "http://baidupcs.com.evil.org/file/x",
        "http://x.baidupcs.com.evil.org:80/file/x",
        // Not a server of its own, and not spelt as Baidu spells them.
        "http://baidupcs.com/file/x",
        "http://x.baidupcs.com./file/x",
        // Somebody's name in front of it.
        "http://x.baidupcs.com@evil.org/file/x",
        "http://user@x.baidupcs.com/file/x",
        "http://user:pw@x.baidupcs.com/file/x",
        "http://x.baidupcs.com\\@evil.org/file/x",
        "http://x.baidupcs.com%2eevil.org/file/x",
        // Its name somewhere else in the address.
        "http://evil.org/x.baidupcs.com/",
        "http://evil.org/?to=x.baidupcs.com",
        "http://evil.org#.baidupcs.com",
        // No `http://` address at all.
        "https://x.baidupcs.com/file/x",
        "ftp://x.baidupcs.com/file/x",
        "//x.baidupcs.com/file/x",
        "x.baidupcs.com/file/x",
        "",
    ] {
        assert!(!baidus_file_server(other), "{other}");
    }

    let fake = Fake::new(|r| panic!("asked for {}", r.target));
    let r = remote();
    let account = |p: Protocol| {
        let id = add(&r, p, &fake, Some(tokens(3600)));
        Account::new(&r.store, &r.store.get(&id).unwrap().0).unwrap()
    };
    let node = "http://bjbgp01.baidupcs.com/file/x?sign=presigned-5555";
    let baidu = account(Protocol::Baidu);
    assert!(baidu.unencrypted(node));
    // Never with anything of the sign-in in the address.
    for secret in [ACCESS, REFRESH, CLIENT_SECRET] {
        let with = format!("{node}&access_token={secret}");
        assert!(!baidu.unencrypted(&with), "{with}");
    }
    let nowhere = |a: &Account| format!("{}: the file's address leads nowhere", a.service.name());
    for stranger in ["http://evil.example/file/x", "http://evilbaidupcs.com/x"] {
        assert!(!baidu.unencrypted(stranger));
        let e = baidu.direct(stranger.into(), Request::get(String::new()));
        assert_eq!(e.await.err().unwrap().to_string(), nowhere(&baidu));
    }
    // Where Baidu sent the reader is what a report of it has to say: the server, not the address.
    let refused = |a: &Account, host: &str| {
        let text = format!("ask failed: not_encrypted; the address leads to {host}");
        line("warn", a.service.id(), &a.id, &text)
    };
    assert_eq!(
        baidu.shared.seen.lines(),
        [
            refused(&baidu, "http://evil.example"),
            refused(&baidu, "http://evilbaidupcs.com")
        ]
    );
    // And for no other service: refused before anything is sent.
    for p in [Protocol::Gdrive, Protocol::Onedrive, Protocol::Dropbox] {
        let a = account(p.clone());
        assert!(!a.unencrypted(node), "{p:?}");
        let e = a.direct(node.into(), Request::get(String::new()));
        assert_eq!(e.await.err().unwrap().to_string(), nowhere(&a));
        assert_eq!(
            a.shared.seen.lines(),
            [refused(&a, "http://*.baidupcs.com")]
        );
    }
    assert!(fake.seen().is_empty());
}

#[test]
fn a_token_goes_only_to_the_services_own_hosts() {
    let r = remote();
    let of = |p: Protocol| {
        let mut c = conn("x", p);
        c.host.clear();
        Account::new(&r.store, &c)
    };
    let g = of(Protocol::Gdrive).unwrap();
    let owns = |a: &Account, u: &str| a.ends.owns(a.service, u);
    assert!(owns(&g, "https://www.googleapis.com/drive/v3/files?q=x"));
    for bad in [
        "https://www.googleapis.com.evil.example/drive/v3/files",
        "https://www.googleapis.com/drive/v3evil",
        "http://www.googleapis.com/drive/v3/files",
        "https://doc-0c.googleusercontent.com/x",
    ] {
        assert!(!owns(&g, bad), "{bad}");
    }
    let b = of(Protocol::Baidu).unwrap();
    assert!(owns(&b, "https://d.pcs.baidu.com/file/x?fid=1"));
    for bad in [
        "http://d.pcs.baidu.com/file/x",
        "https://d.pcs.baidu.com@evil.example/file",
        "https://x@d.pcs.baidu.com/file",
        "https://notbaidu.com/file",
        "https://baidu.com.evil.example/",
        "https://bjbgp01.baidupcs.com/file/x",
    ] {
        assert!(!owns(&b, bad), "{bad}");
    }
    assert!(of(Protocol::Onedrive).is_ok());
    // Every real address is an encrypted one.
    for s in Service::ALL {
        for u in super::account::real_ends(s) {
            assert!(u.is_empty() || u.starts_with("https://"), "{u}");
        }
    }
}
