// join.rs's tests for "Play as me" (included into `join::tests::owner`, for its fakes): the
// host's private link for their own device. Only that link makes the role; the owner's input goes
// to the stream's own controller (merged with the host's page), never to a helper pad; ending it,
// or the device dropping, lets go of what it held and touches nothing else.

use super::*;
use crate::rp_stream_api::{test_live, LIVE_TEST_LOCK};

fn owner_pads(console: &str) -> Vec<(u64, Option<u32>)> {
    TEST_OWNER_PADS
        .lock()
        .unwrap()
        .iter()
        .filter(|(c, ..)| *c == host_key(console))
        .map(|(_, id, b)| (*id, *b))
        .collect()
}

#[test]
fn only_the_hosts_own_link_makes_the_owner_role() {
    let t = Instant::now();
    let mut p = Party::new("10.77.0.90", 1, "Desk".into(), Settings::default());
    let inv = p.invite(false, t).unwrap();
    // No link made: nothing is one, an invite's key included.
    assert_eq!(p.owner_claim(&inv.key, Some("dev-a")), Err(OwnerRefusal::Key));
    let (k, fx) = p.make_owner_link(t).unwrap();
    assert!(fx.is_empty());
    assert_ne!(k, inv.key);
    // An invite's key or code is still not the owner's link, and the owner's key is no invite.
    assert_eq!(p.owner_claim(&inv.key, Some("dev-a")), Err(OwnerRefusal::Key));
    assert_eq!(p.owner_claim(&inv.code, Some("dev-a")), Err(OwnerRefusal::Key));
    assert!(!p.key_ok(&k, t) && !p.code_ok(&k, t));
    // The first device that opens it has it; no device tag, no link.
    assert_eq!(p.owner_claim(&k, None), Err(OwnerRefusal::NoDevice));
    assert_eq!(p.owner_claim(&k, Some("dev-a")), Ok(()));
    assert_eq!(p.owner_claim(&k, Some("dev-b")), Err(OwnerRefusal::OtherDevice));
    assert_eq!(p.owner_claim(&k, Some("dev-a")), Ok(()), "the same device again");
    // A new link voids the old one; an ended one works no more.
    let (k2, _) = p.make_owner_link(t).unwrap();
    assert_eq!(p.owner_claim(&k, Some("dev-a")), Err(OwnerRefusal::Key));
    p.end_owner_link(t);
    assert_eq!(p.owner_claim(&k2, Some("dev-a")), Err(OwnerRefusal::Key));
    assert!(p.owner_link_json(t).is_null());
}

#[test]
fn the_owners_input_goes_to_the_stream_controller_never_a_pad() {
    let t = Instant::now();
    let mut p = Party::new("10.77.0.91", 1, "Desk".into(), Settings::default());
    p.make_owner_link(t).unwrap();
    let (id, fx) = p.admit_owner("Car", Meta::default(), t).unwrap();
    assert!(fx.iter().any(|e| matches!(e, Effect::Owner(Some(x)) if *x == id)));
    let (tx, _rx) = mpsc::channel(16);
    p.attach(id, 7, tx);
    let g = p.guests.iter().find(|g| g.id == id).unwrap();
    assert!(g.meta.owner && g.playing && !g.slot_open && g.player == 0);
    assert_eq!(g.role(), "owner");
    // Their socket's input is the owner's; a replaced socket's is nobody's.
    assert!(p.owner_input(id, 7, t));
    assert!(!p.owner_input(id, 8, t));
    // The usual way (picker rules, a helper pad's slot) has nowhere to send it.
    assert_eq!(p.input_to(id), None);
    // Never counted as a player, never named by a seat move, a pass or a user.
    assert_eq!(p.guests_in(), 0);
    assert!(room_api::Sel::Id(id).pick(&p).is_none());
    assert!(room_api::Sel::Player(0).pick(&p).is_none());
    assert!(room_api::Sel::Id(id).pick_any(&p).is_some(), "remove still reaches them");
    // A friend still gets a pad of their own (Player 2 on).
    assert_eq!(p.free_player(&[]), Some(2));
    // Dropped: what they held is let go, nothing for a helper.
    let fx = p.detach(id, 7, t);
    assert!(fx
        .iter()
        .any(|e| matches!(e, Effect::OwnerPad(x, None) if *x == id)));
    assert!(fx.iter().all(|e| !matches!(e, Effect::Link(_))));
    // Gone quiet on the stream's controller (a link that died without a close): let go too.
    p.attach(id, 9, mpsc::channel(16).0);
    assert!(p.owner_input(id, 9, t));
    let (fx, _) = p.tick(t + vpad::NEUTRAL_AFTER, Some(1));
    assert!(fx
        .iter()
        .any(|e| matches!(e, Effect::OwnerPad(x, None) if *x == id)));
}

