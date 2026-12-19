//! Tests for the TorBox client, against a stand-in for TorBox's API on loopback. The stand-in
//! records each request, so a test can check what this engine sent as well as what it got back.

use super::*;
use std::io::{Read, Write};
use std::net::{TcpListener, TcpStream};
use std::sync::{Arc, Mutex};

const KEY: &str = "KEY-SECRET";

type Handler = dyn Fn(&str, &str) -> (u16, String) + Send + Sync;

/// Reads one request: its method, its path (after `/v1/api`), its Authorization header and body.
fn read_request(s: &mut TcpStream) -> (String, String, String, String) {
    let mut head = Vec::new();
    let mut byte = [0u8; 1];
    while !head.ends_with(b"\r\n\r\n") {
        if s.read(&mut byte).unwrap_or(0) == 0 {
            break;
        }
        head.push(byte[0]);
    }
    let head = String::from_utf8_lossy(&head).to_string();
    let mut lines = head.split("\r\n");
    let mut first = lines.next().unwrap_or("").split(' ');
    let method = first.next().unwrap_or("").to_string();
    let path = first.next().unwrap_or("").to_string();
    let (mut auth, mut len) = (String::new(), 0usize);
    for line in lines {
        let lower = line.to_ascii_lowercase();
        if lower.starts_with("authorization:") {
            auth = line["authorization:".len()..].trim().to_string();
        } else if let Some(v) = lower.strip_prefix("content-length:") {
            len = v.trim().parse().unwrap_or(0);
        }
    }
    let mut body = vec![0u8; len];
    let _ = s.read_exact(&mut body);
    (
        method,
        path.strip_prefix("/v1/api").unwrap_or(&path).to_string(),
        auth,
        String::from_utf8_lossy(&body).to_string(),
    )
}

/// A TorBox stand-in on loopback: its API root, and a log of each request as
/// `METHOD /path auth=<Authorization header>`. `handler` gets the path and body and answers
/// with a status and a JSON body.
fn mock(
    handler: impl Fn(&str, &str) -> (u16, String) + Send + Sync + 'static,
) -> (String, Arc<Mutex<Vec<String>>>) {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let base = format!("http://{}/v1/api", listener.local_addr().unwrap());
    let log = Arc::new(Mutex::new(Vec::new()));
    let seen = Arc::clone(&log);
    let handler: Arc<Handler> = Arc::new(handler);
    std::thread::spawn(move || {
        for stream in listener.incoming() {
            let Ok(mut s) = stream else { break };
            let (method, path, auth, body) = read_request(&mut s);
            seen.lock()
                .unwrap()
                .push(format!("{method} {path} auth={auth}"));
            let (status, text) = handler(&path, &body);
            let resp = format!(
                "HTTP/1.1 {status} X\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{text}",
                text.len()
            );
            let _ = s.write_all(resp.as_bytes());
        }
    });
    (base, log)
}

fn ok(data: Value) -> (u16, String) {
    (
        200,
        json!({"success": true, "error": null, "detail": "Found", "data": data}).to_string(),
    )
}

fn refused(status: u16, body: Value) -> (u16, String) {
    (status, body.to_string())
}

/// The path part of each logged request (no header), so a key in a URL would show here.
fn paths(log: &Arc<Mutex<Vec<String>>>) -> Vec<String> {
    log.lock()
        .unwrap()
        .iter()
        .map(|e| e.split(" auth=").next().unwrap().to_string())
        .collect()
}

fn fails_with(r: Result<impl std::fmt::Debug, Failed>, status: StatusCode) -> String {
    let f = r.expect_err("the call should have failed");
    assert_eq!(f.status, status, "{}", f.message);
    f.message
}

// ---------- signing in ----------

