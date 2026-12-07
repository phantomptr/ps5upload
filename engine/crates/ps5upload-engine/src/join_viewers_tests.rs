// join.rs's tests for viewers in Play Rooms (included into `join::tests::viewers`, for its fakes):
// people who watch and hear with no player's seat. Their door, their limits, what of theirs is
// dropped, the host's moves and pauses, and the rule that they never cost the players anything.

use super::*;
use crate::join_room as jr;
use crate::rp_stream_api::{test_live, LIVE_TEST_LOCK};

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

async fn seat_route(console: &str, mut b: serde_json::Value) -> (StatusCode, serde_json::Value) {
    let (ci, h) = local();
    b["addr"] = console.into();
    let r = seat(ci, h, Json(serde_json::from_value(b).unwrap())).await;
    let code = r.status();
    (code, body(r).await)
}

async fn viewer_route(console: &str, mut b: serde_json::Value) -> (StatusCode, serde_json::Value) {
    let (ci, h) = local();
    b["addr"] = console.into();
    let r = viewer_set(ci, h, Json(serde_json::from_value(b).unwrap())).await;
    let code = r.status();
    (code, body(r).await)
}

fn fresh(max_players: u8) {
    *SETTINGS.lock().unwrap_or_else(|e| e.into_inner()) = Some(Settings {
        stun: Vec::new(),
        upnp: false,
        max_players,
        ..Settings::default()
    });
    let _ = jr::set_password(None);
    jr::test_clear_blocks();
}

/// A hello with an invite: a page or app that knows viewers (`caps`), asking to play or to watch.
fn hello(key: &str, name: &str, device: &str, viewer: bool) -> serde_json::Value {
    let mut h = serde_json::json!({"invite": key, "name": name, "proto": 2,
        "device": device, "caps": ["viewers", "ready"]});
    if viewer {
        h["role"] = "viewer".into();
    }
    serde_json::json!({"hello": h})
}

async fn say(ws: &mut Guest_, v: serde_json::Value) {
    ws.send(TMsg::Text(v.to_string().into())).await.unwrap();
}

/// The next picture (`[1][payload]`) within `within`; None when none came.
async fn next_picture(ws: &mut Guest_, within: Duration) -> Option<Vec<u8>> {
    let deadline = tokio::time::Instant::now() + within;
    loop {
        match tokio::time::timeout_at(deadline, ws.next()).await {
            Ok(Some(Ok(TMsg::Binary(b)))) if b.first() == Some(&1) => return Some(b[1..].to_vec()),
            Ok(Some(Ok(_))) => {}
            _ => return None,
        }
    }
}

fn viewer_ids(s: &serde_json::Value) -> Vec<u64> {
    s["viewers"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|v| v["state"] != "left")
        .map(|v| v["id"].as_u64().unwrap())
        .collect()
}

/// The owner's first ask: a viewer watches a room that is full of players, takes no seat and no
/// controller, and nothing their connection sends reaches the console: not a pad state, not a
/// keyframe ask, not a ready answer, not a word in the room's voice. Chat is theirs.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_viewer_joins_a_full_room_and_nothing_of_theirs_reaches_the_console() {
    let _turn = PARTY_TESTS.lock().await;
    let _live_turn = LIVE_TEST_LOCK.lock().await;
    fresh(1); // room size 2: the host and one guest
    let console = "10.77.0.201";
    crate::join::set_test_auto_users("10.77.0.201", true);
    let f = Arc::new(FakeHelper::default());
    set_helper(console, f.clone());
    let url = serve().await;
    set_live(console, 1);
    let live = test_live::Session::start(console);
    let s = open_room(console).await;
    let key = s["invite"]["key"].as_str().unwrap().to_string();
    assert_eq!((&s["viewers_max"], &s["viewers_in"]), (&2.into(), &0.into()), "{s}");
    assert_eq!(s["room"]["viewers_max"], 2, "{s}");
    assert!(s["room"]["caps"].as_array().unwrap().contains(&"viewers".into()));

    // Sam plays: the room is full.
    let mut sam = guest(&url, hello(&key, "Sam", "devSam-000000001", false)).await;
    assert_eq!(next(&mut sam).await["stage"], "asking");
    allow_next(console, true).await;
    let j = next_with(&mut sam, "stage").await;
    assert_eq!((&j["stage"], &j["player"], &j["role"]), (&"joined".into(), &2.into(), &"player".into()), "{j}");
    let mut kim = guest(&url, hello(&key, "Kim", "devKim-000000001", false)).await;
    let r = next(&mut kim).await;
    assert_eq!((&r["why"], &r["allowed"], &r["in"]), (&"full".into(), &1.into(), &1.into()), "{r}");
    assert!(r.get("role").is_none(), "a player's refusal is as it was: {r}");

    // Vic asks to watch: the same door (the host answers), shown as wanting to watch.
    let mut vic = guest(&url, hello(&key, "Vic", "devVic-000000001", true)).await;
    assert_eq!(next(&mut vic).await["stage"], "asking");
    // (The TV's notice says "wants to watch": `the_tv_notice_names_the_guest_and_where_to_answer`.
    // Here a second notice from this same address so soon is held back, as for any ask.)
    let s = host_state(console).await;
    assert_eq!(s["pending"][0]["role"], "viewer", "{s}");
    // Sam's keyframe ask from joining is done with: from here on, any ask is someone's.
    live.picture(b"key", true);
    let _ = live.took_key_ask();
    allow_next(console, true).await;
    let j = next_with(&mut vic, "stage").await;
    assert_eq!(j["stage"], "joined", "{j}");
    assert_eq!((&j["role"], &j["player"]), (&"viewer".into(), &0.into()), "{j}");
    assert_eq!(j["viewer"], serde_json::json!({"paused": false, "why": null, "talk": false}));
    assert!(j["token"].as_str().is_some_and(|t| !t.is_empty()));
    assert!(j["caps"].as_array().unwrap().contains(&"viewers".into()), "{j}");
    assert!(j.get("friend").is_none(), "nobody who only watches gets a friend pass");

    // The host sees one player and one viewer; the viewer took no seat and no controller.
    let s = host_state(console).await;
    assert_eq!((&s["players_in"], &s["viewers_in"]), (&1.into(), &1.into()), "{s}");
    assert_eq!(s["guests"].as_array().unwrap().len(), 1, "viewers are never in `guests`: {s}");
    let v = &s["viewers"][0];
    assert_eq!((&v["name"], &v["role"], &v["state"], &v["player"]), (&"Vic".into(), &"viewer".into(), &"watching".into(), &0.into()), "{s}");
    assert_eq!((&v["paused"], &v["talk"], &v["can_play"]), (&false.into(), &false.into(), &true.into()), "{s}");
    let vic_id = v["id"].as_u64().unwrap();
    assert_eq!(f.log().iter().filter(|l| l.starts_with("open")).count(), 1, "{:?}", f.log());
    assert!(!live.took_key_ask(), "a viewer joining asks the console for no keyframe");

    // Everything a controller would send, from the viewer's socket: dropped in the engine.
    use vpad::app_button as app;
    let before = f.states().len();
    for i in 0..40u32 {
        vic.send(TMsg::Binary(frame(i, app::CROSS | app::PS | app::RIGHT, &[], None).into()))
            .await
            .unwrap();
    }
    say(&mut vic, serde_json::json!({"keyframe": true})).await;
    say(&mut vic, serde_json::json!({"ready": true})).await;
    say(&mut vic, serde_json::json!({"release": 1})).await;
    // Claiming a role changes nothing: only the host's side sets one.
    say(&mut vic, serde_json::json!({"role": "player"})).await;
    say(&mut vic, serde_json::json!({"hello": {"role": "player", "invite": key}})).await;
    // Sam's input still goes through meanwhile (the path is alive, so "nothing arrived" means
    // dropped, not late).
    sam.send(TMsg::Binary(frame(1, app::RIGHT, &[], None).into()))
        .await
        .unwrap();
    until("Sam's input", || f.states().iter().any(|s| s.slot == 2)).await;
    until("the viewer's messages were read and dropped", || {
        with_party(&host_key(console), |p| {
            p.guests
                .iter()
                .find(|g| g.id == vic_id)
                .map(|g| g.stats.viewer_dropped.load(Ordering::Relaxed))
        })
        .flatten()
            == Some(41)
    })
    .await;
    assert!(f.states().iter().all(|s| s.slot == 2), "only Sam's pad ever got a state");
    assert!(f.states().len() > before);
    assert!(!live.took_key_ask(), "a viewer's keyframe ask never reaches the console");
    assert!(live.merged() == ControllerState::default(), "nothing on the stream's controller");
    let s = host_state(console).await;
    assert_eq!(s["viewers"][0]["state"], "watching", "still a viewer: {s}");
    assert_eq!(s["viewers"][0]["dropped"], 41, "{s}");
    assert_eq!(s["players_in"], 1);
    // (The same ask from the player does reach it: the probe works.)
    say(&mut sam, serde_json::json!({"keyframe": true})).await;
    until("Sam's keyframe ask", || live.took_key_ask()).await;

    // Voice: a viewer only listens. Chat is theirs.
    say(&mut vic, serde_json::json!({"notice": 1})).await;
    say(&mut vic, serde_json::json!({"mic": "on"})).await;
    let r = next_with(&mut vic, "comms_refused").await;
    assert_eq!(r["comms_refused"]["why"], "viewer", "{r}");
    say(&mut vic, serde_json::json!({"chat": {"text": "nice shot"}})).await;
    let line = loop {
        let v = next_with(&mut vic, "chat").await;
        if v["chat"]["text"] == "nice shot" {
            break v;
        }
    };
    assert!(line["chat"]["player"].is_null(), "{line}");
    // The host lets them talk: now the mic goes on. Taken back: off again, and refused.
    let (code, v) = viewer_route(console, serde_json::json!({"id": vic_id, "talk": true})).await;
    assert_eq!((code, &v["changed"]), (StatusCode::OK, &1.into()), "{v}");
    let t = next_with(&mut vic, "viewer").await;
    assert_eq!(t["viewer"]["talk"], true, "{t}");
    say(&mut vic, serde_json::json!({"mic": "on"})).await;
    until("the viewer's mic is on", || {
        let mut v = serde_json::json!({"viewers": [{"id": vic_id}]});
        crate::join_comms::extend_state(console, &mut v);
        v["viewers"][0]["voice"]["mic"] == true
    })
    .await;
    let (_, v) = viewer_route(console, serde_json::json!({"id": vic_id, "talk": false})).await;
    assert_eq!(v["changed"], 1, "{v}");
    until("the viewer's mic is off again", || {
        let mut v = serde_json::json!({"viewers": [{"id": vic_id}]});
        crate::join_comms::extend_state(console, &mut v);
        v["viewers"][0]["voice"]["mic"] == false
    })
    .await;

    // A guest's status says who watches, apart from the players.
    let st = loop {
        match tokio::time::timeout(Duration::from_secs(5), vic.next()).await {
            Ok(Some(Ok(TMsg::Text(t)))) => {
                let v: serde_json::Value = serde_json::from_str(t.as_str()).unwrap();
                if v.get("status").is_some() {
                    break v;
                }
            }
            Ok(Some(Ok(_))) => {}
            other => panic!("no status: {other:?}"),
        }
    };
    assert_eq!((&st["status"]["role"], &st["status"]["player"]), (&"viewer".into(), &0.into()), "{st}");
    assert_eq!(st["room"]["players"].as_array().unwrap().len(), 2, "the host and Sam: {st}");
    assert_eq!(st["room"]["viewers"][0]["name"], "Vic", "{st}");
    assert_eq!(st["room"]["viewers"][0]["you"], true, "{st}");

    // A viewer's token is not "another controller of a PS5 already in": no way to a seat.
    let token = j["token"].as_str().unwrap().to_string();
    let mut second = guest(
        &url,
        serde_json::json!({"hello": {"group": token, "name": "Vic 2", "media": false}}),
    )
    .await;
    let r = next(&mut second).await;
    assert_eq!((&r["stage"], &r["why"]), (&"refused".into(), &"expired".into()), "{r}");
    assert!(host_state(console).await["pending"].as_array().unwrap().is_empty());
    // A resume keeps the room's role whatever the hello says.
    drop(vic);
    let mut vic = guest(
        &url,
        serde_json::json!({"hello": {"resume": token, "role": "player", "caps": ["viewers"]}}),
    )
    .await;
    let j = next_with(&mut vic, "stage").await;
    assert_eq!((&j["stage"], &j["role"], &j["player"]), (&"joined".into(), &"viewer".into(), &0.into()), "{j}");

    // "Player 0" names nobody: a remove by number never hits a viewer; by id it does.
    assert!(!room_api::kick_sel(console, room_api::Sel::Player(0), None));
    assert_eq!(viewer_ids(&host_state(console).await), vec![vic_id]);
    assert!(room_api::kick_sel(console, room_api::Sel::Id(vic_id), Some(false)));
    assert_eq!(next_with(&mut vic, "bye").await["bye"], "removed");
    // Blocked for the room: watching is no way back in either.
    let mut vic = guest(&url, hello(&key, "Vic", "devVic-000000001", true)).await;
    let r = next(&mut vic).await;
    assert_eq!((&r["why"], &r["role"]), (&"denied".into(), &"viewer".into()), "{r}");
    assert_eq!(f.log().iter().filter(|l| l.starts_with("open")).count(), 1, "{:?}", f.log());
    close_party(console);
    set_live(console, 0);
}

