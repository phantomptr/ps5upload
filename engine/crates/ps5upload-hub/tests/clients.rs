//! The client gate (`HUB_CLIENT_GATE`, src/client.rs) over real sockets: in `report` mode every
//! client is served and counted by kind; in `enforce` mode a program that does not name itself as
//! one of our apps, an app below the minimum version, a browser page asking to host and a page
//! from another site are refused, and our apps and pages are served as before. An engine from
//! before 13.0.17 (it names nothing) is refused in words its app shows: the rooms list is one card
//! that says to update, and the socket's error carries the update text.

use std::sync::{Arc, Mutex};
use std::time::Duration;

use futures_util::{SinkExt, StreamExt};
use ps5upload_hub::client::{Gate, Version, CLIENT_HEADER};
use ps5upload_hub::{Config, Hub, LogSink};
use serde_json::{json, Value};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpStream;
use tokio_tungstenite::tungstenite::client::IntoClientRequest;
use tokio_tungstenite::tungstenite::Message;
use tokio_tungstenite::{MaybeTlsStream, WebSocketStream};

type Ws = WebSocketStream<MaybeTlsStream<TcpStream>>;

const WAIT: Duration = Duration::from_secs(5);
const SITE: &str = "https://ps5upload.phantomptr.com";
const ENGINE: &str = "engine/13.0.17";

struct T {
    hub: Hub,
    logs: Arc<Mutex<Vec<String>>>,
}

fn cfg(gate: Gate) -> Config {
    let mut c = Config {
        http_listen: "127.0.0.1:0".parse().unwrap(),
        stun_listen: Vec::new(),
        summary_interval: Duration::from_millis(100),
        sweep_interval: Duration::from_millis(50),
        // Every app joins one room from this one address here: not the seat cap's test.
        max_guests_per_client: 16,
        ..Config::default()
    };
    c.rooms.client_gate = gate;
    c.rooms.client_min_engine = Some(Version(13, 0, 17));
    c
}

async fn start(c: Config) -> T {
    let logs = Arc::new(Mutex::new(Vec::new()));
    let l = logs.clone();
    let sink: LogSink = Arc::new(move |line: &str| l.lock().unwrap().push(line.to_string()));
    T {
        hub: Hub::start(c, sink).await.expect("hub starts"),
        logs,
    }
}

fn room(n: u32) -> String {
    format!("room{n:0>18}")
}

fn secret(n: u32) -> String {
    format!("secret{n:0>37}")
}

async fn try_ws(
    t: &T,
    headers: &[(&str, &str)],
) -> Result<Ws, tokio_tungstenite::tungstenite::Error> {
    let mut req = format!("ws://{}/ws", t.hub.http_addr)
        .into_client_request()
        .unwrap();
    for (k, v) in headers {
        req.headers_mut().insert(
            tokio_tungstenite::tungstenite::http::HeaderName::from_bytes(k.as_bytes()).unwrap(),
            v.parse().unwrap(),
        );
    }
    tokio_tungstenite::connect_async(req)
        .await
        .map(|(ws, _)| ws)
}

async fn ws(t: &T, headers: &[(&str, &str)]) -> Ws {
    try_ws(t, headers).await.expect("websocket opens")
}

async fn send(ws: &mut Ws, v: Value) {
    ws.send(Message::text(v.to_string())).await.unwrap();
}

async fn recv(ws: &mut Ws) -> Value {
    loop {
        let m = tokio::time::timeout(WAIT, ws.next())
            .await
            .expect("a message in time")
            .expect("socket open")
            .expect("no socket error");
        match m {
            Message::Text(t) => return serde_json::from_str(t.as_str()).unwrap(),
            Message::Ping(_) | Message::Pong(_) => continue,
            other => panic!("expected text, got {other:?}"),
        }
    }
}

/// The close frame's code and reason.
async fn recv_close(ws: &mut Ws) -> Option<(u16, String)> {
    loop {
        match tokio::time::timeout(WAIT, ws.next())
            .await
            .expect("closes in time")
        {
            Some(Ok(Message::Close(f))) => {
                return f.map(|f| (u16::from(f.code), f.reason.to_string()))
            }
            Some(Ok(_)) => continue,
            Some(Err(_)) | None => return None,
        }
    }
}

/// The socket is told `why` and closed with 4000 and `why` as the reason.
async fn refused(ws: &mut Ws, why: &str) {
    assert_eq!(recv(ws).await, json!({"t": "error", "why": why}));
    assert_eq!(recv_close(ws).await, Some((4000, why.to_string())));
}

