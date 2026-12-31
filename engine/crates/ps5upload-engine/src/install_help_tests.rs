use super::*;
use crate::install::status::Verdict;
use std::sync::Arc;

fn conn(id: &str, protocol: Protocol, host: &str, port: u16, share: &str) -> Connection {
    Connection {
        id: id.into(),
        name: id.into(),
        protocol,
        host: host.into(),
        port,
        share: share.into(),
        user: "amy".into(),
        start_path: String::new(),
        from_root: false,
        host_key: None,
        insecure_tls: false,
        user_agent: None,
    }
}

fn never(_: &str, _: &str) -> bool {
    false
}

fn nas() -> Vec<Match> {
    vec![Match {
        share: "3fa2c1d0".into(),
        connection: "nas-1".into(),
        base: String::new(),
    }]
}

fn request(id: u32, paths: &[&str]) -> Request {
    Request {
        id,
        share: "3fa2c1d0".into(),
        paths: paths.iter().map(|p| p.to_string()).collect(),
        title: "Game".into(),
        replace: false,
        rename: None,
        rename_at: 0,
        rename_all: false,
    }
}

fn status(phase: Phase, served: u64, total: u64) -> InstallStatus {
    let mut s = InstallStatus::new("1-1", "192.0.2.9", "");
    s.phase = phase;
    s.metrics.served_bytes = served;
    s.metrics.total_bytes = total;
    s
}

#[test]
fn a_share_matches_by_protocol_server_port_and_share_name() {
    let list = json!({ "ok": true, "shares": [
        { "id": "00000001", "host": "192.168.1.10", "port": 445, "share": "Games" },
        { "id": "00000002", "proto": "smb", "host": "192.168.1.10", "port": 445, "share": "Other" },
        { "id": "00000003", "proto": "smb", "host": "192.168.1.10", "port": 4450, "share": "Games" },
        { "id": "00000004", "proto": "ftp", "host": "192.168.1.10", "port": 21, "share": "", "from_root": true },
        { "id": "00000005", "proto": "ftp", "host": "192.168.1.10", "port": 21, "share": "" },
        { "id": "00000006", "proto": "webdav", "host": "nas", "port": 5005, "share": "", "base": "/dav/me" },
        { "id": "00000007", "proto": "gopher", "host": "nas", "port": 70, "share": "" },
        { "id": "00000008", "proto": "smb", "host": "NAS.local.", "port": 445, "share": "games" },
        { "nonsense": true },
    ] });
    let saved = [
        conn("smb", Protocol::Smb, " 192.168.1.10 ", 445, "games"),
        conn("ftp", Protocol::Ftp, "192.168.1.10", 21, ""),
        conn("dav", Protocol::Webdav, "http://nas:5005/dav", 80, ""),
        conn("nfs", Protocol::Nfs, "192.168.1.10", 2049, "Games"),
    ];
    let got = matching(&list, &saved, &mut never);
    let pairs: Vec<_> = got
        .iter()
        .map(|m| (m.share.as_str(), m.connection.as_str(), m.base.as_str()))
        .collect();
    assert_eq!(
        pairs,
        [
            ("00000001", "smb", ""),
            ("00000005", "ftp", ""),
            ("00000006", "dav", "/dav/me"),
        ]
    );
    // "nas" and its address are one server when they resolve alike.
    let mut alike = |a: &str, b: &str| a.trim() == "192.168.1.10" && b == "NAS.local.";
    let got = matching(&list, &saved, &mut alike);
    assert!(got
        .iter()
        .any(|m| m.share == "00000008" && m.connection == "smb"));
    assert!(matching(&json!({}), &saved, &mut never).is_empty());
    let mut known = HashMap::new();
    assert!(resolves_alike(&mut known, "127.0.0.1", "127.0.0.1"));
    assert!(!resolves_alike(&mut known, "127.0.0.1", "192.0.2.1"));
}

#[test]
fn only_a_plain_path_to_a_package_is_taken() {
    let m = &nas()[0];
    assert_eq!(
        package_path(m, "Games/My Game.PKG").as_deref(),
        Some("Games/My Game.PKG")
    );
    assert_eq!(package_path(m, "a.fpkg").as_deref(), Some("a.fpkg"));
    // A name that looks encoded stays that name.
    assert_eq!(package_path(m, "a%2e.pkg").as_deref(), Some("a%252e.pkg"));
    for bad in [
        "",
        "a.txt",
        "a.pkg/b",
        "../a.pkg",
        "g/../../a.pkg",
        "g/..\\..\\a.pkg",
        "g//a.pkg",
        "./a.pkg",
        "g/a\0.pkg",
    ] {
        assert_eq!(package_path(m, bad), None, "{bad:?}");
    }
    let dav = Match {
        base: "/dav/me/".into(),
        ..m.clone()
    };
    assert_eq!(
        package_path(&dav, "g/a.pkg").as_deref(),
        Some("dav/me/g/a.pkg")
    );
}