/// The viewers' own limit (0 = nobody, at most 4), apart from the players', and every door a
/// player passes: visibility, the password, the friends rule, the host's answer, the lock.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn viewers_have_their_own_limit_and_pass_the_same_door() {
    let _turn = PARTY_TESTS.lock().await;
    fresh(3);
    let console = "10.77.0.202";
    let f = Arc::new(FakeHelper::default());
    set_helper(console, f.clone());
    let url = serve().await;
    set_live(console, 1);
    let s = open_room(console).await;
    let key = s["invite"]["key"].as_str().unwrap().to_string();

    // The setting: 0-16, anything else refused; the 13.0 name is held to the most allowed.
    let (code, _) = set_room(console, serde_json::json!({"viewers": 17})).await;
    assert_eq!(code, StatusCode::BAD_REQUEST);
    let (code, v) = set_room(console, serde_json::json!({"watchers": 99})).await;
    assert_eq!((code, &v["room"]["viewers_max"]), (StatusCode::OK, &16.into()), "{v}");
    let (code, v) = set_room(console, serde_json::json!({"viewers": 0})).await;
    assert_eq!((code, &v["room"]["viewers_max"]), (StatusCode::OK, &0.into()), "{v}");
    assert_eq!(host_state(console).await["viewers_max"], 0);

    // 0: nobody may watch, and the host is not even asked. A player still gets in.
    let mut v1 = guest(&url, hello(&key, "Vic", "devVic-000000002", true)).await;
    let r = next(&mut v1).await;
    assert_eq!((&r["why"], &r["role"]), (&"no_viewers".into(), &"viewer".into()), "{r}");
    assert!(host_state(console).await["pending"].as_array().unwrap().is_empty());

    // One place: the first viewer in, the second told it is full (of viewers).
    let (_, v) = set_room(console, serde_json::json!({"viewers": 1})).await;
    assert_eq!(v["room"]["viewers_max"], 1, "{v}");
    let mut v1 = guest(&url, hello(&key, "Vic", "devVic-000000002", true)).await;
    assert_eq!(next(&mut v1).await["stage"], "asking");
    allow_next(console, true).await;
    assert_eq!(next_with(&mut v1, "stage").await["role"], "viewer");
    let mut v2 = guest(&url, hello(&key, "Val", "devVal-000000002", true)).await;
    let r = next(&mut v2).await;
    assert_eq!(
        (&r["why"], &r["role"], &r["allowed"], &r["in"]),
        (&"full".into(), &"viewer".into(), &1.into(), &1.into()),
        "{r}"
    );
    // …while the players' seats are all still free: the two never count against each other.
    let mut sam = guest(&url, hello(&key, "Sam", "devSam-000000002", false)).await;
    assert_eq!(next(&mut sam).await["stage"], "asking");
    allow_next(console, true).await;
    assert_eq!(next_with(&mut sam, "stage").await["player"], 2);
    // Lowering the limit removes nobody; raising it lets the next one ask. The host says no.
    let (_, v) = set_room(console, serde_json::json!({"viewers": 4})).await;
    assert_eq!((&v["room"]["viewers_max"], &v["room"]["viewers_in"]), (&4.into(), &1.into()), "{v}");
    let mut v2 = guest(&url, hello(&key, "Val", "devVal-000000002", true)).await;
    assert_eq!(next(&mut v2).await["stage"], "asking");
    allow_next(console, false).await;
    let r = next(&mut v2).await;
    assert_eq!((&r["why"], &r["role"]), (&"denied".into(), &"viewer".into()), "{r}");

    // A knock from the Rooms list: a Private room is not there for a viewer either.
    let knock = |pw: Option<&str>, name: &str, device: &str| {
        let mut k = serde_json::json!({"via": "rooms"});
        if let Some(p) = pw {
            k["password"] = p.into();
        }
        serde_json::json!({"hello": {"name": name, "proto": 2, "device": device,
            "caps": ["viewers"], "role": "viewer", "knock": k}})
    };
    let mut g = guest(&url, knock(None, "Ned", "devNed-000000002")).await;
    let r = next(&mut g).await;
    assert_eq!((&r["why"], &r["role"]), (&"not_listed".into(), &"viewer".into()), "{r}");
    // Public with a password: wrong is wrong (and counted), right asks the host.
    let (code, v) = set_room(
        console,
        serde_json::json!({"visibility": "public", "password": "couch42"}),
    )
    .await;
    assert_eq!(code, StatusCode::OK, "{v}");
    let mut g = guest(&url, knock(Some("nope"), "Ned", "devNed-000000002")).await;
    let r = next(&mut g).await;
    assert_eq!(
        (&r["why"], &r["tries_left"], &r["role"]),
        (&"password".into(), &4.into(), &"viewer".into()),
        "{r}"
    );
    let mut g = guest(&url, knock(Some("couch42"), "Ned", "devNed-000000002")).await;
    assert_eq!(next(&mut g).await["stage"], "asking");
    let s = host_state(console).await;
    assert_eq!(
        (&s["pending"][0]["role"], &s["pending"][0]["password_ok"], &s["pending"][0]["came"]),
        (&"viewer".into(), &true.into(), &"rooms".into()),
        "{s}"
    );
    allow_next(console, true).await;
    let j = next_with(&mut g, "stage").await;
    assert_eq!((&j["stage"], &j["role"]), (&"joined".into(), &"viewer".into()), "{j}");
    // "The password lets people in": then it lets a viewer in too, without the host.
    let (_, v) = set_room(console, serde_json::json!({"approval": {"password": true}})).await;
    assert_eq!(v["room"]["approval"]["password"], true, "{v}");
    let mut g2 = guest(&url, knock(Some("couch42"), "Ola", "devOla-000000002")).await;
    let j = next_with(&mut g2, "stage").await;
    assert_eq!((&j["stage"], &j["role"]), (&"joined".into(), &"viewer".into()), "{j}");
    let mut g3 = guest(&url, knock(None, "Pip", "devPip-000000002")).await;
    let c = next(&mut g3).await;
    assert_eq!(c["knock"], "challenge", "no password said: asked for it, sealed: {c}");
    assert_eq!(host_state(console).await["viewers_in"], 3);
    // Locked: nobody new, viewer or not.
    let (_, v) = set_room(console, serde_json::json!({"lock": true})).await;
    assert_eq!(v["room"]["lock"], true, "{v}");
    let mut g4 = guest(&url, hello(&key, "Quin", "devQui-000000002", true)).await;
    let r = next(&mut g4).await;
    assert_eq!((&r["why"], &r["role"]), (&"locked".into(), &"viewer".into()), "{r}");
    close_party(console);
    set_live(console, 0);
}

async fn decide_route(id: u64, allow: serde_json::Value) -> (StatusCode, serde_json::Value) {
    let (ci, h) = local();
    let b = serde_json::json!({"id": id, "allow": allow});
    let r = decide(ci, h, Json(serde_json::from_value(b).unwrap())).await;
    let code = r.status();
    (code, body(r).await)
}

async fn first_ask(console: &str) -> serde_json::Value {
    for _ in 0..200 {
        let s = host_state(console).await;
        if let Some(a) = s["pending"].as_array().and_then(|a| a.first()) {
            return a.clone();
        }
        tokio::time::sleep(Duration::from_millis(25)).await;
    }
    panic!("nobody asks");
}

