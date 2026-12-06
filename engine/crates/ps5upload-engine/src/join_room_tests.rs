// join.rs's tests for Play Rooms (included into `join::tests::rooms`, for its fakes): the room's
// settings and rules over the real guest socket, host controls, the preview, and the lobby on a
// real hub (knock, password sealed to the room key, the host's answer, the card and the relayed
// preview).

use super::*;
use crate::join_room as jr;

async fn open_room(console: &str) -> serde_json::Value {
    let (ci, h) = local();
    body(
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
    .await
}

async fn set_room(console: &str, set: serde_json::Value) -> (StatusCode, serde_json::Value) {
    let (ci, h) = local();
    let mut set = set;
    set["addr"] = console.into();
    let b: room_api::RoomBody = serde_json::from_value(set).unwrap();
    let r = room(ci, h, Json(b)).await;
    let code = r.status();
    (code, body(r).await)
}

fn fresh_settings() {
    *SETTINGS.lock().unwrap_or_else(|e| e.into_inner()) = Some(Settings {
        stun: Vec::new(),
        upnp: false,
        ..Settings::default()
    });
    let _ = jr::set_password(None);
    jr::test_clear_blocks();
}

/// "Room settings should stay": what the host set is there for the next room (and shown before
/// it opens, `room_saved`), with the room closed too; a lock is one room's own.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn room_settings_stay_for_the_next_room() {
    let _turn = PARTY_TESTS.lock().await;
    fresh_settings();
    let console = "10.77.0.147";
    let f = Arc::new(FakeHelper::default());
    set_helper(console, f.clone());
    set_live(console, 1);

    // Nothing set yet: the defaults, and a default name that is a person's, not a machine's.
    let s = host_state(console).await;
    assert_eq!(s["open"], false);
    let saved = &s["room_saved"];
    assert_eq!(saved["visibility"], "private", "{s}");
    assert_eq!(saved["size"], 4);
    assert_eq!(saved["password"], false);
    assert!(saved["name"].is_null() && saved["player"].is_null(), "{s}");
    let nick = saved["player_default"].as_str().unwrap().to_string();
    assert_eq!(nick, jr::host_player_now(&jr::RoomCfg::default()));
    assert_eq!(saved["name_default"], format!("{nick}'s room"));

    // Set with the room closed (the host's name refused when it breaks the rules).
    let (code, v) = set_room(console, serde_json::json!({"player": "www.example.com"})).await;
    assert_eq!(
        (code, v["error"].as_str(), v["field"].as_str()),
        (StatusCode::CONFLICT, Some("name"), Some("player")),
        "{v}"
    );
    let (code, v) = set_room(
        console,
        serde_json::json!({"name": "Couch chaos", "player": "Alex", "visibility": "friends",
            "size": 3, "password": "hunter22", "approval": {"friends": false}, "chat": "quick",
            "watchers": 0, "nearby": false}),
    )
    .await;
    assert_eq!(code, StatusCode::OK, "{v}");
    let saved = &v["room_saved"];
    assert_eq!(
        (
            &saved["name"],
            &saved["player"],
            &saved["visibility"],
            &saved["size"],
            &saved["password"],
            &saved["approval"]["friends"],
            &saved["chat"],
            &saved["voice"],
            &saved["watchers"],
            &saved["nearby"],
        ),
        (
            &"Couch chaos".into(),
            &"Alex".into(),
            // Friends is Private now (13.1.10), as an older app still sends it.
            &"private".into(),
            &3.into(),
            &true.into(),
            &false.into(),
            &"quick".into(),
            &serde_json::Value::Null,
            &0.into(),
            &false.into(),
        ),
        "{v}"
    );

    // The room opens as it was left, with nothing sent.
    let s = open_room(console).await;
    let r = &s["room"];
    assert_eq!(r["name"], "Couch chaos", "{s}");
    assert_eq!((&r["player"], &r["player_custom"]), (&"Alex".into(), &true.into()));
    assert_eq!((&r["visibility"], &r["size"], &r["password"]), (&"private".into(), &3.into(), &true.into()));
    assert_eq!(r["approval"]["friends"], false);
    assert_eq!(s["room_saved"]["name"], "Couch chaos");
    // Locked, closed and opened again: the lock was that room's; the rest stays.
    let (_, v) = set_room(console, serde_json::json!({"lock": true})).await;
    assert_eq!(v["room"]["lock"], true);
    close_party(console);
    let s = open_room(console).await;
    assert_eq!(s["room"]["lock"], false, "{s}");
    assert_eq!(s["room"]["name"], "Couch chaos");
    assert_eq!(s["room"]["password"], true);

    // The host's name changes at once, and "" goes back to the default (the room's name with it
    // once that is cleared too).
    let (_, v) = set_room(console, serde_json::json!({"player": "Robin"})).await;
    assert_eq!(v["room"]["player"], "Robin");
    let (_, v) = set_room(console, serde_json::json!({"player": "", "name": ""})).await;
    assert_eq!(v["room"]["player"], nick.as_str(), "{v}");
    assert_eq!(v["room"]["player_custom"], false);
    assert_eq!(v["room"]["name"], format!("{nick}'s room"));
    close_party(console);
    fresh_settings();
    let _ = f;
}

async fn open_with(console: &str, room: serde_json::Value) -> (StatusCode, serde_json::Value) {
    let (ci, h) = local();
    let r = open(
        ci,
        h,
        Json(AddrBody {
            addr: console.into(),
            room: Some(room),
        }),
    )
    .await;
    let code = r.status();
    (code, body(r).await)
}

/// "Create a Play Room" sends its choices with the open (`room`): the room opens with them. They
/// were dropped, so a room the host made Public opened Private and never reached the Rooms list.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_new_room_opens_with_the_choices_it_was_created_with() {
    let _turn = PARTY_TESTS.lock().await;
    fresh_settings();
    let console = "10.77.0.148";
    let f = Arc::new(FakeHelper::default());
    set_helper(console, f.clone());

    // No stream yet: not_playing, and nothing kept (the client asks again once it is up).
    let (code, v) = open_with(console, serde_json::json!({"visibility": "public"})).await;
    assert_eq!((code, v["error"].as_str()), (StatusCode::CONFLICT, Some("not_playing")), "{v}");
    assert_eq!(host_state(console).await["room_saved"]["visibility"], "private");

    set_live(console, 1);
    // A refused choice opens nothing, and says why as a room change does.
    let (code, v) = open_with(console, serde_json::json!({"name": "PS5Upload night"})).await;
    assert_eq!((code, v["error"].as_str()), (StatusCode::CONFLICT, Some("name")), "{v}");
    assert_eq!(host_state(console).await["open"], false);
    let (code, _) = open_with(console, serde_json::json!("public")).await;
    assert_eq!(code, StatusCode::BAD_REQUEST);

    // What the client sends (CreateRoom.tsx createBody, room.ts engineBody).
    let (code, s) = open_with(
        console,
        serde_json::json!({"name": "Couch night", "visibility": "public", "public_ok": true,
            "size": 3, "lang": "en", "region": "hidden", "unknown_later_field": 1}),
    )
    .await;
    assert_eq!(code, StatusCode::OK, "{s}");
    assert_eq!(s["open"], true, "{s}");
    let r = &s["room"];
    assert_eq!(
        (&r["visibility"], &r["name"], &r["size"], &r["public_ok"]),
        (&"public".into(), &"Couch night".into(), &3.into(), &true.into()),
        "{s}"
    );
    // Opening the open room again with nothing changes nothing.
    let s = open_room(console).await;
    assert_eq!(s["room"]["visibility"], "public");
    test_close_party(console);
    set_live(console, 0);
    fresh_settings();
    let _ = f;
}