#[test]
fn a_request_is_taken_started_followed_and_ended() {
    let mut req = request(7, &["g/a.pkg", "g/b.pkg"]);
    req.replace = true;
    req.rename = Some("New".into());
    let mut w = Work::new(req, &nas());
    assert_eq!(w.report().state, "taken");
    // Not started until the helper has heard it was taken.
    let mut earlier = w.report();
    earlier.state = "failed";
    assert_eq!(w.answered(&earlier, None), Next::Nothing);
    assert_eq!(w.answered(&w.report(), None), Next::Start);
    let r = w.install_request("192.0.2.9");
    assert_eq!(
        r.source,
        Source::Remote {
            connection: "nas-1".into(),
            path: "g/a.pkg".into()
        }
    );
    assert!(r.options.allow_destructive_reinstall);
    assert_eq!(r.options.rename.unwrap().name, "New");
    // The adapter is the install's own choice: nothing here overrides it.
    assert_eq!(r.options.usb_relay, None);
    w.started(Ok("1-1".into()));
    assert_eq!(
        w.look(Some(&status(Phase::Deliver, 50, 200)), false),
        Next::Nothing
    );
    assert_eq!((w.report().state, w.report().percent), ("running", 25));
    assert_eq!((w.report().bytes_done, w.report().bytes_total), (50, 200));
    // Never back, and nothing known keeps the last.
    w.look(Some(&status(Phase::Install, 0, 0)), false);
    assert_eq!(w.report().percent, 25);
    assert_eq!((w.report().bytes_done, w.report().bytes_total), (50, 200));
    // Ranges the console reads twice never count past the size.
    w.look(Some(&status(Phase::Deliver, 999, 200)), false);
    assert_eq!((w.report().bytes_done, w.report().bytes_total), (200, 200));
    // The first is done: the next starts once the console's slot is free.
    let done = status(Phase::Done, 200, 200);
    assert_eq!(w.look(Some(&done), false), Next::Nothing);
    assert_eq!(w.look(Some(&done), true), Next::Start);
    assert_eq!((w.report().bytes_done, w.report().bytes_total), (0, 0));
    let r = w.install_request("192.0.2.9");
    assert!(matches!(r.source, Source::Remote { path, .. } if path == "g/b.pkg"));
    assert!(r.options.rename.is_none());
    w.started(Ok("1-2".into()));
    let mut done = done;
    done.verdict = Some(Verdict::Unverified);
    done.rename_error = Some("it does not fit".into());
    assert_eq!(w.look(Some(&done), true), Next::Nothing);
    let r = w.report();
    assert_eq!(
        (r.state, r.part, r.percent, r.note.as_str()),
        ("done", 1, 100, "name_kept")
    );
    assert!(w.ended());
}

#[test]
fn a_request_that_fails_says_why() {
    // A share that is no longer matched, or a path that is not a package.
    let w = Work::new(request(1, &["g/a.pkg"]), &[]);
    assert_eq!(
        (w.report().state, w.report().reason.as_str()),
        ("failed", "source_gone")
    );
    let w = Work::new(request(1, &["../a.pkg"]), &nas());
    assert!(w.ended());
    assert!(Work::new(request(1, &[]), &nas()).ended());
    // The install's own reason goes back.
    let mut w = Work::new(request(1, &["a.pkg"]), &nas());
    w.started(Ok("1-1".into()));
    let mut failed = status(Phase::Failed, 10, 100);
    failed.reason = Some(FailReason::BaseMissing);
    w.look(Some(&failed), true);
    assert_eq!(w.report().reason, "base_missing");
    failed.reason = None;
    w.started(Ok("1-1".into()));
    w.look(Some(&failed), true);
    assert_eq!(w.report().reason, "failed");
    // The engine no longer knows the job.
    w.started(Ok("1-1".into()));
    w.look(None, true);
    assert_eq!(w.report().reason, "lost");
}

#[test]
fn the_install_routes_refusals_are_tokens() {
    let ok = StatusCode::OK;
    let no = StatusCode::CONFLICT;
    assert_eq!(
        install_answer(ok, &json!({"ok":true,"job":"1-1"})),
        Ok("1-1".into())
    );
    assert_eq!(
        install_answer(no, &json!({"error":"busy","job":"1-1"})),
        Err("busy".into())
    );
    assert_eq!(
        install_answer(no, &json!({"error":"busy","reason":"restore_running"})),
        Err("busy".into())
    );
    assert_eq!(
        install_answer(
            no,
            &json!({"error":"Installing a package ...","reason":"tailnet_home_only"})
        ),
        Err("tailnet_home_only".into())
    );
    assert_eq!(
        install_answer(StatusCode::BAD_REQUEST, &json!({"error":"a Long sentence"})),
        Err("failed".into())
    );
    assert_eq!(install_answer(ok, &Value::Null), Err("failed".into()));
}