/// "Let them watch": the host answers someone who asked to play with a viewer's place. They are
/// told they watch ("joined" with `role: "viewer"`), take no seat and no controller. A page from
/// before viewers is never put there (it would show a controller that does nothing), nor is
/// anyone when the room takes no viewers or has no place: the ask then stays for a yes or no.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn the_host_lets_someone_who_asked_to_play_watch_instead() {
    let _turn = PARTY_TESTS.lock().await;
    fresh(1);
    let console = "10.77.0.209";
    let f = Arc::new(FakeHelper::default());
    set_helper(console, f.clone());
    let url = serve().await;
    set_live(console, 1);
    let s = open_room(console).await;
    let key = s["invite"]["key"].as_str().unwrap().to_string();
    assert_eq!(decision_from(&"watch".into()), Some(Decision::Watch));

    // An older page (no "viewers" in its caps): refused to the host, the ask still waits.
    let old = serde_json::json!({"hello": {"invite": key, "name": "Old", "proto": 2,
        "device": "devOld-000000009", "caps": ["ready"]}});
    let mut o = guest(&url, old).await;
    assert_eq!(next(&mut o).await["stage"], "asking");
    let a = first_ask(console).await;
    assert_eq!((&a["role"], &a["can_watch"]), (&"player".into(), &false.into()), "{a}");
    let (code, v) = decide_route(a["id"].as_u64().unwrap(), "watch".into()).await;
    assert_eq!((code, &v["error"]), (StatusCode::CONFLICT, &"old_client".into()), "{v}");
    assert_eq!(host_state(console).await["pending"].as_array().unwrap().len(), 1);
    allow_next(console, false).await;
    assert_eq!(next(&mut o).await["why"], "denied");

    // The room takes no viewers: not this way either.
    let (_, v) = set_room(console, serde_json::json!({"viewers": 0})).await;
    assert_eq!(v["room"]["viewers_max"], 0, "{v}");
    let mut sam = guest(&url, hello(&key, "Sam", "devSam-000000009", false)).await;
    assert_eq!(next(&mut sam).await["stage"], "asking");
    let a = first_ask(console).await;
    assert_eq!((&a["role"], &a["can_watch"]), (&"player".into(), &true.into()), "{a}");
    let id = a["id"].as_u64().unwrap();
    let (code, v) = decide_route(id, "watch".into()).await;
    assert_eq!((code, &v["error"]), (StatusCode::CONFLICT, &"no_viewers".into()), "{v}");

    // One place: Sam is let in to watch, and told so. No seat, no pad on the console.
    set_room(console, serde_json::json!({"viewers": 1})).await;
    let (code, v) = decide_route(id, "watch".into()).await;
    assert_eq!((code, &v["ok"]), (StatusCode::OK, &true.into()), "{v}");
    let j = next_with(&mut sam, "stage").await;
    assert_eq!(
        (&j["stage"], &j["role"], &j["player"]),
        (&"joined".into(), &"viewer".into(), &0.into()),
        "{j}"
    );
    assert_eq!(j["viewer"]["paused"], false, "{j}");
    assert!(j.get("friend").is_none_or(|f| f.is_null()), "no pass for watching: {j}");
    let s = host_state(console).await;
    assert_eq!((&s["players_in"], &s["viewers_in"]), (&0.into(), &1.into()), "{s}");
    assert_eq!(s["viewers"][0]["name"], "Sam", "{s}");
    assert!(!f.log().iter().any(|l| l.starts_with("open")), "no pad was made: {:?}", f.log());

    // The viewers' places are full now: the next one who asks to play cannot be put there.
    let mut kim = guest(&url, hello(&key, "Kim", "devKim-000000009", false)).await;
    assert_eq!(next(&mut kim).await["stage"], "asking");
    let id = first_ask(console).await["id"].as_u64().unwrap();
    let (code, v) = decide_route(id, "watch".into()).await;
    assert_eq!((code, &v["error"]), (StatusCode::CONFLICT, &"viewers_full".into()), "{v}");
    // ...and a plain yes still seats them as a player.
    allow_next(console, true).await;
    let j = next_with(&mut kim, "stage").await;
    assert_eq!((&j["role"], &j["player"]), (&"player".into(), &2.into()), "{j}");

    // Someone who asked to watch: "watch" is a plain yes.
    set_room(console, serde_json::json!({"viewers": 2})).await;
    let mut vic = guest(&url, hello(&key, "Vic", "devVic-000000009", true)).await;
    assert_eq!(next(&mut vic).await["stage"], "asking");
    let a = first_ask(console).await;
    assert_eq!((&a["role"], &a["can_watch"]), (&"viewer".into(), &false.into()), "{a}");
    let (code, _) = decide_route(a["id"].as_u64().unwrap(), "watch".into()).await;
    assert_eq!(code, StatusCode::OK);
    assert_eq!(next_with(&mut vic, "stage").await["role"], "viewer");
    close_party(console);
    set_live(console, 0);
}

/// The friends rule: someone the host played with before (a friend pass) may come to watch
/// without the host answering, as they may come to play. Watching never earns a pass.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_friend_gets_in_to_watch_without_asking_and_watching_earns_no_pass() {
    let _turn = PARTY_TESTS.lock().await;
    fresh(3);
    let console = "10.77.0.203";
    crate::join::set_test_auto_users("10.77.0.203", true);
    let f = Arc::new(FakeHelper::default());
    set_helper(console, f.clone());
    let url = serve().await;
    set_live(console, 1);
    let s = open_room(console).await;
    let key = s["invite"]["key"].as_str().unwrap().to_string();

    // Sam plays once and asks for a pass.
    let mut h = hello(&key, "Sam", "devSam-000000003", false);
    h["hello"]["remember"] = true.into();
    let mut sam = guest(&url, h).await;
    assert_eq!(next(&mut sam).await["stage"], "asking");
    allow_next(console, true).await;
    let j = next_with(&mut sam, "stage").await;
    let pass = j["friend"].as_str().expect("a pass").to_string();
    say(&mut sam, serde_json::json!({"leave": 1})).await;
    until("Sam left", || {
        with_party(&host_key(console), |p| p.guests_in() == 0).unwrap_or(false)
    })
    .await;
    // Back to watch with the pass: in at once ("People you've played with get in without asking").
    let mut sam = guest(
        &url,
        serde_json::json!({"hello": {"again": pass, "name": "Sam", "proto": 2, "role": "viewer",
            "device": "devSam-000000003", "caps": ["viewers"]}}),
    )
    .await;
    let j = next_with(&mut sam, "stage").await;
    assert_eq!((&j["stage"], &j["role"], &j["player"]), (&"joined".into(), &"viewer".into(), &0.into()), "{j}");
    let s = host_state(console).await;
    assert_eq!(s["viewers"][0]["came"], "again", "{s}");
    assert!(s["viewers"][0]["friend"].is_object(), "proven by the pass: {s}");
    // Vic watches (the host says yes) and asks for a pass: none is given for watching.
    let mut h = hello(&key, "Vic", "devVic-000000003", true);
    h["hello"]["remember"] = true.into();
    let mut vic = guest(&url, h).await;
    assert_eq!(next(&mut vic).await["stage"], "asking");
    allow_next(console, true).await;
    let j = next_with(&mut vic, "stage").await;
    assert_eq!(j["role"], "viewer", "{j}");
    assert!(j.get("friend").is_none(), "{j}");
    // Watching is not playing: Recent players has only who played.
    say(&mut vic, serde_json::json!({"leave": 1})).await;
    until("Vic left", || {
        with_party(&host_key(console), |p| p.viewers_in() == 1).unwrap_or(false)
    })
    .await;
    assert_eq!(f.log().iter().filter(|l| l.starts_with("open")).count(), 1, "{:?}", f.log());
    close_party(console);
    set_live(console, 0);
}

