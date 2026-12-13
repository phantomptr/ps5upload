// join.rs's tests for "Play from another device" (join_self.rs; included into
// `join::tests::self_play_tests`, for its fakes and guest sockets). Only a valid code (once,
// for 10 minutes) or a remembered device's proof makes the owner's role; the hub's blob opens
// only with the code; the device's end, drop or silence lets go of what it held and touches
// nothing else; with no Play Room it plays in a private one that is never shown as a room.

use super::*;
use crate::join::self_play as sp;
use crate::rp_stream_api::{test_live, LIVE_TEST_LOCK};

const VECTOR: &str = concat!(
    env!("CARGO_MANIFEST_DIR"),
    "/../../../client/src/join/selfCode.vector.json"
);

#[test]
fn a_code_is_ten_characters_typed_any_way() {
    let c = sp::new_code().unwrap();
    assert_eq!(c.len(), sp::CODE_LEN);
    assert!(c.bytes().all(|b| sp::CODE_ALPHABET.contains(&b)));
    // 32 symbols, 10 of them: 50 bits.
    assert_eq!(sp::CODE_ALPHABET.len(), 32);
    assert_ne!(sp::new_code().unwrap(), c);
    assert_eq!(sp::display("K7QXM2PA9F"), "K7QXM-2PA9F");
    for typed in ["K7QXM-2PA9F", "k7qxm2pa9f", " k7qxm 2pa9f ", "K7Q.XM_2PA-9F"] {
        assert_eq!(sp::normalize(typed).as_deref(), Some("K7QXM2PA9F"), "{typed}");
    }
    // O is 0; I and L are 1 (a car's keyboard, a hurried hand).
    assert_eq!(sp::normalize("OIL0000000").as_deref(), Some("0110000000"));
    assert_eq!(sp::normalize("K7QXM2PA9"), None, "too short");
    assert_eq!(sp::normalize("K7QXM2PA9FF"), None, "too long");
    assert_eq!(sp::normalize("K7QXM2PA9U"), None, "U is not one");
    assert_eq!(sp::normalize("K7QXM2PA9É"), None);
}

#[test]
fn the_hubs_lookup_id_knows_three_characters_only() {
    let a = sp::lookup_id("K7QXM2PA9F");
    assert_eq!(a.len(), 16);
    assert_eq!(a, sp::lookup_id("K7Q0000000"), "only the first 3 go in");
    assert_ne!(a, sp::lookup_id("K7R0000000"));
}