/// The words an engine from before 13.0.17 is refused with (the default minimum, 13.0.17).
const TOLD: &str = "This PS5Upload is too old for internet invites and rooms: update to 13.0.17 \
                    or newer from github.com/phantomptr/ps5upload/releases/latest";

/// The socket is told to update and closed with 4000 `unknown_client`.
async fn told(ws: &mut Ws) {
    assert_eq!(recv(ws).await, json!({"t": "error", "why": TOLD}));
    assert_eq!(
        recv_close(ws).await,
        Some((4000, "unknown_client".to_string()))
    );
}

async fn host(t: &T, headers: &[(&str, &str)], n: u32) -> Ws {
    let mut w = ws(t, headers).await;
    send(
        &mut w,
        json!({"v":1,"t":"host","room":room(n),"secret":secret(n)}),
    )
    .await;
    assert_eq!(
        recv(&mut w).await,
        json!({"t":"hosted","room":room(n),"caps":["ccode","scode"]})
    );
    w
}

async fn join(t: &T, headers: &[(&str, &str)], host_ws: &mut Ws, n: u32) -> Ws {
    let mut w = ws(t, headers).await;
    send(&mut w, json!({"v":1,"t":"join","room":room(n)})).await;
    let j = recv(&mut w).await;
    assert_eq!(j["t"], "joined", "{j}");
    assert_eq!(recv(host_ws).await["t"], "guest");
    w
}

/// A GET with `headers`: the status and the body.
async fn get(t: &T, path: &str, headers: &[(&str, &str)]) -> (u16, String, String) {
    let mut s = TcpStream::connect(t.hub.http_addr).await.unwrap();
    let mut req = format!("GET {path} HTTP/1.1\r\nhost: x\r\nconnection: close\r\n");
    for (k, v) in headers {
        req.push_str(&format!("{k}: {v}\r\n"));
    }
    req.push_str("\r\n");
    s.write_all(req.as_bytes()).await.unwrap();
    let mut out = String::new();
    tokio::time::timeout(WAIT, s.read_to_string(&mut out))
        .await
        .unwrap()
        .unwrap();
    let status = out[9..12].parse().unwrap();
    let (head, body) = out.split_once("\r\n\r\n").unwrap_or((&out, ""));
    (status, head.to_ascii_lowercase(), body.to_string())
}

fn metric(t: &T, name: &str) -> u64 {
    let text = t.hub.shared.metrics_text();
    text.lines()
        .find_map(|l| l.strip_prefix(name)?.strip_prefix(' ')?.parse().ok())
        .unwrap_or_else(|| panic!("{name} in metrics"))
}

fn clients(t: &T, via: &str, client: &str) -> u64 {
    metric(
        t,
        &format!("hub_clients_total{{via=\"{via}\",client=\"{client}\"}}"),
    )
}