/// The host moves a player to watching and a viewer to a seat, with no reconnect: the socket
/// stays, the role and the controller change, and the guest is told.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn the_host_moves_people_between_a_seat_and_watching() {
    let _turn = PARTY_TESTS.lock().await;
    fresh(1); // one guest seat
    let console = "10.77.0.204";
    crate::join::set_test_auto_users("10.77.0.204", true);
    let f = Arc::new(FakeHelper::default());
    set_helper(console, f.clone());
    let url = serve().await;
    set_live(console, 1);
    let s = open_room(console).await;
    let key = s["invite"]["key"].as_str().unwrap().to_string();
    let (_, v) = set_room(console, serde_json::json!({"viewers": 1})).await;
    assert_eq!(v["room"]["viewers_max"], 1, "{v}");
    use vpad::{app_button as app, button as pad};

    let mut sam = guest(&url, hello(&key, "Sam", "devSam-000000004", false)).await;
    assert_eq!(next(&mut sam).await["stage"], "asking");
    allow_next(console, true).await;
    assert_eq!(next_with(&mut sam, "stage").await["player"], 2);
    let s = host_state(console).await;
    let sam_id = s["guests"][0]["id"].as_u64().unwrap();
    // Their page knows viewers: the host's views offer "Make a viewer" (`can_watch`).
    assert_eq!(s["guests"][0]["can_watch"], true, "{s}");
    let a = crate::join::app_view(console, false);
    assert_eq!(a["guests"][0]["can_watch"], true, "{a}");
    sam.send(TMsg::Binary(frame(1, app::RIGHT, &[], None).into()))
        .await
        .unwrap();
    until("Sam plays", || f.states().iter().any(|s| s.state.buttons & pad::RIGHT != 0)).await;

    // To watching: the controller comes off the console, the seat is free, Sam is told.
    let (code, v) = seat_route(console, serde_json::json!({"player": 2, "to": "watch"})).await;
    assert_eq!((code, &v["player"]), (StatusCode::OK, &0.into()), "{v}");
    let r = next_with(&mut sam, "role").await;
    assert_eq!(r["role"], serde_json::json!({"role": "viewer", "player": 0, "was": 2}), "{r}");
    assert_eq!(r["viewer"]["paused"], false, "{r}");
    until("the pad is closed", || f.log().contains(&"close2".to_string())).await;
    let s = host_state(console).await;
    assert_eq!((&s["players_in"], &s["viewers_in"]), (&0.into(), &1.into()), "{s}");
    assert_eq!(viewer_ids(&s), vec![sam_id]);
    assert!(s["guests"].as_array().unwrap().iter().all(|g| g["id"] != sam_id), "{s}");
    // Nothing of theirs reaches the console now, on the very same socket.
    let n = f.states().len();
    for i in 2..12u32 {
        sam.send(TMsg::Binary(frame(i, app::LEFT, &[], None).into()))
            .await
            .unwrap();
    }
    until("dropped", || {
        with_party(&host_key(console), |p| {
            p.guests
                .iter()
                .any(|g| g.id == sam_id && g.stats.viewer_dropped.load(Ordering::Relaxed) == 10)
        })
        .unwrap_or(false)
    })
    .await;
    assert!(f.states()[n..].iter().all(|s| s.state.buttons & pad::LEFT == 0));
    // Already watching; and the viewers' places are full for the next one.
    let (code, v) = seat_route(console, serde_json::json!({"id": sam_id, "to": "watch"})).await;
    assert_eq!((code, &v["error"]), (StatusCode::CONFLICT, &"viewer".into()), "{v}");
    let mut kim = guest(&url, hello(&key, "Kim", "devKim-000000004", false)).await;
    assert_eq!(next(&mut kim).await["stage"], "asking");
    allow_next(console, true).await;
    assert_eq!(next_with(&mut kim, "stage").await["player"], 2, "Sam's seat was free");
    let (code, v) = seat_route(console, serde_json::json!({"player": 2, "to": "watch"})).await;
    assert_eq!((code, &v["error"]), (StatusCode::CONFLICT, &"viewers_full".into()), "{v}");
    // A seat for the viewer: none free while Kim has the only one.
    let (code, v) = seat_route(console, serde_json::json!({"id": sam_id, "to": "seat"})).await;
    assert_eq!((code, &v["error"]), (StatusCode::CONFLICT, &"full".into()), "{v}");
    assert_eq!(viewer_ids(&host_state(console).await), vec![sam_id], "still watching");
    // A viewer cannot be moved by a player's number, and "seat" is not a player's move.
    let (code, v) = seat_route(console, serde_json::json!({"player": 0, "to": "seat"})).await;
    assert_eq!((code, &v["error"]), (StatusCode::CONFLICT, &"no_guest".into()), "{v}");
    let (code, v) = seat_route(console, serde_json::json!({"player": 2, "to": "seat"})).await;
    assert_eq!((code, &v["error"]), (StatusCode::CONFLICT, &"not_viewer".into()), "{v}");
    // Kim leaves; now the host gives Sam the seat back.
    say(&mut kim, serde_json::json!({"leave": 1})).await;
    until("Kim left", || {
        with_party(&host_key(console), |p| p.guests_in() == 0).unwrap_or(false)
    })
    .await;
    let opens = f.log().iter().filter(|l| *l == "open2").count();
    let (code, v) = seat_route(console, serde_json::json!({"id": sam_id, "to": "seat"})).await;
    assert_eq!((code, &v["player"]), (StatusCode::OK, &2.into()), "{v}");
    let r = next_with(&mut sam, "role").await;
    assert_eq!(r["role"], serde_json::json!({"role": "player", "player": 2, "was": 0}), "{r}");
    // Their user went as they moved to watching: a pad with nobody on it, they pick on the TV in turn.
    assert_eq!(f.log().iter().filter(|l| *l == "open2").count(), opens + 1);
    *f.signed_in.lock().unwrap() = vec![0x1000, 0x102];
    *f.foreground.lock().unwrap() = 0x1000;
    assert_eq!(
        room_api::assign_sel(console, room_api::Sel::Id(sam_id), 0x102).await.map(|v| v.0),
        Ok(2)
    );
    assert_eq!(f.log().iter().filter(|l| *l == "open2").count(), opens + 2, "the pad made again in the user given");
    let s = host_state(console).await;
    assert_eq!((&s["players_in"], &s["viewers_in"]), (&1.into(), &0.into()), "{s}");
    assert_eq!(s["guests"][0]["player"], 2, "{s}");
    // …and their controller works again (a move first: the TV may ask who they are).
    let n = f.states().len();
    sam.send(TMsg::Binary(frame(20, app::UP, &[], None).into()))
        .await
        .unwrap();
    until("Sam plays again", || {
        f.states()[n..]
            .iter()
            .any(|s| s.slot == 2 && s.state.buttons & pad::UP != 0)
    })
    .await;

    // A page from before viewers would keep showing a controller: it is not moved.
    say(&mut sam, serde_json::json!({"leave": 1})).await;
    until("Sam left", || {
        with_party(&host_key(console), |p| p.guests_in() == 0).unwrap_or(false)
    })
    .await;
    let mut old = guest(&url, serde_json::json!({"hello": {"invite": key, "name": "Old"}})).await;
    assert_eq!(next(&mut old).await["stage"], "asking");
    allow_next(console, true).await;
    let j = next_with(&mut old, "stage").await;
    assert_eq!((&j["stage"], &j["player"]), (&"joined".into(), &2.into()), "{j}");
    // Both host views say so before the host tries (the PS5 app offered it to everyone).
    let s = host_state(console).await;
    assert_eq!(s["guests"][0]["can_watch"], false, "{s}");
    let a = crate::join::app_view(console, false);
    assert_eq!(a["guests"][0]["can_watch"], false, "{a}");
    let (code, v) = seat_route(console, serde_json::json!({"player": 2, "to": "watch"})).await;
    assert_eq!((code, &v["error"]), (StatusCode::CONFLICT, &"old_client".into()), "{v}");
    // A room that takes no viewers has nowhere to move anyone to.
    let (_, _) = set_room(console, serde_json::json!({"viewers": 0})).await;
    let (code, v) = seat_route(console, serde_json::json!({"player": 2, "to": "watch"})).await;
    assert_eq!(code, StatusCode::CONFLICT, "{v}");
    close_party(console);
    set_live(console, 0);
}

/// Rule 1 over real sockets, measured with the fake stream: a viewer whose socket stalls (it
/// never reads) does not delay a player's pictures. Each picture is handed to the stream and
/// timed until the player's socket has it; with the viewer's connection jammed solid the player
/// still gets every one, in order, none skipped.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_stalled_viewer_socket_does_not_delay_a_players_pictures() {
    let _turn = PARTY_TESTS.lock().await;
    let _live_turn = LIVE_TEST_LOCK.lock().await;
    fresh(3);
    let console = "10.77.0.205";
    crate::join::set_test_auto_users("10.77.0.205", true);
    let f = Arc::new(FakeHelper::default());
    set_helper(console, f.clone());
    let url = serve().await;
    set_live(console, 1);
    let live = test_live::Session::start(console);
    let s = open_room(console).await;
    let key = s["invite"]["key"].as_str().unwrap().to_string();
    let mut sam = guest(&url, hello(&key, "Sam", "devSam-000000005", false)).await;
    assert_eq!(next(&mut sam).await["stage"], "asking");
    allow_next(console, true).await;
    assert_eq!(next_with(&mut sam, "stage").await["player"], 2);
    let mut vic = guest(&url, hello(&key, "Vic", "devVic-000000005", true)).await;
    assert_eq!(next(&mut vic).await["stage"], "asking");
    allow_next(console, true).await;
    assert_eq!(next_with(&mut vic, "stage").await["role"], "viewer");
    let vic_id = viewer_ids(&host_state(console).await)[0];
    // Both have the picture: the first keyframe reaches each.
    live.picture(&[0u8; 64], true);
    assert!(next_picture(&mut sam, Duration::from_secs(5)).await.is_some());
    assert!(next_picture(&mut vic, Duration::from_secs(5)).await.is_some());

    // From here the viewer's socket is never read again: 32 KiB pictures pile up in its
    // connection until it is jammed, then in its own queue, which the stream skips past.
    const N: u64 = 600;
    let mut waits = Vec::with_capacity(N as usize);
    let mut au = vec![0u8; 32 * 1024];
    for i in 0..N {
        au[..8].copy_from_slice(&i.to_le_bytes());
        let t = Instant::now();
        live.picture(&au, false);
        let got = next_picture(&mut sam, Duration::from_secs(10))
            .await
            .unwrap_or_else(|| panic!("picture {i} never reached the player"));
        waits.push(t.elapsed());
        assert_eq!(got[..8], i.to_le_bytes(), "the player's pictures come in order");
    }
    waits.sort();
    let (median, worst) = (waits[waits.len() / 2], waits[waits.len() - 1]);
    eprintln!(
        "viewers: {N} pictures to the player with a stalled viewer: median {median:?}, worst {worst:?}"
    );
    let (sam_skipped, vic_skipped, vic_queue) = with_party(&host_key(console), |p| {
        let of = |id: Option<u64>| {
            p.guests
                .iter()
                .find(|g| if let Some(id) = id { g.id == id } else { !g.viewer() })
                .map(|g| {
                    (
                        g.stats.skipped.load(Ordering::Relaxed),
                        g.stats.queue.load(Ordering::Relaxed),
                    )
                })
                .unwrap()
        };
        (of(None).0, of(Some(vic_id)).0, of(Some(vic_id)).1)
    })
    .unwrap();
    assert_eq!(sam_skipped, 0, "the player skipped nothing");
    assert!(
        vic_skipped > 0,
        "the stalled viewer was skipped ahead (queue {vic_queue}): its jam stayed its own"
    );
    // A jam that reached the player's path would hold every picture for good (the viewer never
    // reads); far below that, with room for a busy test machine.
    assert!(worst < Duration::from_secs(2), "worst {worst:?}");
    assert!(median < Duration::from_millis(250), "median {median:?}");
    // Sam's input is as quick as ever too.
    sam.send(TMsg::Binary(frame(1, vpad::app_button::RIGHT, &[], None).into()))
        .await
        .unwrap();
    until("Sam's input", || f.states().iter().any(|s| s.slot == 2)).await;
    drop(vic);
    close_party(console);
    set_live(console, 0);
}