#[test]
fn a_blob_opens_with_its_code_only_and_the_page_shares_the_vector() {
    let plain = r#"{"v":1,"r":"AbCdEfGhIjKlMnOpQrStUh","f":"AA:BB:CC:DD:EE:FF:00:11:22:33:44:55:66:77:88:99:AA:BB:CC:DD:EE:FF:00:11:22:33:44:55:66:77:88:99","k":"0123456789abcdefABCDEF","n":"Desk","h":"hub.phantomptr.com"}"#;
    let nonce: [u8; 12] = std::array::from_fn(|i| i as u8);
    let blob = sp::seal("K7QXM2PA9F", plain, nonce, sp::KDF_ITERS).unwrap();
    // One size, whatever the name: the hub sees no length.
    assert_eq!(blob.len(), ps5upload_hub::self_codes::BLOB_LEN);
    let v = sp::open("K7QXM2PA9F", &blob, sp::KDF_ITERS).unwrap();
    assert_eq!(v["k"], "0123456789abcdefABCDEF");
    // Another code with the same lookup id (the same 3 first characters) does not open it.
    assert!(sp::open("K7QXM2PA9G", &blob, sp::KDF_ITERS).is_none());
    // Nor does a blob changed on the way.
    let mut bad = blob.clone().into_bytes();
    bad[40] = if bad[40] == b'A' { b'B' } else { b'A' };
    assert!(sp::open("K7QXM2PA9F", &String::from_utf8(bad).unwrap(), sp::KDF_ITERS).is_none());
    assert!(sp::seal("K7QXM2PA9F", &"x".repeat(sp::PLAIN_LEN + 1), nonce, 1).is_none());

    // The page (client/src/join/selfCode.ts) checks its WebCrypto against the same file.
    let want = serde_json::json!({
        "code": "K7QXM2PA9F",
        "typed": "k7qxm-2pa9f",
        "lid": sp::lookup_id("K7QXM2PA9F"),
        "iterations": sp::KDF_ITERS,
        "nonce_hex": nonce.iter().map(|b| format!("{b:02x}")).collect::<String>(),
        "plaintext_json": plain,
        "blob": blob,
        "device_secret": "c2VjcmV0LXNlY3JldC1zZWNyZXQtc2VjcmV0LXNlY3I",
        "fp": "AA:BB:CC:DD:EE:FF:00:11:22:33:44:55:66:77:88:99:AA:BB:CC:DD:EE:FF:00:11:22:33:44:55:66:77:88:99",
        "device_proof": sp::proof(&sp::device_key("c2VjcmV0LXNlY3JldC1zZWNyZXQtc2VjcmV0LXNlY3I"), "device",
            "AA:BB:CC:DD:EE:FF:00:11:22:33:44:55:66:77:88:99:AA:BB:CC:DD:EE:FF:00:11:22:33:44:55:66:77:88:99"),
        "host_proof": sp::proof(&sp::device_key("c2VjcmV0LXNlY3JldC1zZWNyZXQtc2VjcmV0LXNlY3I"), "host",
            "AA:BB:CC:DD:EE:FF:00:11:22:33:44:55:66:77:88:99:AA:BB:CC:DD:EE:FF:00:11:22:33:44:55:66:77:88:99"),
    });
    if std::env::var_os("PS5UPLOAD_WRITE_SELF_VECTOR").is_some() {
        std::fs::write(
            VECTOR,
            serde_json::to_string_pretty(&want).unwrap() + "\n",
        )
        .unwrap();
    }
    let have: serde_json::Value =
        serde_json::from_slice(&std::fs::read(VECTOR).expect("the shared vector file")).unwrap();
    assert_eq!(have, want, "PS5UPLOAD_WRITE_SELF_VECTOR=1 writes it again");
}

#[test]
fn a_devices_proof_is_bound_to_the_certificate_and_its_side() {
    let k = sp::device_key("s3cr3t");
    let d = sp::proof(&k, "device", "AA:01");
    assert_ne!(d, sp::proof(&k, "device", "AA:02"), "another certificate");
    assert_ne!(d, sp::proof(&k, "host", "AA:01"), "the engine's answer is not the page's");
    assert_ne!(d, sp::proof(&sp::device_key("other"), "device", "AA:01"));
    assert_eq!(
        sp::parse_ask(&serde_json::json!({"k": "abc"})),
        Some(sp::Ask::Code("abc".into()))
    );
    assert_eq!(
        sp::parse_ask(&serde_json::json!({"d": "x", "p": "y"})),
        Some(sp::Ask::Device("x".into(), "y".into()))
    );
    for junk in [
        serde_json::json!({}),
        serde_json::json!({"d": "x"}),
        serde_json::json!({"k": "a b"}),
        serde_json::json!({"k": "x".repeat(65)}),
        serde_json::json!("k"),
    ] {
        assert_eq!(sp::parse_ask(&junk), None, "{junk}");
    }
}