/// The room's settings, size, lock, unique names and the refusal words, over the guest socket.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn room_settings_size_lock_and_names() {
    let _turn = PARTY_TESTS.lock().await;
    fresh_settings();
    let console = "10.77.0.41";
    let f = Arc::new(FakeHelper::default());
    set_helper(console, f.clone());
    let url = serve().await;
    set_live(console, 1);
    let s = open_room(console).await;
    let key = s["invite"]["key"].as_str().unwrap().to_string();
    assert_eq!(s["room"]["visibility"], "private");
    assert_eq!(s["room"]["size"], 4);
    assert_eq!(s["room"]["proto"], jr::PROTO);

    // A name the rules refuse, a size out of range: refused, nothing applied.
    let (code, v) = set_room(console, serde_json::json!({"name": "PS5Upload night"})).await;
    assert_eq!((code, v["error"].as_str()), (StatusCode::CONFLICT, Some("name")));
    let (code, _) = set_room(console, serde_json::json!({"size": 9})).await;
    assert_eq!(code, StatusCode::BAD_REQUEST);
    let (code, v) = set_room(console, serde_json::json!({"password": "abc"})).await;
    assert_eq!(
        (code, v["error"].as_str()),
        (StatusCode::CONFLICT, Some("password_short"))
    );
    // Room size 2: the host and one friend.
    let (code, v) = set_room(console, serde_json::json!({"size": 2, "name": "Couch chaos"})).await;
    assert_eq!(code, StatusCode::OK, "{v}");
    assert_eq!(v["room"]["size"], 2);
    assert_eq!(v["room"]["name"], "Couch chaos");

    let mut sam = guest(
        &url,
        serde_json::json!({"hello": {"invite": key, "name": "Sam", "proto": 2}}),
    )
    .await;
    assert_eq!(next(&mut sam).await["stage"], "asking");
    allow_next(console, true).await;
    assert_eq!(next(&mut sam).await["stage"], "joined");

    // Full: the room says how many may play and how many are in.
    let mut kim = guest(
        &url,
        serde_json::json!({"hello": {"invite": key, "name": "Kim", "proto": 2}}),
    )
    .await;
    let v = next(&mut kim).await;
    assert_eq!(
        (&v["why"], &v["allowed"], &v["in"]),
        (&"full".into(), &1.into(), &1.into()),
        "{v}"
    );
    // A size below the people in is refused with the count.
    let (code, v) = set_room(console, serde_json::json!({"size": 1})).await;
    assert_eq!(code, StatusCode::BAD_REQUEST, "{v}");
    let (code, _) = set_room(console, serde_json::json!({"size": 4})).await;
    assert_eq!(code, StatusCode::OK);

    // A look-alike of Sam's name: a rooms-aware guest is offered "(2)"; an older one plays as it.
    let mut sam2 = guest(
        &url,
        serde_json::json!({"hello": {"invite": key, "name": "SΑM", "proto": 2}}),
    )
    .await;
    let v = next(&mut sam2).await;
    assert_eq!(
        (&v["why"], &v["suggest"]),
        (&"name_taken".into(), &"SΑM (2)".into()),
        "{v}"
    );
    let mut old = guest(
        &url,
        serde_json::json!({"hello": {"invite": key, "name": "sam"}}),
    )
    .await;
    assert_eq!(next(&mut old).await["stage"], "asking");
    let s = host_state(console).await;
    assert_eq!(s["pending"][0]["name"], "sam (2)", "{s}");
    assert_eq!(s["pending"][0]["came"], "invite");
    allow_next(console, false).await;
    assert_eq!(next(&mut old).await["why"], "denied");

    // Locked: every way in, invites included.
    let (code, v) = set_room(console, serde_json::json!({"lock": true})).await;
    assert_eq!((code, &v["room"]["lock"]), (StatusCode::OK, &true.into()));
    let mut c = guest(
        &url,
        serde_json::json!({"hello": {"invite": key, "name": "Lee", "proto": 2}}),
    )
    .await;
    assert_eq!(next(&mut c).await["why"], "locked");
    set_room(console, serde_json::json!({"lock": false})).await;

    // A wrong code (typed) vs a lapsed link.
    let mut w = guest(
        &url,
        serde_json::json!({"hello": {"code": "ZZZZZZ", "name": "W", "proto": 2}}),
    )
    .await;
    assert_eq!(next(&mut w).await["why"], "code");

    // Close asks first while friends are in, and names them.
    let (ci, h) = local();
    let r = close(
        ci,
        h,
        Query(Default::default()),
        Json(CloseBody {
            addr: console.into(),
            confirm_friends: false,
        }),
    )
    .await;
    assert_eq!(r.status(), StatusCode::CONFLICT);
    let v = body(r).await;
    assert_eq!(
        (&v["error"], &v["friends"]),
        (&"friends_playing".into(), &serde_json::json!(["Sam"]))
    );
    let (ci, h) = local();
    let v = body(
        close(
            ci,
            h,
            Query(Default::default()),
            Json(CloseBody {
                addr: console.into(),
                confirm_friends: true,
            }),
        )
        .await,
    )
    .await;
    assert_eq!(v["left"], serde_json::json!(["Sam"]));
    assert_eq!(v["open"], false);
    set_live(console, 0);
    fresh_settings();
}

/// Knocks from the home network: the password (wrong, right, lockout), the password approval,
/// a Rooms knock on a room that isn't Public, remove + block and unblock.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn knocks_passwords_blocks() {
    let _turn = PARTY_TESTS.lock().await;
    fresh_settings();
    let console = "10.77.0.42";
    let f = Arc::new(FakeHelper::default());
    set_helper(console, f.clone());
    let url = serve().await;
    set_live(console, 1);
    open_room(console).await;
    let knock = |pw: Option<&str>, via: &str, device: &str| {
        let mut k = serde_json::json!({"via": via});
        if let Some(p) = pw {
            k["password"] = p.into();
        }
        serde_json::json!({"hello": {"name": "Jo", "proto": 2, "device": device, "knock": k}})
    };
    // Private: a knock from the public list is not for this room.
    let mut g = guest(&url, knock(None, "rooms", "devJo-0000000001")).await;
    assert_eq!(next(&mut g).await["why"], "not_listed");
    let (code, v) = set_room(
        console,
        serde_json::json!({"visibility": "public", "password": "couch42"}),
    )
    .await;
    assert_eq!(code, StatusCode::OK, "{v}");
    assert_eq!(v["room"]["password"], true);
    // No password said: a challenge, answered sealed to the room key (a wrong one: tries left);
    // then the right one in the clear (the home network), and the host decides.
    let mut g = guest(&url, knock(None, "rooms", "devJo-0000000001")).await;
    let c = next(&mut g).await;
    assert_eq!(c["knock"], "challenge", "{c}");
    let blob = crate::room_seal::seal(
        c["pk"].as_str().unwrap(),
        "",
        c["c"].as_str().unwrap(),
        "nope",
    )
    .unwrap();
    g.send(TMsg::Text(
        serde_json::json!({"knock": "sealed", "blob": blob}).to_string().into(),
    ))
    .await
    .unwrap();
    let v = next(&mut g).await;
    assert_eq!((&v["why"], &v["tries_left"]), (&"password".into(), &4.into()), "{v}");
    let mut g = guest(&url, knock(Some("nope"), "rooms", "devJo-0000000001")).await;
    let v = next(&mut g).await;
    assert_eq!((&v["why"], &v["tries_left"]), (&"password".into(), &3.into()), "{v}");
    // Sealed right: asking (then given up, so the plain one below asks again).
    let mut g = guest(&url, knock(None, "rooms", "devJo-0000000001")).await;
    let c = next(&mut g).await;
    let blob = crate::room_seal::seal(
        c["pk"].as_str().unwrap(),
        "",
        c["c"].as_str().unwrap(),
        "couch42",
    )
    .unwrap();
    g.send(TMsg::Text(
        serde_json::json!({"knock": "sealed", "blob": blob}).to_string().into(),
    ))
    .await
    .unwrap();
    assert_eq!(next(&mut g).await["stage"], "asking");
    drop(g);
    until("the sealed ask given up", || {
        with_party(&host_key(console), |p| p.pending.is_empty()).unwrap_or(false)
    })
    .await;
    let mut g = guest(&url, knock(Some("couch42"), "rooms", "devJo-0000000001")).await;
    assert_eq!(next(&mut g).await["stage"], "asking");
    let s = host_state(console).await;
    assert_eq!(
        (&s["pending"][0]["came"], &s["pending"][0]["password_ok"], &s["pending"][0]["from_rooms"]),
        (&"rooms".into(), &true.into(), &true.into()),
        "{s}"
    );
    assert_eq!(s["pending"][0]["tag"].as_str().map(str::len), Some(4));
    // One ask per device at a time.
    let mut again = guest(&url, knock(Some("couch42"), "rooms", "devJo-0000000001")).await;
    assert_eq!(next(&mut again).await["why"], "already_asking");
    allow_next(console, true).await;
    let j = next(&mut g).await;
    assert_eq!(j["stage"], "joined", "{j}");
    assert_eq!(j["proto"], jr::PROTO);
    let player = j["player"].as_u64().unwrap() as u8;
    assert_ne!(player, 1, "a stranger never gets Player 1");
    let s = host_state(console).await;
    assert_eq!(s["guests"][0]["from_rooms"], true);

    // Remove and "Don't let them back in this room": the same device hears a plain no.
    let (ci, h) = local();
    let r = body(
        kick(
            ci,
            h,
            Json(KickBody {
                addr: console.into(),
                player: Some(player),
                id: None,
                block: Some("room".into()),
            }),
        )
        .await,
    )
    .await;
    assert_eq!(r["ok"], true);
    let v = next_with(&mut g, "bye").await;
    assert_eq!(v["bye"], "removed", "a rooms-aware page hears it its way");
    let mut back = guest(&url, knock(Some("couch42"), "rooms", "devJo-0000000001")).await;
    assert_eq!(next(&mut back).await["why"], "denied");
    let s = host_state(console).await;
    let tag = s["room"]["blocked"][0]["tag"].as_str().unwrap().to_string();
    // Unblock: they may ask again.
    let (ci, h) = local();
    let r = body(
        unblock(
            ci,
            h,
            Json(serde_json::from_value(serde_json::json!({"addr": console, "tag": tag})).unwrap()),
        )
        .await,
    )
    .await;
    assert_eq!(r["ok"], true);
    let mut back = guest(&url, knock(Some("couch42"), "rooms", "devJo-0000000001")).await;
    assert_eq!(next(&mut back).await["stage"], "asking");
    allow_next(console, false).await;

    // "The password lets people in without asking".
    let (code, _) = set_room(
        console,
        serde_json::json!({"approval": {"friends": true, "password": true}}),
    )
    .await;
    assert_eq!(code, StatusCode::OK);
    let mut auto = guest(&url, knock(Some("couch42"), "rooms", "devMia-000000002")).await;
    assert_eq!(next(&mut auto).await["stage"], "joined");
    // Removing the password turns that approval off by itself.
    let (_, v) = set_room(console, serde_json::json!({"password": ""})).await;
    assert_eq!(
        (&v["room"]["password"], &v["room"]["approval"]["password"]),
        (&false.into(), &false.into())
    );
    test_close_party(console);
    set_live(console, 0);
    fresh_settings();
}