/// Rule 3 end to end: the host pauses and resumes a viewer by hand, and a player in trouble
/// pauses one by itself; the viewer is told why, gets no picture while paused, and starts again
/// at a keyframe.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_paused_viewer_is_told_and_gets_no_picture_until_resumed() {
    let _turn = PARTY_TESTS.lock().await;
    let _live_turn = LIVE_TEST_LOCK.lock().await;
    fresh(3);
    let console = "10.77.0.206";
    let f = Arc::new(FakeHelper::default());
    set_helper(console, f.clone());
    let url = serve().await;
    set_live(console, 1);
    let live = test_live::Session::start(console);
    let s = open_room(console).await;
    let key = s["invite"]["key"].as_str().unwrap().to_string();
    let mut sam = guest(&url, hello(&key, "Sam", "devSam-000000006", false)).await;
    assert_eq!(next(&mut sam).await["stage"], "asking");
    allow_next(console, true).await;
    assert_eq!(next_with(&mut sam, "stage").await["player"], 2);
    let mut vic = guest(&url, hello(&key, "Vic", "devVic-000000006", true)).await;
    assert_eq!(next(&mut vic).await["stage"], "asking");
    allow_next(console, true).await;
    assert_eq!(next_with(&mut vic, "stage").await["role"], "viewer");
    let vic_id = viewer_ids(&host_state(console).await)[0];
    live.picture(b"key0", true);
    assert_eq!(next_picture(&mut vic, Duration::from_secs(5)).await.as_deref(), Some(&b"key0"[..]));

    // By hand.
    let (code, v) = viewer_route(console, serde_json::json!({"id": vic_id, "pause": true})).await;
    assert_eq!((code, &v["changed"]), (StatusCode::OK, &1.into()), "{v}");
    let t = next_with(&mut vic, "viewer").await;
    assert_eq!(t["viewer"], serde_json::json!({"paused": true, "why": "host", "talk": false}));
    let s = host_state(console).await;
    assert_eq!((&s["viewers"][0]["state"], &s["viewers"][0]["pause"]), (&"paused".into(), &"host".into()), "{s}");
    live.picture(b"d1", false);
    live.picture(b"key1", true);
    assert_eq!(next_picture(&mut vic, Duration::from_millis(400)).await, None, "paused: nothing");
    // (the player's go on)
    assert!(next_picture(&mut sam, Duration::from_secs(5)).await.is_some());
    // The same again changes nothing; an id that is no viewer's (a player's) is nobody.
    let (_, v) = viewer_route(console, serde_json::json!({"id": vic_id, "pause": true})).await;
    assert_eq!(v["changed"], 0, "{v}");
    let sam_id = host_state(console).await["guests"][0]["id"].as_u64().unwrap();
    let (code, v) = viewer_route(console, serde_json::json!({"id": sam_id, "pause": true})).await;
    assert_eq!((code, &v["error"]), (StatusCode::NOT_FOUND, &"no_viewer".into()), "{v}");
    let (code, _) = viewer_route(console, serde_json::json!({"id": vic_id})).await;
    assert_eq!(code, StatusCode::BAD_REQUEST);
    // Resumed (everyone at once): told, and the picture starts again at the next keyframe.
    let (_, v) = viewer_route(console, serde_json::json!({"all": true, "pause": false})).await;
    assert_eq!(v["changed"], 1, "{v}");
    let t = next_with(&mut vic, "viewer").await;
    assert_eq!(t["viewer"]["paused"], false, "{t}");
    live.picture(b"d2", false);
    live.picture(b"key2", true);
    assert_eq!(next_picture(&mut vic, Duration::from_secs(5)).await.as_deref(), Some(&b"key2"[..]));

    // A player's link shows trouble (pictures of theirs were skipped): after two seconds of it
    // the viewer is paused, to keep the game smooth.
    with_party(&host_key(console), |p| {
        let g = p.guests.iter().find(|g| g.id == sam_id).unwrap();
        g.stats.skipped.fetch_add(3, Ordering::Relaxed);
    });
    let t = next_with(&mut vic, "viewer").await;
    assert_eq!(t["viewer"], serde_json::json!({"paused": true, "why": "players", "talk": false}));
    let s = host_state(console).await;
    assert_eq!(s["viewers"][0]["pause"], "players", "{s}");
    // The host may resume them at once all the same.
    let (_, v) = viewer_route(console, serde_json::json!({"id": vic_id, "pause": false})).await;
    assert_eq!(v["changed"], 1, "{v}");
    assert_eq!(next_with(&mut vic, "viewer").await["viewer"]["paused"], false);
    close_party(console);
    set_live(console, 0);
}

fn connected(p: &mut Party, id: u64) -> mpsc::Receiver<Out> {
    let (tx, rx) = conn();
    let _ = p.attach(id, id, tx);
    rx
}

fn paused(p: &Party) -> Vec<(u64, Option<Pause>)> {
    p.guests
        .iter()
        .filter(|g| g.active() && g.viewer())
        .map(|g| {
            // What the stream reads must always be what the room says.
            assert_eq!(g.stats.watch.is_paused(), g.pause.is_some());
            (g.id, g.pause)
        })
        .collect()
}

/// Rule 3, the rule itself on a clock the test owns: trouble must last before anyone is paused,
/// the newest viewer goes first and then the next, they come back oldest first only after the
/// players have been fine for a while, a resume that did not hold makes the next wait longer,
/// and a viewer the host paused is the host's to resume.
#[test]
fn viewers_pause_newest_first_and_come_back_oldest_first_without_flapping() {
    let t0 = Instant::now();
    let s = |n: u64| t0 + Duration::from_secs(n);
    let mut p = party();
    let sam = admit(&mut p, "Sam", t0);
    let _sam_rx = connected(&mut p, sam);
    let a = p.admit_viewer("Ann", s(1)).unwrap().id;
    let b = p.admit_viewer("Bo", s(2)).unwrap().id;
    let c = p.admit_viewer("Cy", s(3)).unwrap().id;
    let mut a_rx = connected(&mut p, a);
    let _b_rx = connected(&mut p, b);
    let mut c_rx = connected(&mut p, c);
    let trouble = |p: &Party, on: bool| {
        p.guests
            .iter()
            .find(|g| g.id == sam)
            .unwrap()
            .stats
            .behind
            .store(on, Ordering::Relaxed)
    };
    let none = |p: &Party| paused(p).iter().all(|(_, x)| x.is_none());

    // Everyone fine: nothing happens, however long.
    for n in 4..40 {
        assert!(p.tick_viewers(s(n)).is_empty());
    }
    // A blip of trouble shorter than VIEWER_PAUSE_AFTER pauses nobody.
    trouble(&p, true);
    assert!(p.tick_viewers(s(40)).is_empty());
    assert!(p.tick_viewers(s(40) + Duration::from_millis(1900)).is_empty());
    trouble(&p, false);
    assert!(p.tick_viewers(s(42)).is_empty());
    assert!(none(&p));
    // Trouble that lasts: after 2 s the newest viewer (Cy) is paused and told why…
    trouble(&p, true);
    assert!(p.tick_viewers(s(50)).is_empty());
    assert!(p.tick_viewers(s(51)).is_empty());
    let fx = p.tick_viewers(s(52));
    assert_eq!(paused(&p), vec![(a, None), (b, None), (c, Some(Pause::Players))]);
    apply("10.0.0.5", fx);
    match c_rx.try_recv() {
        Ok(Out::Text(v)) => assert_eq!(
            v,
            serde_json::json!({"viewer": {"paused": true, "why": "players", "talk": false}})
        ),
        other => panic!("{other:?}"),
    }
    // …not the next one at once: each further VIEWER_PAUSE_STEP of trouble takes one more.
    assert!(p.tick_viewers(s(53)).is_empty());
    assert!(p.tick_viewers(s(55)).is_empty());
    assert!(!p.tick_viewers(s(56)).is_empty());
    assert_eq!(
        paused(&p),
        vec![(a, None), (b, Some(Pause::Players)), (c, Some(Pause::Players))]
    );
    assert!(!p.tick_viewers(s(60)).is_empty());
    assert!(paused(&p).iter().all(|(_, x)| *x == Some(Pause::Players)));
    // Nobody left to pause: more trouble changes nothing.
    assert!(p.tick_viewers(s(70)).is_empty());

    // The players are fine again: nobody comes back before VIEWER_RESUME_AFTER of it…
    trouble(&p, false);
    assert!(p.tick_viewers(s(71)).is_empty());
    assert!(p.tick_viewers(s(80)).is_empty());
    // …then the oldest (Ann) first, and told; the next only after as long again.
    let fx = p.tick_viewers(s(81));
    assert_eq!(
        paused(&p),
        vec![(a, None), (b, Some(Pause::Players)), (c, Some(Pause::Players))]
    );
    let _ = a_rx.try_recv(); // (paused, from before)
    apply("10.0.0.5", fx);
    match a_rx.try_recv() {
        Ok(Out::Text(v)) => assert_eq!(v["viewer"]["paused"], false),
        other => panic!("{other:?}"),
    }
    assert!(p.tick_viewers(s(85)).is_empty());
    assert!(p.tick_viewers(s(90)).is_empty());
    assert!(!p.tick_viewers(s(91)).is_empty());
    assert_eq!(paused(&p), vec![(a, None), (b, None), (c, Some(Pause::Players))]);
    // Trouble again right after a resume (within VIEWER_PROBATION): the newest still watching
    // (Bo) is paused after the usual 2 s, and the room waits twice as long before trying again.
    trouble(&p, true);
    assert!(p.tick_viewers(s(92)).is_empty());
    assert!(!p.tick_viewers(s(94)).is_empty());
    assert_eq!(
        paused(&p),
        vec![(a, None), (b, Some(Pause::Players)), (c, Some(Pause::Players))]
    );
    assert_eq!(p.viewers.resume_wait, VIEWER_RESUME_AFTER * 2);
    trouble(&p, false);
    assert!(p.tick_viewers(s(95)).is_empty());
    assert!(p.tick_viewers(s(105)).is_empty(), "10 s is not enough any more");
    assert!(p.tick_viewers(s(114)).is_empty());
    assert!(!p.tick_viewers(s(115)).is_empty(), "20 s of fine: Bo is back");
    assert_eq!(paused(&p), vec![(a, None), (b, None), (c, Some(Pause::Players))]);
    // A flicker of trouble in between starts the wait over, and pauses nobody by itself.
    trouble(&p, true);
    assert!(p.tick_viewers(s(134)).is_empty());
    trouble(&p, false);
    assert!(p.tick_viewers(s(135)).is_empty());
    assert!(p.tick_viewers(s(154)).is_empty(), "fine since 135, not since 115");
    assert!(!p.tick_viewers(s(155)).is_empty());
    assert!(none(&p));
    // A long calm with everyone watching: the wait is the short one again.
    assert!(p.tick_viewers(s(156)).is_empty());
    assert!(p.tick_viewers(s(220)).is_empty());
    assert_eq!(p.viewers.resume_wait, VIEWER_RESUME_AFTER);

    // The host pauses Ann: the room never resumes her, and pauses the others as ever.
    assert!(!p.set_pause(a, Some(Pause::Host)).is_empty());
    for n in 221..300 {
        assert!(p.tick_viewers(s(n)).is_empty());
    }
    assert_eq!(paused(&p)[0], (a, Some(Pause::Host)));
    trouble(&p, true);
    assert!(p.tick_viewers(s(300)).is_empty());
    assert!(!p.tick_viewers(s(302)).is_empty());
    assert_eq!(
        paused(&p),
        vec![(a, Some(Pause::Host)), (b, None), (c, Some(Pause::Players))]
    );
    trouble(&p, false);
    assert!(p.tick_viewers(s(303)).is_empty());
    assert!(!p.tick_viewers(s(313)).is_empty());
    assert_eq!(paused(&p), vec![(a, Some(Pause::Host)), (b, None), (c, None)]);
    for n in 314..400 {
        assert!(p.tick_viewers(s(n)).is_empty(), "the host's pause is the host's");
    }
    assert!(!p.set_pause(a, None).is_empty());
    assert!(none(&p));
    // A viewer's own trouble is nobody's reason: only players count.
    p.guests
        .iter()
        .find(|g| g.id == b)
        .unwrap()
        .stats
        .behind
        .store(true, Ordering::Relaxed);
    for n in 400..420 {
        assert!(p.tick_viewers(s(n)).is_empty());
    }
    // A player who is away (no socket) is not "in trouble" either.
    trouble(&p, true);
    let _ = p.detach(sam, sam, s(420));
    for n in 420..430 {
        assert!(p.tick_viewers(s(n)).is_empty());
    }
    assert!(none(&p));
}

