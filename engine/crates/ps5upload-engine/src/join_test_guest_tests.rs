// join_test_guest.rs end to end against join.rs's real guest socket (included into
// `join::tests::viewers`, for its fakes): the test guest joins with the home network's invite
// link, as a viewer and as a player, gets the picture, asks for a seat, presses on its pad, and
// leaves; nothing here touches a console.

mod test_guest {
    use super::*;
    use crate::join_test_guest as tg;

    async fn start(b: serde_json::Value) -> (StatusCode, serde_json::Value) {
        let (ci, h) = local();
        let r = tg::start(ci, h, Json(serde_json::from_value(b).unwrap())).await;
        let code = r.status();
        (code, body(r).await)
    }

    async fn report(id: u64) -> serde_json::Value {
        let (ci, h) = local();
        body(
            tg::status(
                ci,
                h,
                Query(serde_json::from_value(serde_json::json!({ "id": id })).unwrap()),
            )
            .await,
        )
        .await
    }

    async fn until_report(
        id: u64,
        what: &str,
        ok: impl Fn(&serde_json::Value) -> bool,
    ) -> serde_json::Value {
        for _ in 0..200 {
            let r = report(id).await;
            if ok(&r) {
                return r;
            }
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
        panic!("test guest {id}: no {what}: {}", report(id).await);
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn a_test_guest_watches_asks_for_a_seat_plays_and_leaves() {
        let _turn = PARTY_TESTS.lock().await;
        let _live_turn = LIVE_TEST_LOCK.lock().await;
        fresh(1);
        let console = "10.77.0.231";
        crate::join::set_test_auto_users("10.77.0.231", true);
        let f = Arc::new(FakeHelper::default());
        set_helper(console, f.clone());
        let ws = serve().await;
        let http = ws
            .replace("ws://", "http://")
            .replace("/api/join/ws", "/join");
        set_live(console, 1);
        let live = test_live::Session::start(console);
        let s = open_room(console).await;
        let key = s["invite"]["key"].as_str().unwrap().to_string();
        let link = format!("{http}#i={key}");

        // A viewer: asks, the host lets them in, pictures come, the seat ask is answered.
        let (code, r) = start(serde_json::json!({
            "link": link, "role": "viewer", "name": "Robot", "seat_ask": true, "stay_s": 60,
        }))
        .await;
        assert_eq!(code, StatusCode::OK, "{r}");
        let viewer = r["id"].as_u64().unwrap();
        assert_eq!(r["asked_role"], "viewer");
        until_report(viewer, "ask", |r| r["stage"] == "asking").await;
        let s = host_state(console).await;
        assert_eq!(s["pending"][0]["role"], "viewer", "{s}");
        assert_eq!(s["pending"][0]["name"], "Robot", "{s}");
        allow_next(console, true).await;
        let r = until_report(viewer, "join", |r| r["stage"] == "joined").await;
        assert_eq!((&r["role"], &r["player"]), (&"viewer".into(), &0.into()), "{r}");
        let r = until_report(viewer, "seat ask answer", |r| {
            !r["seat_ask"].as_array().unwrap().is_empty()
        })
        .await;
        assert_eq!(r["seat_ask"][0]["ok"], true, "{r}");
        for i in 0..5 {
            live.picture(
                &[0, 0, 0, 1, if i == 0 { 0x65 } else { 0x41 }, i],
                i == 0,
            );
            tokio::time::sleep(Duration::from_millis(30)).await;
        }
        let r = until_report(viewer, "pictures", |r| r["frames"].as_u64() >= Some(5)).await;
        assert!(r["keyframes"].as_u64().unwrap() >= 1, "{r}");
        let r = until_report(viewer, "a round trip", |r| r["rtt_ms"]["count"].as_u64() >= Some(1))
            .await;
        assert!(r["rtt_ms"]["last"].as_f64().is_some(), "{r}");
        assert!(!r.to_string().contains(&key), "never the invite key: {r}");

        // The host gives them the seat: the report follows the move.
        let id = host_state(console).await["viewers"][0]["id"].as_u64().unwrap();
        let (code, v) = seat_route(console, serde_json::json!({"id": id, "to": "seat"})).await;
        assert_eq!(code, StatusCode::OK, "{v}");
        let r = until_report(viewer, "the seat", |r| r["role"] == "player").await;
        assert_eq!(r["player"], 2, "{r}");
        // The host gives them a user: only then is their pad made.
        *f.signed_in.lock().unwrap() = vec![0x1000, 0x102];
        *f.foreground.lock().unwrap() = 0x1000;
        assert_eq!(
            crate::join::room_api::assign_sel(console, crate::join::room_api::Sel::Id(id), 0x102)
                .await
                .map(|v| v.0),
            Ok(2)
        );

        // Now a player: its presses reach the console's pad.
        let (ci, h) = local();
        let a = tg::act(
            ci,
            h,
            Json(
                serde_json::from_value(serde_json::json!({
                    "id": viewer, "pad": [{"buttons": ["right"], "hold_ms": 120}],
                }))
                .unwrap(),
            ),
        )
        .await;
        assert_eq!(a.status(), StatusCode::OK);
        until("the test guest's press on the console", || {
            f.states().iter().any(|s| s.slot == 2)
        })
        .await;
        // Held, then let go: a few frames at the repeat rate, not a burst.
        let r = until_report(viewer, "the release", |r| r["pad_sent"].as_u64() >= Some(2)).await;
        assert!(r["pad_sent"].as_u64().unwrap() <= 6, "{r}");
        assert_eq!(r["running"], true, "{r}");

        // Leaving is clean: the host sees them go.
        let (ci, h) = local();
        let r = body(
            tg::stop(
                ci,
                h,
                Json(serde_json::from_value(serde_json::json!({"id": viewer})).unwrap()),
            )
            .await,
        )
        .await;
        assert_eq!((&r["running"], &r["why"]), (&false.into(), &"left".into()), "{r}");
        let mut gone = false;
        for _ in 0..200 {
            let s = host_state(console).await;
            if s["guests"].as_array().is_some_and(|g| g.iter().all(|g| g["state"] == "left")) {
                gone = true;
                break;
            }
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
        assert!(gone, "{}", host_state(console).await);

        // A wrong link is refused before anything connects; a refusal is reported as one.
        let (code, r) = start(serde_json::json!({"link": "http://x/join"})).await;
        assert_eq!((code, &r["error"]), (StatusCode::BAD_REQUEST, &"bad_link".into()), "{r}");
        let (code, r) = start(serde_json::json!({"link": format!("{http}#i=nope"), "stay_s": 10}))
            .await;
        assert_eq!(code, StatusCode::OK, "{r}");
        let bad = r["id"].as_u64().unwrap();
        let r = until_report(bad, "the refusal", |r| r["running"] == false).await;
        assert_eq!((&r["stage"], &r["why"]), (&"refused".into(), &"key".into()), "{r}");
        close_party(console);
        set_live(console, 0);
    }
}