/// Friend passes (Play again) go only to people the host let in who are not strangers from the
/// public Rooms list, and a remove takes the pass back (13.0.0 audit).
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn friend_passes_skip_strangers_and_end_with_a_remove() {
    let _turn = PARTY_TESTS.lock().await;
    fresh_settings();
    let console = "10.77.0.45";
    let f = Arc::new(FakeHelper::default());
    set_helper(console, f.clone());
    let url = serve().await;
    set_live(console, 1);
    let s = open_room(console).await;
    let key = s["invite"]["key"].as_str().unwrap().to_string();
    let (code, v) = set_room(console, serde_json::json!({"visibility": "public"})).await;
    assert_eq!(code, StatusCode::OK, "{v}");

    // A stranger from the public list asks for a pass: let in, but given none.
    let passes_before = crate::join_friends::count();
    let mut jo = guest(
        &url,
        serde_json::json!({"hello": {"name": "Jo", "proto": 2, "device": "devJo-0000000045",
            "remember": true, "knock": {"via": "rooms"}}}),
    )
    .await;
    assert_eq!(next(&mut jo).await["stage"], "asking");
    allow_next(console, true).await;
    let j = next(&mut jo).await;
    assert_eq!(j["stage"], "joined", "{j}");
    assert!(j["friend"].is_null(), "a stranger from Rooms gets no friend pass: {j}");
    assert_eq!(crate::join_friends::count(), passes_before);
    jo.send(TMsg::Text(r#"{"leave":1}"#.into())).await.unwrap();
    drop(jo);

    // Two people with the invite get one each.
    let mut passes = Vec::new();
    for (name, dev) in [("Sam", "devSam-000000045"), ("Kim", "devKim-000000045")] {
        let mut g = guest(
            &url,
            serde_json::json!({"hello": {"invite": key, "name": name, "proto": 2, "device": dev,
                "remember": true}}),
        )
        .await;
        assert_eq!(next(&mut g).await["stage"], "asking");
        allow_next(console, true).await;
        let j = next(&mut g).await;
        assert_eq!(j["stage"], "joined", "{j}");
        let pass = j["friend"].as_str().expect("a pass").to_string();
        passes.push((g, j["player"].as_u64().unwrap() as u8, pass));
    }
    // The host removes Sam: Sam's pass is taken back; Kim's stays.
    let (mut sam, sam_player, sam_pass) = passes.remove(0);
    let (mut kim, _, kim_pass) = passes.remove(0);
    assert!(room_api::kick_sel(console, room_api::Sel::Player(sam_player), None));
    assert_eq!(next_with(&mut sam, "bye").await["bye"], "removed");
    let mut back = guest(&url, serde_json::json!({"hello": {"again": sam_pass}})).await;
    assert_eq!(
        next(&mut back).await["why"],
        "friend",
        "a removed guest's pass asks no more"
    );
    kim.send(TMsg::Text(r#"{"leave":1}"#.into())).await.unwrap();
    drop(kim);
    let mut kim = guest(&url, serde_json::json!({"hello": {"again": kim_pass}})).await;
    let v = next(&mut kim).await;
    assert!(
        v["stage"] == "joined" || v["stage"] == "asking",
        "Kim's pass still works: {v}"
    );
    drop(kim);
    test_close_party(console);
    set_live(console, 0);
    fresh_settings();
}

/// Many controllers: after the first player of a PS5 leaves (`release`), their socket still
/// carries that PS5's chat and voice. It speaks as the player still in, so the host's per-player
/// mute reaches it (13.0.0 audit: it kept the old player number, which nobody could mute).
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_released_first_players_talk_speaks_as_the_player_still_in() {
    let _turn = PARTY_TESTS.lock().await;
    fresh_settings();
    let console = "10.77.0.46";
    let f = Arc::new(FakeHelper::default());
    set_helper(console, f.clone());
    let url = serve().await;
    set_live(console, 1);
    let s = open_room(console).await;
    let key = s["invite"]["key"].as_str().unwrap().to_string();
    let dev = "devSam-000000046";
    let mut sam = guest(
        &url,
        serde_json::json!({"hello": {"invite": key, "name": "Sam", "proto": 2, "device": dev,
            "caps": ["chat", "voice"]}}),
    )
    .await;
    assert_eq!(next(&mut sam).await["stage"], "asking");
    allow_next(console, true).await;
    let j = next_with(&mut sam, "stage").await;
    assert_eq!(j["stage"], "joined", "{j}");
    let sam_token = j["token"].as_str().unwrap().to_string();
    let sam_player = j["player"].as_u64().unwrap();
    sam.send(TMsg::Text(r#"{"notice":1}"#.into())).await.unwrap();
    // Mia, a second controller on the same PS5 (no picture of her own).
    let mut mia = guest(
        &url,
        serde_json::json!({"hello": {"group": sam_token, "name": "Mia", "media": false,
            "proto": 2, "device": dev}}),
    )
    .await;
    assert_eq!(next_with(&mut mia, "stage").await["stage"], "asking");
    allow_next(console, true).await;
    let j = next_with(&mut mia, "stage").await;
    assert_eq!(j["stage"], "joined", "{j}");
    let mia_player = j["player"].as_u64().unwrap();
    assert_ne!(mia_player, sam_player);

    // Sam leaves; the PS5 talks on through Sam's socket.
    sam.send(TMsg::Text(r#"{"release":1}"#.into()))
        .await
        .unwrap();
    until("Sam's place freed", || {
        with_party(&host_key(console), |p| {
            p.guests.iter().filter(|g| g.active()).count() == 1
        })
        .unwrap_or(false)
    })
    .await;
    let line = |text: &str| {
        TMsg::Text(serde_json::json!({"chat": {"text": text}}).to_string().into())
    };
    let last_line = || async {
        let s = host_state(console).await;
        s["room"]["chat_log"]
            .as_array()
            .and_then(|a| a.last().cloned())
            .unwrap_or_default()
    };
    sam.send(line("still here")).await.unwrap();
    let mut got = serde_json::Value::Null;
    for _ in 0..200 {
        got = last_line().await;
        if got["text"] == "still here" {
            break;
        }
        tokio::time::sleep(Duration::from_millis(25)).await;
    }
    assert_eq!(got["text"], "still here", "{got}");
    assert_eq!(
        got["player"], mia_player,
        "the PS5's talk speaks as the player still in: {got}"
    );
    // The host mutes that player's chat: the socket's next line is refused.
    let n = crate::join_comms::mute(
        console,
        crate::join_comms::Target::Player(mia_player as u8),
        None,
        Some(true),
    )
    .unwrap();
    assert!(n >= 1);
    sam.send(line("can you hear me")).await.unwrap();
    let r = next_with(&mut sam, "comms_refused").await;
    assert_eq!(r["comms_refused"]["what"], "chat", "{r}");
    assert_eq!(last_line().await["text"], "still here");
    drop(mia);
    drop(sam);
    test_close_party(console);
    set_live(console, 0);
    fresh_settings();
}

/// Unique names (13.0.0 audit): asks that come at once can't both take one name (the name was
/// checked before the password's PBKDF2 and the seat came after), and a device back without its
/// token (a reload) gets its own name again, not "Sam (2)".
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn names_stay_unique_at_once_and_a_returning_device_keeps_its_name() {
    let _turn = PARTY_TESTS.lock().await;
    fresh_settings();
    let console = "10.77.0.47";
    let f = Arc::new(FakeHelper::default());
    set_helper(console, f.clone());
    let url = serve().await;
    set_live(console, 1);
    let s = open_room(console).await;
    let key = s["invite"]["key"].as_str().unwrap().to_string();
    let (code, v) = set_room(
        console,
        serde_json::json!({"visibility": "public", "password": "couch42",
            "approval": {"password": true}}),
    )
    .await;
    assert_eq!(code, StatusCode::OK, "{v}");
    // Three "Sam"s knock with the password at the same moment: in without asking, one by name.
    let knock = |dev: String| {
        serde_json::json!({"hello": {"name": "Sam", "proto": 2, "device": dev,
            "knock": {"via": "rooms", "password": "couch42"}}})
    };
    let mut socks = Vec::new();
    for i in 0..3 {
        let url = url.clone();
        let hello = knock(format!("devSam-00000047{i}"));
        socks.push(tokio::spawn(async move {
            let mut g = guest(&url, hello).await;
            let v = next_with(&mut g, "stage").await;
            (g, v)
        }));
    }
    let mut joined = 0;
    let mut taken = 0;
    let mut keep = Vec::new();
    for t in socks {
        let (g, v) = t.await.unwrap();
        match v["stage"].as_str() {
            Some("joined") => joined += 1,
            Some("refused") if v["why"] == "name_taken" => {
                assert_eq!(v["suggest"], "Sam (2)", "{v}");
                taken += 1;
            }
            _ => panic!("{v}"),
        }
        keep.push(g);
    }
    assert_eq!((joined, taken), (1, 2), "one Sam in, the others told the name is taken");
    let s = host_state(console).await;
    let sams = s["guests"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|g| g["name"] == "Sam")
        .count();
    assert_eq!(sams, 1, "{s}");
    drop(keep);

    // Lee plays, then reloads the page: the socket goes (no leave), the place waits for its token.
    let dev = "devLee-000000047";
    let mut lee = guest(
        &url,
        serde_json::json!({"hello": {"invite": key, "name": "Lee", "proto": 2, "device": dev}}),
    )
    .await;
    assert_eq!(next(&mut lee).await["stage"], "asking");
    allow_next(console, true).await;
    assert_eq!(next_with(&mut lee, "stage").await["stage"], "joined");
    drop(lee);
    until("Lee's socket gone", || {
        with_party(&host_key(console), |p| {
            p.guests.iter().any(|g| g.active() && g.name == "Lee" && g.conn.is_none())
        })
        .unwrap_or(false)
    })
    .await;
    // Back without the token, from the same device: asks as Lee, and is Lee once in.
    let mut lee = guest(
        &url,
        serde_json::json!({"hello": {"invite": key, "name": "Lee", "proto": 2, "device": dev}}),
    )
    .await;
    assert_eq!(next(&mut lee).await["stage"], "asking", "not name_taken");
    allow_next(console, true).await;
    assert_eq!(next_with(&mut lee, "stage").await["stage"], "joined");
    let s = host_state(console).await;
    let lees: Vec<_> = s["guests"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|g| g["name"].as_str().is_some_and(|n| n.starts_with("Lee")))
        .collect();
    assert_eq!(lees.len(), 1, "the old place went: {s}");
    // Someone else (another device) can't take Lee's name.
    let mut other = guest(
        &url,
        serde_json::json!({"hello": {"invite": key, "name": "Lee", "proto": 2,
            "device": "devOther-0000047"}}),
    )
    .await;
    assert_eq!(next(&mut other).await["why"], "name_taken");
    drop(lee);
    test_close_party(console);
    set_live(console, 0);
    fresh_settings();
}

/// Two consoles host on one engine (13.0.0 audit): the engine's one lobby stands for the room
/// opened first. Its card and preview are that room's, a knock from a card reaches that room (it
/// was refused "key" with two rooms open), and the other room says it isn't listed.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn the_lobby_is_one_rooms_with_two_consoles_hosting() {
    let _turn = PARTY_TESTS.lock().await;
    fresh_settings();
    let (a, b) = ("10.77.0.48", "10.77.0.49");
    for c in [a, b] {
        set_helper(c, Arc::new(FakeHelper::default()));
        set_live(c, 1);
    }
    let url = serve().await;
    open_room(a).await;
    tokio::time::sleep(Duration::from_millis(5)).await;
    open_room(b).await;
    let (code, v) = set_room(b, serde_json::json!({"visibility": "public"})).await;
    assert_eq!(code, StatusCode::OK, "{v}");
    assert_eq!(room_api::lobby_console().as_deref(), Some(a));
    assert_eq!(room_api::card_input().map(|c| c.console).as_deref(), Some(a));
    room_api::set_listed(jr::Listed::Listing);
    let (sa, sb) = (host_state(a).await, host_state(b).await);
    assert_eq!(sa["room"]["listed"]["state"], "listing", "{sa}");
    assert_eq!(
        (&sb["room"]["listed"]["state"], &sb["room"]["listed"]["why"]),
        (&"not_listed".into(), &"other_console".into()),
        "{sb}"
    );
    // A knock from the card: asks on the lobby's room only.
    let mut jo = guest(
        &url,
        serde_json::json!({"hello": {"name": "Jo", "proto": 2, "device": "devJo-0000000048",
            "knock": {"via": "rooms"}}}),
    )
    .await;
    assert_eq!(next(&mut jo).await["stage"], "asking");
    let (sa, sb) = (host_state(a).await, host_state(b).await);
    assert_eq!(sa["pending"].as_array().map(Vec::len), Some(1), "{sa}");
    assert_eq!(sb["pending"].as_array().map(Vec::len), Some(0), "{sb}");
    allow_next(a, true).await;
    assert_eq!(next_with(&mut jo, "stage").await["stage"], "joined");
    // The first room closes: the lobby is the other one's now.
    drop(jo);
    test_close_party(a);
    assert_eq!(room_api::lobby_console().as_deref(), Some(b));
    test_close_party(b);
    for c in [a, b] {
        set_live(c, 0);
    }
    fresh_settings();
}

/// The preview: what the host chose to show, never an address, and one per address per 10 s.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn the_preview_shows_the_room_and_no_address() {
    let _turn = PARTY_TESTS.lock().await;
    fresh_settings();
    let console = "10.77.0.43";
    let f = Arc::new(FakeHelper::default());
    set_helper(console, f.clone());
    set_live(console, 1);
    open_room(console).await;
    let peer = ConnectInfo("192.168.7.9:5000".parse::<std::net::SocketAddr>().unwrap());
    let r = preview(peer, Query(room_api::PreviewQuery::default())).await;
    assert_eq!(r.status(), StatusCode::OK);
    let v = body(r).await;
    assert_eq!(v["proto"], jr::PROTO);
    assert_eq!(v["players"][0]["kind"], "host");
    assert!(
        !ps5upload_hub::rooms::has_address(&v.to_string()),
        "{v}"
    );
    let r = preview(peer, Query(room_api::PreviewQuery::default())).await;
    assert_eq!(r.status(), StatusCode::TOO_MANY_REQUESTS);
    assert!(r.headers().contains_key("retry-after"));
    test_close_party(console);
    set_live(console, 0);
    // No room: 404.
    let other = ConnectInfo("192.168.7.10:5000".parse::<std::net::SocketAddr>().unwrap());
    let r = preview(other, Query(room_api::PreviewQuery::default())).await;
    assert_eq!(r.status(), StatusCode::NOT_FOUND);
}

/// People from the public list always have PS & Create blocked once playing, whatever the switch.
#[test]
fn strangers_have_ps_and_create_blocked() {
    let mut p = Party::new(
        "10.77.0.44",
        1,
        "Desk".into(),
        Settings {
            block_system_buttons: false,
            ..Settings::default()
        },
    );
    let now = Instant::now();
    let id = p.admit("Jo", 2, now).unwrap().id;
    let g = p.guest_mut(id).unwrap();
    g.meta.via = Some(jr::Via::Rooms);
    g.playing = true;
    let (_, strip) = p.strip_mask(id).unwrap();
    assert_eq!(strip & vpad::button::SYSTEM, vpad::button::SYSTEM);
    let id2 = p.admit("Mia", 3, now).unwrap().id;
    p.guest_mut(id2).unwrap().playing = true;
    let (_, strip) = p.strip_mask(id2).unwrap();
    assert_eq!(strip & vpad::button::SYSTEM, 0, "an invited friend follows the switch");
}

/// A 13.0 helper's owner reading (`vpad.hb` `has_user`) marks a guest who picked a user.
#[tokio::test]
async fn the_helper_s_owner_reading_marks_a_pick() {
    let _turn = PARTY_TESTS.lock().await;
    let console = "10.77.0.45";
    let mut p = Party::new(console, 1, "Desk".into(), Settings::default());
    let id = p.admit("Jo", 2, Instant::now()).unwrap().id;
    with_parties(|m| m.insert(host_key(console), p));
    on_link_event(
        console,
        link::Event::Owner {
            slot: 2,
            user: Some(0x1234),
        },
    );
    let playing = with_party(&host_key(console), |p| {
        p.guests.iter().find(|g| g.id == id).map(|g| g.playing)
    })
    .flatten();
    assert_eq!(playing, Some(true));
    test_close_party(console);
}

/// #1079: a PS5 that refuses every state of a guest's pad (4.03 here). Their ✕ after a move is no
/// pick (nothing reached the TV), so PS keeps working for them, and their page and the host's are
/// told; once the console takes their input, the next move-then-✕ is the pick again.
#[tokio::test]
async fn a_pad_the_ps5_refuses_never_picks_and_is_told() {
    let _turn = PARTY_TESTS.lock().await;
    let console = "10.77.0.46";
    let mut p = Party::new(console, 1, "Desk".into(), Settings::default());
    assert!(p.settings.block_system_buttons);
    let t = Instant::now();
    let id = p.admit("Jo", 2, t).unwrap().id;
    let (tx, _rx) = mpsc::channel(8);
    p.attach(id, 1, tx);
    with_parties(|m| m.insert(host_key(console), p));
    let io = |taken, refused| {
        on_link_event(
            console,
            link::Event::Io {
                slot: 2,
                taken,
                refused,
                err: Some(-5),
            },
        )
    };
    let look = |f: &dyn Fn(&mut Party) -> serde_json::Value| with_party(&host_key(console), |p| f(p)).unwrap();
    let refused_now = || {
        look(&|p| {
            let g = p.guest_status(id).unwrap()["status"]["pad_refused"].clone();
            let h = p.snapshot(Instant::now(), serde_json::Value::Null)["guests"][0]["pad_refused"].clone();
            serde_json::json!([g, h])
        })
    };
    // One refusal is not yet "keeps refusing".
    io(0, 1);
    assert_eq!(refused_now(), serde_json::json!([false, false]));
    io(0, 40);
    assert_eq!(refused_now(), serde_json::json!([true, true]));
    // A move, then ✕: the PS5 took nothing, so no user was picked; PS still goes to the PS5.
    let (r, cross) = (vpad::button::RIGHT, vpad::button::CROSS);
    let line = look(&|p| {
        assert_eq!(p.saw_input(id, r, t), None);
        assert_eq!(p.saw_input(id, 0, t), None);
        p.saw_input(id, cross, t).into()
    });
    assert!(line.as_str().unwrap().contains("took none of their input"), "{line}");
    let (playing, strip) = with_party(&host_key(console), |p| {
        let playing = p.guests.iter().find(|g| g.id == id).unwrap().playing;
        (playing, p.strip_mask(id).unwrap().1)
    })
    .unwrap();
    assert!(!playing);
    assert_eq!(strip & vpad::button::PS, 0, "PS keeps working while nothing was picked");
    // The console takes their input now: told, and the next move-then-✕ is their pick.
    io(5, 40);
    assert_eq!(refused_now(), serde_json::json!([false, false]));
    let picked = look(&|p| {
        p.saw_input(id, 0, t);
        p.saw_input(id, r, t);
        p.saw_input(id, 0, t);
        p.saw_input(id, cross, t).into()
    });
    assert!(picked.as_str().unwrap().contains("picked a user"), "{picked}");
    // Refused again after taking some: told again after a run of refusals.
    io(5, 41);
    assert_eq!(refused_now(), serde_json::json!([false, false]));
    io(5, 43);
    assert_eq!(refused_now(), serde_json::json!([true, true]));
    test_close_party(console);
}

/// A new pad's counts start over: a pad remade after refusals is judged by its own.
#[test]
fn a_new_pads_counts_start_over() {
    let mut t = PadTrace::default();
    t.counts(0, 9);
    assert!(t.input_refused() && !t.reaches_tv());
    t.counts(0, 1); // a new pad, refused once so far
    assert!(!t.input_refused());
    t.counts(2, 1);
    assert!(t.reaches_tv());
    t.counts(1, 0); // another new pad that took one
    assert!(t.reaches_tv());
}

/// The website's origin, as the guest and Rooms pages send it.
const SITE: &str = ps5upload_hub::config::GUEST_PAGE_ORIGIN;

/// The lobby on a real hub: the card (proof of work), a knock that needs the password sealed to
/// the room key, the host letting them in, the token, and the preview relayed by the hub.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn the_lobby_lists_the_room_and_runs_a_sealed_knock() {
    use futures_util::{SinkExt, StreamExt};
    let _turn = PARTY_TESTS.lock().await;
    let mut cfg = ps5upload_hub::Config {
        http_listen: "127.0.0.1:0".parse().unwrap(),
        stun_listen: Vec::new(),
        ..ps5upload_hub::Config::default()
    };
    cfg.rooms.pow_bits = 8;
    // The public hub's strictest client gate: this engine must name itself (hosting, its card,
    // its rooms proxy); the test reads and knocks as the website's page.
    cfg.rooms.client_gate = ps5upload_hub::client::Gate::Enforce;
    cfg.rooms.client_min_engine = ps5upload_hub::client::Version::parse(env!("CARGO_PKG_VERSION"));
    // The test reads the list over and over: a short cache, and no limit on a reader.
    cfg.rooms.list_cache = Duration::from_millis(100);
    cfg.rooms.throttle.0[ps5upload_hub::throttle::Class::List.index()] =
        ps5upload_hub::throttle::Rule::new(10_000.0, 1_000.0);
    let hub = ps5upload_hub::Hub::start(cfg, std::sync::Arc::new(|_: &str| {}))
        .await
        .unwrap();
    let hub_ws = format!("ws://{}/ws", hub.http_addr);
    let hub_http = format!("http://{}", hub.http_addr);
    *SETTINGS.lock().unwrap_or_else(|e| e.into_inner()) = Some(Settings {
        hub_url: hub_ws.clone(),
        stun: Vec::new(),
        upnp: false,
        ..Settings::default()
    });
    let _ = jr::set_password(Some("couch42"));
    jr::test_clear_blocks();
    crate::join_net::lobby::TEST_LOBBY.store(true, Ordering::Relaxed);
    let console = "10.77.0.46";
    let f = Arc::new(FakeHelper::default());
    set_helper(console, f.clone());
    set_live(console, 1);
    open_room(console).await;
    // While the room is Private it shows only as a locked summary: a listing id of the hub's
    // own, the lock, the players and the time open; never the lobby id, a name, the host or its
    // key. The host's panel still says Private (not listed).
    {
        let list = |q: &'static str| {
            let url = format!("{hub_http}/rooms{q}");
            tokio::task::spawn_blocking(move || {
                let cfg = ureq::Agent::config_builder()
                    .http_status_as_error(false)
                    .proxy(None)
                    .build();
                ureq::Agent::new_with_config(cfg)
                    .get(&url)
                    .header("origin", SITE)
                    .call()
                    .unwrap()
                    .body_mut()
                    .read_to_string()
                    .unwrap()
            })
        };
        let mut body = String::new();
        for _ in 0..100 {
            body = list("?locked=1").await.unwrap();
            if body.contains("\"lid\"") {
                break;
            }
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
        let v: serde_json::Value = serde_json::from_str(&body).unwrap();
        let rooms = v["rooms"].as_array().unwrap();
        assert_eq!(rooms.len(), 1, "{body}");
        let mut keys: Vec<&str> = rooms[0]
            .as_object()
            .unwrap()
            .keys()
            .map(|k| k.as_str())
            .collect();
        keys.sort_unstable();
        assert_eq!(keys, ["age_s", "lid", "locked", "slots"], "{body}");
        let lobby = crate::join_net::lobby::lobby_id().expect("the lobby runs");
        assert!(!body.contains(&lobby), "{body}");
        let pk = jr::with_secrets(|x| x.key.public()).unwrap();
        assert!(!body.contains(&pk), "{body}");
        // An app that does not ask for summaries sees no room at all.
        let plain: serde_json::Value = serde_json::from_str(&list("").await.unwrap()).unwrap();
        assert_eq!(plain["rooms"], serde_json::json!([]));
        let st = host_state(console).await;
        assert_eq!(st["room"]["listed"]["state"], "off", "{st}");
    }
    // The console has a cover for the game (the artwork the app shows).
    let cover_png = {
        let rgba = crate::room_art::tests::cover(128, 128, [220, 40, 30], [20, 30, 160]);
        let img = image::RgbaImage::from_raw(128, 128, rgba).unwrap();
        let mut png = Vec::new();
        img.write_to(&mut std::io::Cursor::new(&mut png), image::ImageFormat::Png)
            .unwrap();
        png
    };
    let art_code = crate::room_art::code_for_image(&cover_png).unwrap();
    let art_id = ps5upload_hub::rooms::art_id(&art_code);
    *crate::join_net::lobby::TEST_COVER
        .lock()
        .unwrap_or_else(|e| e.into_inner()) = Some(cover_png);
    let (code, v) = set_room(
        console,
        serde_json::json!({"visibility": "public", "name": "Couch chaos",
            "game": {"title": "It Takes Two", "id": "PPSA01234"}}),
    )
    .await;
    assert_eq!(code, StatusCode::OK, "{v}");
    assert_eq!(v["room"]["cover_art"], true, "{v}");
    let lobby = crate::join_net::lobby::lobby_id().expect("the lobby runs");

    // The card shows in the hub's list.
    let get = |path: String| async move {
        tokio::task::spawn_blocking(move || {
            let cfg = ureq::Agent::config_builder()
                .http_status_as_error(false)
                .proxy(None)
                .build();
            let mut r = ureq::Agent::new_with_config(cfg)
                .get(&path)
                .header("origin", SITE)
                .call()
                .unwrap();
            let code = r.status().as_u16();
            let body = r.body_mut().read_to_string().unwrap();
            (code, body)
        })
        .await
        .unwrap()
    };
    // A program that does not name itself is not served the real list (the gate): it gets the
    // one "update PS5Upload" card old apps show (hub `tell_old`); the website's page is served.
    let (unnamed, unnamed_body) = {
        let url = format!("{hub_http}/rooms");
        tokio::task::spawn_blocking(move || {
            let cfg = ureq::Agent::config_builder()
                .http_status_as_error(false)
                .proxy(None)
                .build();
            let mut r = ureq::Agent::new_with_config(cfg).get(&url).call().unwrap();
            let status = r.status().as_u16();
            (status, r.body_mut().read_to_string().unwrap_or_default())
        })
        .await
        .unwrap()
    };
    assert_eq!(unnamed, 200);
    assert!(unnamed_body.contains("PS5Upload-update-needed"), "{unnamed_body}");
    let mut listed = false;
    for _ in 0..100 {
        let (_, b) = get(format!("{hub_http}/rooms")).await;
        if b.contains("Couch chaos") {
            listed = true;
            break;
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    assert!(listed, "the card reached the hub");
    // The card carries the cover's blur code: the list has its id, the lookup the code, and this
    // engine's proxy passes the lookup on.
    let (_, b) = get(format!("{hub_http}/rooms")).await;
    assert!(b.contains(&format!("\"art\":\"{art_id}\"")), "{b}");
    assert!(!b.contains(&art_code), "{b}");
    let (code, b) = get(format!("{hub_http}/rooms/art?i={art_id}")).await;
    assert_eq!(code, 200, "{b}");
    let want = serde_json::json!({"art": {art_id.clone(): art_code.clone()}});
    assert_eq!(serde_json::from_str::<serde_json::Value>(&b).unwrap(), want);
    let via = crate::join::room_api::rooms_art_proxy_for_test(&art_id).await;
    assert_eq!(via, (200, want.to_string()));
    until("listed", || {
        with_party(&host_key(console), |p| {
            matches!(p.room.listed, jr::Listed::Until(_))
        })
        .unwrap_or(false)
    })
    .await;
    // The hub relays a preview from the host engine.
    let (code, b) = get(format!("{hub_http}/rooms/{lobby}/preview")).await;
    assert_eq!(code, 200, "{b}");
    assert!(b.contains("Couch chaos"), "{b}");

    // A guest knocks: challenge, sealed password, the host's answer, the token.
    let mut req = tokio_tungstenite::tungstenite::client::IntoClientRequest::into_client_request(
        hub_ws.as_str(),
    )
    .unwrap();
    req.headers_mut().insert("origin", SITE.parse().unwrap());
    let (mut ws, _) = tokio_tungstenite::connect_async(req).await.unwrap();
    let send = |v: serde_json::Value| TMsg::Text(v.to_string().into());
    ws.send(send(serde_json::json!({"v": 1, "t": "join", "room": lobby})))
        .await
        .unwrap();
    let mut gid = String::new();
    let read = async |ws: &mut tokio_tungstenite::WebSocketStream<
        tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>,
    >| loop {
        let m = tokio::time::timeout(Duration::from_secs(10), ws.next())
            .await
            .expect("the hub answers")
            .unwrap()
            .unwrap();
        if let TMsg::Text(t) = m {
            return serde_json::from_str::<serde_json::Value>(t.as_str()).unwrap();
        }
    };
    let j = read(&mut ws).await;
    assert_eq!(j["t"], "joined", "{j}");
    gid.push_str(j["gid"].as_str().unwrap());
    ws.send(send(serde_json::json!({"v": 1, "t": "signal", "to": "host",
        "data": {"knock": {"via": "rooms", "name": "Jo", "proto": 2, "device": "devJo-0000000009"}}})))
        .await
        .unwrap();
    let c = read(&mut ws).await;
    assert_eq!(c["data"]["knock"], "challenge", "{c}");
    let blob = crate::room_seal::seal(
        c["data"]["pk"].as_str().unwrap(),
        &gid,
        c["data"]["c"].as_str().unwrap(),
        "couch42",
    )
    .unwrap();
    ws.send(send(serde_json::json!({"v": 1, "t": "signal", "to": "host",
        "data": {"knock": "sealed", "blob": blob}})))
        .await
        .unwrap();
    let w = read(&mut ws).await;
    assert_eq!(w["data"]["knock"], "wait", "{w}");
    let s = host_state(console).await;
    assert_eq!(s["pending"][0]["password_ok"], true, "{s}");
    allow_next(console, true).await;
    let ok = read(&mut ws).await;
    assert_eq!(ok["data"]["knock"], "ok", "{ok}");
    assert!(ok["data"]["token"].as_str().is_some_and(|t| !t.is_empty()), "{ok}");
    assert!(crate::join_net::lobby::may_offer(&lobby, &gid));

    // Private again: the card goes.
    set_room(console, serde_json::json!({"visibility": "private"})).await;
    let mut gone = false;
    for _ in 0..100 {
        let (_, b) = get(format!("{hub_http}/rooms")).await;
        if !b.contains("Couch chaos") {
            gone = true;
            break;
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    assert!(gone, "the card left the list");
    // The host turns the cover off: the next card carries none.
    let (code, v) = set_room(
        console,
        serde_json::json!({"visibility": "public", "cover_art": false}),
    )
    .await;
    assert_eq!(code, StatusCode::OK, "{v}");
    assert_eq!(v["room"]["cover_art"], false, "{v}");
    let mut body = String::new();
    for _ in 0..100 {
        body = get(format!("{hub_http}/rooms")).await.1;
        if body.contains("Couch chaos") {
            break;
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    assert!(body.contains("Couch chaos"), "{body}");
    assert!(body.contains("It Takes Two"), "{body}");
    assert!(!body.contains("\"art\""), "{body}");
    // …and no cover on the console means none either, with the setting on.
    set_room(console, serde_json::json!({"visibility": "private"})).await;
    for _ in 0..100 {
        if !get(format!("{hub_http}/rooms")).await.1.contains("Couch chaos") {
            break;
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    *crate::join_net::lobby::TEST_COVER
        .lock()
        .unwrap_or_else(|e| e.into_inner()) = None;
    set_room(
        console,
        serde_json::json!({"visibility": "public", "cover_art": true,
            "game": {"title": "Another Game", "id": "PPSA09999"}}),
    )
    .await;
    for _ in 0..100 {
        body = get(format!("{hub_http}/rooms")).await.1;
        if body.contains("Another Game") {
            break;
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    assert!(body.contains("Another Game"), "{body}");
    assert!(!body.contains("\"art\""), "{body}");
    set_room(console, serde_json::json!({"visibility": "private"})).await;
    test_close_party(console);
    crate::join_net::lobby::changed();
    crate::join_net::lobby::TEST_LOBBY.store(false, Ordering::Relaxed);
    set_live(console, 0);
    fresh_settings();
}

/// Join any room by its code (13.1.10, apps/play/docs/ROOM_CODES.md): a Private room's card
/// carries its code's fingerprint, the hub finds the room by it, and a knock that seals the code
/// gets in only with the right code, then the password and the host's answer as always. The
/// `ok` carries the ways to reach the host (`lan`, `ts`), and the guest's token lets it in on
/// the home network's socket without asking again. New link changes the fingerprint at once;
/// the old code then finds nothing.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_private_room_is_found_by_its_code_and_the_code_is_checked() {
    use futures_util::{SinkExt, StreamExt};
    let _turn = PARTY_TESTS.lock().await;
    let mut cfg = ps5upload_hub::Config {
        http_listen: "127.0.0.1:0".parse().unwrap(),
        stun_listen: Vec::new(),
        ..ps5upload_hub::Config::default()
    };
    cfg.rooms.pow_bits = 8;
    // The test looks codes up over and over from one address.
    cfg.rooms.find_misses = ps5upload_hub::throttle::Rule::new(10_000.0, 1_000.0);
    cfg.rooms.throttle.0[ps5upload_hub::throttle::Class::Status.index()] =
        ps5upload_hub::throttle::Rule::new(10_000.0, 1_000.0);
    cfg.rooms.knock_client = ps5upload_hub::throttle::Rule::new(10_000.0, 1_000.0);
    cfg.rooms.throttle.0[ps5upload_hub::throttle::Class::Knock.index()] =
        ps5upload_hub::throttle::Rule::new(10_000.0, 1_000.0);
    let hub = ps5upload_hub::Hub::start(cfg, std::sync::Arc::new(|_: &str| {}))
        .await
        .unwrap();
    let hub_ws = format!("ws://{}/ws", hub.http_addr);
    let hub_http = format!("http://{}", hub.http_addr);
    *SETTINGS.lock().unwrap_or_else(|e| e.into_inner()) = Some(Settings {
        hub_url: hub_ws.clone(),
        stun: Vec::new(),
        upnp: false,
        ..Settings::default()
    });
    let _ = jr::set_password(Some("couch42"));
    jr::test_clear_blocks();
    crate::join_net::lobby::TEST_LOBBY.store(true, Ordering::Relaxed);
    let console = "10.77.0.47";
    let f = Arc::new(FakeHelper::default());
    set_helper(console, f.clone());
    set_live(console, 1);
    open_room(console).await;
    assert_eq!(settings().room.visibility, jr::Visibility::Private);
    let code = with_party(&host_key(console), |p| p.invite_code())
        .flatten()
        .expect("the room has a code from the start");
    let find = |code: String| {
        let url = format!(
            "{hub_http}/rooms/find?k={}",
            ps5upload_hub::rooms::code_key(&code)
        );
        async move {
            tokio::task::spawn_blocking(move || {
                let cfg = ureq::Agent::config_builder()
                    .http_status_as_error(false)
                    .proxy(None)
                    .build();
                let mut r = ureq::Agent::new_with_config(cfg)
                    .get(&url)
                    .header("origin", SITE)
                    .call()
                    .unwrap();
                let status = r.status().as_u16();
                let body = r.body_mut().read_to_string().unwrap();
                (status, serde_json::from_str::<serde_json::Value>(&body).unwrap())
            })
            .await
            .unwrap()
        }
    };
    let mut found = (0, serde_json::Value::Null);
    for _ in 0..100 {
        found = find(code.clone()).await;
        if found.0 == 200 {
            break;
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    assert_eq!(found.0, 200, "{}", found.1);
    let lobby = crate::join_net::lobby::lobby_id().expect("the lobby runs");
    let pk = jr::with_secrets(|x| x.key.public()).unwrap();
    let v = found.1;
    assert_eq!(v["room"], serde_json::json!(lobby));
    assert_eq!(v["listed"], false);
    assert_eq!(v["pw"], true);
    assert_eq!(v["pk"], serde_json::json!(pk));
    for k in ["name", "host", "tag", "region", "lang", "ck"] {
        assert!(v.get(k).is_none(), "{k} in {v}");
    }
    // Lower case finds it too (the app upper-cases; the fingerprint is of the upper case).
    assert_eq!(find(code.to_lowercase()).await.0, 200);
    // This engine's proxy (the desktop app asks it) passes the hub's answers on as they are.
    let ck = ps5upload_hub::rooms::code_key(&code);
    let (st, b) = crate::join::room_api::rooms_find_proxy_for_test(&ck).await;
    assert_eq!(st, 200, "{b}");
    assert_eq!(serde_json::from_str::<serde_json::Value>(&b).unwrap(), v);
    let (st, b) =
        crate::join::room_api::rooms_find_proxy_for_test(&ps5upload_hub::rooms::code_key("NOPE22"))
            .await;
    assert_eq!((st, b.as_str()), (404, "{\"why\":\"no_room\"}"));
    assert_eq!(
        crate::join::room_api::rooms_find_proxy_for_test("not-a-ck").await.0,
        400
    );

    // Guests knock over the hub: each knock says it has a code, the code comes sealed.
    let mut req = tokio_tungstenite::tungstenite::client::IntoClientRequest::into_client_request(
        hub_ws.as_str(),
    )
    .unwrap();
    req.headers_mut().insert("origin", SITE.parse().unwrap());
    let (mut ws, _) = tokio_tungstenite::connect_async(req).await.unwrap();
    let send = |v: serde_json::Value| TMsg::Text(v.to_string().into());
    ws.send(send(serde_json::json!({"v": 1, "t": "join", "room": lobby})))
        .await
        .unwrap();
    let read = async |ws: &mut tokio_tungstenite::WebSocketStream<
        tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>,
    >| loop {
        let m = tokio::time::timeout(Duration::from_secs(10), ws.next())
            .await
            .expect("the hub answers")
            .unwrap()
            .unwrap();
        if let TMsg::Text(t) = m {
            return serde_json::from_str::<serde_json::Value>(t.as_str()).unwrap();
        }
    };
    let j = read(&mut ws).await;
    assert_eq!(j["t"], "joined", "{j}");
    let gid = j["gid"].as_str().unwrap().to_string();
    // An old app's knock (no code) on a Private room: not listed, as before.
    ws.send(send(serde_json::json!({"v": 1, "t": "signal", "to": "host",
        "data": {"knock": {"via": "rooms", "name": "Jo", "proto": 2, "device": "devJo-0000000047"}}})))
        .await
        .unwrap();
    let c = read(&mut ws).await;
    assert_eq!(c["data"]["knock"], "challenge", "the room has a password: {c}");
    let blob = crate::room_seal::seal(
        c["data"]["pk"].as_str().unwrap(),
        &gid,
        c["data"]["c"].as_str().unwrap(),
        "couch42",
    )
    .unwrap();
    ws.send(send(serde_json::json!({"v": 1, "t": "signal", "to": "host",
        "data": {"knock": "sealed", "blob": blob}})))
        .await
        .unwrap();
    let no = read(&mut ws).await;
    assert_eq!(no["data"]["knock"], "no", "{no}");
    assert_eq!(no["data"]["why"], "not_listed", "{no}");
    // knock with the code: (way it says, code, password) → the answer
    let knock = async |ws: &mut tokio_tungstenite::WebSocketStream<
        tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>,
    >,
                       gid: &str,
                       via: &str,
                       code: Option<&str>,
                       pw: &str| {
        ws.send(send(serde_json::json!({"v": 1, "t": "signal", "to": "host",
            "data": {"knock": {"via": via, "code": true, "name": "Jo", "proto": 2,
                               "device": "devJo-0000000047"}}})))
            .await
            .unwrap();
        let c = read(ws).await;
        assert_eq!(c["data"]["knock"], "challenge", "{c}");
        let blob = crate::room_seal::seal_with_code(
            c["data"]["pk"].as_str().unwrap(),
            gid,
            c["data"]["c"].as_str().unwrap(),
            pw,
            code,
        )
        .unwrap();
        ws.send(send(serde_json::json!({"v": 1, "t": "signal", "to": "host",
            "data": {"knock": "sealed", "blob": blob}})))
            .await
            .unwrap();
        read(ws).await
    };
    // A wrong code, and a code missing from the seal: `code`, with the tries left.
    let a = knock(&mut ws, &gid, "code", Some("ZZZZZZ"), "couch42").await;
    assert_eq!(a["data"]["knock"], "no", "{a}");
    assert_eq!(a["data"]["why"], "code", "{a}");
    assert_eq!(a["data"]["tries_left"], jr::PW_TRIES - 1, "{a}");
    let a = knock(&mut ws, &gid, "rooms", None, "couch42").await;
    assert_eq!(a["data"]["why"], "code", "{a}");
    // The right code is not an invite: the password is still needed, missing or wrong.
    let a = knock(&mut ws, &gid, "code", Some(&code), "").await;
    assert_eq!(a["data"]["why"], "password", "{a}");
    // The right code (as typed, with a dash) and a wrong password: the password counts as ever.
    let typed = format!("{}-{}", &code[..3], &code[3..]).to_lowercase();
    let a = knock(&mut ws, &gid, "rooms", Some(&typed), "wrong-pw").await;
    assert_eq!(a["data"]["why"], "password", "{a}");
    // Right code and password, whatever way the knock says (Play says "friends"): the host is
    // asked ("Ask me": not let in by itself), and lets them in.
    let w = knock(&mut ws, &gid, "friends", Some(&code), "couch42").await;
    assert_eq!(w["data"]["knock"], "wait", "{w}");
    let s = host_state(console).await;
    assert_eq!(s["pending"][0]["password_ok"], true, "{s}");
    allow_next(console, true).await;
    let ok = read(&mut ws).await;
    assert_eq!(ok["data"]["knock"], "ok", "{ok}");
    assert!(crate::join_net::lobby::may_offer(&lobby, &gid));
    // The ways to reach the host, when this machine has an address: each an address and the
    // port guests use (the host's requests came to 19113).
    for k in ["lan", "ts"] {
        if let Some(w) = ok["data"].get(k) {
            let a: std::net::SocketAddr = w.as_str().unwrap().parse().unwrap();
            assert_eq!(a.port(), 19113, "{ok}");
        }
    }
    // The guest connects straight to the host's home network socket with the knock's token: in
    // at once, the same seat, nobody asked again.
    let token = ok["data"]["token"].as_str().unwrap().to_string();
    let url = serve().await;
    let mut direct = guest(&url, serde_json::json!({"hello": {"resume": token}})).await;
    let j = next(&mut direct).await;
    assert_eq!(j["stage"], "joined", "{j}");
    assert_eq!(host_state(console).await["pending"], serde_json::json!([]));
    drop(direct);

    // A Public room with no password: a code knock still gets its challenge (the code comes
    // sealed), and the host decides. A guest on another connection.
    let _ = jr::set_password(None);
    set_room(console, serde_json::json!({"visibility": "public", "name": "Couch chaos"})).await;
    let mut req2 =
        tokio_tungstenite::tungstenite::client::IntoClientRequest::into_client_request(
            hub_ws.as_str(),
        )
        .unwrap();
    req2.headers_mut().insert("origin", SITE.parse().unwrap());
    let (mut ws2, _) = tokio_tungstenite::connect_async(req2).await.unwrap();
    ws2.send(send(serde_json::json!({"v": 1, "t": "join", "room": lobby})))
        .await
        .unwrap();
    let j2 = read(&mut ws2).await;
    assert_eq!(j2["t"], "joined", "{j2}");
    let gid2 = j2["gid"].as_str().unwrap().to_string();
    let a = knock(&mut ws2, &gid2, "code", Some("ZZZZZZ"), "").await;
    assert_eq!((&a["data"]["knock"], &a["data"]["why"]), (&"no".into(), &"code".into()), "{a}");
    let a = knock(&mut ws2, &gid2, "code", Some(&code), "").await;
    assert_eq!(a["data"]["knock"], "wait", "{a}");
    allow_next(console, false).await;
    let no = read(&mut ws2).await;
    assert_eq!((&no["data"]["knock"], &no["data"]["why"]), (&"no".into(), &"no".into()), "{no}");
    drop(ws2);

    // New link: the hub finds the room by the new code at once, by the old one no more.
    let renewed = with_party(&host_key(console), |p| p.invite(true, Instant::now()))
        .flatten()
        .unwrap();
    assert_ne!(renewed.code, code);
    crate::join_net::lobby::changed();
    let mut moved = false;
    for _ in 0..100 {
        if find(renewed.code.clone()).await.0 == 200 && find(code.clone()).await.0 == 404 {
            moved = true;
            break;
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    assert!(moved, "the card's fingerprint follows New link");

    // Closed: the card and its fingerprint go.
    test_close_party(console);
    crate::join_net::lobby::changed();
    let mut gone = false;
    for _ in 0..100 {
        if find(renewed.code.clone()).await.0 == 404 {
            gone = true;
            break;
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    assert!(gone, "a closed room is found by no code");
    crate::join_net::lobby::TEST_LOBBY.store(false, Ordering::Relaxed);
    set_live(console, 0);
    fresh_settings();
}

/// M2 (13.1.10): a stranger never picks a profile on the TV ("Who's using this controller?"
/// offers the host's own user, and picking it ends the host's stream). With no profile chosen
/// for their player they get no pad and wait (`wait_profile`), nothing they press goes anywhere;
/// a profile the host marked as their own is never used for them; once the host chooses one, the
/// pad is made seated in it. An invited friend still gets a pad the TV asks about, as before.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_stranger_plays_only_in_a_profile_the_host_chose() {
    let _turn = PARTY_TESTS.lock().await;
    fresh_settings();
    let console = "10.77.0.51";
    let f = seat_helper(&[0x2000, 0x3000, 0x1000], 0x1000);
    set_helper(console, f.clone());
    let url = serve().await;
    set_live(console, 1);
    // Only the host's own profile is chosen: never for a stranger.
    set_seat_profiles(
        console,
        vec![SeatProfile {
            player: 2,
            user: 0x1000,
            name: "Host".into(),
            owner: true,
        }],
    );
    let s = open_room(console).await;
    let (code, v) = set_room(console, serde_json::json!({"visibility": "public"})).await;
    assert_eq!(code, StatusCode::OK, "{v}");
    let mut jo = guest(
        &url,
        serde_json::json!({"hello": {"name": "Jo", "knock": {"via": "rooms"}, "proto": 2}}),
    )
    .await;
    assert_eq!(next(&mut jo).await["stage"], "asking");
    allow_next(console, true).await;
    let j = next(&mut jo).await;
    assert_eq!(j["stage"], "joined", "{j}");
    let player = j["player"].as_u64().unwrap() as u8;
    assert_eq!(player, 2);
    let state = || {
        with_party(&host_key(console), |p| {
            p.guests
                .iter()
                .find(|g| g.name == "Jo")
                .map(|g| (g.awaits_seat, g.slot_open, g.plays_as.clone(), g.id))
        })
        .flatten()
        .unwrap()
    };
    let (waits, open, plays, id) = state();
    assert!(waits && !open && plays.is_none());
    assert!(
        !f.log().contains(&"open2".to_string()),
        "no pad: {:?}",
        f.log()
    );
    assert!(f.binds.lock().unwrap().is_empty(), "the host's own profile is never asked for");
    let st = with_party(&host_key(console), |p| p.guest_status(id)).flatten().unwrap();
    assert_eq!(st["status"]["wait_profile"], true, "{st}");
    let snap = with_party(&host_key(console), |p| p.snapshot(Instant::now(), serde_json::Value::Null)).unwrap();
    assert_eq!(snap["guests"][0]["wait_profile"], true, "the host sees them wait: {snap}");
    assert_eq!(
        with_party(&host_key(console), |p| p.strip_mask(id)).flatten(),
        None,
        "nothing they press goes anywhere"
    );
    // The host chooses a guest profile: the pad is made, seated in it.
    set_seat_profiles(
        console,
        vec![SeatProfile {
            player: 2,
            user: 0x2000,
            name: "Guest 1".into(),
            owner: false,
        }],
    );
    seat_waiting(console).await;
    let (waits, open, plays, _) = state();
    assert!(!waits && open, "seated");
    assert_eq!(plays.map(|p| p.0), Some(0x2000));
    assert_eq!(f.binds.lock().unwrap().clone(), vec![bind(0x2000, false)]);

    // An invited friend with no profile for their player: a pad the TV asks about, as before.
    set_seat_profiles(console, Vec::new());
    let key = s["invite"]["key"].as_str().unwrap().to_string();
    let mut mia = guest(
        &url,
        serde_json::json!({"hello": {"invite": key, "name": "Mia"}}),
    )
    .await;
    assert_eq!(next(&mut mia).await["stage"], "asking");
    allow_next(console, true).await;
    let j = next(&mut mia).await;
    assert_eq!(j["stage"], "joined", "{j}");
    let p3 = j["player"].as_u64().unwrap();
    assert!(f.log().contains(&format!("open{p3}")), "{:?}", f.log());
    let mia_waits = with_party(&host_key(console), |p| {
        p.guests.iter().find(|g| g.name == "Mia").map(|g| g.awaits_seat)
    })
    .flatten();
    assert_eq!(mia_waits, Some(false));

    drop((jo, mia));
    test_close_party(console);
    crate::join_net::lobby::changed();
    set_seat_profiles(console, Vec::new());
    set_live(console, 0);
    fresh_settings();
}

/// A stranger waiting for a profile while only the host's own is chosen (13.1.11): the host sees
/// why (`wait_why` "owner"), and "Let them pick on the TV" (`let_pick`) makes their pad unseated
/// for that one guest (the console asks who they are, as for a friend), never in the host's
/// own profile. Another stranger keeps waiting; one not waiting is refused.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn the_host_lets_one_stranger_pick_on_the_tv() {
    let _turn = PARTY_TESTS.lock().await;
    fresh_settings();
    let console = "10.77.0.52";
    let f = seat_helper(&[0x1000], 0x1000);
    set_helper(console, f.clone());
    let url = serve().await;
    set_live(console, 1);
    set_seat_profiles(
        console,
        vec![SeatProfile {
            player: 2,
            user: 0x1000,
            name: "Host".into(),
            owner: true,
        }],
    );
    let _s = open_room(console).await;
    let (code, v) = set_room(console, serde_json::json!({"visibility": "public", "size": 4})).await;
    assert_eq!(code, StatusCode::OK, "{v}");
    let mut ids = Vec::new();
    let mut socks = Vec::new();
    for name in ["Jo", "Kai"] {
        let mut g = guest(
            &url,
            serde_json::json!({"hello": {"name": name, "knock": {"via": "rooms"}, "proto": 2}}),
        )
        .await;
        assert_eq!(next(&mut g).await["stage"], "asking");
        allow_next(console, true).await;
        let j = next(&mut g).await;
        assert_eq!(j["stage"], "joined", "{j}");
        ids.push(
            with_party(&host_key(console), |p| {
                p.guests.iter().find(|g| g.name == name).map(|g| g.id)
            })
            .flatten()
            .unwrap(),
        );
        socks.push(g);
    }
    let snap = || {
        with_party(&host_key(console), |p| p.snapshot(Instant::now(), serde_json::Value::Null))
            .unwrap()
    };
    let row = |id: u64| {
        snap()["guests"]
            .as_array()
            .unwrap()
            .iter()
            .find(|g| g["id"] == id)
            .cloned()
            .unwrap()
    };
    assert_eq!(row(ids[0])["wait_profile"], true);
    assert_eq!(row(ids[0])["wait_why"], "owner", "{}", snap());
    assert_eq!(row(ids[0])["tv_pick"], false);
    let jo_player = row(ids[0])["player"].as_u64().unwrap() as u8;

    // The host lets Jo pick: a pad is made, unseated (no bind, never the host's profile).
    let p = room_api::let_pick_sel(console, room_api::Sel::Id(ids[0])).await;
    assert_eq!(p, Ok(jo_player));
    assert!(
        f.log().contains(&format!("open{jo_player}")),
        "{:?}",
        f.log()
    );
    assert!(f.binds.lock().unwrap().iter().all(|b| b.is_none()), "never the host's own profile");
    let jo = row(ids[0]);
    assert_eq!(jo["wait_profile"], false, "{jo}");
    assert!(jo["wait_why"].is_null());
    assert_eq!(jo["tv_pick"], true);
    assert_eq!(jo["state"], "picking_user", "{jo}");
    let st = with_party(&host_key(console), |p| p.guest_status(ids[0])).flatten().unwrap();
    assert_eq!(st["status"]["wait_profile"], false, "{st}");
    // Only Jo: Kai still waits.
    assert_eq!(row(ids[1])["wait_profile"], true);
    assert_eq!(row(ids[1])["tv_pick"], false);
    // Jo is not waiting any more; a guest who is not in is nobody.
    assert_eq!(
        room_api::let_pick_sel(console, room_api::Sel::Id(ids[0])).await,
        Err("not_waiting")
    );
    assert_eq!(
        room_api::let_pick_sel(console, room_api::Sel::Id(999_999)).await,
        Err("no_guest")
    );

    drop(socks);
    test_close_party(console);
    crate::join_net::lobby::changed();
    set_seat_profiles(console, Vec::new());
    set_live(console, 0);
    fresh_settings();
}

/// 1c (13.1.11): a profile chosen while the helper's pad-binding companion is still starting
/// can't be given then. Nothing is tried while it starts (no pad made and closed again), and the
/// waiting stranger is seated the moment it runs.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_waiting_stranger_is_seated_when_the_companion_runs() {
    let _turn = PARTY_TESTS.lock().await;
    fresh_settings();
    let console = "10.77.0.53";
    let f = seat_helper(&[0x2000, 0x1000], 0x1000);
    set_helper(console, f.clone());
    let url = serve().await;
    set_live(console, 1);
    let _s = open_room(console).await;
    let (code, v) = set_room(console, serde_json::json!({"visibility": "public"})).await;
    assert_eq!(code, StatusCode::OK, "{v}");
    let mut jo = guest(
        &url,
        serde_json::json!({"hello": {"name": "Jo", "knock": {"via": "rooms"}, "proto": 2}}),
    )
    .await;
    assert_eq!(next(&mut jo).await["stage"], "asking");
    allow_next(console, true).await;
    assert_eq!(next(&mut jo).await["stage"], "joined");
    let waits = || {
        with_party(&host_key(console), |p| {
            p.guests.iter().find(|g| g.name == "Jo").map(|g| (g.awaits_seat, g.slot_open))
        })
        .flatten()
        .unwrap()
    };
    assert_eq!(waits(), (true, false));
    let key = host_key(console);
    // The host chooses Guest 1 while the companion is starting: nothing is tried yet.
    with_party(&key, |p| p.companion = Some("starting".into()));
    set_seat_profiles(
        console,
        vec![SeatProfile {
            player: 2,
            user: 0x2000,
            name: "Guest 1".into(),
            owner: false,
        }],
    );
    let opens = || f.log().iter().filter(|l| l.starts_with("open")).count();
    let before = opens();
    seat_waiting(console).await;
    assert_eq!(waits(), (true, false), "still waiting while it starts");
    assert_eq!(opens(), before, "no pad made to go again");
    let snap = with_party(&key, |p| p.snapshot(Instant::now(), serde_json::Value::Null)).unwrap();
    assert_eq!(snap["guests"][0]["wait_why"], "not_seated", "{snap}");
    // Still starting: no change, nothing tried.
    companion_seen(&key, console, "starting".into()).await;
    assert_eq!(waits(), (true, false));
    // It runs: Jo is seated in Guest 1.
    companion_seen(&key, console, "running".into()).await;
    assert_eq!(waits(), (false, true), "seated once the companion runs");
    assert_eq!(f.binds.lock().unwrap().clone(), vec![bind(0x2000, false)]);

    drop(jo);
    test_close_party(console);
    crate::join_net::lobby::changed();
    set_seat_profiles(console, Vec::new());
    set_live(console, 0);
    fresh_settings();
}