/// What "trouble" is for one player, sign by sign.
#[test]
fn a_players_trouble_is_skipped_pictures_a_stuttering_page_or_a_jump_in_round_trip() {
    let now = Instant::now();
    let s = Stats::default();
    assert!(!s.trouble(now));
    s.behind.store(true, Ordering::Relaxed);
    assert!(s.trouble(now));
    s.behind.store(false, Ordering::Relaxed);
    // The page's own word.
    s.page_report(&serde_json::json!({"frames": 10, "stall_ms": 0}), now);
    assert!(!s.trouble(now), "smooth");
    s.page_report(
        &serde_json::json!({"frames": 20, "stall_ms": 400}),
        now + Duration::from_secs(2),
    );
    assert_eq!(s.quality(now + Duration::from_secs(2)), Some("stutters"));
    assert!(s.trouble(now + Duration::from_secs(2)));
    // A report gone stale says nothing.
    assert!(!s.trouble(now + Duration::from_secs(20)));
    // Round trip: a steady far-away link is not trouble; a jump to twice its own average is.
    let far = Stats::default();
    for _ in 0..30 {
        far.rtt(200);
    }
    assert!(!far.trouble(now), "200 ms all along");
    let near = Stats::default();
    for _ in 0..30 {
        near.rtt(30);
    }
    near.rtt(120);
    assert!(!near.trouble(now), "under TROUBLE_RTT_MS");
    near.rtt(400);
    assert!(near.trouble(now));
    near.rtt(35);
    assert!(!near.trouble(now), "back to normal");
    // The very first measurements have nothing to be compared with.
    let new = Stats::default();
    new.rtt(900);
    assert!(!new.trouble(now));
}

/// Passing the controller to a viewer (#1076) hands over the host's own seat: the room's player
/// count stays as it was (a full room stays full, not over), the viewer's place is kept for them,
/// and taking it back puts every count back.
#[test]
fn a_passed_viewer_takes_the_hosts_seat_not_a_players_place() {
    let now = Instant::now();
    let mut p = party();
    p.settings.max_players = 1;
    let sam = admit(&mut p, "Sam", now);
    let vic = p.admit_viewer("Vic", now).unwrap().id;
    p.guest_mut(vic).unwrap().meta.caps = vec!["viewers".into()];
    let (tx, _rx) = conn();
    let _ = p.attach(vic, 7, tx);
    assert_eq!((p.guests_in(), p.viewers_in()), (1, 1));
    assert_eq!(p.next_player(&[], false), None, "full before");

    let mut claimed = None;
    let (_fx, id, was_viewer) = room_api::pass_in(&mut p, room_api::Sel::Id(vic), now, |id| {
        claimed = Some(id);
        true
    })
    .unwrap();
    assert_eq!((id, was_viewer, claimed), (vic, true, Some(vic)));
    let g = p.guests.iter().find(|g| g.id == vic).unwrap();
    assert!(g.on_seat() && !g.viewer());
    assert_eq!(
        (p.guests_in(), p.viewers_in()),
        (1, 1),
        "no player added, their viewer's place kept"
    );
    assert_eq!(p.next_player(&[], false), None, "still full, not over");
    let room = p.snapshot(now, serde_json::Value::Null);
    assert_eq!(room["players_in"], 1);
    // Only one at a time, and nobody from the engine's side twice.
    assert_eq!(
        room_api::pass_in(&mut p, room_api::Sel::Id(sam), now, |_| true).err(),
        Some("not_free")
    );
    // The engine's side said no (someone has it): nothing changes.
    let mut q = party();
    let v2 = q.admit_viewer("Val", now).unwrap().id;
    q.guest_mut(v2).unwrap().meta.caps = vec!["viewers".into()];
    assert_eq!(
        room_api::pass_in(&mut q, room_api::Sel::Id(v2), now, |_| false).err(),
        Some("not_free")
    );
    assert!(q.guests.iter().find(|g| g.id == v2).unwrap().viewer());

    // Taken back: a viewer again, counts as before.
    let fx = p.give_back_seat("the host took it back");
    assert!(!fx.iter().any(|e| matches!(e, Effect::MoveOff(_))));
    assert_eq!((p.guests_in(), p.viewers_in()), (1, 1));
    assert!(p.guests.iter().find(|g| g.id == vic).unwrap().viewer());
}

/// The room's own counts and guards, without sockets: seats and viewers' places apart, a viewer
/// has nowhere for input to go, and leaving frees the place.
#[test]
fn a_viewer_takes_no_seat_and_has_nowhere_for_input_to_go() {
    let now = Instant::now();
    let mut p = party();
    p.settings.max_players = 1;
    let sam = admit(&mut p, "Sam", now);
    let vic = p.admit_viewer("Vic", now).unwrap().id;
    assert_eq!((p.guests_in(), p.viewers_in()), (1, 1));
    assert_eq!(p.next_player(&[], false), None, "the seats are full");
    let (tx, _rx) = conn();
    let _ = p.attach(vic, 7, tx);
    assert!(p.input_to(sam).is_some());
    assert_eq!(p.input_to(vic).map(|x| x.0), None);
    assert_eq!(p.strip_mask(vic), None);
    assert_eq!(p.saw_input(vic, vpad::button::CROSS | vpad::button::PS, now), None);
    let g = p.guests.iter().find(|g| g.id == vic).unwrap();
    assert_eq!((g.state(), g.player, g.slot_open, g.trace.pressed), ("watching", 0, false, 0));
    // Leaving: no pad to close, nothing for Recent players, the place is free.
    let fx = p.leave(vic, "left", now + Duration::from_secs(90));
    assert!(links(&fx).is_empty());
    assert!(!fx.iter().any(|e| matches!(e, Effect::Played { .. })));
    assert_eq!((p.guests_in(), p.viewers_in()), (1, 0));
    // A pause is only a viewer's: a player is never paused, whatever is asked.
    assert!(p.set_pause(sam, Some(Pause::Host)).is_empty());
    assert!(!p.guests.iter().find(|g| g.id == sam).unwrap().stats.watch.is_paused());
}