/// A device as the owner, by Party: input to the stream's controller only (never a helper pad,
/// never a player), let go on a drop and after silence; its end drops only it.
#[test]
fn the_device_is_the_owner_and_its_end_touches_nothing_else() {
    let t = Instant::now();
    let mut p = Party::new("10.77.0.70", 1, "Desk".into(), Settings::default());
    let friend = p.admit("Sam", 2, t).unwrap().id;
    p.guest_mut(friend).unwrap().slot_open = true;
    p.attach(friend, 1, mpsc::channel(16).0);
    let meta = Meta {
        self_play: true,
        ..Meta::default()
    };
    let (id, fx) = p.admit_owner("Car", meta, t).unwrap();
    assert!(fx.iter().any(|e| matches!(e, Effect::Owner(Some(x)) if *x == id)));
    p.attach(id, 3, mpsc::channel(16).0);
    assert!(p.owner_input(id, 3, t));
    assert_eq!(p.input_to(id), None, "no helper pad");
    assert_eq!(p.guests_in(), 1, "the friend only");
    // Silence: let go.
    let (fx, _) = p.tick(t + vpad::NEUTRAL_AFTER, Some(1));
    assert!(fx
        .iter()
        .any(|e| matches!(e, Effect::OwnerPad(x, None) if *x == id)));
    // Dropped: let go, nothing for a helper; the friend keeps playing.
    let fx = p.detach(id, 3, t);
    assert!(fx
        .iter()
        .any(|e| matches!(e, Effect::OwnerPad(x, None) if *x == id)));
    assert!(fx.iter().all(|e| !matches!(e, Effect::Link(_))));
    // The host closes the room: the friend goes, the device stays in what is now private.
    p.attach(id, 4, mpsc::channel(16).0);
    let fx = p.close_to_private(t);
    assert!(fx.iter().all(|e| !matches!(e, Effect::OwnerPad(..))));
    assert!(p.is_private());
    assert!(p.guests.iter().any(|g| g.id == id && g.active()));
    assert!(p.guests.iter().all(|g| g.id != friend || !g.active()));
    assert!(p.invite.is_none() && p.room_code.is_none());
}

fn self_settings() -> Settings {
    Settings {
        internet_invites: true,
        // A loopback hub address: allowed, and never connected to in these tests.
        hub_url: "ws://127.0.0.1:9/ws".into(),
        ..Settings::default()
    }
}

async fn api_code(console: &str) -> serde_json::Value {
    let (ci, h) = local();
    body(
        sp::make_code(
            ci,
            h,
            Json(sp::AddrBody {
                addr: console.into(),
            }),
        )
        .await,
    )
    .await
}

async fn api_view() -> serde_json::Value {
    let (ci, h) = local();
    body(sp::get_view(ci, h).await).await
}