#[test]
fn ending_the_link_drops_only_the_owner() {
    let t = Instant::now();
    let mut p = Party::new("10.77.0.92", 1, "Desk".into(), Settings::default());
    let friend = p.admit("Sam", 2, t).unwrap().id;
    p.guest_mut(friend).unwrap().slot_open = true;
    let (ftx, _frx) = mpsc::channel(16);
    p.attach(friend, 1, ftx);
    p.make_owner_link(t).unwrap();
    let (id, _) = p.admit_owner("Car", Meta::default(), t).unwrap();
    let (tx, _rx) = mpsc::channel(16);
    p.attach(id, 2, tx);
    let fx = p.end_owner_link(t);
    let byes: Vec<&str> = fx
        .iter()
        .filter_map(|e| match e {
            Effect::Say(_, Out::Bye(w)) => Some(*w),
            _ => None,
        })
        .collect();
    assert_eq!(byes, vec!["ended"]);
    assert!(fx
        .iter()
        .any(|e| matches!(e, Effect::OwnerPad(x, None) if *x == id)));
    assert!(fx.iter().any(|e| matches!(e, Effect::Owner(None))));
    // Nothing of the friend's: no pad closed, no bye. The host is nobody's recent player.
    assert!(fx.iter().all(|e| !matches!(e, Effect::Link(_))));
    assert!(fx.iter().all(|e| !matches!(e, Effect::Played { .. })));
    assert!(p.guests.iter().any(|g| g.id == friend && g.active()));
    assert!(p.guests.iter().all(|g| g.id != id || !g.active()));
    assert!(p.owner_link.is_none());
}