#[tokio::test]
async fn report_mode_serves_everyone_and_counts_who_they_are() {
    let t = start(cfg(Gate::Report)).await;
    assert_eq!(metric(&t, "hub_client_gate"), 1);
    // A program that names nothing still hosts, and a browser page that hosts is only counted.
    let mut h = host(&t, &[], 1).await;
    let _page = join(&t, &[("origin", SITE)], &mut h, 1).await;
    let _g = join(&t, &[(CLIENT_HEADER, ENGINE)], &mut h, 1).await;
    let _p = join(&t, &[("user-agent", "PS5UploadPlay")], &mut h, 1).await;
    let _b = host(&t, &[("origin", SITE)], 2).await;
    let _o = host(&t, &[(CLIENT_HEADER, "engine/13.0.16")], 3).await;
    let _x = host(&t, &[(CLIENT_HEADER, "someone-else/1.0.0")], 4).await;
    assert_eq!(clients(&t, "ws", "unidentified"), 1);
    assert_eq!(clients(&t, "ws", "browser"), 2);
    assert_eq!(clients(&t, "ws", "engine"), 1);
    assert_eq!(clients(&t, "ws", "play_legacy"), 1);
    assert_eq!(clients(&t, "ws", "old"), 1, "below HUB_CLIENT_MIN_ENGINE");
    assert_eq!(clients(&t, "ws", "unknown"), 1);
    assert_eq!(metric(&t, "hub_browser_hosts_total"), 1);
    // The rooms list too, and nobody is refused.
    assert_eq!(get(&t, "/rooms", &[]).await.0, 200);
    assert_eq!(
        get(&t, "/rooms", &[(CLIENT_HEADER, "play/1.2.0")]).await.0,
        200
    );
    assert_eq!(clients(&t, "http", "unidentified"), 1);
    assert_eq!(clients(&t, "http", "play"), 1);
    for why in ["unknown_client", "update_app", "browser_host"] {
        assert_eq!(
            metric(&t, &format!("hub_clients_refused_total{{why=\"{why}\"}}")),
            0
        );
    }
    // The count is in the summary line, so `fly logs` shows it without the metrics port.
    let end = tokio::time::Instant::now() + WAIT;
    loop {
        let seen = t.logs.lock().unwrap().iter().any(|l| {
            l.starts_with("hub: summary")
                && l.contains("client_gate=report")
                && l.contains("unknown_clients=")
        });
        if seen {
            break;
        }
        assert!(tokio::time::Instant::now() < end, "a summary line");
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
}

#[tokio::test]
async fn enforce_mode_refuses_other_clients_and_serves_ours() {
    let t = start(cfg(Gate::Enforce)).await;
    assert_eq!(metric(&t, "hub_client_gate"), 2);

    // Ours: an engine that names itself hosts; our page, an engine (the bridge) and Play join,
    // released Play known by its User-Agent.
    let mut h = host(&t, &[(CLIENT_HEADER, ENGINE)], 1).await;
    let _page = join(&t, &[("origin", SITE)], &mut h, 1).await;
    let _app = join(&t, &[("origin", "tauri://localhost")], &mut h, 1).await;
    let _bridge = join(&t, &[(CLIENT_HEADER, ENGINE)], &mut h, 1).await;
    let _play = join(&t, &[(CLIENT_HEADER, "play/1.2.0")], &mut h, 1).await;
    let _legacy = join(&t, &[("user-agent", "PS5UploadPlay")], &mut h, 1).await;

    // A program that names nothing (an engine from before 13.0.17): told to update, closed.
    for headers in [&[][..], &[("user-agent", "python-requests/2.32")][..]] {
        let mut w = ws(&t, headers).await;
        told(&mut w).await;
    }
    // Something that is not ours: told why, closed.
    for headers in [
        &[(CLIENT_HEADER, "someone-else/1.0.0")][..],
        &[(CLIENT_HEADER, "engine")][..],
    ] {
        let mut w = ws(&t, headers).await;
        refused(&mut w, "unknown_client").await;
    }
    // An engine below the minimum: told to update.
    let mut old = ws(&t, &[(CLIENT_HEADER, "engine/13.0.16")]).await;
    refused(&mut old, "update_app").await;
    // A browser page may join but not host (even our own site's).
    let mut b = ws(&t, &[("origin", SITE)]).await;
    send(
        &mut b,
        json!({"v":1,"t":"host","room":room(2),"secret":secret(2)}),
    )
    .await;
    refused(&mut b, "unknown_client").await;
    // Another website: 403 before the upgrade, as before.
    match try_ws(&t, &[("origin", "https://other.example")]).await {
        Err(tokio_tungstenite::tungstenite::Error::Http(r)) => assert_eq!(r.status(), 403),
        other => panic!("expected 403, got {:?}", other.map(|_| ())),
    }

    assert_eq!(
        metric(&t, "hub_clients_refused_total{why=\"unknown_client\"}"),
        2
    );
    assert_eq!(
        metric(&t, "hub_clients_refused_total{why=\"update_shown\"}"),
        2
    );
    assert_eq!(
        metric(&t, "hub_clients_refused_total{why=\"update_app\"}"),
        1
    );
    assert_eq!(
        metric(&t, "hub_clients_refused_total{why=\"browser_host\"}"),
        1
    );
    assert_eq!(metric(&t, "hub_errors_total{kind=\"unknown_client\"}"), 5);

    // The rooms list: our site (with CORS) and our apps, nobody else.
    let (st, head, _) = get(&t, "/rooms", &[("origin", SITE)]).await;
    assert_eq!(st, 200);
    assert!(head.contains(&format!("access-control-allow-origin: {SITE}")));
    assert_eq!(get(&t, "/rooms", &[(CLIENT_HEADER, ENGINE)]).await.0, 200);
    assert_eq!(
        get(&t, "/rooms", &[("user-agent", "PS5UploadPlay")])
            .await
            .0,
        200
    );
    // An app that names nothing gets the update card (see the test below), one with a client
    // header that is not ours the plain refusal.
    let (st, _, body) = get(&t, "/rooms", &[]).await;
    assert_eq!(st, 200);
    assert!(body.contains("PS5Upload-update-needed"), "{body}");
    let (st, _, body) = get(&t, "/rooms", &[(CLIENT_HEADER, "someone-else/1.0.0")]).await;
    assert_eq!(st, 403);
    assert_eq!(body, json!({"why": "unknown_client"}).to_string());
    let (st, _, body) = get(
        &t,
        "/rooms/status?r=abc",
        &[(CLIENT_HEADER, "engine/12.0.0")],
    )
    .await;
    assert_eq!(st, 403);
    assert_eq!(body, json!({"why": "update_app"}).to_string());
    assert_eq!(
        get(&t, "/rooms", &[("origin", "https://other.example")])
            .await
            .0,
        403
    );
}

#[tokio::test]
async fn the_gate_changes_at_run_time_from_control_lines() {
    let mut c = cfg(Gate::Report);
    c.rooms.admin_token = Some("a-long-enough-admin-token".into());
    c.metrics_listen = Some("127.0.0.1:0".parse().unwrap());
    let t = start(c).await;
    let _h = host(&t, &[], 1).await;
    let admin = t.hub.metrics_addr.unwrap();
    let post = |body: &'static str| async move {
        let mut s = TcpStream::connect(admin).await.unwrap();
        let req = format!(
            "POST /admin/control HTTP/1.1\r\nhost: x\r\nconnection: close\r\n\
             authorization: Bearer a-long-enough-admin-token\r\ncontent-length: {}\r\n\r\n{body}",
            body.len()
        );
        s.write_all(req.as_bytes()).await.unwrap();
        let mut out = String::new();
        s.read_to_string(&mut out).await.unwrap();
        out
    };
    let out = post("client_gate enforce\nmin_engine off").await;
    assert!(out.contains("\"client_gate\":\"enforce\""), "{out}");
    assert!(out.contains("\"min_engine\":null"), "{out}");
    assert!(out.contains("\"tell_old\":true"), "{out}");
    let mut w = ws(&t, &[]).await;
    told(&mut w).await;
    // tell_old off (the lines replace the overlay): the plain refusal, on the socket and the list.
    let out = post("client_gate enforce\nmin_engine off\ntell_old off").await;
    assert!(out.contains("\"tell_old\":false"), "{out}");
    let mut w = ws(&t, &[]).await;
    refused(&mut w, "unknown_client").await;
    let (st, _, body) = get(&t, "/rooms", &[]).await;
    assert_eq!((st, body.as_str()), (403, "{\"why\":\"unknown_client\"}"));
    post("client_gate enforce\nmin_engine off").await;
    let mut w = ws(&t, &[]).await;
    told(&mut w).await;
    // min_engine off: an older engine that names itself is served.
    let _o = host(&t, &[(CLIENT_HEADER, "engine/13.0.16")], 2).await;
    // Back to report: served again.
    post("client_gate report").await;
    let _again = host(&t, &[], 3).await;
}