#[test]
fn sign_in_starts_with_a_code_and_keeps_only_a_torbox_sign_in_page() {
    let (base, log) = mock(|path, _| {
        assert_eq!(path, "/user/auth/device/start?app=ps5upload");
        ok(json!({
            "device_code": "DEV-1",
            "code": "ABCD-1234",
            "verification_url_complete": "https://torbox.app/link?code=ABCD-1234",
            "expires_in": 900,
            "interval": 7
        }))
    });
    let (device, code) = start_signin(&base).unwrap();
    assert_eq!(device, "DEV-1");
    assert_eq!(code.user_code, "ABCD-1234");
    assert_eq!(code.verify_url, "https://torbox.app/link?code=ABCD-1234");
    assert_eq!((code.expires_in, code.interval), (900, 7));
    // The start call carries no key: there is none yet.
    assert!(log.lock().unwrap()[0].ends_with("auth="));

    // A page that is not TorBox's is not sent to the user: the default sign-in page is.
    let (base, _) = mock(|_, _| {
        ok(json!({
            "device_code": "DEV-2",
            "code": "WXYZ-9999",
            "verification_url_complete": "https://evil.example/link?code=WXYZ-9999",
            "interval": 5
        }))
    });
    let (_, code) = start_signin(&base).unwrap();
    assert_eq!(code.verify_url, SIGN_IN_PAGE);
    assert_eq!(
        (code.expires_in, code.interval),
        (600, 5),
        "the defaults when TorBox omits them"
    );
}

#[test]
fn sign_in_start_answers_a_refusal_without_a_code() {
    let (base, _) = mock(|_, _| refused(503, json!({"error": "down"})));
    let msg = fails_with(start_signin(&base), StatusCode::BAD_GATEWAY);
    assert_eq!(msg, "TorBox answered HTTP 503: down");

    // A success that names no device code is not a sign-in to show.
    let (base, _) = mock(|_, _| ok(json!({"code": "ABCD-1234"})));
    let msg = fails_with(start_signin(&base), StatusCode::BAD_GATEWAY);
    assert!(msg.contains("could not start the sign-in"), "{msg}");
}

#[test]
fn each_poll_answer_maps_to_the_state_the_app_waits_on() {
    let (base, _) = mock(|_, body| {
        let device = serde_json::from_str::<Value>(body).unwrap()["device_code"]
            .as_str()
            .unwrap()
            .to_string();
        match device.as_str() {
            "PEND" => refused(
                200,
                json!({"success": false, "error": "DEVICE_CODE_NOT_USED"}),
            ),
            "SLOW" => refused(429, json!({"error": "too many"})),
            "GONE" => refused(404, json!({"error": "ITEM_NOT_FOUND"})),
            "DENY" => refused(403, json!({"error": "ACCESS_DENIED"})),
            "STRING" => ok(json!(KEY)),
            "OBJECT" => ok(json!({"api_key": "KEY-OBJECT"})),
            "EMPTY" => ok(json!({})),
            "USED" => refused(400, json!({"error": "DEVICE_CODE_USED"})),
            _ => refused(500, json!({"error": "boom"})),
        }
    });
    assert_eq!(poll_signin(&base, "PEND").unwrap(), Poll::Pending);
    assert_eq!(poll_signin(&base, "SLOW").unwrap(), Poll::SlowDown);
    assert_eq!(poll_signin(&base, "GONE").unwrap(), Poll::Expired);
    assert_eq!(poll_signin(&base, "DENY").unwrap(), Poll::Denied);
    assert_eq!(
        poll_signin(&base, "STRING").unwrap(),
        Poll::Approved(KEY.into())
    );
    assert_eq!(
        poll_signin(&base, "OBJECT").unwrap(),
        Poll::Approved("KEY-OBJECT".into())
    );
    fails_with(poll_signin(&base, "EMPTY"), StatusCode::BAD_GATEWAY);
    assert!(
        fails_with(poll_signin(&base, "USED"), StatusCode::BAD_GATEWAY).contains("already used")
    );
    fails_with(poll_signin(&base, "BOOM"), StatusCode::BAD_GATEWAY);
}

// ---------- the library ----------

#[test]
fn library_sends_the_key_as_a_bearer_header_and_maps_each_item() {
    let (base, log) = mock(|path, _| {
        assert!(
            path.starts_with("/torrents/mylist?limit=100&offset=20"),
            "{path}"
        );
        ok(json!([
            {
                "id": 77, "name": "Starfall", "size": 100, "download_finished": true,
                "files": [
                    {"id": 3, "name": "Starfall/UP0001.pkg", "short_name": "UP0001.pkg", "size": 60},
                    {"id": 4, "name": "Starfall/extras/readme.txt", "size": 1}
                ]
            },
            {"id": 78, "name": "Still downloading", "download_finished": false, "files": []},
            {"name": "no id", "download_finished": true, "files": []}
        ]))
    });
    let items = list(&base, KEY, "torrents", 20).unwrap();
    assert_eq!(
        items,
        vec![
            Item {
                id: 77,
                name: "Starfall".into(),
                size: 100,
                finished: true,
                files: vec![
                    FileOut {
                        id: 3,
                        name: "UP0001.pkg".into(),
                        size: 60
                    },
                    // No short name: the last part of the path.
                    FileOut {
                        id: 4,
                        name: "readme.txt".into(),
                        size: 1
                    },
                ],
            },
            Item {
                id: 78,
                name: "Still downloading".into(),
                size: 0,
                finished: false,
                files: vec![]
            },
        ],
        "an item without an id is dropped"
    );
    assert_eq!(
        log.lock().unwrap()[0],
        format!("GET /torrents/mylist?limit=100&offset=20 auth=Bearer {KEY}")
    );
}