#[test]
fn stop_ends_a_taken_request_and_stops_a_running_install() {
    let mut w = Work::new(request(7, &["a.pkg"]), &nas());
    // Another request's stop is not this one's.
    assert_eq!(w.answered(&w.report(), Some(3)), Next::Start);
    assert_eq!(w.answered(&w.report(), Some(7)), Next::Nothing);
    assert_eq!(w.report().reason, "cancelled");
    let mut w = Work::new(request(7, &["a.pkg", "b.pkg"]), &nas());
    w.started(Ok("1-1".into()));
    assert_eq!(w.answered(&w.report(), Some(7)), Next::Stop("1-1".into()));
    // The first ended just before: the second does not start.
    let done = status(Phase::Done, 1, 1);
    assert_eq!(w.look(Some(&done), true), Next::Nothing);
    assert_eq!(w.report().reason, "cancelled");
}

fn a_poll(c: &Console) -> Poll {
    Poll {
        host: "192.0.2.9".into(),
        id: "ab".into(),
        on: c.on,
        shares: c.shares.clone(),
        read_shares: false,
        report: c.work.as_ref().map(Work::report),
    }
}

fn reply(request: Option<Request>, cancel: Option<u32>) -> anyhow::Result<Found> {
    Ok(Found::Reply {
        reply: Reply { request, cancel },
        shares: None,
    })
}

#[test]
fn a_console_is_polled_gently() {
    assert_eq!(backoff(1), Duration::from_secs(6));
    assert_eq!(backoff(3), Duration::from_secs(24));
    assert_eq!(backoff(9), EVERY_AWAY);
    assert_eq!(backoff(u32::MAX), EVERY_AWAY);
    let mut c = Console {
        on: true,
        ..Default::default()
    };
    // Nothing in common: rarely.
    let p = a_poll(&c);
    settle(&mut c, &p, reply(None, None));
    assert_eq!((c.state, wait_for(&c)), ("ok", EVERY_IDLE));
    c.shares = nas();
    assert_eq!(wait_for(&c), EVERY);
    // Off or resting: ever more rarely, up to a minute.
    for _ in 0..8 {
        let p = a_poll(&c);
        settle(&mut c, &p, Err(anyhow::anyhow!("no answer")));
    }
    assert_eq!((c.state, wait_for(&c)), ("unreachable", EVERY_AWAY));
    // An older helper, or a console away on Tailscale: at once once a minute.
    for (found, state) in [
        (Ok(Found::Unsupported), "unsupported"),
        (Ok(Found::Away), "away"),
    ] {
        let mut c = Console::default();
        let p = a_poll(&c);
        settle(&mut c, &p, found);
        assert_eq!((c.state, wait_for(&c)), (state, EVERY_AWAY));
    }
}

#[test]
fn a_console_hands_over_one_request_and_hears_its_end() {
    let mut c = Console {
        on: true,
        shares: nas(),
        ..Default::default()
    };
    let p = a_poll(&c);
    assert_eq!(
        settle(&mut c, &p, reply(Some(request(7, &["a.pkg"])), None)),
        Next::Nothing
    );
    assert_eq!(wait_for(&c), Duration::ZERO);
    // "taken" reached the helper: start. The same request given again is not a second one.
    let p = a_poll(&c);
    assert_eq!(settle(&mut c, &p, reply(None, None)), Next::Start);
    c.work.as_mut().unwrap().started(Ok("1-1".into()));
    assert_eq!(wait_for(&c), EVERY_RUNNING);
    // The console out of reach during it: asked often enough that the helper doesn't give up.
    let p = a_poll(&c);
    for _ in 0..9 {
        settle(&mut c, &p, Err(anyhow::anyhow!("no answer")));
    }
    assert_eq!(wait_for(&c), EVERY_WORKING);
    assert!(c.work.is_some());
    let done = status(Phase::Done, 1, 1);
    c.work.as_mut().unwrap().look(Some(&done), true);
    let p = a_poll(&c);
    settle(&mut c, &p, reply(None, None));
    assert!(c.work.is_none());
    // Ended, and nobody to tell: let go of, so a console that is off is not asked often for ever.
    c.work = Some(Work::new(request(9, &["x"]), &nas()));
    let p = a_poll(&c);
    for _ in 0..GIVE_UP_TELLING {
        settle(&mut c, &p, Err(anyhow::anyhow!("no answer")));
    }
    assert!(c.work.is_none());
    // Turned off: nothing new is taken.
    c.on = false;
    let p = a_poll(&c);
    settle(&mut c, &p, reply(Some(request(10, &["a.pkg"])), None));
    assert!(c.work.is_none());
}