/// What 13.0.0 to 13.0.16 read from the update card (pinned: their parsers are released and
/// can't change; `tests/fixtures/old_app_update_list.json` is the same answer, and the report of
/// this change decoded it with those releases' own `readRoomList`).
const UPDATE_LIST: &str = include_str!("fixtures/old_app_update_list.json");

#[tokio::test]
async fn an_old_app_gets_an_update_card_it_can_not_join() {
    let t = start(cfg(Gate::Enforce)).await;
    // A host of ours is served as before.
    let mut h = host(&t, &[(CLIENT_HEADER, ENGINE)], 1).await;

    // The list (whatever its query): one card that says to update, never cached.
    for path in ["/rooms", "/rooms?sort=game&free=1&proto=2&page=1&net=o"] {
        let (st, head, body) = get(&t, path, &[]).await;
        assert_eq!(st, 200, "{path}");
        assert!(head.contains("cache-control: no-store"), "{head}");
        assert!(!head.contains("access-control-allow-origin"), "{head}");
        let got: Value = serde_json::from_str(&body).unwrap();
        let want: Value = serde_json::from_str(UPDATE_LIST).unwrap();
        assert_eq!(got, want, "{path}");
    }
    let list: Value = serde_json::from_str(UPDATE_LIST).unwrap();
    let card = &list["rooms"][0];
    // What the apps check before they show a card (rooms.ts readCard) and what they cut to.
    let id = card["room"].as_str().unwrap();
    assert!(
        (16..=32).contains(&id.len()) && id.len() != 22,
        "never a hub room id"
    );
    assert!(id
        .bytes()
        .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_'));
    assert!(card["name"].as_str().unwrap().len() <= 40);
    assert!(card["host"].as_str().unwrap().len() <= 32);
    let line = card["game"]["title"].as_str().unwrap();
    assert!(line.len() <= 80, "{line}");
    assert!(
        line.contains("13.0.17")
            && line.contains("github.com/phantomptr/ps5upload/releases/latest")
    );
    // The button is "Update to join" and greyed: the card's protocol is below the list's minimum.
    assert!(card["proto"].as_u64().unwrap() < list["proto"]["min"].as_u64().unwrap());
    assert_eq!(
        list["app"]["latest"], "13.0.17",
        "A newer PS5Upload is available (13.0.17)"
    );

    // The friends lookup and the covers find nothing; Details say the same words.
    let (st, _, body) = get(&t, &format!("/rooms/status?r={}", room(1)), &[]).await;
    assert_eq!((st, body.as_str()), (200, r#"{"every_s":3600,"rooms":{}}"#));
    let (st, _, body) = get(&t, "/rooms/art?i=abcdefghij", &[]).await;
    assert_eq!((st, body.as_str()), (200, r#"{"art":{}}"#));
    let (st, _, body) = get(&t, &format!("/rooms/{id}/preview"), &[]).await;
    assert_eq!(st, 200);
    let p: Value = serde_json::from_str(&body).unwrap();
    assert_eq!(p["room"]["name"], card["name"]);
    assert_eq!(p["game"]["title"], card["game"]["title"]);
    assert_eq!(p["players"], json!([]));

    // Joining the card is a socket: refused for this app as before, and no room for anyone.
    // (An old engine sends its first line at once and reads after: the words still come.)
    let mut w = ws(&t, &[]).await;
    send(&mut w, json!({"v":1,"t":"join","room":id})).await;
    told(&mut w).await;
    let mut page = ws(&t, &[("origin", SITE)]).await;
    send(&mut page, json!({"v":1,"t":"join","room":id})).await;
    assert_eq!(recv(&mut page).await["t"], "error");

    // Our page, our apps and Play get the real list, without the card.
    for headers in [
        &[("origin", SITE)][..],
        &[(CLIENT_HEADER, ENGINE)][..],
        &[("user-agent", "PS5UploadPlay")][..],
    ] {
        let (st, _, body) = get(&t, "/rooms", headers).await;
        assert_eq!(st, 200);
        assert!(
            !body.contains("PS5Upload-update-needed"),
            "{headers:?}: {body}"
        );
        let v: Value = serde_json::from_str(&body).unwrap();
        assert_eq!(v["proto"]["min"], 2, "{body}");
    }
    let (st, _, _) = get(&t, &format!("/rooms/{id}/preview"), &[("origin", SITE)]).await;
    assert_eq!(st, 404);

    // Counted: 2 lists, a lookup, covers, Details and one socket told to update.
    assert_eq!(
        metric(&t, "hub_clients_refused_total{why=\"update_shown\"}"),
        6
    );
    assert_eq!(
        metric(&t, "hub_clients_refused_total{why=\"unknown_client\"}"),
        0
    );
    assert_eq!(metric(&t, "hub_rooms_list_total{result=\"update\"}"), 2);
    assert_eq!(metric(&t, "hub_rooms_status_total{result=\"update\"}"), 1);
    assert_eq!(metric(&t, "hub_rooms_art_total{result=\"update\"}"), 1);
    assert_eq!(metric(&t, "hub_previews_total{result=\"update\"}"), 1);
    drop(h.close(None).await);
}

#[tokio::test]
async fn the_update_card_names_the_minimum_engine_when_it_is_higher() {
    let mut c = cfg(Gate::Enforce);
    c.rooms.client_min_engine = Some(Version(13, 1, 0));
    c.rooms.app_latest = Some("13.1.1".into());
    let t = start(c).await;
    let (_, _, body) = get(&t, "/rooms", &[]).await;
    let v: Value = serde_json::from_str(&body).unwrap();
    assert_eq!(
        v["rooms"][0]["game"]["title"],
        "Update to 13.1.0 or newer: github.com/phantomptr/ps5upload/releases/latest"
    );
    assert_eq!(
        v["app"]["latest"], "13.1.1",
        "the hub's latest, newer than the minimum"
    );
    let mut w = ws(&t, &[]).await;
    assert!(recv(&mut w).await["why"]
        .as_str()
        .unwrap()
        .contains("update to 13.1.0 or newer"));
}