#[test]
fn a_rejected_key_tells_the_user_to_sign_in_again() {
    let (base, _) =
        mock(|_, _| refused(401, json!({"error": "AUTH_ERROR", "detail": "bad token"})));
    let msg = fails_with(list(&base, KEY, "usenet", 0), StatusCode::UNAUTHORIZED);
    assert!(msg.starts_with("TorBox rejected the saved key"), "{msg}");
}

// ---------- links ----------

#[test]
fn a_link_is_requested_with_the_key_in_the_header_never_in_the_url() {
    let (base, log) = mock(|path, _| {
        // The item kind picks its id name: a torrent is not a web download.
        if path.starts_with("/torrents/requestdl?torrent_id=77&file_id=3&") {
            ok(json!("https://cdn.example.net/UP0001.pkg?sig=abc"))
        } else if path.starts_with("/webdl/requestdl?web_id=9&file_id=0&") {
            ok(json!("https://cdn.example.net/other.pkg?sig=def"))
        } else {
            refused(404, json!({"detail": "wrong id name"}))
        }
    });
    assert_eq!(
        request_link(&base, KEY, "torrents", 77, 3).unwrap(),
        "https://cdn.example.net/UP0001.pkg?sig=abc"
    );
    assert_eq!(
        request_link(&base, KEY, "webdl", 9, 0).unwrap(),
        "https://cdn.example.net/other.pkg?sig=def"
    );
    for path in paths(&log) {
        assert!(!path.contains(KEY), "the key leaked into a URL: {path}");
    }
    assert!(log
        .lock()
        .unwrap()
        .iter()
        .all(|e| e.ends_with(&format!("auth=Bearer {KEY}"))));
}

#[test]
fn a_link_answer_that_is_not_a_link_is_refused() {
    let (base, _) = mock(|_, _| ok(json!("ftp://example.net/file.pkg")));
    fails_with(
        request_link(&base, KEY, "torrents", 1, 1),
        StatusCode::BAD_GATEWAY,
    );
    let (base, _) = mock(|_, _| ok(json!({"url": "https://example.net/x"})));
    fails_with(
        request_link(&base, KEY, "torrents", 1, 1),
        StatusCode::BAD_GATEWAY,
    );
}

#[test]
fn only_the_three_list_kinds_are_accepted() {
    assert_eq!(valid_kind("torrents"), Some(("torrents", "torrent_id")));
    assert_eq!(valid_kind("webdl"), Some(("webdl", "web_id")));
    assert_eq!(valid_kind("usenet"), Some(("usenet", "usenet_id")));
    assert_eq!(valid_kind("rd"), None);
    assert_eq!(valid_kind(""), None);
    assert_eq!(valid_kind("torrents/../user/me"), None);
}

// ---------- the saved key ----------

#[test]
fn the_key_is_saved_sealed_and_a_different_install_cannot_open_it() {
    let dir = crate::remote::store::test_dir();
    assert_eq!(saved_key(&dir), None, "nothing saved yet");

    save_key(&dir, KEY).unwrap();
    let on_disk = std::fs::read_to_string(dir.join(SAVED_FILE)).unwrap();
    assert!(
        !on_disk.contains(KEY),
        "the key must not be stored in the clear"
    );
    assert_eq!(saved_key(&dir).as_deref(), Some(KEY));

    // Another key file (another install, or a damaged one): the app counts as signed out.
    std::fs::write(dir.join(KEY_FILE), [9u8; 32]).unwrap();
    assert_eq!(saved_key(&dir), None);
}

#[test]
fn signing_out_forgets_the_key_and_can_be_repeated() {
    let dir = crate::remote::store::test_dir();
    save_key(&dir, KEY).unwrap();
    forget_key(&dir).unwrap();
    assert_eq!(saved_key(&dir), None);
    forget_key(&dir).unwrap();
}