/// Old and new, both ways: a saved room from 13.0 reads as it is, a page or app from before
/// viewers joins as a player and reads nothing new it needs, the card with viewers is one the
/// hub takes, and one without them (an older engine's) still is.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn older_pages_apps_engines_and_hubs_work_as_before() {
    // A 13.0 file's `watchers` (0-2) is the viewers' limit now; 3 and 4 are new and kept; a
    // value no engine wrote falls back to the default.
    let read = |v: serde_json::Value| jr::RoomCfg::from_stored(Some(&v)).viewers;
    assert_eq!(read(serde_json::json!({})), 2);
    assert_eq!(read(serde_json::json!({"watchers": 0})), 0);
    assert_eq!(read(serde_json::json!({"watchers": 1})), 1);
    assert_eq!(read(serde_json::json!({"watchers": 4})), 4);
    assert_eq!(read(serde_json::json!({"watchers": 99})), 2);
    // …and it is written under that same key (a 13.0 engine reads 0-2 as it always did).
    let cfg = jr::RoomCfg {
        viewers: 1,
        ..jr::RoomCfg::default()
    };
    assert_eq!(cfg.stored(), Some(serde_json::json!({"watchers": 1})));
    assert_eq!(jr::RoomCfg::default().stored(), None);

    // The card: with viewers the hub takes it and keeps both counts; a room that takes none
    // sends none (as an engine before 13.0.8), and that is a card the hub takes too.
    let public = jr::RoomCfg {
        visibility: jr::Visibility::Public,
        viewers: 3,
        ..jr::RoomCfg::default()
    };
    let pk = "A".repeat(87);
    let ad = jr::ad(&public, "Sam", "4F2A", None, 3, 4, false, false, &pk, 2).unwrap();
    assert_eq!(ad["viewers"], serde_json::json!([2, 3]));
    assert!(ad["caps"].as_array().unwrap().contains(&"viewers".into()));
    let card = ps5upload_hub::rooms::parse_card(&ad, &[]).expect("the hub takes the card");
    assert_eq!((card.slots, card.viewers), ((4, 4), (2, 3)));
    let none = jr::RoomCfg {
        viewers: 0,
        ..public.clone()
    };
    let ad = jr::ad(&none, "Sam", "4F2A", None, 0, 4, false, false, &pk, 0).unwrap();
    assert!(ad.get("viewers").is_none());
    assert_eq!(ps5upload_hub::rooms::parse_card(&ad, &[]).unwrap().viewers, (0, 0));
    // What a hub before 13.0.8 reads of the new card is every field it knew, unchanged.
    let mut old_view = jr::ad(&public, "Sam", "4F2A", None, 3, 4, false, false, &pk, 2).unwrap();
    old_view.as_object_mut().unwrap().remove("viewers");
    let k = ps5upload_hub::rooms::parse_card(&old_view, &[]).unwrap();
    assert_eq!((k.slots, k.proto), ((4, 4), jr::PROTO));
    // "watch" stays in the list 13.0 clients read; "viewers" is the new promise.
    assert!(jr::CAPS.contains(&"watch") && jr::CAPS.contains(&"viewers"));
    // The preview: both counts, and the 13.0 key still there.
    let v = jr::preview(&jr::PreviewIn {
        host_name: "Sam".into(),
        host_tag: "4F2A".into(),
        cfg: public.clone(),
        size: 4,
        password: false,
        game: None,
        stream: None,
        codec: None,
        host_link: None,
        players: Vec::new(),
        asking: 0,
        open_for: Duration::from_secs(60),
        viewers: (2, 3),
        locked: false,
    });
    assert_eq!(v["room"]["viewers"], serde_json::json!([2, 3]));
    assert_eq!(v["room"]["watchers"], 2);

    // A page from before viewers (no role, no caps, no proto) over the real socket: a player,
    // exactly as before; and what it reads of "joined" and its status is all still there.
    let _turn = PARTY_TESTS.lock().await;
    fresh(3);
    let console = "10.77.0.207";
    let f = Arc::new(FakeHelper::default());
    set_helper(console, f.clone());
    let url = serve().await;
    set_live(console, 1);
    crate::join::set_test_auto_users(console, true);
    let s = open_room(console).await;
    let key = s["invite"]["key"].as_str().unwrap().to_string();
    // What a host view from before viewers reads is all still there.
    for k in ["pending", "guests", "settings", "playing", "players_in", "room"] {
        assert!(!s[k].is_null(), "{k}: {s}");
    }
    assert_eq!(s["room"]["watchers"], 2, "the 13.0 name of the limit: {s}");
    let mut old = guest(&url, serde_json::json!({"hello": {"invite": key, "name": "Old"}})).await;
    assert_eq!(next(&mut old).await["stage"], "asking");
    let s = host_state(console).await;
    assert_eq!(s["pending"][0]["role"], "player", "{s}");
    allow_next(console, true).await;
    let j = next_with(&mut old, "stage").await;
    for k in ["stage", "player", "token", "hevc", "track", "audio", "proto", "caps"] {
        assert!(!j[k].is_null(), "{k}: {j}");
    }
    assert_eq!((&j["player"], &j["role"]), (&2.into(), &"player".into()), "{j}");
    assert!(j.get("viewer").is_none(), "{j}");
    assert!(f.log().contains(&"open2".to_string()));
    // Words that are not the one word are a player's hello, never an error.
    for (i, role) in ["player", "host", "VIEWER", ""].iter().enumerate() {
        let mut g = guest(
            &url,
            serde_json::json!({"hello": {"invite": key, "name": format!("R{i}"), "role": role,
                "device": format!("devRol-00000000{i}")}}),
        )
        .await;
        assert_eq!(next(&mut g).await["stage"], "asking");
        let s = host_state(console).await;
        assert_eq!(s["pending"][0]["role"], "player", "{role:?}: {s}");
        allow_next(console, false).await;
        let r = next(&mut g).await;
        assert!(r.get("role").is_none(), "{r}");
    }
    close_party(console);
    set_live(console, 0);
}

/// A viewer's knock from the Rooms list over the hub (the lobby): the role rides the knock, the
/// answer says it, and the room's card carries the viewers' count beside the players'.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_viewer_knocks_over_the_hub_and_the_list_has_both_counts() {
    let _turn = PARTY_TESTS.lock().await;
    let mut cfg = ps5upload_hub::Config {
        http_listen: "127.0.0.1:0".parse().unwrap(),
        stun_listen: Vec::new(),
        ..ps5upload_hub::Config::default()
    };
    cfg.rooms.pow_bits = 8;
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
        max_players: 1,
        ..Settings::default()
    });
    let _ = jr::set_password(None);
    jr::test_clear_blocks();
    crate::join_net::lobby::TEST_LOBBY.store(true, Ordering::Relaxed);
    let console = "10.77.0.208";
    let f = Arc::new(FakeHelper::default());
    set_helper(console, f.clone());
    set_live(console, 1);
    open_room(console).await;
    let (code, v) = set_room(
        console,
        serde_json::json!({"visibility": "public", "name": "Couch watchers", "viewers": 3}),
    )
    .await;
    assert_eq!(code, StatusCode::OK, "{v}");
    let lobby = crate::join_net::lobby::lobby_id().expect("the lobby runs");
    let get = |path: String| async move {
        tokio::task::spawn_blocking(move || {
            let cfg = ureq::Agent::config_builder()
                .http_status_as_error(false)
                .proxy(None)
                .build();
            let mut r = ureq::Agent::new_with_config(cfg).get(&path).call().unwrap();
            r.body_mut().read_to_string().unwrap()
        })
        .await
        .unwrap()
    };
    let listed = |want: serde_json::Value| {
        let (hub_http, get) = (hub_http.clone(), get);
        async move {
            for _ in 0..150 {
                let b = get(format!("{hub_http}/rooms")).await;
                let v: serde_json::Value = serde_json::from_str(&b).unwrap_or_default();
                if let Some(r) = v["rooms"]
                    .as_array()
                    .and_then(|a| a.iter().find(|r| r["name"] == "Couch watchers"))
                {
                    if r["viewers"] == want {
                        return r.clone();
                    }
                }
                tokio::time::sleep(Duration::from_millis(100)).await;
            }
            panic!("the list never showed viewers {want}");
        }
    };
    // The card: one of two people in (the host), no viewers of three.
    let r = listed(serde_json::json!([0, 3])).await;
    assert_eq!(r["slots"], serde_json::json!([1, 2]), "{r}");
    assert!(r["caps"].as_array().unwrap().contains(&"viewers".into()), "{r}");

    // A viewer knocks.
    let (mut ws, _) = tokio_tungstenite::connect_async(&hub_ws).await.unwrap();
    let send = |v: serde_json::Value| TMsg::Text(v.to_string().into());
    ws.send(send(serde_json::json!({"v": 1, "t": "join", "room": lobby})))
        .await
        .unwrap();
    let read = async |ws: &mut Guest_| loop {
        let m = tokio::time::timeout(Duration::from_secs(10), ws.next())
            .await
            .expect("the hub answers")
            .unwrap()
            .unwrap();
        if let TMsg::Text(t) = m {
            return serde_json::from_str::<serde_json::Value>(t.as_str()).unwrap();
        }
    };
    assert_eq!(read(&mut ws).await["t"], "joined");
    ws.send(send(serde_json::json!({"v": 1, "t": "signal", "to": "host",
        "data": {"knock": {"via": "rooms", "name": "Vic", "proto": 2, "role": "viewer",
            "caps": ["viewers"], "device": "devVic-000000008"}}})))
        .await
        .unwrap();
    let w = read(&mut ws).await;
    assert_eq!(w["data"]["knock"], "wait", "{w}");
    let s = host_state(console).await;
    assert_eq!(
        (&s["pending"][0]["role"], &s["pending"][0]["came"]),
        (&"viewer".into(), &"rooms".into()),
        "{s}"
    );
    allow_next(console, true).await;
    let ok = read(&mut ws).await;
    assert_eq!((&ok["data"]["knock"], &ok["data"]["role"]), (&"ok".into(), &"viewer".into()), "{ok}");
    assert!(ok["data"]["token"].as_str().is_some_and(|t| !t.is_empty()), "{ok}");
    let s = host_state(console).await;
    assert_eq!((&s["players_in"], &s["viewers_in"]), (&0.into(), &1.into()), "{s}");
    assert!(f.log().iter().all(|l| !l.starts_with("open")), "no controller: {:?}", f.log());
    // The preview the hub relays has both counts too.
    assert_eq!(
        room_api::preview_any().unwrap()["room"]["viewers"],
        serde_json::json!([1, 3])
    );
    // The card follows: still one of two people, now one viewer of three.
    crate::join_net::lobby::changed();
    let r = listed(serde_json::json!([1, 3])).await;
    assert_eq!(r["slots"], serde_json::json!([1, 2]), "{r}");
    // A knock to watch a room that takes no viewers: told so, the host never asked.
    let (_, _) = set_room(console, serde_json::json!({"viewers": 0})).await;
    let (mut ws2, _) = tokio_tungstenite::connect_async(&hub_ws).await.unwrap();
    ws2.send(send(serde_json::json!({"v": 1, "t": "join", "room": lobby})))
        .await
        .unwrap();
    assert_eq!(read(&mut ws2).await["t"], "joined");
    ws2.send(send(serde_json::json!({"v": 1, "t": "signal", "to": "host",
        "data": {"knock": {"via": "rooms", "name": "Val", "proto": 2, "role": "viewer",
            "caps": ["viewers"], "device": "devVal-000000008"}}})))
        .await
        .unwrap();
    let no = read(&mut ws2).await;
    assert_eq!(
        (&no["data"]["knock"], &no["data"]["why"], &no["data"]["role"]),
        (&"no".into(), &"no_viewers".into(), &"viewer".into()),
        "{no}"
    );
    set_room(console, serde_json::json!({"visibility": "private"})).await;
    test_close_party(console);
    crate::join_net::lobby::changed();
    crate::join_net::lobby::TEST_LOBBY.store(false, Ordering::Relaxed);
    set_live(console, 0);
    fresh(3);
}