/// The whole way, over a real socket: no ask, the owner's role, another device refused, junk
/// dropped without harm, PS reaching the stream's controller and never a helper pad, a drop
/// letting go and the device coming back with its token, and End dropping only the owner.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn play_as_me_over_a_socket() {
    let _turn = PARTY_TESTS.lock().await;
    let _live = LIVE_TEST_LOCK.lock().await;
    // No hub in a test: the home network's link.
    *SETTINGS.lock().unwrap_or_else(|e| e.into_inner()) = Some(Settings {
        internet_invites: false,
        ..Settings::default()
    });
    let console = "10.77.0.93";
    let f = Arc::new(FakeHelper::default());
    set_helper(console, f.clone());
    let url = serve().await;
    set_live(console, 1);
    let session = test_live::Session::start(console);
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
    let invite = s["invite"]["key"].as_str().unwrap().to_string();

    let (ci, h) = local();
    let made = body(
        owner_link(
            ci,
            h,
            Json(OwnerBody {
                addr: console.into(),
            }),
        )
        .await,
    )
    .await;
    let link = made["owner_link"]["url"].as_str().unwrap().to_string();
    assert!(link.contains("&me=1"), "{link}");
    assert_eq!(made["owner_link"]["works"], "wifi");
    let key = link
        .split("#i=")
        .nth(1)
        .and_then(|r| r.split('&').next())
        .unwrap()
        .to_string();
    assert_ne!(key, invite);

    // An invite's key asking for the owner's role is a friend who asks, nothing more.
    let mut friend = guest(
        &url,
        serde_json::json!({"hello": {"invite": invite, "name": "Sam", "role": "owner",
            "device": "friend-device-1"}}),
    )
    .await;
    assert_eq!(next(&mut friend).await["stage"], "asking");
    drop(friend);

    // The owner's link: in at once, as the owner, with the host's name.
    let hello = serde_json::json!({"hello": {"invite": key, "name": "Car",
        "device": "car-device-1"}});
    let mut car = guest(&url, hello.clone()).await;
    let j = next(&mut car).await;
    assert_eq!(j["stage"], "joined", "{j}");
    assert_eq!(j["role"], "owner");
    assert!(j["host"].is_string(), "{j}");
    assert!(j.get("friend").is_none_or(|f| f.is_null()), "no friend pass for the host");
    let token = j["token"].as_str().unwrap().to_string();
    let st = host_state(console).await;
    assert_eq!(st["owner_link"]["guest"]["name"], "Car", "{st}");
    assert_eq!(st["owner_link"]["opened"], true);
    let id = st["owner_link"]["guest"]["id"].as_u64().unwrap();
    assert_eq!(session.owner(), id, "the session knows its owner");

    // Another device with the same link is refused.
    let mut other = guest(
        &url,
        serde_json::json!({"hello": {"invite": key, "name": "Phone", "device": "phone-device-2"}}),
    )
    .await;
    assert_eq!(next(&mut other).await["why"], "key");

    // Junk never takes the session down; then PS reaches the stream's controller.
    use vpad::app_button as app;
    for junk in [vec![0xFFu8, 1, 2], vec![KIND_PAD], vec![KIND_PAD; 600]] {
        car.send(TMsg::Binary(junk.into())).await.unwrap();
    }
    for t in ["not json", r#"{"restart": 1}"#, r#"{"rest": true}"#, r#"{"launch": "CUSA0"}"#] {
        car.send(TMsg::Text(t.into())).await.unwrap();
    }
    car.send(TMsg::Binary(frame(1, app::PS | app::CROSS, &[], None).into()))
        .await
        .unwrap();
    until("the owner's PS on the stream's controller", || {
        owner_pads(console)
            .iter()
            .any(|(g, b)| *g == id && b.is_some_and(|b| b & ps5upload_core::rp_stream::button::PS != 0))
    })
    .await;
    assert!(
        session.merged_all().buttons & ps5upload_core::rp_stream::button::PS != 0,
        "the console gets it"
    );
    car.send(TMsg::Text(r#"{"ping":7}"#.into())).await.unwrap();
    assert_eq!(next_with(&mut car, "pong").await["pong"], 7, "the session goes on");
    // Nothing of theirs went to the helper: no pad made, no state sent.
    assert!(f.states().is_empty(), "{:?}", f.log());
    assert!(!f.log().iter().any(|l| l.starts_with("open")), "{:?}", f.log());

    // The car loses signal: what it held is let go at once; the host's stream goes on.
    drop(car);
    until("let go on a drop", || {
        owner_pads(console).last() == Some(&(id, None))
    })
    .await;
    assert_eq!(session.merged_all().buttons, 0);
    assert!(!session.stopping());
    // Back with its token, its place again: no ask, no second session.
    let mut car = guest(
        &url,
        serde_json::json!({"hello": {"resume": token, "invite": key, "name": "Car",
            "device": "car-device-1"}}),
    )
    .await;
    let j = next(&mut car).await;
    assert_eq!((&j["stage"], &j["role"]), (&"joined".into(), &"owner".into()), "{j}");
    assert_eq!(host_state(console).await["owner_link"]["guest"]["id"], id);

    // The host ends it while it plays: told so and let go; the room and the stream stay.
    car.send(TMsg::Binary(frame(2, app::CIRCLE, &[], None).into()))
        .await
        .unwrap();
    until("pressing", || {
        owner_pads(console)
            .last()
            .is_some_and(|(_, b)| b.is_some_and(|b| b != 0))
    })
    .await;
    let (ci, h) = local();
    let r = body(
        owner_end(
            ci,
            h,
            Json(OwnerBody {
                addr: console.into(),
            }),
        )
        .await,
    )
    .await;
    assert_eq!(r["ok"], true);
    assert_eq!(next_with(&mut car, "bye").await["bye"], "ended");
    until("let go on End", || owner_pads(console).last() == Some(&(id, None))).await;
    assert_eq!(session.owner(), 0);
    let st = host_state(console).await;
    assert_eq!(st["open"], true, "the room stays");
    assert!(st["owner_link"].is_null());
    assert!(!session.stopping(), "the host's stream stays");
    // The ended link opens nothing.
    let mut again = guest(&url, hello).await;
    assert_eq!(next(&mut again).await["why"], "key");

    close_party(console);
    FAKE_LIVE.lock().unwrap().as_mut().unwrap().remove(&host_key(console));
    *SETTINGS.lock().unwrap_or_else(|e| e.into_inner()) = None;
}