/// The whole way over a real socket: a code once, as the owner with no room, nothing shown as
/// a room; wrong, used and expired codes refused; remembered; a drop lets go and the token
/// brings it back; End lets it go and the host's stream stays.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_code_lets_the_hosts_device_in_once_with_no_room() {
    let _turn = PARTY_TESTS.lock().await;
    let _live = LIVE_TEST_LOCK.lock().await;
    sp::test_reset();
    *SETTINGS.lock().unwrap_or_else(|e| e.into_inner()) = Some(self_settings());
    let console = "10.77.0.71";
    let f = Arc::new(FakeHelper::default());
    set_helper(console, f.clone());
    let url = serve().await;
    set_live(console, 1);
    let session = test_live::Session::start(console);

    // Before any code there is no room on the hub yet: a first code can still be made.
    let v = api_view().await;
    assert_eq!((&v["ready"], &v["why"]), (&true.into(), &serde_json::Value::Null), "{v}");
    let v = api_code(console).await;
    let code = v["code"]["code"].as_str().unwrap().to_string();
    assert_eq!(v["code"]["display"], sp::display(&code));
    assert!(v["code"]["expires_in_s"].as_u64().unwrap() > 590);
    assert!(v["page"].as_str().unwrap().ends_with("/me"), "{v}");
    assert!(!v["page"].as_str().unwrap().contains("://"));
    assert!(v["page_url"].as_str().unwrap().ends_with("/me/"));
    let otk = sp::test_otk().unwrap();

    // A wrong key: refused, nothing seated.
    let mut wrong = guest(&url, serde_json::json!({"hello": {"name": "Car",
        "self": {"k": "AAAAAAAAAAAAAAAAAAAAAA"}}}))
    .await;
    let r = next(&mut wrong).await;
    assert_eq!((&r["stage"], &r["why"]), (&"refused".into(), &"code".into()), "{r}");
    // An invite-like hello saying "owner" is nothing either (no room to ask).
    let mut nobody = guest(&url, serde_json::json!({"hello": {"name": "Car", "role": "owner"}})).await;
    assert_ne!(next(&mut nobody).await["stage"], "joined");

    // The right key: told who it reached, then in as the owner. No room is shown.
    let hello = serde_json::json!({"hello": {"name": "Car", "device": "car-device-1",
        "self": {"k": otk}}});
    let mut car = guest(&url, hello.clone()).await;
    let s = next(&mut car).await;
    assert_eq!(s["self"]["device"], serde_json::Value::Null, "{s}");
    assert!(s["self"]["host"].is_string());
    assert!(s["self"]["proof"].is_null());
    let j = next(&mut car).await;
    assert_eq!((&j["stage"], &j["role"]), (&"joined".into(), &"owner".into()), "{j}");
    let token = j["token"].as_str().unwrap().to_string();
    let st = host_state(console).await;
    assert_eq!(st["open"], false, "a private room is no Play Room: {st}");
    assert!(open_consoles().is_empty(), "never listed");
    assert_eq!(open_playing_count(), 0);
    let v = api_view().await;
    assert!(v["code"].is_null(), "used once: {v}");
    assert_eq!(v["active"]["name"], "Car");
    assert_eq!(v["active"]["connected"], true);
    let id = with_party(&host_key(console), |p| {
        p.guests.iter().find(|g| g.meta.self_play).map(|g| g.id)
    })
    .flatten()
    .unwrap();
    assert_eq!(session.owner(), id);

    // The same code again: refused.
    let mut again = guest(&url, hello.clone()).await;
    assert_eq!(next(&mut again).await["why"], "code");

    // Junk and asks for what the owner may not do change nothing; PS reaches the console's own
    // controller; nothing goes to a helper pad.
    use vpad::app_button as app;
    for t in [r#"{"launch": "CUSA0"}"#, r#"{"rest": true}"#, r#"{"settings": {}}"#] {
        car.send(TMsg::Text(t.into())).await.unwrap();
    }
    car.send(TMsg::Binary(frame(1, app::PS | app::CROSS, &[], None).into()))
        .await
        .unwrap();
    until("PS on the stream's controller", || {
        session.merged_all().buttons & ps5upload_core::rp_stream::button::PS != 0
    })
    .await;
    assert!(f.states().is_empty(), "{:?}", f.log());
    // A flood is paced like any guest's: a burst, then the guest rate (newer frames replace
    // older ones held back), never more.
    let count = || {
        TEST_OWNER_PADS
            .lock()
            .unwrap()
            .iter()
            .filter(|(c, g, _)| *c == host_key(console) && *g == id)
            .count()
    };
    let before = count();
    let t0 = Instant::now();
    for n in 0..2000u32 {
        car.send(TMsg::Binary(
            frame(10 + n, app::CROSS * (n % 2), &[], None).into(),
        ))
        .await
        .unwrap();
    }
    car.send(TMsg::Text(r#"{"ping":2}"#.into())).await.unwrap();
    assert_eq!(next_with(&mut car, "pong").await["pong"], 2);
    let secs = t0.elapsed().as_secs_f64();
    let got = (count() - before) as f64;
    assert!(
        got <= PAD_BURST + PAD_RATE * (secs + 0.1) + 2.0,
        "{got} pad states in {secs:.2}s"
    );
    assert!(!f.log().iter().any(|l| l.starts_with("open")), "{:?}", f.log());

    // Remember this device: once, and the engine keeps only a hash.
    let secret = "c2VjcmV0LXNlY3JldC1zZWNyZXQtc2VjcmV0LXNlY3I";
    car.send(TMsg::Text(
        serde_json::json!({"self_remember": {"secret": secret, "name": "Model 3"}})
            .to_string()
            .into(),
    ))
    .await
    .unwrap();
    let r = next_with(&mut car, "self_remembered").await;
    let dev = r["self_remembered"]["device"].as_str().unwrap().to_string();
    let v = api_view().await;
    assert_eq!(v["devices"][0]["id"], dev.as_str());
    assert_eq!(v["devices"][0]["name"], "Model 3");
    assert!(!v.to_string().contains(secret));
    car.send(TMsg::Text(
        serde_json::json!({"self_remember": {"secret": secret, "name": "Twice"}})
            .to_string()
            .into(),
    ))
    .await
    .unwrap();
    car.send(TMsg::Text(r#"{"ping":3}"#.into())).await.unwrap();
    assert_eq!(next_with(&mut car, "pong").await["pong"], 3);
    assert_eq!(api_view().await["devices"].as_array().unwrap().len(), 1);

    // The car loses signal: let go at once; the stream goes on; back with its token.
    drop(car);
    until("let go on a drop", || session.merged_all().buttons == 0).await;
    assert!(!session.stopping());
    let mut car = guest(&url, serde_json::json!({"hello": {"resume": token, "name": "Car"}})).await;
    let j = next(&mut car).await;
    assert_eq!((&j["stage"], &j["role"]), (&"joined".into(), &"owner".into()), "{j}");

    // End: told so, let go; the host's stream stays, the private room goes.
    let (ci, h) = local();
    let v = body(sp::end(ci, h, Json(sp::EndBody::default())).await).await;
    assert!(v["active"].is_null(), "{v}");
    assert_eq!(next_with(&mut car, "bye").await["bye"], "ended");
    assert_eq!(session.owner(), 0);
    assert!(!session.stopping(), "the host's stream stays");
    until("the private room goes", || {
        with_party(&host_key(console), |_| ()).is_none()
    })
    .await;

    // An expired code: refused.
    api_code(console).await;
    let otk = sp::test_otk().unwrap();
    sp::test_age_code(sp::CODE_TTL);
    let mut late = guest(&url, serde_json::json!({"hello": {"name": "Car", "self": {"k": otk}}})).await;
    assert_eq!(next(&mut late).await["why"], "code");
    assert!(api_view().await["code"].is_null());

    FAKE_LIVE.lock().unwrap().as_mut().unwrap().remove(&host_key(console));
    *SETTINGS.lock().unwrap_or_else(|e| e.into_inner()) = None;
    sp::test_reset();
    crate::join::self_play::test_clear_wrong();
}

/// A remembered device: straight in with a proof for this engine's certificate (it waits while
/// the host isn't playing); a wrong proof or a forgotten device is refused; too many wrong ones
/// from one address wait. Into an open Play Room it plays as the owner beside a friend, and the
/// room closing keeps it.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_remembered_device_comes_straight_in_and_can_be_forgotten() {
    let _turn = PARTY_TESTS.lock().await;
    let _live = LIVE_TEST_LOCK.lock().await;
    sp::test_reset();
    crate::join::self_play::test_clear_wrong();
    *SETTINGS.lock().unwrap_or_else(|e| e.into_inner()) = Some(self_settings());
    let console = "10.77.0.72";
    let f = Arc::new(FakeHelper::default());
    set_helper(console, f.clone());
    let url = serve().await;
    set_live(console, 1);
    let session = test_live::Session::start(console);

    // Paired once with a code.
    api_code(console).await;
    let otk = sp::test_otk().unwrap();
    let mut car = guest(&url, serde_json::json!({"hello": {"name": "Car", "self": {"k": otk}}})).await;
    next(&mut car).await;
    assert_eq!(next(&mut car).await["stage"], "joined");
    let secret = "AbCdEfGhIjKlMnOpQrStUvWxYz0123456789-_abcde";
    car.send(TMsg::Text(
        serde_json::json!({"self_remember": {"secret": secret, "name": "Car"}})
            .to_string()
            .into(),
    ))
    .await
    .unwrap();
    let dev = next_with(&mut car, "self_remembered").await["self_remembered"]["device"]
        .as_str()
        .unwrap()
        .to_string();
    drop(car);
    let (ci, h) = local();
    body(sp::end(ci, h, Json(sp::EndBody::default())).await).await;
    until("gone", || with_party(&host_key(console), |_| ()).is_none()).await;

    // The host has a Play Room open with a friend in.
    let (ci, h) = local();
    let s = body(
        open(
            ci,
            h,
            Json(AddrBody {
                addr: console.into(),
                room: None,
            }),
        )
        .await,
    )
    .await;
    assert_eq!(s["open"], true, "{s}");
    let friend_id = with_party(&host_key(console), |p| {
        let id = p.admit("Sam", 2, Instant::now()).unwrap().id;
        p.guest_mut(id).unwrap().slot_open = true;
        id
    })
    .unwrap();

    let fp = crate::join_net::fingerprint().unwrap();
    let key = sp::device_key(secret);
    // A proof for another certificate (someone in between): refused.
    let mut mitm = guest(&url, serde_json::json!({"hello": {"name": "Car",
        "self": {"d": dev, "p": sp::proof(&key, "device", "00:11")}}}))
    .await;
    assert_eq!(next(&mut mitm).await["why"], "device");

    // The right proof: in, with the engine's own proof back.
    let hello = serde_json::json!({"hello": {"name": "Car",
        "self": {"d": dev, "p": sp::proof(&key, "device", &fp)}}});
    let mut car = guest(&url, hello.clone()).await;
    let s = next(&mut car).await;
    assert_eq!(s["self"]["device"], dev.as_str(), "{s}");
    assert_eq!(s["self"]["proof"], sp::proof(&key, "host", &fp).as_str());
    assert_eq!(s["self"]["room"], sp::test_room_id().unwrap().as_str());
    let j = next(&mut car).await;
    assert_eq!((&j["stage"], &j["role"]), (&"joined".into(), &"owner".into()), "{j}");
    assert!(sp::is_self_room(&sp::test_room_id().unwrap()));
    let st = host_state(console).await;
    assert_eq!(st["open"], true);
    assert_eq!(st["players_in"], 1, "the device is not a player: {st}");

    // The host closes the room: the friend goes, the device plays on (private now).
    assert!(close_party(console));
    let st = host_state(console).await;
    assert_eq!(st["open"], false);
    assert!(with_party(&host_key(console), |p| {
        p.guests.iter().all(|g| g.id != friend_id || !g.active())
            && p.guests.iter().any(|g| g.meta.self_play && g.active())
    })
    .unwrap());
    car.send(TMsg::Text(r#"{"ping":4}"#.into())).await.unwrap();
    assert_eq!(next_with(&mut car, "pong").await["pong"], 4);
    assert!(!session.stopping());

    // The console got a new address (or the host plays their other PS5): the device plays what
    // the host plays now, and its record follows.
    let (ci, h) = local();
    body(sp::end(ci, h, Json(sp::EndBody::default())).await).await;
    until("gone again", || with_party(&host_key(console), |_| ()).is_none()).await;
    FAKE_LIVE.lock().unwrap().as_mut().unwrap().remove(&host_key(console));
    drop(session);
    let moved = "10.77.0.75";
    set_helper(moved, Arc::new(FakeHelper::default()));
    set_live(moved, 2);
    let session = test_live::Session::start(moved);
    let mut car = guest(&url, hello.clone()).await;
    assert!(next(&mut car).await["self"].is_object());
    let j = next(&mut car).await;
    assert_eq!((&j["stage"], &j["role"]), (&"joined".into(), &"owner".into()), "{j}");
    assert_eq!(api_view().await["devices"][0]["console"], moved);
    assert!(!session.stopping());
    FAKE_LIVE.lock().unwrap().as_mut().unwrap().remove(&host_key(moved));

    // Forgotten from home: let go, and it can't come back without a code.
    let (ci, h) = local();
    let v = body(sp::forget(ci, h, Json(sp::ForgetBody { id: dev.clone() })).await).await;
    assert!(v["devices"].as_array().unwrap().is_empty(), "{v}");
    assert_eq!(next_with(&mut car, "bye").await["bye"], "ended");
    let mut back = guest(&url, hello).await;
    assert_eq!(next(&mut back).await["why"], "device");
    let (ci, h) = local();
    assert_eq!(
        sp::forget(ci, h, Json(sp::ForgetBody { id: dev.clone() }))
            .await
            .status(),
        StatusCode::NOT_FOUND
    );

    // Wrong tries from one address: after a few it waits, a right one too.
    for _ in 0..4 {
        let mut g = guest(&url, serde_json::json!({"hello": {"self": {"k": "nope"}}})).await;
        let _ = next(&mut g).await;
    }
    let mut g = guest(&url, serde_json::json!({"hello": {"self": {"k": "nope"}}})).await;
    let r = next(&mut g).await;
    assert_eq!(r["why"], "busy", "{r}");
    assert!(r["wait_s"].as_u64().unwrap() > 0);

    FAKE_LIVE.lock().unwrap().as_mut().unwrap().remove(&host_key(console));
    close_party(console);
    *SETTINGS.lock().unwrap_or_else(|e| e.into_inner()) = None;
    sp::test_reset();
    crate::join::self_play::test_clear_wrong();
}

/// With the host not playing, the device waits ("Waiting for <host> to start Play"), nothing is
/// started for it, and it is seated once the host's stream runs.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_device_waits_for_the_host_to_play() {
    let _turn = PARTY_TESTS.lock().await;
    let _live = LIVE_TEST_LOCK.lock().await;
    sp::test_reset();
    crate::join::self_play::test_clear_wrong();
    *SETTINGS.lock().unwrap_or_else(|e| e.into_inner()) = Some(self_settings());
    let console = "10.77.0.73";
    set_helper(console, Arc::new(FakeHelper::default()));
    let url = serve().await;
    set_live(console, 0);
    FAKE_LIVE.lock().unwrap().as_mut().unwrap().remove(&host_key(console));
    api_code(console).await;
    let otk = sp::test_otk().unwrap();
    let mut car = guest(&url, serde_json::json!({"hello": {"name": "Car", "self": {"k": otk}}})).await;
    assert!(next(&mut car).await["self"].is_object());
    let w = next(&mut car).await;
    assert_eq!(
        (&w["stage"], &w["why"], &w["owner"]),
        (&"waiting".into(), &"host_stopped".into(), &true.into()),
        "{w}"
    );
    assert!(w["host"].is_string());
    assert!(with_party(&host_key(console), |_| ()).is_none(), "nothing opened");
    set_live(console, 1);
    let _session = test_live::Session::start(console);
    let j = next(&mut car).await;
    assert_eq!((&j["stage"], &j["role"]), (&"joined".into(), &"owner".into()), "{j}");

    drop(car);
    sp::end_for(None);
    FAKE_LIVE.lock().unwrap().as_mut().unwrap().remove(&host_key(console));
    close_party(console);
    with_parties(|m| m.remove(&host_key(console)));
    *SETTINGS.lock().unwrap_or_else(|e| e.into_inner()) = None;
    sp::test_reset();
}

/// Codes need internet invites: off, the host is told why and no code is made.
#[tokio::test]
async fn no_code_without_internet_invites() {
    let _turn = PARTY_TESTS.lock().await;
    sp::test_reset();
    *SETTINGS.lock().unwrap_or_else(|e| e.into_inner()) = Some(Settings {
        internet_invites: false,
        ..self_settings()
    });
    let (ci, h) = local();
    let r = sp::make_code(
        ci,
        h,
        Json(sp::AddrBody {
            addr: "10.77.0.74".into(),
        }),
    )
    .await;
    assert_eq!(r.status(), StatusCode::CONFLICT);
    let v = api_view().await;
    assert_eq!(v["why"], "internet_off");
    assert_eq!(v["ready"], false);
    assert!(v["code"].is_null());
    *SETTINGS.lock().unwrap_or_else(|e| e.into_inner()) = None;
}

/// The Playwright specs' engine for "Play from another device" and the car page
/// (client/e2e/self-play-car.spec.ts): the real join routes and `/api/join/self*`, the lasting
/// room on the hub at `PS5UPLOAD_E2E_HUB`, a pretend session on a pretend console, and with
/// `PS5UPLOAD_E2E_LOBBY` the Play Room's lobby too (room codes). `POST /e2e/stream` hands the
/// session a message (`[kind, key, ...data]`), `POST /e2e/live` with `0`/`1` stops or starts
/// the host's stream (the page's "Waiting for …"), `POST /e2e/stop` ends it. Prints
/// `E2E_ENGINE=http://127.0.0.1:<port> E2E_CONSOLE=<console>` when ready.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "the Playwright spec's engine; run by client/e2e/self-play-car.spec.ts"]
async fn e2e_self_play_fixture() {
    let Ok(hub_url) = std::env::var("PS5UPLOAD_E2E_HUB") else {
        return;
    };
    let _turn = PARTY_TESTS.lock().await;
    let _live_turn = LIVE_TEST_LOCK.lock().await;
    sp::test_reset();
    sp::TEST_ROOM.store(true, std::sync::atomic::Ordering::Relaxed);
    crate::join_net::rtc::TEST_REAL_IPS.store(true, std::sync::atomic::Ordering::Relaxed);
    *SETTINGS.lock().unwrap_or_else(|e| e.into_inner()) = Some(Settings {
        hub_url,
        stun: Vec::new(),
        upnp: false,
        internet_invites: true,
        ..Settings::default()
    });
    let lobby = std::env::var_os("PS5UPLOAD_E2E_LOBBY").is_some();
    if lobby {
        crate::join_room::test_clear_blocks();
        crate::join_net::lobby::TEST_LOBBY.store(true, std::sync::atomic::Ordering::Relaxed);
    }
    let console = "10.77.0.61";
    set_helper(console, Arc::new(FakeHelper::default()));
    set_live(console, 1);
    let live = Arc::new(test_live::Session::start(console));
    let stop = Arc::new(tokio::sync::Notify::new());
    sp::spawn_keeper();

    use axum::routing::post;
    let (l, s) = (live.clone(), stop.clone());
    let app = router::<()>()
        .route(
            "/e2e/stream",
            post(move |b: axum::body::Bytes| {
                let l = l.clone();
                async move {
                    if b.len() < 2 {
                        return StatusCode::BAD_REQUEST;
                    }
                    l.send(b[0], &b[2..], b[1] == 1);
                    StatusCode::NO_CONTENT
                }
            }),
        )
        .route(
            "/e2e/live",
            post(move |b: axum::body::Bytes| async move {
                set_live(console, u64::from(b.first() == Some(&b'1')));
                StatusCode::NO_CONTENT
            }),
        )
        .route(
            "/e2e/stop",
            post(move || {
                let s = s.clone();
                async move {
                    s.notify_one();
                    StatusCode::NO_CONTENT
                }
            }),
        );
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    println!("E2E_ENGINE=http://127.0.0.1:{port} E2E_CONSOLE={console}");
    use std::io::Write;
    let _ = std::io::stdout().flush();
    let served = axum::serve(
        listener,
        app.into_make_service_with_connect_info::<std::net::SocketAddr>(),
    )
    .with_graceful_shutdown(async move {
        let _ = tokio::time::timeout(Duration::from_secs(900), stop.notified()).await;
    });
    let _ = served.await;
    sp::end_for(None);
    close_party(console);
    with_parties(|m| m.remove(&host_key(console)));
    if lobby {
        crate::join_net::lobby::changed();
        crate::join_net::lobby::TEST_LOBBY.store(false, std::sync::atomic::Ordering::Relaxed);
        let _ = crate::join_room::set_password(None);
    }
    FAKE_LIVE
        .lock()
        .unwrap()
        .get_or_insert_with(HashMap::new)
        .remove(&host_key(console));
    sp::TEST_ROOM.store(false, std::sync::atomic::Ordering::Relaxed);
    *SETTINGS.lock().unwrap_or_else(|e| e.into_inner()) = None;
    sp::test_reset();
}