/// A viewer's ask for a seat, the rule on a clock the test owns: it takes nothing and moves
/// nobody, it is refused while no seat is free, a guest gets one ask per SEAT_ASK_GAP, the host
/// sees it on their row for SEAT_ASK_SHOWN, and a player (or a page that knows no roles) has
/// nothing to ask.
#[test]
fn a_viewer_asks_for_a_seat_at_most_now_and_then_and_only_when_one_is_free() {
    let t0 = Instant::now();
    let mut p = party();
    p.settings.max_players = 1;
    let sam = admit(&mut p, "Sam", t0);
    let vic = p.admit_viewer("Vic", t0).unwrap().id;
    let old = p.admit_viewer("Old", t0).unwrap().id;
    p.guest_mut(vic).unwrap().meta.caps = vec!["viewers".into()];
    let row = |p: &Party, id: u64, now: Instant| {
        let s = p.snapshot(now, serde_json::Value::Null);
        let v = s["viewers"]
            .as_array()
            .unwrap()
            .iter()
            .find(|v| v["id"] == id)
            .unwrap()
            .clone();
        (v["asks_seat"].clone(), v["asks_seat_s"].clone())
    };
    let none = (serde_json::json!(false), serde_json::Value::Null);
    assert_eq!(row(&p, vic, t0), none);
    // A player has a seat; a page from before roles could not be moved to one.
    assert_eq!(p.seat_ask(sam, t0), serde_json::json!({"ok": false, "why": "player"}));
    assert_eq!(p.seat_ask(old, t0), serde_json::json!({"ok": false, "why": "old_client"}));
    assert_eq!(p.seat_ask(999, t0), serde_json::json!({"ok": false, "why": "player"}));
    // Sam has the only seat: refused, and nothing is shown to the host.
    assert_eq!(p.seat_ask(vic, t0), serde_json::json!({"ok": false, "why": "full"}));
    assert_eq!(row(&p, vic, t0), none);
    // A refusal for "full" is not an ask: the next one is not held back by it.
    let _ = p.leave(sam, "left", t0);
    let t1 = t0 + Duration::from_secs(1);
    assert_eq!(p.seat_ask(vic, t1), serde_json::json!({"ok": true, "shown_s": 120}));
    assert_eq!(row(&p, vic, t1 + Duration::from_secs(7)), (true.into(), 7.into()));
    // The ask changed nothing else: still a viewer, no seat taken.
    assert_eq!((p.guests_in(), p.viewers_in()), (0, 2));
    assert!(p.guest_mut(vic).unwrap().viewer());
    assert_eq!(p.guest_status(vic).unwrap()["status"]["viewer"]["asked_seat"], true);
    // Again too soon: told when, and the ask on show is not renewed.
    assert_eq!(
        p.seat_ask(vic, t1 + Duration::from_secs(10)),
        serde_json::json!({"ok": false, "why": "slow_down", "retry_s": 20})
    );
    assert_eq!(
        row(&p, vic, t1 + Duration::from_secs(10)),
        (true.into(), 10.into())
    );
    // After the gap it may be asked again; left alone it stops showing by itself.
    let t2 = t1 + SEAT_ASK_GAP;
    assert_eq!(p.seat_ask(vic, t2)["ok"], true);
    assert_eq!(row(&p, vic, t2 + SEAT_ASK_SHOWN - Duration::from_secs(1)).0, true);
    assert_eq!(row(&p, vic, t2 + SEAT_ASK_SHOWN), none);
    // "Not now": it stops showing at once and the viewer is told when they may ask again; the
    // next ask after the gap shows again.
    let mut rx = connected(&mut p, vic);
    let t4 = t2 + SEAT_ASK_GAP + Duration::from_secs(1);
    assert_eq!(p.seat_ask(vic, t4)["ok"], true);
    assert_eq!(p.decline_seat_ask(sam, t4).err(), Some("no_ask"));
    let fx = p.decline_seat_ask(vic, t4 + Duration::from_secs(5)).unwrap();
    apply("test", fx);
    let told = loop {
        match rx.try_recv() {
            Ok(Out::Text(v)) if v.get("seat_ask").is_some() => break v,
            Ok(_) => {}
            Err(e) => panic!("the viewer was not told: {e:?}"),
        }
    };
    assert_eq!(told, serde_json::json!({"seat_ask": {"ok": false, "why": "not_now", "retry_s": 25}}));
    assert_eq!(row(&p, vic, t4 + Duration::from_secs(5)), none);
    assert_eq!(p.guest_status(vic).unwrap()["status"]["viewer"]["asked_seat"], false);
    assert_eq!(p.decline_seat_ask(vic, t4 + Duration::from_secs(6)).err(), Some("no_ask"));
    assert_eq!(p.seat_ask(vic, t4 + Duration::from_secs(10))["why"], "slow_down");
    let t5 = t4 + SEAT_ASK_GAP;
    assert_eq!(p.seat_ask(vic, t5)["ok"], true);
    assert_eq!(row(&p, vic, t5), (true.into(), 0.into()));
    // An ask from before a move back to watching is not this watching's ask.
    let t3 = t5 + Duration::from_secs(5);
    p.guest_mut(vic).unwrap().watch_since = Some(t3);
    assert_eq!(row(&p, vic, t3), none);
}

/// The same over a real socket: the viewer's page sends `{"seat_ask": true}`, is answered on
/// that socket, the host's state shows it on the viewer's row, and the host's own seat move is
/// the answer (the ask is gone with it).
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_viewers_ask_for_a_seat_shows_to_the_host_who_answers_with_the_seat_move() {
    let _turn = PARTY_TESTS.lock().await;
    fresh(1);
    let console = "10.77.0.209";
    let f = Arc::new(FakeHelper::default());
    set_helper(console, f.clone());
    let url = serve().await;
    set_live(console, 1);
    let s = open_room(console).await;
    let key = s["invite"]["key"].as_str().unwrap().to_string();
    set_room(console, serde_json::json!({"viewers": 1})).await;

    let mut vic = guest(&url, hello(&key, "Vic", "devVic-000000009", true)).await;
    assert_eq!(next(&mut vic).await["stage"], "asking");
    allow_next(console, true).await;
    let j = next_with(&mut vic, "stage").await;
    assert_eq!((&j["role"], &j["player"]), (&"viewer".into(), &0.into()), "{j}");
    let s = host_state(console).await;
    let id = s["viewers"][0]["id"].as_u64().unwrap();
    assert_eq!(s["viewers"][0]["asks_seat"], false, "{s}");

    say(&mut vic, serde_json::json!({"seat_ask": true})).await;
    let a = next_with(&mut vic, "seat_ask").await;
    assert_eq!(a["seat_ask"], serde_json::json!({"ok": true, "shown_s": 120}), "{a}");
    // The host may be in the game: their PS5 shows the ask too (the ask to watch a moment ago
    // does not hold this one back).
    let seat_toasts = || {
        f.toasts
            .lock()
            .unwrap()
            .iter()
            .filter(|(t, _)| t == "Vic is watching and asks for a seat")
            .count()
    };
    until("the TV notice for the seat ask", || seat_toasts() == 1).await;
    let s = host_state(console).await;
    assert_eq!(s["viewers"][0]["asks_seat"], true, "{s}");
    assert_eq!((&s["players_in"], &s["viewers_in"]), (&0.into(), &1.into()), "{s}");
    assert!(s["pending"].as_array().unwrap().is_empty(), "not an ask to get in: {s}");
    // Asking again and again is answered, never shown twice or passed on.
    say(&mut vic, serde_json::json!({"seat_ask": true})).await;
    let a = next_with(&mut vic, "seat_ask").await;
    assert_eq!(
        (&a["seat_ask"]["ok"], &a["seat_ask"]["why"]),
        (&false.into(), &"slow_down".into()),
        "{a}"
    );
    // An ask that was not taken is not noticed either.
    tokio::time::sleep(Duration::from_millis(200)).await;
    assert_eq!(seat_toasts(), 1);

    // The host says "not now": the ask stops showing (here and in the PS5 app's view), and the
    // viewer is told, with when they may ask again (the ask's own gap still holds).
    let a = crate::join::app_view(console, false);
    assert_eq!(a["viewers"][0]["asks_seat"], true, "{a}");
    let (code, v) = viewer_route(console, serde_json::json!({"id": id, "seat_ask": false})).await;
    assert_eq!((code, &v["ok"]), (StatusCode::OK, &true.into()), "{v}");
    let a = next_with(&mut vic, "seat_ask").await;
    assert_eq!(
        (&a["seat_ask"]["ok"], &a["seat_ask"]["why"]),
        (&false.into(), &"not_now".into()),
        "{a}"
    );
    assert!(a["seat_ask"]["retry_s"].as_u64().unwrap() <= 30, "{a}");
    let s = host_state(console).await;
    assert_eq!((&s["viewers"][0]["asks_seat"], &s["viewers"][0]["asks_seat_s"]), (&false.into(), &serde_json::Value::Null), "{s}");
    let a = crate::join::app_view(console, false);
    assert_eq!(a["viewers"][0]["asks_seat"], false, "{a}");
    // Nothing left to say no to; and "not now" names one viewer, never all of them.
    let (code, v) = viewer_route(console, serde_json::json!({"id": id, "seat_ask": false})).await;
    assert_eq!((code, &v["error"]), (StatusCode::NOT_FOUND, &"no_ask".into()), "{v}");
    let (code, v) = viewer_route(console, serde_json::json!({"all": true, "seat_ask": false})).await;
    assert_eq!((code, &v["error"]), (StatusCode::BAD_REQUEST, &"id".into()), "{v}");
    // Still held to one ask per gap: no asking again at once.
    say(&mut vic, serde_json::json!({"seat_ask": true})).await;
    let a = next_with(&mut vic, "seat_ask").await;
    assert_eq!(a["seat_ask"]["why"], "slow_down", "{a}");

    // The host's answer is the seat move they already have.
    let (code, v) = seat_route(console, serde_json::json!({"id": id, "to": "seat"})).await;
    assert_eq!((code, &v["player"]), (StatusCode::OK, &2.into()), "{v}");
    let r = next_with(&mut vic, "role").await;
    assert_eq!(r["role"], serde_json::json!({"role": "player", "player": 2, "was": 0}), "{r}");
    let s = host_state(console).await;
    assert!(s["viewers"].as_array().unwrap().is_empty(), "{s}");
    // With a seat there is nothing to ask for.
    say(&mut vic, serde_json::json!({"seat_ask": true})).await;
    let a = next_with(&mut vic, "seat_ask").await;
    assert_eq!(a["seat_ask"], serde_json::json!({"ok": false, "why": "player"}), "{a}");
    // Back to watching: the old ask does not come back with them.
    let (code, v) = seat_route(console, serde_json::json!({"id": id, "to": "watch"})).await;
    assert_eq!(code, StatusCode::OK, "{v}");
    let s = host_state(console).await;
    assert_eq!(s["viewers"][0]["asks_seat"], false, "{s}");
    close_party(console);
    set_live(console, 0);
}