#[test]
fn the_setting_is_kept_and_a_damaged_file_is_off() {
    let dir = crate::test_scratch(
        std::env::temp_dir().join(format!("ps5u-install-help-store-{}", std::process::id())),
    );
    let p = dir.join("install-help.json");
    assert!(load(&p).consoles.is_empty());
    let saved = Saved {
        consoles: BTreeSet::from(["192.0.2.9".to_string()]),
    };
    store(&p, &saved).unwrap();
    assert_eq!(load(&p).consoles, saved.consoles);
    std::fs::write(&p, b"{").unwrap();
    assert!(load(&p).consoles.is_empty());
}

#[tokio::test]
async fn it_is_off_until_turned_on_and_the_routes_say_so() {
    let body = |r: Response| async {
        let status = r.status();
        let b = axum::body::to_bytes(r.into_body(), 65536).await.unwrap();
        (status, serde_json::from_slice::<Value>(&b).unwrap())
    };
    let ask = |addr: &str| Query(AddrQuery { addr: addr.into() });
    // TEST-NET: nothing answers there.
    let host = "192.0.2.77";
    let (s, v) = body(get(ask(host)).await).await;
    assert_eq!((s, v), (StatusCode::OK, json!({ "on": false })));
    let turn = |on| InstallHelpSetReq {
        addr: format!("{host}:9120"),
        on,
    };
    let (s, v) = body(set(Json(turn(true))).await).await;
    assert_eq!(s, StatusCode::OK);
    assert_eq!(v["on"], true);
    assert_eq!((&v["state"], &v["shares"]), (&json!(""), &json!(0)));
    assert!(load(&path().unwrap()).consoles.contains(host));
    // The poller's own bookkeeping, with nothing sent: off removes it.
    let (_, v) = body(set(Json(turn(false))).await).await;
    assert_eq!(v["on"], false);
    assert!(!load(&path().unwrap()).consoles.contains(host));
    let (s, _) = body(get(ask(":1")).await).await;
    assert_eq!(s, StatusCode::BAD_REQUEST);
}

/// One poll over a helper that answers: what it is sent, and the shares read from it.
#[test]
fn a_poll_reads_the_shares_and_offers_the_ones_in_common() {
    use ps5upload_core::mgmt::{self, m, Method, MgmtTransport};
    struct Helper(Mutex<Vec<(u16, Value)>>);
    impl MgmtTransport for Helper {
        fn call(
            &self,
            _addr: &str,
            method: Method,
            _label: &str,
            body: &[u8],
            _timeout: Duration,
        ) -> anyhow::Result<Option<Vec<u8>>> {
            let v: Value = serde_json::from_slice(body).unwrap();
            self.0.lock().unwrap().push((method.id, v));
            Ok(Some(if method.id == m::SMB_SHARES_LIST.id {
                json!({"ok":true,"shares":[
                    {"id":"00000001","proto":"smb","host":"192.0.2.50","port":445,"share":"Install Help Test"},
                    {"id":"00000002","proto":"smb","host":"192.0.2.51","port":445,"share":"Nope"},
                ]})
                .to_string()
                .into_bytes()
            } else {
                br#"{"ok":true,"request":{"id":3,"share":"00000001","paths":["a.pkg"]}}"#.to_vec()
            }))
        }
    }
    let remote = crate::remote::pool::testing::install_global(&[]);
    let view = remote
        .store
        .add(
            conn("", Protocol::Smb, "192.0.2.50", 445, "install help test"),
            crate::remote::store::Secret::Password {
                password: "hunter2".into(),
            },
        )
        .unwrap();
    let fake = Arc::new(Helper(Mutex::new(Vec::new())));
    let _g = mgmt::scoped_transport(fake.clone());
    let poll = Poll {
        host: "192.0.2.9".into(),
        id: "ab".into(),
        on: true,
        shares: Vec::new(),
        read_shares: true,
        report: None,
    };
    let Found::Reply { reply, shares } = poll.run().unwrap() else {
        panic!("the helper answered");
    };
    assert_eq!(reply.request.unwrap().id, 3);
    let (found, total) = shares.unwrap();
    assert_eq!(total, 2);
    assert_eq!(found.len(), 1);
    assert_eq!(found[0].connection, view.conn.id);
    let seen = fake.0.lock().unwrap();
    assert_eq!(seen[1].0, m::INSTALL_HELP.id);
    assert_eq!(seen[1].1["shares"], json!(["00000001"]));
    let sent = format!("{seen:?}");
    assert!(!sent.contains("hunter2") && !sent.contains("amy"));
}
