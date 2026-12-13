//! Play Rooms over real sockets: cards (create, update, renew, delist, expiry, limits,
//! validation), the cached list (paging, sorts, filters, CORS), the friends lookup, relayed
//! previews, knocks, kill switches, the run-time blocklist, cut-back mode, limits that leave
//! people alone and slow robots down, and privacy (no address in any response or log).

use std::net::SocketAddr;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use futures_util::{SinkExt, StreamExt};
use ps5upload_hub::geo::Geo;
use ps5upload_hub::hub::room_for_secret;
use ps5upload_hub::rooms::{art_id, pow_ok, solve_pow};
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

struct T {
    hub: Hub,
    logs: Arc<Mutex<Vec<String>>>,
}

/// Rooms test settings: a trusted local proxy (so `x-forwarded-for` names the client), a cheap
/// proof of work and a fast tick.
fn cfg() -> Config {
    let mut c = Config {
        http_listen: "127.0.0.1:0".parse().unwrap(),
        stun_listen: Vec::new(),
        trusted_proxies: vec!["127.0.0.1".parse().unwrap()],
        ..Config::default()
    };
    c.rooms.pow_bits = 8;
    c.rooms.tick = Duration::from_millis(50);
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

fn secret(n: u32) -> String {
    format!("secret{n:0>37}")
}

/// Client `n`'s address (a documentation range).
fn ip(n: u32) -> String {
    format!("203.0.{}.{}", 113 + n / 250, 1 + n % 250)
}

async fn ws(t: &T, xff: &str) -> Ws {
    let mut req = format!("ws://{}/ws", t.hub.http_addr)
        .into_client_request()
        .unwrap();
    req.headers_mut()
        .insert("x-forwarded-for", xff.parse().unwrap());
    tokio_tungstenite::connect_async(req).await.unwrap().0
}

async fn send(ws: &mut Ws, v: Value) {
    ws.send(Message::text(v.to_string())).await.unwrap();
}

async fn recv(ws: &mut Ws) -> Value {
    loop {
        let m = tokio::time::timeout(WAIT, ws.next())
            .await
            .expect("a message in time")
            .expect("open")
            .expect("no error");
        match m {
            Message::Text(t) => return serde_json::from_str(t.as_str()).unwrap(),
            Message::Ping(_) | Message::Pong(_) => continue,
            other => panic!("expected text, got {other:?}"),
        }
    }
}

async fn recv_close(ws: &mut Ws) -> Option<u16> {
    loop {
        match tokio::time::timeout(WAIT, ws.next()).await.expect("closes") {
            Some(Ok(Message::Close(f))) => return f.map(|f| u16::from(f.code)),
            Some(Ok(_)) => continue,
            Some(Err(_)) | None => return None,
        }
    }
}

async fn quiet(ws: &mut Ws, d: Duration) {
    let end = tokio::time::Instant::now() + d;
    loop {
        match tokio::time::timeout_at(end, ws.next()).await {
            Err(_) => return,
            Ok(Some(Ok(Message::Ping(_) | Message::Pong(_)))) => continue,
            Ok(other) => panic!("expected nothing, got {other:?}"),
        }
    }
}

/// A lobby host: returns its socket, room id and proof-of-work nonce.
async fn lobby(t: &T, n: u32, xff: &str) -> (Ws, String, String) {
    let s = secret(n);
    let r = room_for_secret(&s);
    let mut h = ws(t, xff).await;
    send(
        &mut h,
        json!({"v":1,"t":"host","room":r,"secret":s,"lobby":true}),
    )
    .await;
    let m = recv(&mut h).await;
    assert_eq!(m["t"], "hosted");
    assert_eq!(m["room"], r);
    assert_eq!(m["lobby"], true);
    assert_eq!(
        m["caps"],
        json!(["ads", "cid", "knock", "preview", "status", "sum", "v16"])
    );
    let nonce = m["ad_pow"]["n"].as_str().unwrap().to_string();
    assert_eq!(m["ad_pow"]["bits"], 8);
    (h, r, nonce)
}

fn card(name: &str) -> Value {
    json!({"listed": true, "name": name, "host": "Sam", "tag": "4F2A",
           "game": {"title": "It Takes Two", "id": "PPSA01234"},
           "proto": 2, "ver": "13.0.0", "caps": ["web", "ps5app", "preview"],
           "slots": [1, 4], "pw": false, "lang": "en", "region": "eu-west",
           "pk": "B".repeat(44)})
}

/// Creates a card; returns the hub's answer.
async fn create(h: &mut Ws, nonce: &str, c: Value) -> Value {
    send(h, json!({"t":"ad","ad":c,"pow":solve_pow(nonce, 8)})).await;
    recv(h).await
}

/// A listed lobby with a card.
async fn listed(t: &T, n: u32, xff: &str, c: Value) -> (Ws, String) {
    let (mut h, r, nonce) = lobby(t, n, xff).await;
    let a = create(&mut h, &nonce, c).await;
    assert_eq!(a["t"], "ad_ok", "{a}");
    (h, r)
}

struct Http {
    status: u16,
    head: String,
    body: String,
}

impl Http {
    fn json(&self) -> Value {
        serde_json::from_str(&self.body).unwrap_or_else(|_| panic!("json: {}", self.body))
    }
    fn header(&self, name: &str) -> Option<String> {
        self.head.lines().find_map(|l| {
            let (k, v) = l.split_once(':')?;
            k.trim()
                .eq_ignore_ascii_case(name)
                .then(|| v.trim().to_string())
        })
    }
}

async fn get_at(addr: SocketAddr, path: &str, extra: &[(&str, &str)]) -> Http {
    request(addr, "GET", path, extra, "").await
}

async fn request(
    addr: SocketAddr,
    method: &str,
    path: &str,
    extra: &[(&str, &str)],
    body: &str,
) -> Http {
    let mut s = TcpStream::connect(addr).await.unwrap();
    let mut req = format!("{method} {path} HTTP/1.1\r\nhost: x\r\nconnection: close\r\n");
    for (k, v) in extra {
        req.push_str(&format!("{k}: {v}\r\n"));
    }
    req.push_str(&format!("content-length: {}\r\n\r\n{body}", body.len()));
    s.write_all(req.as_bytes()).await.unwrap();
    let mut out = String::new();
    tokio::time::timeout(WAIT, s.read_to_string(&mut out))
        .await
        .unwrap()
        .unwrap();
    let (head, body) = out.split_once("\r\n\r\n").unwrap_or((&out, ""));
    let status = head.split_whitespace().nth(1).unwrap().parse().unwrap();
    Http {
        status,
        head: head.to_string(),
        body: body.to_string(),
    }
}

async fn get(t: &T, path: &str, xff: &str) -> Http {
    get_at(t.hub.http_addr, path, &[("x-forwarded-for", xff)]).await
}

fn metric(text: &str, line: &str) -> u64 {
    text.lines()
        .find_map(|l| l.strip_prefix(line)?.strip_prefix(' ')?.parse().ok())
        .unwrap_or_else(|| panic!("{line} in metrics"))
}

async fn eventually(mut f: impl FnMut() -> bool) {
    for _ in 0..200 {
        if f() {
            return;
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    panic!("never happened");
}

/// No IPv4 or IPv6 address anywhere in `text`.
fn no_address(text: &str) {
    assert!(
        !ps5upload_hub::rooms::has_address(text),
        "an address in: {text}"
    );
    assert!(!text.contains("203.0."), "{text}");
    assert!(!text.contains("127.0.0.1"), "{text}");
}

/// An answer this nonce's proof of work refuses. A fixed string like "nope" passes 8 bits by
/// chance about once in 256 runs (the nonce is fresh each time), which made tests flaky.
fn wrong_pow(nonce: &str) -> String {
    (0u32..)
        .map(|i| format!("wrong{i}"))
        .find(|a| !pow_ok(nonce, a, 8))
        .unwrap()
}

#[tokio::test]
async fn a_card_is_created_listed_updated_renewed_and_delisted() {
    let mut c = cfg();
    c.rooms.list_cache = Duration::from_millis(200);
    let t = start(c).await;
    let (mut h, r, nonce) = lobby(&t, 1, &ip(1)).await;
    // No or a wrong proof of work.
    send(&mut h, json!({"t":"ad","ad":card("Couch chaos")})).await;
    assert_eq!(recv(&mut h).await, json!({"t":"ad_refused","why":"pow"}));
    send(
        &mut h,
        json!({"t":"ad","ad":card("Couch chaos"),"pow":wrong_pow(&nonce)}),
    )
    .await;
    assert_eq!(recv(&mut h).await, json!({"t":"ad_refused","why":"pow"}));
    let a = create(&mut h, &nonce, card("Couch chaos")).await;
    assert_eq!(a["t"], "ad_ok");
    let until = a["until"].as_u64().unwrap();
    let list = get(&t, "/rooms", &ip(50)).await;
    assert_eq!(list.status, 200);
    no_address(&list.body);
    let v = list.json();
    assert_eq!(v["proto"], json!({"min": 2, "latest": 2}));
    assert_eq!(v["next"], Value::Null);
    let room = &v["rooms"][0];
    assert_eq!(room["room"], r);
    assert_eq!(room["name"], "Couch chaos");
    assert_eq!(room["host"], "Sam");
    assert_eq!(room["tag"], "4F2A");
    assert_eq!(
        room["game"],
        json!({"title": "It Takes Two", "id": "PPSA01234"})
    );
    assert_eq!(room["slots"], json!([1, 4]));
    // A card without viewers (an engine before 13.0.8): the list entry has no such key.
    assert!(room.get("viewers").is_none());
    assert_eq!(room["region"], "eu-west");
    assert!(
        room.get("pk").is_none(),
        "the key is in the friends lookup, not the list"
    );
    // Update: renews too.
    let mut c2 = card("Couch chaos");
    c2["slots"] = json!([4, 4]);
    c2["viewers"] = json!([1, 2]);
    send(&mut h, json!({"t":"ad","ad":c2})).await;
    assert_eq!(recv(&mut h).await, json!({"t":"ad_ok","until":until}));
    send(&mut h, json!({"t":"ad"})).await;
    assert_eq!(recv(&mut h).await, json!({"t":"ad_ok","until":until}));
    tokio::time::sleep(Duration::from_millis(700)).await;
    let v = get(&t, "/rooms", &ip(50)).await.json();
    // Full of players, and one of two viewers' places taken: both counts are in the list and
    // the status.
    assert_eq!(v["rooms"][0]["slots"], json!([4, 4]));
    assert_eq!(v["rooms"][0]["viewers"], json!([1, 2]));
    let st = get(&t, &format!("/rooms/status?r={r}"), &ip(51))
        .await
        .json();
    assert_eq!(st["rooms"][&r]["slots"], json!([4, 4]));
    assert_eq!(st["rooms"][&r]["viewers"], json!([1, 2]));
    // Viewers that make no sense refuse the update; the card stays as it was (every wrong shape:
    // rooms::tests::every_bad_field_is_refused_with_its_reason).
    let mut c3 = card("Couch chaos");
    c3["viewers"] = json!([3, 2]);
    send(&mut h, json!({"t":"ad","ad":c3})).await;
    assert_eq!(recv(&mut h).await, json!({"t":"ad_refused","why":"bad"}));
    let v = get(&t, "/rooms", &ip(52)).await.json();
    assert_eq!(v["rooms"][0]["viewers"], json!([1, 2]));
    // A bad update keeps the card as it was.
    let mut bad = card("x");
    bad["slots"] = json!([1, 4]);
    send(&mut h, json!({"t":"ad","ad":bad})).await;
    assert_eq!(recv(&mut h).await, json!({"t":"ad_refused","why":"name"}));
    // Delist: a new nonce for the next create.
    send(&mut h, json!({"t":"unad"})).await;
    let g = recv(&mut h).await;
    assert_eq!(g["t"], "ad_gone");
    assert_eq!(g["why"], "unad");
    let n2 = g["ad_pow"]["n"].as_str().unwrap().to_string();
    assert_ne!(n2, nonce, "a nonce is spent by its create");
    tokio::time::sleep(Duration::from_millis(700)).await;
    assert_eq!(get(&t, "/rooms", &ip(50)).await.json()["rooms"], json!([]));
    // The spent nonce does not create again; the new one does.
    send(
        &mut h,
        json!({"t":"ad","ad":card("Couch chaos"),"pow":solve_pow(&nonce, 8)}),
    )
    .await;
    let again = recv(&mut h).await;
    assert!(again["t"] == "ad_ok" || again == json!({"t":"ad_refused","why":"pow"}));
    if again["t"] != "ad_ok" {
        assert_eq!(create(&mut h, &n2, card("Couch chaos")).await["t"], "ad_ok");
    }
    let m = t.hub.shared.metrics_text();
    assert_eq!(metric(&m, "hub_ads_listed"), 1);
    assert_eq!(metric(&m, "hub_ads_total{kind=\"created\"}"), 2);
    assert_eq!(metric(&m, "hub_ads_removed_total{why=\"unad\"}"), 1);
}

#[tokio::test]
async fn a_card_lives_only_while_its_socket_does() {
    let t = start(cfg()).await;
    let (h, r) = listed(&t, 1, &ip(1), card("Couch chaos")).await;
    let st = get(&t, &format!("/rooms/status?r={r}"), &ip(9))
        .await
        .json();
    assert!(st["rooms"][&r].is_object());
    drop(h);
    eventually(|| metric(&t.hub.shared.metrics_text(), "hub_ads_listed") == 0).await;
    let st = get(&t, &format!("/rooms/status?r={r}"), &ip(9))
        .await
        .json();
    assert_eq!(st["rooms"], json!({}));
    assert_eq!(
        metric(
            &t.hub.shared.metrics_text(),
            "hub_ads_removed_total{why=\"closed\"}"
        ),
        1
    );
}

#[tokio::test]
async fn cards_expire_unrenewed_and_after_their_lifetime() {
    let mut c = cfg();
    c.rooms.ad_renew = Duration::from_millis(300);
    let t = start(c).await;
    let (mut h, _) = listed(&t, 1, &ip(1), card("Stale room")).await;
    let g = recv(&mut h).await;
    assert_eq!(g["t"], "ad_gone");
    assert_eq!(g["why"], "stale");
    // A renewed card stays until its lifetime ends.
    let mut c = cfg();
    c.rooms.ad_max_age = Duration::from_millis(600);
    c.rooms.ad_renew = Duration::from_millis(400);
    let t = start(c).await;
    let (mut h, _) = listed(&t, 1, &ip(1), card("Old room")).await;
    for _ in 0..3 {
        tokio::time::sleep(Duration::from_millis(150)).await;
        send(&mut h, json!({"t":"ad"})).await;
        assert_eq!(recv(&mut h).await["t"], "ad_ok");
    }
    let g = loop {
        let m = recv(&mut h).await;
        if m["t"] == "ad_gone" {
            break m;
        }
    };
    assert_eq!(g["why"], "expired");
    assert!(g["ad_pow"]["n"].is_string());
}

#[tokio::test]
async fn limits_per_socket_ip_hub_and_creates() {
    let mut c = cfg();
    c.rooms.max_ads = 3;
    c.rooms.creates_per_hour = 3;
    let t = start(c).await;
    // Invite rooms carry no cards.
    let s = secret(90);
    let r = room_for_secret(&s);
    let mut plain = ws(&t, &ip(90)).await;
    send(&mut plain, json!({"v":1,"t":"host","room":r,"secret":s})).await;
    assert_eq!(
        recv(&mut plain).await,
        json!({"t":"hosted","room":r,"caps":["ccode","scode"]})
    );
    send(
        &mut plain,
        json!({"t":"ad","ad":card("Plain room"),"pow":"0"}),
    )
    .await;
    assert_eq!(
        recv(&mut plain).await,
        json!({"t":"ad_refused","why":"no_lobby"})
    );
    // A lobby must be a bound id.
    let mut odd = ws(&t, &ip(91)).await;
    send(
        &mut odd,
        json!({"v":1,"t":"host","room":"A".repeat(22),"secret":secret(91),"lobby":true}),
    )
    .await;
    assert_eq!(recv(&mut odd).await["why"], "bad_room");
    // Two cards per client.
    let _a = listed(&t, 1, &ip(1), card("Room one")).await;
    let _b = listed(&t, 2, &ip(1), card("Room two")).await;
    let (mut h3, _, n3) = lobby(&t, 3, &ip(1)).await;
    assert_eq!(
        create(&mut h3, &n3, card("Room three")).await["why"],
        "limit"
    );
    // The hub's cap refuses, never evicts.
    let _c = listed(&t, 4, &ip(2), card("Room four")).await;
    let (mut h5, _, n5) = lobby(&t, 5, &ip(3)).await;
    assert_eq!(create(&mut h5, &n5, card("Room five")).await["why"], "busy");
    assert_eq!(metric(&t.hub.shared.metrics_text(), "hub_ads_listed"), 3);
    // Creates per client per hour: create, delist, again...
    let mut c = cfg();
    c.rooms.creates_per_hour = 2;
    let t = start(c).await;
    let (mut h, _, mut nonce) = lobby(&t, 1, &ip(1)).await;
    for i in 0..3 {
        let a = create(&mut h, &nonce, card("Again room")).await;
        if i == 2 {
            assert_eq!(a, json!({"t":"ad_refused","why":"limit"}));
            break;
        }
        assert_eq!(a["t"], "ad_ok");
        send(&mut h, json!({"t":"unad"})).await;
        nonce = recv(&mut h).await["ad_pow"]["n"]
            .as_str()
            .unwrap()
            .to_string();
    }
    // Updates per card: a burst, then `rate`, the card stays.
    let t = start(cfg()).await;
    let (mut h, _) = listed(&t, 1, &ip(1), card("Busy room")).await;
    let mut rate = 0;
    for _ in 0..10 {
        send(&mut h, json!({"t":"ad"})).await;
        let a = recv(&mut h).await;
        if a["why"] == "rate" {
            rate += 1;
        }
    }
    assert!(rate > 0);
}

#[tokio::test]
async fn bad_cards_are_refused_with_their_reason() {
    let t = start(cfg()).await;
    let (mut h, _, nonce) = lobby(&t, 1, &ip(1)).await;
    let pow = solve_pow(&nonce, 8);
    let mut cases = Vec::new();
    for (k, v, why) in [
        ("name", json!("Join discord now"), "name"),
        ("name", json!("Admin"), "name"),
        ("host", json!("ps5upload team"), "name"),
        ("game", json!({"title": "x", "id": "bad"}), "game"),
        ("proto", json!(1), "old"),
        ("slots", json!([9, 4]), "bad"),
    ] {
        let mut c = card("Fine room");
        c[k] = v;
        cases.push((c, why));
    }
    let mut huge = card("Fine room");
    huge["caps"] = json!(vec!["x".repeat(16); 16]);
    huge["pad"] = json!("y".repeat(900));
    cases.push((huge, "bad"));
    for (c, why) in cases {
        send(&mut h, json!({"t":"ad","ad":c,"pow":pow})).await;
        assert_eq!(
            recv(&mut h).await,
            json!({"t":"ad_refused","why":why}),
            "{c}"
        );
    }
    // Ads from a guest socket are a protocol error.
    let mut g = ws(&t, &ip(2)).await;
    send(&mut g, json!({"t":"ad","ad":card("x")})).await;
    assert_eq!(recv(&mut g).await["why"], "bad_state");
}

#[tokio::test]
async fn the_list_is_cached_paged_by_bytes_sorted_and_filtered() {
    let mut c = cfg();
    c.rooms.max_ads_per_ip = 100;
    c.rooms.creates_per_hour = 100;
    c.rooms.list_cache = Duration::from_millis(1000);
    let t = start(c).await;
    let mut hosts = Vec::new();
    for i in 0..30u32 {
        let mut c = card(&format!("Room {i}"));
        c["slots"] = json!([1 + i % 4, 4]);
        c["pw"] = json!(i % 3 == 0);
        c["proto"] = json!(if i % 10 == 0 { 5 } else { 2 });
        if i % 5 == 0 {
            c["game"] = json!({"title": "Astro Bot", "id": "PPSA05555"});
        }
        // Long enough names that a page is cut by bytes before items.
        c["name"] = json!(format!("Room number {i:02} long name"));
        hosts.push(listed(&t, i, &ip(i), c).await);
        tokio::time::sleep(Duration::from_millis(2)).await;
    }
    let first = get(&t, "/rooms", &ip(200)).await;
    assert!(first.body.len() <= 2048 + 200, "{} bytes", first.body.len());
    no_address(&first.body);
    let v = first.json();
    let n = v["rooms"].as_array().unwrap().len();
    assert!((1..=12).contains(&n), "{n}");
    // Walk every page: each room once.
    let mut seen = std::collections::HashSet::new();
    let mut page = Value::from(0);
    while let Some(p) = page.as_u64() {
        let v = get(&t, &format!("/rooms?page={p}"), &ip(200)).await.json();
        for r in v["rooms"].as_array().unwrap() {
            assert!(seen.insert(r["room"].as_str().unwrap().to_string()));
        }
        page = v["next"].clone();
    }
    assert_eq!(seen.len(), 30);
    // The same query again is a hit; random extra keys share it.
    let _ = get(&t, "/rooms", &ip(200)).await;
    let m0 = t.hub.shared.metrics_text();
    let _ = get(&t, "/rooms?junk=1", &ip(201)).await;
    let _ = get(&t, "/rooms?x=2&y=3", &ip(202)).await;
    let m1 = t.hub.shared.metrics_text();
    let hits = |m: &str| metric(m, "hub_rooms_list_total{result=\"hit\"}");
    assert_eq!(hits(&m1), hits(&m0) + 2);
    // Filters.
    let rooms = |v: &Value| v["rooms"].as_array().unwrap().clone();
    let all = |q: &'static str| {
        let t = &t;
        async move {
            let mut out = Vec::new();
            let mut page = Value::from(0);
            while let Some(p) = page.as_u64() {
                let v = get(t, &format!("/rooms?{q}&page={p}"), &ip(203))
                    .await
                    .json();
                out.extend(rooms(&v));
                page = v["next"].clone();
            }
            out
        }
    };
    let astro = all("game=PPSA05555").await;
    assert_eq!(astro.len(), 6);
    assert_eq!(all("game=astro").await.len(), 6);
    assert!(all("free=1")
        .await
        .iter()
        .all(|r| r["slots"][0].as_u64() < r["slots"][1].as_u64()));
    assert!(all("nopw=1").await.iter().all(|r| r["pw"] == false));
    // Works with my version: protocol 2 viewers see 2 and (2 +- 2) but not 5.
    let compat = all("proto=2").await;
    assert_eq!(compat.len(), 27);
    assert!(compat.iter().all(|r| r["proto"] == 2));
    assert_eq!(all("lang=en").await.len(), 30);
    assert_eq!(all("lang=de").await.len(), 0);
    // Sorts.
    let players = rooms(&get(&t, "/rooms?sort=players", &ip(204)).await.json());
    let p: Vec<u64> = players
        .iter()
        .map(|r| r["slots"][0].as_u64().unwrap())
        .collect();
    assert!(p.windows(2).all(|w| w[0] >= w[1]), "{p:?}");
    let space = rooms(&get(&t, "/rooms?sort=space", &ip(204)).await.json());
    let s: Vec<u64> = space
        .iter()
        .map(|r| r["slots"][1].as_u64().unwrap() - r["slots"][0].as_u64().unwrap())
        .collect();
    assert!(s.windows(2).all(|w| w[0] >= w[1]), "{s:?}");
    let newest = rooms(&get(&t, "/rooms?sort=newest", &ip(204)).await.json());
    assert_eq!(newest[0]["name"], "Room number 29 long name");
    let games = rooms(&get(&t, "/rooms?sort=game", &ip(204)).await.json());
    assert_eq!(games[0]["game"]["title"], "Astro Bot");
    // Locked and friends-only cards are not listed.
    let (h0, _) = &mut hosts[1];
    let mut c = card("Room number 01 long name");
    c["locked"] = json!(true);
    send(h0, json!({"t":"ad","ad":c})).await;
    assert_eq!(recv(h0).await["t"], "ad_ok");
    let (h2, _) = &mut hosts[2];
    let mut c = card("Room number 02 long name");
    c["listed"] = json!(false);
    send(h2, json!({"t":"ad","ad":c})).await;
    assert_eq!(recv(h2).await["t"], "ad_ok");
    tokio::time::sleep(Duration::from_millis(1100)).await;
    assert_eq!(all("sort=newest").await.len(), 28);
}

#[tokio::test]
async fn regions_estimates_and_the_viewer_come_from_countries_never_addresses() {
    let t = start(cfg()).await;
    let (g, _) = Geo::parse("203.0.113.0,203.0.113.255,DE\n198.51.100.0,198.51.100.255,JP\n");
    t.hub.shared.set_geo(g);
    let mut c = card("Berlin room");
    c["region"] = json!("auto");
    let (_h1, _) = listed(&t, 1, "203.0.113.5", c).await;
    let mut c = card("Hidden room");
    c["region"] = json!("hidden");
    let (_h2, _) = listed(&t, 2, "203.0.113.6", c).await;
    let v = get(&t, "/rooms?sort=latency", "198.51.100.7").await;
    no_address(&v.body);
    let v = v.json();
    assert_eq!(v["you"], json!({"country": "JP", "region": "asia-east"}));
    let rooms = v["rooms"].as_array().unwrap();
    let berlin = rooms.iter().find(|r| r["name"] == "Berlin room").unwrap();
    assert_eq!(berlin["region"], "eu-west");
    assert_eq!(berlin["est_ms"], 160);
    let hidden = rooms.iter().find(|r| r["name"] == "Hidden room").unwrap();
    assert!(hidden.get("region").is_none() && hidden.get("est_ms").is_none());
    // Lowest latency first; unknown last.
    assert_eq!(rooms[0]["name"], "Berlin room");
    // A viewer's own region refines its country's, and "near me" filters on it.
    let v = get(&t, "/rooms?me=eu-east&near=1", "198.51.100.7")
        .await
        .json();
    assert_eq!(
        v["you"]["region"], "asia-east",
        "another continent: the country wins"
    );
    assert_eq!(v["rooms"], json!([]));
    let v = get(&t, "/rooms?near=1", "203.0.113.200").await.json();
    assert_eq!(v["rooms"].as_array().unwrap().len(), 1);
    assert_eq!(v["rooms"][0]["est_ms"], 30);
}

#[tokio::test]
async fn friends_lookup_answers_only_for_ids_with_a_card() {
    let t = start(cfg()).await;
    let mut c = card("Friends room");
    c["listed"] = json!(false);
    c["pw"] = json!(true);
    let (_h, r) = listed(&t, 1, &ip(1), c).await;
    // Not in the public list.
    assert_eq!(get(&t, "/rooms", &ip(9)).await.json()["rooms"], json!([]));
    let other = room_for_secret(&secret(77));
    let v = get(&t, &format!("/rooms/status?r={r},{other},nonsense"), &ip(9)).await;
    no_address(&v.body);
    let v = v.json();
    assert_eq!(v["every_s"], 60);
    assert_eq!(v["rooms"].as_object().unwrap().len(), 1);
    let e = &v["rooms"][&r];
    assert_eq!(e["listed"], false);
    assert_eq!(e["pw"], true);
    assert_eq!(e["locked"], false);
    assert_eq!(e["slots"], json!([1, 4]));
    assert!(e.get("viewers").is_none(), "none sent, none shown");
    assert_eq!(e["pk"], "B".repeat(44));
    // At most 16 ids are looked at.
    let many: Vec<String> = (0..40).map(|_| r.clone()).collect();
    let v = get(&t, &format!("/rooms/status?r={}", many.join(",")), &ip(9)).await;
    assert_eq!(v.status, 200);
}

#[tokio::test]
async fn previews_are_relayed_once_per_room_and_shared() {
    let mut c = cfg();
    c.rooms.preview_wait = Duration::from_millis(300);
    c.rooms.preview_ttl = Duration::from_millis(600);
    let t = start(c).await;
    let (mut h, r) = listed(&t, 1, &ip(1), card("Preview room")).await;
    let addr = t.hub.http_addr;
    let path = format!("/rooms/{r}/preview");
    let p2 = path.clone();
    let first =
        tokio::spawn(
            async move { get_at(addr, &p2, &[("x-forwarded-for", "198.51.100.1")]).await },
        );
    let ask = recv(&mut h).await;
    assert_eq!(ask["t"], "preview");
    let pid = ask["pid"].as_str().unwrap().to_string();
    let doc =
        json!({"proto": 2, "players": [{"name": "Sam", "seat": 1}], "stream": {"res": "1080p"}});
    send(&mut h, json!({"t":"preview","pid":pid,"data":doc})).await;
    let a = first.await.unwrap();
    assert_eq!(a.status, 200);
    assert_eq!(a.json(), doc);
    // Others within the time get the same answer; the host is not asked again.
    for i in 0..5 {
        let b = get(&t, &path, &format!("198.51.100.{}", 10 + i)).await;
        assert_eq!(b.status, 200);
        assert_eq!(b.json(), doc);
    }
    quiet(&mut h, Duration::from_millis(100)).await;
    tokio::time::sleep(Duration::from_millis(600)).await;
    // No answer: 504, and that too is shared for the time.
    let late = get(&t, &path, "198.51.100.30").await;
    assert_eq!(late.status, 504);
    assert_eq!(recv(&mut h).await["t"], "preview");
    assert_eq!(get(&t, &path, "198.51.100.31").await.status, 504);
    quiet(&mut h, Duration::from_millis(100)).await;
    tokio::time::sleep(Duration::from_millis(600)).await;
    // An answer holding an address is refused (502), never served.
    let addr2 = t.hub.http_addr;
    let p3 = path.clone();
    let asked =
        tokio::spawn(
            async move { get_at(addr2, &p3, &[("x-forwarded-for", "198.51.100.40")]).await },
        );
    let pid = recv(&mut h).await["pid"].as_str().unwrap().to_string();
    send(
        &mut h,
        json!({"t":"preview","pid":pid,"data":{"host":"192.0.2.7"}}),
    )
    .await;
    let refused = asked.await.unwrap();
    assert_eq!(refused.status, 502);
    no_address(&refused.body);
    // Unknown rooms: 404 without bothering anyone.
    let none = get(
        &t,
        &format!("/rooms/{}/preview", room_for_secret(&secret(5))),
        "198.51.100.50",
    )
    .await;
    assert_eq!(none.status, 404);
    let m = t.hub.shared.metrics_text();
    assert_eq!(metric(&m, "hub_previews_total{result=\"relayed\"}"), 3);
}

/// A guest joins a lobby, knocks (only knocks until let in), gets one pending knock, a few
/// tries, and after the host's "ok" its offer goes through.
#[tokio::test]
async fn knocks_are_gated_counted_and_opaque() {
    let t = start(cfg()).await;
    let (mut h, r) = listed(&t, 1, &ip(1), card("Knock room")).await;
    let mut g = ws(&t, &ip(2)).await;
    send(&mut g, json!({"v":1,"t":"join","room":r})).await;
    let gid = recv(&mut g).await["gid"].as_str().unwrap().to_string();
    let note = recv(&mut h).await;
    assert_eq!(note["gid"], gid);
    let cid = note["cid"].as_str().unwrap().to_string();
    assert_eq!(cid.len(), 8);
    no_address(&note.to_string());
    // An offer before approval is not forwarded.
    send(
        &mut g,
        json!({"t":"signal","to":"host","data":{"sdp":{"type":"offer","sdp":"v=0"}}}),
    )
    .await;
    assert_eq!(
        recv(&mut g).await,
        json!({"t":"error","why":"not_approved"})
    );
    quiet(&mut h, Duration::from_millis(50)).await;
    // A knock goes through as it came (the hub does not read the sealed part).
    let knock = json!({"knock": {"via": "rooms", "name": "Mia", "device": "x", "ver": "13.0.0"}});
    send(&mut g, json!({"t":"signal","to":"host","data":knock})).await;
    let fwd = recv(&mut h).await;
    assert_eq!(fwd, json!({"t":"signal","from":gid,"data":knock}));
    // One pending knock per guest.
    send(&mut g, json!({"t":"signal","to":"host","data":knock})).await;
    assert_eq!(
        recv(&mut g).await,
        json!({"t":"error","why":"knock_pending"})
    );
    // Challenge, sealed answer (opaque, size-capped), then "no".
    send(
        &mut h,
        json!({"t":"signal","to":gid,"data":{"knock":"challenge","c":"abc"}}),
    )
    .await;
    assert_eq!(recv(&mut g).await["data"]["knock"], "challenge");
    let sealed = json!({"knock":"sealed","blob":"Q".repeat(600)});
    send(&mut g, json!({"t":"signal","to":"host","data":sealed})).await;
    assert_eq!(recv(&mut h).await["data"], sealed);
    send(
        &mut h,
        json!({"t":"signal","to":gid,"data":{"knock":"no","why":"password"}}),
    )
    .await;
    assert_eq!(recv(&mut g).await["data"]["knock"], "no");
    // Retrying a password a few times is fine...
    let mut slowed = None;
    for i in 0..6 {
        send(&mut g, json!({"t":"signal","to":"host","data":knock})).await;
        // Forwarded (nothing back to the guest) or slowed down (an answer, socket open).
        if let Ok(Some(Ok(Message::Text(t)))) =
            tokio::time::timeout(Duration::from_millis(200), g.next()).await
        {
            slowed = Some((i, serde_json::from_str::<Value>(t.as_str()).unwrap()));
            break;
        }
        assert_eq!(recv(&mut h).await["from"], gid);
        send(&mut h, json!({"t":"signal","to":gid,"data":{"knock":"no"}})).await;
        assert_eq!(recv(&mut g).await["data"]["knock"], "no");
    }
    // ... and only past five tries in a row is the guest asked to wait (not closed).
    let (i, m) = slowed.expect("slowed down");
    assert_eq!(i, 4, "four more after the first (5 in all)");
    assert_eq!(m["why"], "rate_limited");
    assert!(m["retry_s"].as_u64().unwrap() >= 1);
    // A second guest from elsewhere is let in; its offer then goes through.
    let mut g2 = ws(&t, &ip(3)).await;
    send(&mut g2, json!({"v":1,"t":"join","room":r})).await;
    let gid2 = recv(&mut g2).await["gid"].as_str().unwrap().to_string();
    let _ = recv(&mut h).await;
    send(&mut g2, json!({"t":"signal","to":"host","data":knock})).await;
    let _ = recv(&mut h).await;
    send(
        &mut h,
        json!({"t":"signal","to":gid2,"data":{"knock":"ok"}}),
    )
    .await;
    assert_eq!(recv(&mut g2).await["data"]["knock"], "ok");
    let offer = json!({"sdp":{"type":"offer","sdp":"v=0"}});
    send(&mut g2, json!({"t":"signal","to":"host","data":offer})).await;
    assert_eq!(recv(&mut h).await["data"], offer);
    // A knock too large before approval is a protocol error.
    let mut g3 = ws(&t, &ip(4)).await;
    send(&mut g3, json!({"v":1,"t":"join","room":r})).await;
    let _ = recv(&mut g3).await;
    let _ = recv(&mut h).await;
    let big = json!({"knock": {"pad": "z".repeat(3000)}});
    send(&mut g3, json!({"t":"signal","to":"host","data":big})).await;
    assert_eq!(recv(&mut g3).await["why"], "bad_data");
    assert_eq!(recv_close(&mut g3).await, Some(4000));
    // Lobbies take more guests than invite rooms (16).
    let m = t.hub.shared.metrics_text();
    assert!(metric(&m, "hub_knocks_total{result=\"forwarded\"}") >= 6);
    assert_eq!(metric(&m, "hub_knocks_total{result=\"pending\"}"), 1);
    assert_eq!(metric(&m, "hub_knocks_total{result=\"client\"}"), 1);
}

#[tokio::test]
async fn kill_switches_turn_features_off() {
    let mut c = cfg();
    c.rooms.enabled = false;
    c.rooms.knocks = true;
    let t = start(c).await;
    let v = get(&t, "/rooms", &ip(1)).await.json();
    assert_eq!(v["off"], true);
    assert_eq!(v["rooms"], json!([]));
    assert_eq!(v["proto"]["min"], 2);
    let (mut h, _, n) = lobby(&t, 1, &ip(1)).await;
    assert_eq!(create(&mut h, &n, card("Off room")).await["why"], "off");
    assert_eq!(
        get(&t, "/rooms/status?r=x", &ip(1)).await.json()["off"],
        true
    );
    // Knocks off: no lobbies (invite rooms work).
    let mut c = cfg();
    c.rooms.knocks = false;
    let t = start(c).await;
    let s = secret(1);
    let mut h = ws(&t, &ip(1)).await;
    send(
        &mut h,
        json!({"v":1,"t":"host","room":room_for_secret(&s),"secret":s,"lobby":true}),
    )
    .await;
    assert_eq!(recv(&mut h).await, json!({"t":"error","why":"no_lobby"}));
    assert_eq!(recv_close(&mut h).await, Some(1000));
    // Previews off.
    let mut c = cfg();
    c.rooms.previews = false;
    let t = start(c).await;
    let (_h, r) = listed(&t, 1, &ip(1), card("No preview")).await;
    assert_eq!(
        get(&t, &format!("/rooms/{r}/preview"), &ip(2)).await.status,
        503
    );
}

#[tokio::test]
async fn the_blocklist_and_switches_reload_without_a_restart() {
    let dir = std::env::temp_dir().join(format!("hub-control-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    let file = dir.join("control");
    std::fs::write(&file, "# nothing yet\n").unwrap();
    let mut c = cfg();
    c.rooms.control_file = Some(file.clone());
    c.rooms.admin_token = Some("t".repeat(20));
    c.metrics_listen = Some("127.0.0.1:0".parse().unwrap());
    let t = start(c).await;
    let mut tagged = card("Tagged room");
    tagged["tag"] = json!("BEEF");
    let (mut h1, _) = listed(&t, 1, &ip(1), tagged).await;
    let (mut h2, _) = listed(&t, 2, "198.51.100.9", card("Other room")).await;
    // File: block a tag and an address block.
    tokio::time::sleep(Duration::from_millis(1100)).await;
    std::fs::write(&file, "tag beef\nip 198.51.100.0/24\nbogus line\n").unwrap();
    let g = recv(&mut h1).await;
    assert_eq!(
        (g["t"].as_str(), g["why"].as_str()),
        (Some("ad_gone"), Some("blocked"))
    );
    let g = recv(&mut h2).await;
    assert_eq!(g["why"], "blocked");
    assert_eq!(get(&t, "/rooms", "198.51.100.20").await.status, 403);
    assert_eq!(get(&t, "/rooms", &ip(5)).await.status, 200);
    // New cards with that tag are refused.
    let mut again = card("Tagged again");
    again["tag"] = json!("beef");
    let (mut h3, _, n3) = lobby(&t, 3, &ip(3)).await;
    assert_eq!(create(&mut h3, &n3, again).await["why"], "blocked");
    assert!(t
        .logs
        .lock()
        .unwrap()
        .iter()
        .any(|l| l.contains("hub: control from=file")
            && l.contains("tags=1")
            && l.contains("bad_lines=1")));
    // Admin: only with the token, only on the private listener.
    let admin = t.hub.metrics_addr.unwrap();
    let r = request(admin, "POST", "/admin/control", &[], "rooms off").await;
    assert_eq!(r.status, 404);
    let pub_r = request(
        t.hub.http_addr,
        "POST",
        "/admin/control",
        &[("authorization", &format!("Bearer {}", "t".repeat(20)))],
        "rooms off",
    )
    .await;
    assert_eq!(pub_r.status, 404, "never on the public port");
    let (mut h4, _) = listed(&t, 4, &ip(4), card("Fourth room")).await;
    let auth = format!("Bearer {}", "t".repeat(20));
    let r = request(
        admin,
        "POST",
        "/admin/control",
        &[("authorization", &auth)],
        "rooms off\nmin_proto 2",
    )
    .await;
    assert_eq!(r.status, 200);
    assert_eq!(r.json()["rooms"], false);
    assert_eq!(recv(&mut h4).await["why"], "off");
    assert_eq!(get(&t, "/rooms", &ip(5)).await.json()["off"], true);
    // An empty body clears the run-time overlay.
    let r = request(
        admin,
        "POST",
        "/admin/control",
        &[("authorization", &auth)],
        "",
    )
    .await;
    assert_eq!(r.json()["rooms"], true);
    let r = get_at(admin, "/admin/control", &[("authorization", &auth)]).await;
    assert_eq!(r.json()["overlay"], false);
    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn cut_back_mode_starts_on_memory_or_traffic_and_ends() {
    let mut c = cfg();
    c.rooms.max_ads_per_ip = 20;
    c.rooms.creates_per_hour = 20;
    let t = start(c).await;
    let mut hosts = Vec::new();
    for i in 0..10 {
        hosts.push(listed(&t, i, &ip(i), card(&format!("Room {i:02} here"))).await);
    }
    let (_, r) = &hosts[0];
    let r = r.clone();
    t.hub.shared.rooms.set_resident_for_test(205 << 20);
    eventually(|| metric(&t.hub.shared.metrics_text(), "hub_cutback") == 1).await;
    assert!(t
        .logs
        .lock()
        .unwrap()
        .iter()
        .any(|l| l.starts_with("hub: cutback on=1 why=memory")));
    // Smaller pages, previews off, new cards refused, existing ones kept.
    let v = get(&t, "/rooms", &ip(9)).await.json();
    assert_eq!(v["cutback"], true);
    assert!(v["rooms"].as_array().unwrap().len() <= 6);
    assert_eq!(
        get(&t, &format!("/rooms/{r}/preview"), &ip(9)).await.status,
        503
    );
    assert_eq!(
        get(&t, &format!("/rooms/status?r={r}"), &ip(9))
            .await
            .json()["every_s"],
        300
    );
    let (mut h, _, n) = lobby(&t, 50, &ip(2)).await;
    assert_eq!(create(&mut h, &n, card("Late room")).await["why"], "busy");
    assert_eq!(metric(&t.hub.shared.metrics_text(), "hub_ads_listed"), 10);
    // Past the refuse line new sockets get 503.
    t.hub.shared.rooms.set_resident_for_test(230 << 20);
    tokio::time::sleep(Duration::from_millis(150)).await;
    let mut req = format!("ws://{}/ws", t.hub.http_addr)
        .into_client_request()
        .unwrap();
    req.headers_mut()
        .insert("x-forwarded-for", ip(3).parse().unwrap());
    assert!(tokio_tungstenite::connect_async(req).await.is_err());
    // Back under: off again.
    t.hub.shared.rooms.set_resident_for_test(50 << 20);
    eventually(|| metric(&t.hub.shared.metrics_text(), "hub_cutback") == 0).await;
    // Traffic: a budget this small is passed by a few lists.
    let mut c = cfg();
    c.rooms.out_budget_month = 1_000_000;
    let t = start(c).await;
    for _ in 0..3 {
        let _ = get(&t, "/rooms", &ip(9)).await;
    }
    eventually(|| metric(&t.hub.shared.metrics_text(), "hub_cutback") == 1).await;
    assert!(t
        .logs
        .lock()
        .unwrap()
        .iter()
        .any(|l| l.contains("why=traffic")));
}

#[tokio::test]
async fn cors_allows_only_our_origins() {
    let t = start(cfg()).await;
    let (_h, r) = listed(&t, 1, &ip(1), card("Cors room")).await;
    for path in ["/rooms".to_string(), format!("/rooms/status?r={r}")] {
        for origin in [SITE, "tauri://localhost", "http://tauri.localhost"] {
            let a = get_at(
                t.hub.http_addr,
                &path,
                &[("origin", origin), ("x-forwarded-for", &ip(5))],
            )
            .await;
            assert_eq!(a.status, 200, "{origin}");
            assert_eq!(
                a.header("access-control-allow-origin").as_deref(),
                Some(origin)
            );
            assert!(a.header("vary").unwrap().contains("origin"));
        }
        for bad in [
            "https://evil.example",
            "null",
            "https://ps5upload.phantomptr.com.evil.example",
        ] {
            let a = get_at(
                t.hub.http_addr,
                &path,
                &[("origin", bad), ("x-forwarded-for", &ip(5))],
            )
            .await;
            assert_eq!(a.status, 403, "{bad}");
            assert!(a.header("access-control-allow-origin").is_none());
        }
        // An app's own client (no Origin): answered, no CORS header.
        let a = get(&t, &path, &ip(5)).await;
        assert_eq!(a.status, 200);
        assert!(a.header("access-control-allow-origin").is_none());
    }
    // Previews too.
    let a = get_at(
        t.hub.http_addr,
        &format!("/rooms/{r}/preview"),
        &[("origin", "https://evil.example")],
    )
    .await;
    assert_eq!(a.status, 403);
}

const ART_A: &str = "AX6Af4h3d3d3d3d3d3d3d3d3d3d3d3d3";
const ART_B: &str = "AUCAgIh3d3d3d3d3d3d3d3d3d3d3d3d3";

fn card_with_art(name: &str, art: Value) -> Value {
    let mut c = card(name);
    c["art"] = art;
    c
}

/// The list carries only a short id for a cover; `/rooms/art` gives the codes for ids, once per
/// game; rooms without a code, and a hub asked by an older page, are as before.
#[tokio::test]
async fn the_list_carries_an_art_id_and_the_codes_are_asked_for_by_id() {
    let mut c = cfg();
    c.rooms.list_cache = Duration::from_millis(50);
    let t = start(c).await;
    // Two rooms on the same game (the same code), one on another, one from an older engine
    // (no code), and one whose code is not a code (dropped, the room is listed all the same).
    let (_h1, r1) = listed(&t, 1, &ip(1), card_with_art("Room one", json!(ART_A))).await;
    let (_h2, r2) = listed(&t, 2, &ip(2), card_with_art("Room two", json!(ART_A))).await;
    let (_h3, r3) = listed(&t, 3, &ip(3), card_with_art("Room three", json!(ART_B))).await;
    let (_h4, r4) = listed(&t, 4, &ip(4), card("Room four")).await;
    let (_h5, r5) = listed(
        &t,
        5,
        &ip(5),
        card_with_art("Room five", json!("<script>alert(1)</script>")),
    )
    .await;
    let (ida, idb) = (art_id(ART_A), art_id(ART_B));
    assert_eq!(ida.len(), 10);
    assert_ne!(ida, idb);

    let l = get(&t, "/rooms", &ip(50)).await;
    assert_eq!(l.status, 200);
    // Never the code itself.
    assert!(
        !l.body.contains(ART_A) && !l.body.contains(ART_B),
        "{}",
        l.body
    );
    assert!(!l.body.contains("script"), "{}", l.body);
    let rooms = l.json()["rooms"].as_array().unwrap().clone();
    assert_eq!(rooms.len(), 5);
    let of = |r: &str| {
        rooms
            .iter()
            .find(|x| x["room"] == r)
            .unwrap_or_else(|| panic!("{r} listed"))
            .clone()
    };
    assert_eq!(of(&r1)["art"], json!(ida));
    assert_eq!(of(&r2)["art"], json!(ida));
    assert_eq!(of(&r3)["art"], json!(idb));
    assert!(of(&r4).get("art").is_none());
    assert!(of(&r5).get("art").is_none());
    // Exactly 19 more bytes for a room with a cover: `"art":"<10>",`.
    let with = of(&r1).to_string().len();
    let mut plain = of(&r1);
    plain.as_object_mut().unwrap().remove("art");
    assert_eq!(with - plain.to_string().len(), 19);
    // The friends lookup is as it was.
    let s = get(&t, &format!("/rooms/status?r={r1}"), &ip(50)).await;
    assert!(s.json()["rooms"][&r1].get("art").is_none());

    // The codes for ids, in one request; an unknown id is simply absent.
    let a = get(&t, &format!("/rooms/art?i={ida},{idb},AAAAAAAAAA"), &ip(50)).await;
    assert_eq!(a.status, 200);
    assert_eq!(
        a.json(),
        json!({"art": {ida.clone(): ART_A, idb.clone(): ART_B}})
    );
    assert_eq!(
        a.header("content-type").as_deref(),
        Some("application/json")
    );
    // An id was missing (its room may have just closed): not kept for a day.
    assert_eq!(
        a.header("cache-control").as_deref(),
        Some("public, max-age=60")
    );
    no_address(&a.body);
    // Every id found: kept for a day.
    let a = get(&t, &format!("/rooms/art?i={ida},{idb}"), &ip(50)).await;
    assert_eq!(a.json()["art"].as_object().unwrap().len(), 2);
    assert_eq!(
        a.header("cache-control").as_deref(),
        Some("public, max-age=86400")
    );
    // Bad ids are ignored; no ids, no codes.
    for q in [
        "",
        "?i=",
        "?i=short",
        "?i=../../etc/passwd",
        "?i=%3Cscript%3E",
        "?r=x",
    ] {
        let a = get(&t, &format!("/rooms/art{q}"), &ip(50)).await;
        assert_eq!(a.status, 200, "{q}");
        assert_eq!(a.json(), json!({"art": {}}), "{q}");
    }
    // At most 64 ids are looked at: the 65th is not answered.
    let filler: Vec<String> = (0..64).map(|i| format!("Z{i:0>9}")).collect();
    let a = get(
        &t,
        &format!("/rooms/art?i={},{ida}", filler.join(",")),
        &ip(50),
    )
    .await;
    assert_eq!(a.json(), json!({"art": {}}));
    let a = get(
        &t,
        &format!("/rooms/art?i={},{ida}", filler[..63].join(",")),
        &ip(50),
    )
    .await;
    assert_eq!(a.json()["art"][&ida], json!(ART_A));

    // A code goes with its room: the last room on a game closes, its code is gone.
    drop(_h3);
    eventually(|| !t.hub.shared.metrics_text().contains("hub_ads_listed 5")).await;
    let a = get(&t, &format!("/rooms/art?i={ida},{idb}"), &ip(51)).await;
    assert_eq!(a.json(), json!({"art": {ida.clone(): ART_A}}));
    // One of two rooms on a game closes: the other still has it.
    drop(_h1);
    eventually(|| !t.hub.shared.metrics_text().contains("hub_ads_listed 4")).await;
    let a = get(&t, &format!("/rooms/art?i={ida}"), &ip(51)).await;
    assert_eq!(a.json()["art"][&ida], json!(ART_A));

    let m = t.hub.shared.metrics_text();
    assert!(metric(&m, "hub_rooms_art_total{result=\"ok\"}") >= 10);
    assert!(metric(&m, "hub_out_bytes_total{class=\"art\"}") > 0);
}

/// A card's cover follows its updates, and only cards the list shows give their code.
#[tokio::test]
async fn a_cover_code_follows_the_card_and_hidden_cards_give_none() {
    let mut c = cfg();
    c.rooms.list_cache = Duration::from_millis(50);
    let t = start(c).await;
    let (mut h, r) = listed(&t, 1, &ip(1), card_with_art("Room one", json!(ART_A))).await;
    let (ida, idb) = (art_id(ART_A), art_id(ART_B));
    let art = |ids: String| {
        let t = &t;
        async move { get(t, &format!("/rooms/art?i={ids}"), &ip(60)).await.json()["art"].clone() }
    };
    assert_eq!(art(ida.clone()).await[&ida], json!(ART_A));
    // The host changes game: the new code replaces the old one.
    send(
        &mut h,
        json!({"t":"ad","ad":card_with_art("Room one", json!(ART_B))}),
    )
    .await;
    assert_eq!(recv(&mut h).await["t"], "ad_ok");
    assert_eq!(
        art(format!("{ida},{idb}")).await,
        json!({idb.clone(): ART_B})
    );
    // The host turns the cover off (an update without the field): gone from the list too.
    send(&mut h, json!({"t":"ad","ad":card("Room one")})).await;
    assert_eq!(recv(&mut h).await["t"], "ad_ok");
    assert_eq!(art(format!("{ida},{idb}")).await, json!({}));
    tokio::time::sleep(Duration::from_millis(80)).await;
    let l = get(&t, "/rooms", &ip(60)).await.json();
    assert_eq!(l["rooms"][0]["room"], json!(r));
    assert!(l["rooms"][0].get("art").is_none());
    // A Friends card (not in the list) gives no code.
    let mut friends = card_with_art("Room one", json!(ART_A));
    friends["listed"] = json!(false);
    send(&mut h, json!({"t":"ad","ad":friends})).await;
    assert_eq!(recv(&mut h).await["t"], "ad_ok");
    assert_eq!(art(ida.clone()).await, json!({}));
    // Rooms switched off: an empty answer that says so.
    let mut c = cfg();
    c.rooms.enabled = false;
    let t = start(c).await;
    let a = get(&t, &format!("/rooms/art?i={ida}"), &ip(60)).await;
    assert_eq!(a.status, 200);
    assert_eq!(a.json(), json!({"off": true, "art": {}}));
}

/// The art lookup is behind the same gate as the list: our origins only, and a client's bucket.
#[tokio::test]
async fn the_art_lookup_is_gated_like_the_other_rooms_routes() {
    let mut c = cfg();
    c.rooms.blocklist = "ip 198.51.100.79/32".into();
    let t = start(c).await;
    let (_h, _r) = listed(&t, 1, &ip(1), card_with_art("Cors room", json!(ART_A))).await;
    let path = format!("/rooms/art?i={}", art_id(ART_A));
    for origin in [SITE, "tauri://localhost", "http://tauri.localhost"] {
        let a = get_at(
            t.hub.http_addr,
            &path,
            &[("origin", origin), ("x-forwarded-for", &ip(5))],
        )
        .await;
        assert_eq!(a.status, 200, "{origin}");
        assert_eq!(
            a.header("access-control-allow-origin").as_deref(),
            Some(origin)
        );
        assert!(a.header("vary").unwrap().contains("origin"));
        assert_eq!(a.json()["art"][art_id(ART_A)], json!(ART_A));
    }
    for bad in ["https://evil.example", "null"] {
        let a = get_at(
            t.hub.http_addr,
            &path,
            &[("origin", bad), ("x-forwarded-for", &ip(5))],
        )
        .await;
        assert_eq!(a.status, 403, "{bad}");
        assert!(a.header("access-control-allow-origin").is_none());
        assert!(!a.body.contains(ART_A));
    }
    let a = get(&t, &path, &ip(5)).await;
    assert_eq!(a.status, 200);
    assert!(a.header("access-control-allow-origin").is_none());

    // A robot asking over and over is slowed down (429 with Retry-After); someone else is not.
    let bot = "198.51.100.77";
    let mut limited = 0;
    let mut retry = None;
    for _ in 0..60 {
        let r = get(&t, &path, bot).await;
        if r.status == 429 {
            limited += 1;
            retry = r.header("retry-after");
            assert_eq!(r.json()["why"], "slow_down");
            assert!(!r.body.contains(ART_A));
        }
    }
    assert!(limited >= 30, "{limited}");
    assert!(retry.unwrap().parse::<u64>().unwrap() >= 1);
    assert_eq!(get(&t, &path, "198.51.100.78").await.status, 200);
    let m = t.hub.shared.metrics_text();
    assert!(metric(&m, "hub_rooms_art_total{result=\"limited\"}") >= 30);
    // A blocked address gets nothing.
    let a = get(&t, &path, "198.51.100.79").await;
    assert_eq!(a.status, 403);
    assert!(!a.body.contains(ART_A));
}

/// What people do never meets a limit: open the room list, pull to refresh a few times, page
/// through, open ten rooms' details, check friends, knock and retry a password.
#[tokio::test]
async fn a_person_never_meets_a_limit() {
    let mut c = cfg();
    c.rooms.max_ads_per_ip = 20;
    c.rooms.creates_per_hour = 20;
    let t = start(c).await;
    let mut hosts = Vec::new();
    let mut ids = Vec::new();
    for i in 0..10 {
        let (h, r) = listed(&t, i, &ip(i), card(&format!("Room {i:02} here"))).await;
        hosts.push(h);
        ids.push(r);
    }
    let me = "198.51.100.77";
    // Mashing refresh: 20 in a row.
    for _ in 0..20 {
        assert_eq!(get(&t, "/rooms", me).await.status, 200);
    }
    // Ten rooms' details (hosts answer).
    let mut answers = Vec::new();
    for (i, r) in ids.iter().enumerate() {
        let addr = t.hub.http_addr;
        let path = format!("/rooms/{r}/preview");
        let me = me.to_string();
        answers.push(tokio::spawn(async move {
            get_at(addr, &path, &[("x-forwarded-for", &me)]).await
        }));
        let h = &mut hosts[i];
        let pid = recv(h).await["pid"].as_str().unwrap().to_string();
        send(h, json!({"t":"preview","pid":pid,"data":{"ok":1}})).await;
    }
    for a in answers {
        assert_eq!(a.await.unwrap().status, 200);
    }
    for _ in 0..5 {
        assert_eq!(
            get(&t, &format!("/rooms/status?r={}", ids.join(",")), me)
                .await
                .status,
            200
        );
    }
    let m = t.hub.shared.metrics_text();
    assert_eq!(metric(&m, "hub_throttled_total{class=\"list\"}"), 0);
    assert_eq!(metric(&m, "hub_throttled_total{class=\"preview\"}"), 0);
    assert_eq!(metric(&m, "hub_throttled_total{class=\"status\"}"), 0);
    assert_eq!(metric(&m, "hub_clients_blocked"), 0);
}

/// A script hammering the list is slowed down with Retry-After, everyone else is unaffected, and
/// the flood is served from the cache (no rebuilds).
#[tokio::test]
async fn a_robot_is_slowed_down_and_others_are_not() {
    let t = start(cfg()).await;
    let bot = "198.51.100.66";
    let mut limited = 0;
    let mut retry = None;
    for _ in 0..80 {
        let r = get(&t, "/rooms", bot).await;
        if r.status == 429 {
            limited += 1;
            retry = r.header("retry-after");
            assert_eq!(r.json()["why"], "slow_down");
        }
    }
    assert!(limited >= 40, "{limited}");
    assert!(retry.unwrap().parse::<u64>().unwrap() >= 1);
    assert_eq!(get(&t, "/rooms", "198.51.100.67").await.status, 200);
    let m = t.hub.shared.metrics_text();
    assert!(metric(&m, "hub_rooms_list_total{result=\"miss\"}") <= 2);
    // A socket flooding messages is closed (no app sends 100 at once).
    let s = secret(8);
    let mut w = ws(&t, &ip(8)).await;
    send(
        &mut w,
        json!({"v":1,"t":"host","room":room_for_secret(&s),"secret":s}),
    )
    .await;
    // Many more than any app sends: on a loaded runner the sends go out slowly enough for the
    // bucket to refill, so 150 was sometimes not a flood. A send that fails means it is closed.
    let mut closed = false;
    for _ in 0..2000 {
        if w.send(Message::text("{\"t\":\"ad\"}")).await.is_err() {
            closed = true;
            break;
        }
    }
    // The hub closes it: a Close frame, or (after a long flood) the connection simply ends.
    while !closed {
        match tokio::time::timeout(WAIT, w.next()).await {
            Ok(Some(Ok(Message::Close(_)))) | Ok(None) | Ok(Some(Err(_))) => closed = true,
            Ok(Some(Ok(_))) => {}
            Err(_) => break,
        }
    }
    assert!(closed);
}

#[tokio::test]
async fn logs_and_metrics_never_hold_addresses_or_names() {
    let t = start(cfg()).await;
    let (mut h, r) = listed(&t, 1, "203.0.113.99", card("Secret name room")).await;
    let _ = get(&t, "/rooms", "198.51.100.5").await;
    let _ = get(&t, &format!("/rooms/status?r={r}"), "198.51.100.5").await;
    send(&mut h, json!({"t":"unad"})).await;
    let _ = recv(&mut h).await;
    let mut all = t.logs.lock().unwrap().join("\n");
    all.push_str(&t.hub.shared.metrics_text());
    for bad in ["203.0.113", "198.51.100", "Secret name", "Sam", &r[..10]] {
        assert!(!all.contains(bad), "{bad} in logs/metrics");
    }
}

// ── The host's network word (`net`, 13.0.8) ─────────────────────────────────────────────────────

/// A card may say how reachable its host is in one letter; the list passes it on (10 bytes) and
/// filters on it; a card without one, or with something else there, is listed as before.
#[tokio::test]
async fn the_list_carries_the_hosts_network_letter_and_filters_on_it() {
    let mut c = cfg();
    c.rooms.list_cache = Duration::from_millis(50);
    let t = start(c).await;
    let with = |name: &str, net: Value| {
        let mut c = card(name);
        c["net"] = net;
        c
    };
    let (_h1, open) = listed(&t, 1, &ip(1), with("Open room", json!("o"))).await;
    let (_h2, moderate) = listed(&t, 2, &ip(2), with("Moderate room", json!("m"))).await;
    let (_h3, strict) = listed(&t, 3, &ip(3), with("Strict room", json!("s"))).await;
    // An older engine (no word), and one that sends something that is not a word.
    let (_h4, old) = listed(&t, 4, &ip(4), card("Older room")).await;
    let (_h5, odd) = listed(&t, 5, &ip(5), with("Odd room", json!("<b>open</b>"))).await;

    let l = get(&t, "/rooms", &ip(50)).await;
    assert_eq!(l.status, 200);
    assert!(!l.body.contains("<b>"), "{}", l.body);
    let rooms = l.json()["rooms"].as_array().unwrap().clone();
    assert_eq!(rooms.len(), 5);
    let of = |r: &str| {
        rooms
            .iter()
            .find(|x| x["room"] == r)
            .unwrap_or_else(|| panic!("{r} listed"))
            .clone()
    };
    assert_eq!(of(&open)["net"], json!("o"));
    assert_eq!(of(&moderate)["net"], json!("m"));
    assert_eq!(of(&strict)["net"], json!("s"));
    assert!(of(&old).get("net").is_none());
    assert!(of(&odd).get("net").is_none());
    // Exactly 10 more bytes for a room that says it: `"net":"o",`.
    let said = of(&open).to_string().len();
    let mut plain = of(&open);
    plain.as_object_mut().unwrap().remove("net");
    assert_eq!(said - plain.to_string().len(), 10);

    // "Works with my connection": only the hosts that said open; a room that said nothing is
    // not known to be open, so it is left out.
    let only = get(&t, "/rooms?net=o", &ip(50)).await;
    let ids: Vec<String> = only.json()["rooms"]
        .as_array()
        .unwrap()
        .iter()
        .map(|r| r["room"].as_str().unwrap().to_string())
        .collect();
    assert_eq!(ids, vec![open.clone()]);
    // A value that is not a word filters nothing.
    let junk = get(&t, "/rooms?net=zzz", &ip(50)).await;
    assert_eq!(junk.json()["rooms"].as_array().unwrap().len(), 5);
    // The friends lookup is as it was: no network word there.
    let s = get(&t, &format!("/rooms/status?r={open}"), &ip(50)).await;
    assert!(!s.body.contains("\"net\""), "{}", s.body);
}

/// A Private room's summary: only what the list may show, plus things it must drop unread.
fn summary(up_s: u64) -> Value {
    json!({"sum": "only", "game": {"title": "Astro Bot", "id": "PPSA05678"},
           "slots": [2, 4], "proto": 2, "ver": "13.0.19", "up_s": up_s,
           // An engine must not send these; if one did, the hub keeps none of them.
           "name": "Secret den", "host": "Riley", "tag": "C0DE", "pk": "P".repeat(44),
           "lang": "de", "region": "eu-east", "net": "o", "pw": true})
}

/// Private and Friends rooms show as locked summaries (`locked=1`): a listing id of the hub's
/// own, the lock, the game, the players and the time open. Never a room id, name, host, tag,
/// key, password flag, language, region, network word or address; the listing id can't be
/// joined, knocked on, looked up or previewed.
#[tokio::test]
async fn private_and_friends_rooms_show_as_locked_summaries_that_leak_nothing() {
    let mut c = cfg();
    c.rooms.list_cache = Duration::from_millis(50);
    let t = start(c).await;
    let (_hp, public) = listed(&t, 1, &ip(1), card("Open house")).await;
    let mut f = card("Alex den");
    f["listed"] = json!(false);
    f["sum"] = json!(true);
    f["host"] = json!("Alex");
    f["tag"] = json!("AB12");
    f["pw"] = json!(true);
    f["net"] = json!("o");
    f["pk"] = json!("F".repeat(44));
    f["up_s"] = json!(125);
    let (_hf, friends) = listed(&t, 2, &ip(2), f).await;
    let (mut hs, private) = listed(&t, 3, &ip(3), summary(3700)).await;
    // An older engine's Friends card (no `sum`): not in the list at all, as before.
    let mut old = card("Old friends");
    old["listed"] = json!(false);
    let (_ho, _) = listed(&t, 4, &ip(4), old).await;

    // Without `locked=1` (every app before them): the list is as it was.
    let plain = get(&t, "/rooms", &ip(50)).await.json();
    let rooms = plain["rooms"].as_array().unwrap();
    assert_eq!(rooms.len(), 1);
    assert_eq!(rooms[0]["room"], public);

    let l = get(&t, "/rooms?locked=1", &ip(50)).await;
    assert_eq!(l.status, 200);
    no_address(&l.body);
    for bad in [
        friends.as_str(),
        private.as_str(),
        "Alex",
        "AB12",
        "Riley",
        "C0DE",
        "Secret den",
        &"F".repeat(44),
        &"P".repeat(44),
        "eu-east",
    ] {
        assert!(!l.body.contains(bad), "{bad} in {}", l.body);
    }
    let rooms = l.json()["rooms"].as_array().unwrap().clone();
    assert_eq!(rooms.len(), 3, "{rooms:?}");
    // Rooms people can join first.
    assert_eq!(rooms[0]["room"], public);
    let locked: Vec<&Value> = rooms.iter().filter(|r| r["locked"] == true).collect();
    assert_eq!(locked.len(), 2);
    for r in &locked {
        let mut keys: Vec<&str> = r.as_object().unwrap().keys().map(|k| k.as_str()).collect();
        keys.sort_unstable();
        assert_eq!(keys, ["age_s", "game", "lid", "locked", "slots"], "{r}");
        let lid = r["lid"].as_str().unwrap();
        assert_eq!(lid.len(), 16);
        assert!(lid
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_'));
        assert_eq!(r["age_s"].as_u64().unwrap() % 60, 0, "to the minute");
    }
    let by_game = |id: &str| {
        *locked
            .iter()
            .find(|r| r["game"]["id"] == id)
            .unwrap_or_else(|| panic!("{id} locked"))
    };
    let lf = by_game("PPSA01234");
    let lp = by_game("PPSA05678");
    assert_eq!(lp["game"]["title"], "Astro Bot");
    assert_eq!(lp["slots"], json!([2, 4]));
    assert!(lp["age_s"].as_u64().unwrap() >= 3660);
    assert_eq!(lf["slots"], json!([1, 4]));
    assert_eq!(lf["age_s"], 120);
    let (lid_f, lid_p) = (
        lf["lid"].as_str().unwrap().to_string(),
        lp["lid"].as_str().unwrap().to_string(),
    );
    assert_ne!(lid_f, lid_p);

    // Filters on what a summary keeps to itself never tell it apart: a password filter lets it
    // through unread, a language, region or network filter leaves every summary out.
    let count_locked = |v: Value| {
        v["rooms"]
            .as_array()
            .unwrap()
            .iter()
            .filter(|r| r["locked"] == true)
            .count()
    };
    assert_eq!(
        count_locked(get(&t, "/rooms?locked=1&nopw=1", &ip(50)).await.json()),
        2
    );
    for q in ["lang=de", "lang=en", "region=eu-west", "net=o", "near=1"] {
        let v = get(&t, &format!("/rooms?locked=1&{q}"), &ip(50))
            .await
            .json();
        assert_eq!(count_locked(v), 0, "{q}");
    }
    // What it shows does filter: its game and its free seats.
    let v = get(&t, "/rooms?locked=1&game=astro", &ip(50)).await.json();
    assert_eq!(v["rooms"].as_array().unwrap().len(), 1);
    assert_eq!(v["rooms"][0]["lid"], lid_p.as_str());

    // The Private tab (`only=locked`): the summaries alone, and how many there are in all with
    // their players. Without it no list says `private` (the plain list is unchanged).
    let o = get(&t, "/rooms?only=locked", &ip(50)).await;
    no_address(&o.body);
    for bad in [
        friends.as_str(),
        private.as_str(),
        public.as_str(),
        "Alex",
        "AB12",
    ] {
        assert!(!o.body.contains(bad), "{bad} in {}", o.body);
    }
    let v = o.json();
    assert_eq!(count_locked(v.clone()), 2);
    assert_eq!(v["rooms"].as_array().unwrap().len(), 2, "{v}");
    assert_eq!(v["private"], json!({"rooms": 2, "players": 3}));
    let v = get(&t, "/rooms?locked=1&only=locked", &ip(50)).await.json();
    assert_eq!(v["private"], json!({"rooms": 2, "players": 3}));
    for q in ["/rooms", "/rooms?locked=1", "/rooms?only=public"] {
        let v = get(&t, q, &ip(50)).await.json();
        assert!(v.get("private").is_none(), "{q}: {v}");
    }
    // A filter on what a summary keeps to itself leaves the count at nothing, as the rows.
    let v = get(&t, "/rooms?only=locked&lang=de", &ip(50)).await.json();
    assert_eq!(v["private"], json!({"rooms": 0, "players": 0}));

    // The friends lookup: a Friends room as before, with its listing id (so a friend's app shows
    // it in full and hides its summary); a Private room's summary answers nobody.
    let s = get(&t, &format!("/rooms/status?r={friends},{private}"), &ip(50))
        .await
        .json();
    assert_eq!(s["rooms"].as_object().unwrap().len(), 1, "{s}");
    assert_eq!(s["rooms"][&friends]["lid"], lid_f.as_str());
    let s = get(&t, &format!("/rooms/status?r={public}"), &ip(50))
        .await
        .json();
    assert!(s["rooms"][&public].get("lid").is_none());

    // A listing id is no way in: no lookup, no preview, no join, no knock.
    let s = get(&t, &format!("/rooms/status?r={lid_f},{lid_p}"), &ip(50))
        .await
        .json();
    assert_eq!(s["rooms"], json!({}));
    for id in [&lid_f, &lid_p, &private] {
        let p = get(&t, &format!("/rooms/{id}/preview"), &ip(50)).await;
        assert_eq!(p.status, 404, "{id}");
    }
    for lid in [&lid_f, &lid_p] {
        let mut g = ws(&t, &ip(60)).await;
        send(&mut g, json!({"v":1,"t":"join","room":lid})).await;
        assert_eq!(recv(&mut g).await, json!({"t":"error","why":"bad_room"}));
        assert_eq!(recv_close(&mut g).await, Some(4000));
    }
    assert!(t.hub.shared.metrics_text().contains("hub_ads_locked 2"));

    // The summary goes with its card.
    send(&mut hs, json!({"t":"unad"})).await;
    assert_eq!(recv(&mut hs).await["t"], "ad_gone");
    tokio::time::sleep(Duration::from_millis(80)).await;
    let v = get(&t, "/rooms?locked=1", &ip(51)).await.json();
    assert_eq!(count_locked(v), 1);
}

/// A room that turns Public shows in full (no summary); turning back gives a new listing id, so
/// nobody can follow the room from its public card to its summary by id.
#[tokio::test]
async fn a_summary_gets_a_new_listing_id_when_its_room_turns_public_and_back() {
    let mut c = cfg();
    c.rooms.list_cache = Duration::from_millis(10);
    c.rooms.ad_updates = ps5upload_hub::throttle::Rule::per_min(100.0, 100.0);
    let t = start(c).await;
    let mut f = card("Turning room");
    f["listed"] = json!(false);
    f["sum"] = json!(true);
    let (mut h, r) = listed(&t, 1, &ip(1), f.clone()).await;
    let lid_of = |v: Value| {
        v["rooms"]
            .as_array()
            .unwrap()
            .iter()
            .find_map(|x| x["lid"].as_str().map(str::to_string))
    };
    let first = lid_of(get(&t, "/rooms?locked=1", &ip(50)).await.json()).unwrap();
    // A plain update (players) keeps the id.
    let mut g = f.clone();
    g["slots"] = json!([2, 4]);
    send(&mut h, json!({"t":"ad","ad":g})).await;
    assert_eq!(recv(&mut h).await["t"], "ad_ok");
    tokio::time::sleep(Duration::from_millis(30)).await;
    assert_eq!(
        lid_of(get(&t, "/rooms?locked=1", &ip(51)).await.json()).as_deref(),
        Some(first.as_str())
    );
    // Public: shown in full, no summary.
    let mut p = f.clone();
    p["listed"] = json!(true);
    send(&mut h, json!({"t":"ad","ad":p})).await;
    assert_eq!(recv(&mut h).await["t"], "ad_ok");
    tokio::time::sleep(Duration::from_millis(30)).await;
    let v = get(&t, "/rooms?locked=1", &ip(52)).await.json();
    assert_eq!(lid_of(v.clone()), None);
    assert_eq!(v["rooms"][0]["room"], r);
    // Friends again: a new id.
    send(&mut h, json!({"t":"ad","ad":f})).await;
    assert_eq!(recv(&mut h).await["t"], "ad_ok");
    tokio::time::sleep(Duration::from_millis(30)).await;
    let again = lid_of(get(&t, "/rooms?locked=1", &ip(53)).await.json()).unwrap();
    assert_ne!(again, first);
}

/// Summaries are cards: they need the proof of work and count toward every card limit, and a
/// Private room's summary never takes the hub's last fifth of cards.
#[tokio::test]
async fn summaries_count_toward_the_card_limits() {
    let mut c = cfg();
    c.rooms.max_ads = 5;
    let t = start(c).await;
    let (mut h, _, nonce) = lobby(&t, 1, &ip(1)).await;
    send(
        &mut h,
        json!({"t":"ad","ad":summary(60),"pow":wrong_pow(&nonce)}),
    )
    .await;
    assert_eq!(recv(&mut h).await["why"], "pow");
    // A bad summary is refused like a bad card.
    for (k, v) in [
        ("up_s", json!(-1)),
        ("up_s", json!(8 * 86_400)),
        ("sum", json!("all")),
    ] {
        let mut bad = summary(60);
        bad[k] = v;
        assert_eq!(create(&mut h, &nonce, bad).await["why"], "bad", "{k}");
    }
    assert_eq!(create(&mut h, &nonce, summary(60)).await["t"], "ad_ok");
    let _b = listed(&t, 2, &ip(1), summary(60)).await;
    // Two cards per client, summaries included.
    let (mut h3, _, n3) = lobby(&t, 3, &ip(1)).await;
    assert_eq!(create(&mut h3, &n3, summary(60)).await["why"], "limit");
    let _c = listed(&t, 4, &ip(2), summary(60)).await;
    let _d = listed(&t, 5, &ip(3), card("Room four")).await;
    // Four of five cards in use: a Private summary waits, a room people can join still lists.
    let (mut h6, _, n6) = lobby(&t, 6, &ip(4)).await;
    assert_eq!(create(&mut h6, &n6, summary(60)).await["why"], "busy");
    let (mut h7, _, n7) = lobby(&t, 7, &ip(5)).await;
    assert_eq!(create(&mut h7, &n7, card("Room five")).await["t"], "ad_ok");
}

// ── Finding a room by its code (`ck`, `/rooms/find`, 13.1.10) ──────────────────────────────────

use ps5upload_hub::rooms::code_key;

fn find_path(code: &str) -> String {
    format!("/rooms/find?k={}", code_key(code))
}

/// A room is found by its code's fingerprint whatever its visibility: Public, Friends and a
/// Private room's summary. The answer is the friends lookup's plus the room id, and never the
/// name, host, tag, language or region of a Friends or Private room (nor any address).
#[tokio::test]
async fn a_room_is_found_by_its_code_fingerprint_at_any_visibility() {
    let t = start(cfg()).await;
    let mut p = card("Open house");
    p["ck"] = json!(code_key("PUBLIC"));
    let (_hp, public) = listed(&t, 1, &ip(1), p).await;
    let mut f = card("Alex den");
    f["listed"] = json!(false);
    f["sum"] = json!(true);
    f["host"] = json!("Alex");
    f["tag"] = json!("AB12");
    f["pw"] = json!(true);
    f["viewers"] = json!([0, 2]);
    f["ck"] = json!(code_key("FRIEND"));
    let (_hf, friends) = listed(&t, 2, &ip(2), f).await;
    let mut s = summary(3700);
    s["ck"] = json!(code_key("SECRET"));
    s["pk"] = json!("Q".repeat(87));
    s["viewers"] = json!([1, 2]);
    let (_hs, private) = listed(&t, 3, &ip(3), s).await;

    let a = get(&t, &find_path("PUBLIC"), &ip(9)).await;
    assert_eq!(a.status, 200);
    assert_eq!(
        a.header("cache-control").as_deref(),
        Some("public, max-age=0")
    );
    let st = get(&t, &format!("/rooms/status?r={public}"), &ip(9))
        .await
        .json();
    let mut want = st["rooms"][&public].clone();
    want["room"] = json!(public);
    assert_eq!(
        a.json(),
        want,
        "the friends lookup's answer plus the room id"
    );

    let a = get(&t, &find_path("friend"), &ip(9)).await;
    assert_eq!(a.status, 200, "the code's case does not matter: {}", a.body);
    let v = a.json();
    assert_eq!(v["room"], json!(friends));
    assert_eq!(v["listed"], false);
    assert_eq!(v["pw"], true);
    assert_eq!(v["viewers"], json!([0, 2]));
    assert_eq!(v["pk"], "B".repeat(44));
    let st = get(&t, &format!("/rooms/status?r={friends}"), &ip(9))
        .await
        .json();
    let mut want = st["rooms"][&friends].clone();
    want["room"] = json!(friends);
    assert_eq!(v, want);

    let a = get(&t, &find_path("SECRET"), &ip(9)).await;
    assert_eq!(a.status, 200);
    let v = a.json();
    assert_eq!(v["room"], json!(private));
    assert_eq!(v["listed"], false);
    assert_eq!(v["pw"], true);
    assert_eq!(v["pk"], "Q".repeat(87));
    assert_eq!(v["slots"], json!([2, 4]));
    assert_eq!(v["viewers"], json!([1, 2]));
    assert_eq!(v["proto"], 2);
    // Still not answered by the friends lookup, and its key and password flag never reach
    // the list.
    let st = get(&t, &format!("/rooms/status?r={private}"), &ip(9))
        .await
        .json();
    assert_eq!(st["rooms"], json!({}));
    let list = get(&t, "/rooms?locked=1", &ip(9)).await.body;
    assert!(!list.contains(&"Q".repeat(87)), "{list}");
    assert!(!list.contains(&code_key("SECRET")), "{list}");

    for code in ["FRIEND", "SECRET"] {
        let a = get(&t, &find_path(code), &ip(9)).await;
        no_address(&a.body);
        let v = a.json();
        for key in [
            "name", "host", "tag", "lang", "region", "net", "art", "ck", "caps",
        ] {
            assert!(v.get(key).is_none(), "{key} in {v}");
        }
        for text in [
            "Alex",
            "AB12",
            "Secret den",
            "Riley",
            "C0DE",
            "eu-west",
            "eu-east",
        ] {
            assert!(!a.body.contains(text), "{text} in {}", a.body);
        }
    }

    // Unknown codes, bad and missing fingerprints: 404 no_room.
    for path in [
        find_path("NOPE22"),
        "/rooms/find?k=short".to_string(),
        "/rooms/find".to_string(),
    ] {
        let a = get(&t, &path, &ip(10)).await;
        assert_eq!(a.status, 404, "{path}");
        assert_eq!(a.json(), json!({"why": "no_room"}));
    }
    let m = t.hub.shared.metrics_text();
    assert_eq!(metric(&m, "hub_rooms_find_total{result=\"found\"}"), 5);
    assert_eq!(metric(&m, "hub_rooms_find_total{result=\"missed\"}"), 3);
    // Neither a fingerprint nor a code is ever in a log line or the metrics.
    for code in ["PUBLIC", "FRIEND", "SECRET", "NOPE22"] {
        assert!(!m.contains(&code_key(code)));
        for l in t.logs.lock().unwrap().iter() {
            assert!(!l.contains(&code_key(code)) && !l.contains(code), "{l}");
        }
    }
}

/// The index follows the card: a new code replaces the old one at once, a card without one
/// drops it, and withdrawing the card or closing its socket ends it. Two cards with one
/// fingerprint: the newest wins, and the other takes it back when that one goes.
#[tokio::test]
async fn the_code_index_follows_the_card() {
    let t = start(cfg()).await;
    let mut c = card("Couch chaos");
    c["ck"] = json!(code_key("AAAAAA"));
    let (mut h, r) = listed(&t, 1, &ip(1), c.clone()).await;
    let found = |code: &'static str| {
        let t = &t;
        async move {
            let a = get(t, &find_path(code), &ip(9)).await;
            (a.status == 200).then(|| a.json()["room"].as_str().unwrap().to_string())
        }
    };
    assert_eq!(found("AAAAAA").await.as_deref(), Some(r.as_str()));
    // New link: the new fingerprint replaces the old.
    c["ck"] = json!(code_key("BBBBBB"));
    send(&mut h, json!({"t":"ad","ad":c})).await;
    assert_eq!(recv(&mut h).await["t"], "ad_ok");
    assert_eq!(found("AAAAAA").await, None);
    assert_eq!(found("BBBBBB").await.as_deref(), Some(r.as_str()));
    // A bad one is dropped (the card stays), and with it the old.
    c["ck"] = json!("not-a-fingerprint");
    tokio::time::sleep(Duration::from_millis(50)).await;
    send(&mut h, json!({"t":"ad","ad":c})).await;
    assert_eq!(recv(&mut h).await["t"], "ad_ok");
    assert_eq!(found("BBBBBB").await, None);
    assert_eq!(
        get(&t, &format!("/rooms/status?r={r}"), &ip(9))
            .await
            .json()["rooms"][&r]["listed"],
        true
    );
    c["ck"] = json!(code_key("CCCCCC"));
    send(&mut h, json!({"t":"ad","ad":c})).await;
    assert_eq!(recv(&mut h).await["t"], "ad_ok");
    assert_eq!(found("CCCCCC").await.as_deref(), Some(r.as_str()));
    // A renewal keeps it.
    send(&mut h, json!({"t":"ad"})).await;
    assert_eq!(recv(&mut h).await["t"], "ad_ok");
    assert_eq!(found("CCCCCC").await.as_deref(), Some(r.as_str()));
    // Withdrawn: gone.
    send(&mut h, json!({"t":"unad"})).await;
    assert_eq!(recv(&mut h).await["t"], "ad_gone");
    assert_eq!(found("CCCCCC").await, None);

    // Two cards, one fingerprint: the newest wins; when it goes, the other has it again.
    let mut a = card("First room");
    a["ck"] = json!(code_key("DDDDDD"));
    let (_ha, ra) = listed(&t, 2, &ip(2), a).await;
    let mut b = card("Second room");
    b["ck"] = json!(code_key("DDDDDD"));
    let (hb, rb) = listed(&t, 3, &ip(3), b).await;
    assert_eq!(found("DDDDDD").await.as_deref(), Some(rb.as_str()));
    drop(hb);
    eventually(|| {
        metric(
            &t.hub.shared.metrics_text(),
            "hub_ads_removed_total{why=\"closed\"}",
        ) == 1
    })
    .await;
    assert_eq!(found("DDDDDD").await.as_deref(), Some(ra.as_str()));
    drop(h);
}

/// Cards that expire unrenewed take their fingerprint with them.
#[tokio::test]
async fn an_expired_card_is_not_found_by_its_code() {
    let mut c = cfg();
    c.rooms.ad_renew = Duration::from_millis(300);
    let t = start(c).await;
    let mut k = card("Short lived");
    k["ck"] = json!(code_key("EEEEEE"));
    let (_h, _r) = listed(&t, 1, &ip(1), k).await;
    assert_eq!(get(&t, &find_path("EEEEEE"), &ip(9)).await.status, 200);
    eventually(|| {
        metric(
            &t.hub.shared.metrics_text(),
            "hub_ads_removed_total{why=\"stale\"}",
        ) == 1
    })
    .await;
    assert_eq!(get(&t, &find_path("EEEEEE"), &ip(9)).await.status, 404);
}

/// Ten misses in ten minutes per client, then 429 `rate_limited` with `retry_s` (and
/// `Retry-After`), even for a code that would be found; hits take nothing; another client is
/// not affected.
#[tokio::test]
async fn misses_are_limited_per_client_and_hits_are_free() {
    let t = start(cfg()).await;
    let mut c = card("Couch chaos");
    c["ck"] = json!(code_key("HITHIT"));
    let (_h, r) = listed(&t, 1, &ip(1), c).await;
    let guesser = ip(20);
    for _ in 0..5 {
        let a = get(&t, &find_path("HITHIT"), &guesser).await;
        assert_eq!(a.status, 200);
        assert_eq!(a.json()["room"], json!(r));
    }
    for i in 0..10 {
        let a = get(
            &t,
            &format!("/rooms/find?k={}", "A".repeat(21) + &i.to_string()),
            &guesser,
        )
        .await;
        assert_eq!(a.status, 404, "miss {i}");
    }
    for path in [find_path("ZZZZZZ"), find_path("HITHIT")] {
        let a = get(&t, &path, &guesser).await;
        assert_eq!(a.status, 429, "{path}");
        let v = a.json();
        assert_eq!(v["why"], "rate_limited");
        let retry = v["retry_s"].as_u64().unwrap();
        assert!((1..=60).contains(&retry), "{retry}");
        assert_eq!(a.header("retry-after"), Some(retry.to_string()));
        assert!(!a.body.contains(&r));
    }
    // Someone else still finds it, and misses on their own count.
    assert_eq!(get(&t, &find_path("HITHIT"), &ip(21)).await.status, 200);
    assert_eq!(get(&t, &find_path("ZZZZZZ"), &ip(21)).await.status, 404);
    let m = t.hub.shared.metrics_text();
    assert_eq!(metric(&m, "hub_rooms_find_total{result=\"limited\"}"), 2);
    assert_eq!(metric(&m, "hub_rooms_find_total{result=\"missed\"}"), 11);
    assert_eq!(metric(&m, "hub_rooms_find_total{result=\"found\"}"), 6);
}

/// Like the other rooms routes: our origins get CORS headers, others 403; rooms switched off
/// answer `{"off":true}`; a blocked address gets nothing.
#[tokio::test]
async fn the_code_lookup_is_gated_like_the_other_rooms_routes() {
    let mut c = cfg();
    c.rooms.blocklist = "ip 198.51.100.79/32".into();
    let t = start(c).await;
    let mut k = card("Cors room");
    k["ck"] = json!(code_key("CORSED"));
    let (_h, r) = listed(&t, 1, &ip(1), k).await;
    let path = find_path("CORSED");
    for origin in [SITE, "tauri://localhost", "http://tauri.localhost"] {
        let a = get_at(
            t.hub.http_addr,
            &path,
            &[("origin", origin), ("x-forwarded-for", &ip(5))],
        )
        .await;
        assert_eq!(a.status, 200, "{origin}");
        assert_eq!(
            a.header("access-control-allow-origin").as_deref(),
            Some(origin)
        );
        assert_eq!(a.json()["room"], json!(r));
    }
    let a = get_at(
        t.hub.http_addr,
        &path,
        &[
            ("origin", "https://evil.example"),
            ("x-forwarded-for", &ip(5)),
        ],
    )
    .await;
    assert_eq!(a.status, 403);
    assert!(!a.body.contains(&r));
    let a = get(&t, &path, "198.51.100.79").await;
    assert_eq!(a.status, 403);
    assert!(!a.body.contains(&r));
    assert_eq!(
        metric(
            &t.hub.shared.metrics_text(),
            "hub_rooms_find_total{result=\"blocked\"}"
        ),
        2
    );

    let mut c = cfg();
    c.rooms.enabled = false;
    let t = start(c).await;
    let a = get(&t, &find_path("CORSED"), &ip(5)).await;
    assert_eq!(a.status, 200);
    assert_eq!(a.json(), json!({"off": true}));
}

/// One IPv6 /48 holds 65,536 /64s, each a client of its own: their misses are also counted
/// together (30, then three a minute). And the whole hub has a miss budget: past it, everyone
/// waits a little.
#[tokio::test]
async fn misses_are_limited_per_v6_site_and_on_the_whole_hub() {
    let t = start(cfg()).await;
    let mut limited_at = None;
    for i in 0..40u32 {
        // A new /64 of the same /48 each time.
        let a = get(&t, &find_path("ZZZZZZ"), &format!("2001:db8:7:{i:x}::1")).await;
        if a.status == 429 {
            assert_eq!(a.json()["why"], "rate_limited");
            limited_at = Some(i);
            break;
        }
        assert_eq!(a.status, 404);
    }
    assert_eq!(limited_at, Some(30), "the /48's 30 misses");
    // Another /48 and IPv4 clients are not affected.
    assert_eq!(
        get(&t, &find_path("ZZZZZZ"), "2001:db8:8::1").await.status,
        404
    );
    assert_eq!(get(&t, &find_path("ZZZZZZ"), &ip(30)).await.status, 404);

    let mut c = cfg();
    c.rooms.find_misses_all = ps5upload_hub::throttle::Rule::per_min(5.0, 1.0);
    let t = start(c).await;
    let mut k = card("Found anyway");
    k["ck"] = json!(code_key("GLOBAL"));
    let (_h, _r) = listed(&t, 1, &ip(1), k).await;
    for n in 0..5 {
        assert_eq!(get(&t, &find_path("ZZZZZZ"), &ip(40 + n)).await.status, 404);
    }
    // The hub's budget is spent: a new client waits too, even for a code that is there.
    let a = get(&t, &find_path("GLOBAL"), &ip(60)).await;
    assert_eq!(a.status, 429);
    assert_eq!(a.json()["why"], "rate_limited");
}

/// A card's `ck` lets anyone who sees it recover the code in seconds (6 characters): the hub
/// only looks rooms up by it and never sends it, in any answer, the metrics or a log.
#[tokio::test]
async fn no_answer_ever_holds_a_cards_code_fingerprint() {
    let mut c = cfg();
    c.rooms.list_cache = Duration::from_millis(1);
    let t = start(c).await;
    let ck = |c: &str| code_key(c);
    let mut p = card("Open house");
    p["ck"] = json!(ck("PUBLIC"));
    let (mut hp, public) = listed(&t, 1, &ip(1), p).await;
    let mut f = card("Alex den");
    f["listed"] = json!(false);
    f["sum"] = json!(true);
    f["ck"] = json!(ck("FRIEND"));
    let (_hf, friends) = listed(&t, 2, &ip(2), f).await;
    let mut s = summary(60);
    s["ck"] = json!(ck("SECRET"));
    s["pk"] = json!("Q".repeat(87));
    let (_hs, private) = listed(&t, 3, &ip(3), s).await;
    // The host answers its preview with whatever it has.
    let preview = tokio::spawn({
        let addr = t.hub.http_addr;
        let public = public.clone();
        async move {
            get_at(
                addr,
                &format!("/rooms/{public}/preview"),
                &[("x-forwarded-for", "203.0.113.200")],
            )
            .await
        }
    });
    let pv = recv(&mut hp).await;
    assert_eq!(pv["t"], "preview");
    send(
        &mut hp,
        json!({"t":"preview","pid":pv["pid"],"data":{"room":{"name":"Open house"}}}),
    )
    .await;
    let mut bodies = vec![preview.await.unwrap().body];
    for path in [
        "/rooms".to_string(),
        "/rooms?locked=1".to_string(),
        "/rooms?only=locked".to_string(),
        format!("/rooms/status?r={public},{friends},{private}"),
        find_path("PUBLIC"),
        find_path("FRIEND"),
        find_path("SECRET"),
        find_path("NOPE22"),
        format!("/rooms/{private}/preview"),
        "/rooms/art?i=AAAAAAAAAA".to_string(),
    ] {
        let a = get(&t, &path, &ip(9)).await;
        bodies.push(format!("{}\n{}", a.head, a.body));
    }
    bodies.push(t.hub.shared.metrics_text());
    bodies.extend(t.logs.lock().unwrap().iter().cloned());
    for b in &bodies {
        for code in ["PUBLIC", "FRIEND", "SECRET"] {
            assert!(!b.contains(&ck(code)), "the {code} fingerprint in: {b}");
        }
    }
}

// ── The stream's codec (`codec`, 13.1.11) ───────────────────────────────────────────────────────

/// A card may say the stream's codec ("h264" or "hevc"), so PS5Upload Play on a PS4 (H.264 only)
/// can mark rooms it can't show; the list and the friends lookup pass it on. A card without one,
/// or with anything else there, is listed as before.
#[tokio::test]
async fn the_list_carries_the_streams_codec() {
    let mut c = cfg();
    c.rooms.list_cache = Duration::from_millis(50);
    let t = start(c).await;
    let with = |name: &str, codec: Value| {
        let mut c = card(name);
        c["codec"] = codec;
        c
    };
    let (_h1, h264) = listed(&t, 1, &ip(1), with("H264 room", json!("h264"))).await;
    let (_h2, hevc) = listed(&t, 2, &ip(2), with("Hevc room", json!("hevc"))).await;
    let (_h3, old) = listed(&t, 3, &ip(3), card("Older room")).await;
    let (_h4, odd) = listed(&t, 4, &ip(4), with("Odd room", json!("av1"))).await;

    let l = get(&t, "/rooms", &ip(50)).await;
    assert_eq!(l.status, 200);
    let rooms = l.json()["rooms"].as_array().unwrap().clone();
    assert_eq!(rooms.len(), 4);
    let of = |r: &str| {
        rooms
            .iter()
            .find(|x| x["room"] == r)
            .unwrap_or_else(|| panic!("{r} listed"))
            .clone()
    };
    assert_eq!(of(&h264)["codec"], json!("h264"));
    assert_eq!(of(&hevc)["codec"], json!("hevc"));
    assert!(of(&old).get("codec").is_none());
    assert!(of(&odd).get("codec").is_none());
    let s = get(&t, &format!("/rooms/status?r={h264}"), &ip(50)).await;
    assert_eq!(
        s.json()["rooms"][&h264]["codec"],
        json!("h264"),
        "{}",
        s.body
    );
}

// ── Console codes (`ccode`, `/consoles/find`, 13.1.13) ──────────────────────────────────────────

use ps5upload_hub::rooms::console_code_key;

fn console_path(code: &str) -> String {
    format!("/consoles/find?k={}", console_code_key(code))
}

/// A console key as Play sends it: 87 base64url characters (a 65-byte P-256 point).
fn console_pk(n: u32) -> String {
    format!("B{n:A>86}")
}

/// A plain (invite) room's host: its socket and room id. Its `hosted` says it takes `ccode`.
async fn plain_host(t: &T, n: u32, xff: &str) -> (Ws, String) {
    let s = secret(n);
    let r = room_for_secret(&s);
    let mut h = ws(t, xff).await;
    send(&mut h, json!({"v":1,"t":"host","room":r,"secret":s})).await;
    assert_eq!(
        recv(&mut h).await,
        json!({"t":"hosted","room":r,"caps":["ccode","scode"]})
    );
    (h, r)
}

async fn ccode(h: &mut Ws, code: Option<&str>, pk: &str) -> Value {
    let m = match code {
        Some(c) => json!({"v":1,"t":"ccode","cc":console_code_key(c),"pk":pk}),
        None => json!({"v":1,"t":"ccode"}),
    };
    send(h, m).await;
    recv(h).await
}

/// A console code points to its room and key, exactly `{"room","pk"}`; a new code replaces the
/// old at once, a clear drops it, and it goes with the host's socket (closed, left or replaced)
/// and the room. The code's case, dashes and spaces do not matter. Two live rooms with one code:
/// only the same console key takes it over.
#[tokio::test]
async fn a_console_is_found_by_its_code_and_the_code_follows_the_host() {
    let t = start(cfg()).await;
    let (mut h, r) = plain_host(&t, 1, &ip(1)).await;
    let pk = console_pk(1);
    let ok = json!({"t":"ccode","ok":true});
    assert_eq!(ccode(&mut h, Some("7KM29P"), &pk).await, ok);
    let a = get(&t, &console_path("7km-29p"), &ip(9)).await;
    assert_eq!(a.status, 200, "{}", a.body);
    assert_eq!(a.json(), json!({"room": r, "pk": pk}));
    assert_eq!(
        a.header("cache-control").as_deref(),
        Some("public, max-age=0")
    );
    assert_eq!(
        a.header("content-type").as_deref(),
        Some("application/json")
    );
    no_address(&a.body);
    assert!(!a.body.contains(&console_code_key("7KM29P")));
    assert_eq!(console_code_key("7KM 29P"), console_code_key("7KM29P"));

    // Rotated: the new one replaces the old.
    assert_eq!(ccode(&mut h, Some("ABC234"), &pk).await, ok);
    let a = get(&t, &console_path("7KM29P"), &ip(9)).await;
    assert_eq!(a.status, 404);
    assert_eq!(a.json(), json!({"why": "no_console"}));
    assert_eq!(get(&t, &console_path("ABC234"), &ip(9)).await.status, 200);
    // Cleared.
    assert_eq!(ccode(&mut h, None, "").await, ok);
    assert_eq!(get(&t, &console_path("ABC234"), &ip(9)).await.status, 404);

    // Replaced: gone with the old socket; the reclaiming socket sends it again.
    assert_eq!(ccode(&mut h, Some("DEF567"), &pk).await, ok);
    let s = secret(1);
    let mut h2 = ws(&t, &ip(1)).await;
    send(&mut h2, json!({"v":1,"t":"host","room":r,"secret":s})).await;
    assert_eq!(
        recv(&mut h2).await,
        json!({"t":"hosted","room":r,"caps":["ccode","scode"]})
    );
    assert_eq!(recv_close(&mut h).await, Some(4001));
    assert_eq!(get(&t, &console_path("DEF567"), &ip(9)).await.status, 404);
    assert_eq!(ccode(&mut h2, Some("DEF567"), &pk).await, ok);
    assert_eq!(get(&t, &console_path("DEF567"), &ip(9)).await.status, 200);
    // The host's socket drops: gone.
    drop(h2);
    eventually(|| metric(&t.hub.shared.metrics_text(), "hub_rooms_hosted") == 0).await;
    assert_eq!(get(&t, &console_path("DEF567"), &ip(9)).await.status, 404);

    // A host that leaves (closes the room) takes it too.
    let (mut h3, _r3) = plain_host(&t, 3, &ip(3)).await;
    assert_eq!(ccode(&mut h3, Some("GHJ789"), &pk).await, ok);
    assert_eq!(get(&t, &console_path("GHJ789"), &ip(9)).await.status, 200);
    send(&mut h3, json!({"v":1,"t":"leave"})).await;
    let _ = recv_close(&mut h3).await;
    assert_eq!(get(&t, &console_path("GHJ789"), &ip(9)).await.status, 404);

    // One code, two live rooms: another console key can't take it (someone who saw the code on
    // the TV would get that console's handoff); the same console's key can, and the older room
    // clearing does not take it away.
    let (mut ha, ra) = plain_host(&t, 4, &ip(4)).await;
    let (mut hb, rb) = plain_host(&t, 5, &ip(5)).await;
    assert_eq!(ccode(&mut ha, Some("KMN222"), &console_pk(4)).await, ok);
    assert_eq!(
        ccode(&mut hb, Some("KMN222"), &console_pk(5)).await,
        json!({"t":"ccode","ok":false})
    );
    let a = get(&t, &console_path("KMN222"), &ip(9)).await;
    assert_eq!(a.json(), json!({"room": ra, "pk": console_pk(4)}));
    assert_eq!(ccode(&mut hb, Some("KMN222"), &console_pk(4)).await, ok);
    assert_eq!(ccode(&mut ha, None, "").await, ok);
    let a = get(&t, &console_path("KMN222"), &ip(9)).await;
    assert_eq!(a.json(), json!({"room": rb, "pk": console_pk(4)}));

    let m = t.hub.shared.metrics_text();
    assert_eq!(metric(&m, "hub_consoles_find_total{result=\"found\"}"), 6);
    assert!(metric(&m, "hub_out_bytes_total{class=\"console\"}") > 0);
    // Neither a code nor a fingerprint is in a log line or the metrics.
    for code in ["7KM29P", "ABC234", "DEF567", "GHJ789", "KMN222"] {
        assert!(!m.contains(&console_code_key(code)));
        for l in t.logs.lock().unwrap().iter() {
            assert!(
                !l.contains(&console_code_key(code)) && !l.contains(code),
                "{l}"
            );
        }
    }
}

/// `ccode` from anyone but a plain room's host, or with a bad fingerprint or key, is answered
/// `ok:false` and the socket stays open; nothing is stored.
#[tokio::test]
async fn a_console_code_is_taken_only_from_a_plain_rooms_host() {
    let t = start(cfg()).await;
    let no = json!({"t":"ccode","ok":false});
    let pk = console_pk(1);
    // Not hosting yet.
    let mut none = ws(&t, &ip(1)).await;
    assert_eq!(ccode(&mut none, Some("AAA222"), &pk).await, no);
    // A guest.
    let (mut h, r) = plain_host(&t, 2, &ip(2)).await;
    let mut g = ws(&t, &ip(3)).await;
    send(&mut g, json!({"v":1,"t":"join","room":r})).await;
    assert_eq!(recv(&mut g).await["t"], "joined");
    assert_eq!(recv(&mut h).await["t"], "guest");
    assert_eq!(ccode(&mut g, Some("AAA222"), &pk).await, no);
    assert_eq!(ccode(&mut g, Some("AAA222"), &pk).await, no, "still open");
    // A lobby's host.
    let (mut lh, _lr, _n) = lobby(&t, 4, &ip(4)).await;
    assert_eq!(ccode(&mut lh, Some("AAA222"), &pk).await, no);
    // Bad fields from the right host.
    for m in [
        json!({"v":1,"t":"ccode","cc":"short","pk":pk}),
        json!({"v":1,"t":"ccode","cc":console_code_key("AAA222"),"pk":"B".repeat(44)}),
        json!({"v":1,"t":"ccode","cc":console_code_key("AAA222")}),
        json!({"v":1,"t":"ccode","pk":pk}),
        json!({"v":1,"t":"ccode","cc":7,"pk":pk}),
        json!({"v":1,"t":"ccode","cc":null}),
        json!({"v":1,"t":"ccode","cc":"A".repeat(21) + "=","pk":pk}),
    ] {
        send(&mut h, m.clone()).await;
        assert_eq!(recv(&mut h).await, no, "{m}");
    }
    assert_eq!(get(&t, &console_path("AAA222"), &ip(9)).await.status, 404);
    // And the host can still set one.
    assert_eq!(
        ccode(&mut h, Some("AAA222"), &pk).await,
        json!({"t":"ccode","ok":true})
    );
    assert_eq!(get(&t, &console_path("AAA222"), &ip(9)).await.status, 200);
}

/// Misses on `/consoles/find` and `/rooms/find` come out of the same buckets: ten misses in all
/// per client, then 429 `rate_limited` on both (even for a code that is there); hits take
/// nothing; another client is not affected.
#[tokio::test]
async fn console_misses_share_the_code_lookup_limits() {
    let t = start(cfg()).await;
    let (mut h, r) = plain_host(&t, 1, &ip(1)).await;
    let pk = console_pk(1);
    assert_eq!(ccode(&mut h, Some("HIT234"), &pk).await["ok"], true);
    let guesser = ip(20);
    for _ in 0..5 {
        assert_eq!(get(&t, &console_path("HIT234"), &guesser).await.status, 200);
    }
    for i in 0..5 {
        let a = get(&t, &console_path(&format!("ZZZZ{i}2")), &guesser).await;
        assert_eq!(a.status, 404, "console miss {i}");
        let a = get(&t, &find_path(&format!("ZZZZ{i}2")), &guesser).await;
        assert_eq!(a.status, 404, "room miss {i}");
    }
    for path in [
        console_path("HIT234"),
        find_path("ZZZZZZ"),
        console_path("NOPE22"),
    ] {
        let a = get(&t, &path, &guesser).await;
        assert_eq!(a.status, 429, "{path}");
        let v = a.json();
        assert_eq!(v["why"], "rate_limited");
        let retry = v["retry_s"].as_u64().unwrap();
        assert!((1..=60).contains(&retry), "{retry}");
        assert_eq!(a.header("retry-after"), Some(retry.to_string()));
        assert!(!a.body.contains(&r) && !a.body.contains(&pk));
    }
    assert_eq!(get(&t, &console_path("HIT234"), &ip(21)).await.status, 200);
    let m = t.hub.shared.metrics_text();
    assert_eq!(metric(&m, "hub_consoles_find_total{result=\"limited\"}"), 2);
    assert_eq!(metric(&m, "hub_consoles_find_total{result=\"missed\"}"), 5);
    assert_eq!(metric(&m, "hub_consoles_find_total{result=\"found\"}"), 6);
    assert_eq!(metric(&m, "hub_rooms_find_total{result=\"limited\"}"), 1);

    // An IPv6 /48 counts its /64s together here too.
    let mut limited_at = None;
    for i in 0..40u32 {
        let a = get(&t, &console_path("ZZZZZZ"), &format!("2001:db8:7:{i:x}::1")).await;
        if a.status == 429 {
            limited_at = Some(i);
            break;
        }
        assert_eq!(a.status, 404);
    }
    assert_eq!(limited_at, Some(30));
}

/// Gated like `/rooms/find`: our origins get CORS headers, others 403, a blocked address gets
/// nothing. Rooms switched off does not touch it (it is not the list).
#[tokio::test]
async fn the_console_lookup_is_gated_like_the_code_lookup() {
    let mut c = cfg();
    c.rooms.blocklist = "ip 198.51.100.79/32".into();
    let t = start(c).await;
    let (mut h, r) = plain_host(&t, 1, &ip(1)).await;
    assert_eq!(
        ccode(&mut h, Some("CORS22"), &console_pk(1)).await["ok"],
        true
    );
    let path = console_path("CORS22");
    for origin in [SITE, "tauri://localhost", "http://tauri.localhost"] {
        let a = get_at(
            t.hub.http_addr,
            &path,
            &[("origin", origin), ("x-forwarded-for", &ip(5))],
        )
        .await;
        assert_eq!(a.status, 200, "{origin}");
        assert_eq!(
            a.header("access-control-allow-origin").as_deref(),
            Some(origin)
        );
        assert_eq!(
            a.header("access-control-expose-headers").as_deref(),
            Some("retry-after")
        );
        assert_eq!(a.json()["room"], json!(r));
    }
    let a = get_at(
        t.hub.http_addr,
        &path,
        &[
            ("origin", "https://evil.example"),
            ("x-forwarded-for", &ip(5)),
        ],
    )
    .await;
    assert_eq!(a.status, 403);
    assert!(!a.body.contains(&r));
    let a = get(&t, &path, "198.51.100.79").await;
    assert_eq!(a.status, 403);
    assert!(!a.body.contains(&r));
    assert_eq!(
        metric(
            &t.hub.shared.metrics_text(),
            "hub_consoles_find_total{result=\"blocked\"}"
        ),
        2
    );

    let mut c = cfg();
    c.rooms.enabled = false;
    let t = start(c).await;
    let (mut h, r) = plain_host(&t, 1, &ip(1)).await;
    assert_eq!(
        ccode(&mut h, Some("CORS22"), &console_pk(1)).await["ok"],
        true
    );
    let a = get(&t, &console_path("CORS22"), &ip(5)).await;
    assert_eq!(a.json(), json!({"room": r, "pk": console_pk(1)}));
}

// ── "Play from another device" codes (`scode`, `/self/find`, 13.1.35) ───────────────────────────

/// A lookup id as an engine makes it: 16 base64url characters.
fn self_lookup(n: u32) -> String {
    format!("L{n:A>15}")
}

/// A sealed blob as an engine makes it: 464 base64url characters the hub cannot open.
fn self_blob(n: u32) -> String {
    format!("b{n:x>463}")
}

async fn scode(h: &mut Ws, set: Option<(&str, &str)>) -> Value {
    let m = match set {
        Some((l, b)) => json!({"v":1,"t":"scode","l":l,"b":b}),
        None => json!({"v":1,"t":"scode"}),
    };
    send(h, m).await;
    recv(h).await
}

/// A host's code is found by its lookup id (the blob as it was sent, and nothing about the room),
/// replaced by a new one, cleared, and gone with the host's socket; a blob is never in a log
/// line or the metrics; the hub keeps no code, only what the host sent.
#[tokio::test]
async fn a_self_code_blob_is_found_by_its_lookup_id_and_follows_the_host() {
    let t = start(cfg()).await;
    let (mut h, r) = plain_host(&t, 1, &ip(1)).await;
    let ok = json!({"t":"scode","ok":true});
    let (l, b) = (self_lookup(1), self_blob(1));
    assert_eq!(scode(&mut h, Some((&l, &b))).await, ok);
    let a = get(&t, &format!("/self/find?l={l}"), &ip(9)).await;
    assert_eq!(a.status, 200, "{}", a.body);
    assert_eq!(a.json(), json!({"b": [b], "tries_left": 5}));
    assert!(!a.body.contains(&r), "the room id is only inside the blob");
    no_address(&a.body);

    // A new code replaces the old.
    let (l2, b2) = (self_lookup(2), self_blob(2));
    assert_eq!(scode(&mut h, Some((&l2, &b2))).await, ok);
    let a = get(&t, &format!("/self/find?l={l}"), &ip(9)).await;
    assert_eq!(a.status, 404);
    assert_eq!(a.json(), json!({"why": "no_code", "tries_left": 4}));
    // Cleared (the engine's "used once" or "End").
    assert_eq!(scode(&mut h, None).await, ok);
    assert_eq!(
        get(&t, &format!("/self/find?l={l2}"), &ip(9)).await.status,
        404
    );
    // Gone with the host's socket.
    assert_eq!(scode(&mut h, Some((&l2, &b2))).await, ok);
    drop(h);
    eventually(|| metric(&t.hub.shared.metrics_text(), "hub_rooms_hosted") == 0).await;
    assert_eq!(
        get(&t, &format!("/self/find?l={l2}"), &ip(8)).await.status,
        404
    );

    let m = t.hub.shared.metrics_text();
    assert_eq!(metric(&m, "hub_self_find_total{result=\"found\"}"), 1);
    assert_eq!(metric(&m, "hub_self_codes_total{result=\"set\"}"), 4);
    for s in [&l, &l2, &b, &b2] {
        assert!(!m.contains(s.as_str()));
        for line in t.logs.lock().unwrap().iter() {
            assert!(!line.contains(s.as_str()), "{line}");
        }
    }
}

/// Only a plain room's current host may set a code, with exactly the protocol's fields; every
/// refusal is an answer, never a close.
#[tokio::test]
async fn a_self_code_is_taken_only_from_a_plain_rooms_host() {
    let t = start(cfg()).await;
    let no = json!({"t":"scode","ok":false});
    let (l, b) = (self_lookup(1), self_blob(1));
    let mut none = ws(&t, &ip(1)).await;
    assert_eq!(scode(&mut none, Some((&l, &b))).await, no);
    let (mut h, r) = plain_host(&t, 2, &ip(2)).await;
    let mut g = ws(&t, &ip(3)).await;
    send(&mut g, json!({"v":1,"t":"join","room":r})).await;
    assert_eq!(recv(&mut g).await["t"], "joined");
    assert_eq!(recv(&mut h).await["t"], "guest");
    assert_eq!(scode(&mut g, Some((&l, &b))).await, no);
    let (mut lh, _lr, _n) = lobby(&t, 4, &ip(4)).await;
    assert_eq!(scode(&mut lh, Some((&l, &b))).await, no);
    for m in [
        json!({"v":1,"t":"scode","l":"short","b":b}),
        json!({"v":1,"t":"scode","l":l,"b":"short"}),
        json!({"v":1,"t":"scode","l":l}),
        json!({"v":1,"t":"scode","b":b}),
        json!({"v":1,"t":"scode","l":7,"b":b}),
        json!({"v":1,"t":"scode","l":l,"b":"=".repeat(464)}),
    ] {
        send(&mut h, m.clone()).await;
        assert_eq!(recv(&mut h).await, no, "{m}");
    }
    assert_eq!(
        get(&t, &format!("/self/find?l={l}"), &ip(9)).await.status,
        404
    );
    assert_eq!(
        scode(&mut h, Some((&l, &b))).await,
        json!({"t":"scode","ok":true})
    );
}

/// Every lookup counts, found or not: six from one client, then 429 `rate_limited` (also for a
/// lookup id that is there); another client is not held back.
#[tokio::test]
async fn self_code_lookups_are_few_per_client() {
    let t = start(cfg()).await;
    let (mut h, _r) = plain_host(&t, 1, &ip(1)).await;
    let (l, b) = (self_lookup(1), self_blob(1));
    assert_eq!(
        scode(&mut h, Some((&l, &b))).await,
        json!({"t":"scode","ok":true})
    );
    for n in 0..6 {
        let path = if n % 2 == 0 {
            format!("/self/find?l={l}")
        } else {
            format!("/self/find?l={}", self_lookup(99))
        };
        let a = get(&t, &path, &ip(7)).await;
        assert!(a.status == 200 || a.status == 404, "{}", a.status);
        assert_eq!(a.json()["tries_left"], 5 - n);
    }
    let a = get(&t, &format!("/self/find?l={l}"), &ip(7)).await;
    assert_eq!(a.status, 429);
    assert_eq!(a.json()["why"], "rate_limited");
    assert!(a.header("retry-after").is_some());
    assert_eq!(
        get(&t, &format!("/self/find?l={l}"), &ip(6)).await.status,
        200
    );
}
