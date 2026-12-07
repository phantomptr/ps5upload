//! Quick Play (13.1.12): picking turns, undoing a pick of a user in use, take back / give back,
//! free guests, the PS rule while picking, the picking script.

use super::*;

const HOST: u32 = 0x1000;

fn user(id: u32, name: &str, fg: bool) -> vpad::ConsoleUser {
    vpad::ConsoleUser {
        id,
        name: name.into(),
        foreground: fg,
    }
}

/// A party on `console` whose host's own user is [`HOST`].
fn room(console: &str) -> Party {
    set_host_user(console, Some((HOST, "Host".into())));
    with_seen(console, |s| s.signed_in = vec![user(HOST, "Host", true)]);
    Party::new(console, 1, "Desk".into(), Settings::default())
}

/// A connected player whose pad was made with nobody on it (the TV's picker is theirs).
fn player(p: &mut Party, name: &str, n: u8, t: Instant) -> u64 {
    let id = p.admit(name, n, t).unwrap().id;
    let (tx, rx) = mpsc::channel(64);
    std::mem::forget(rx);
    p.attach(id, 1, tx);
    remade(p, id);
    p.guest_mut(id).unwrap().qp.queued_at = Some(t);
    id
}

/// Their pad was made again with nobody on it.
fn remade(p: &mut Party, id: u64) {
    let g = p.guest_mut(id).unwrap();
    g.slot_open = true;
    g.pad_made(&link::OpenResult::Ok, Some(None));
}

fn closes(fx: &[Effect]) -> Vec<u8> {
    fx.iter()
        .filter_map(|e| match e {
            Effect::Link(link::Cmd::Close { slot, .. }) => Some(*slot),
            _ => None,
        })
        .collect()
}

fn remakes(fx: &[Effect]) -> Vec<(u64, Option<u32>)> {
    fx.iter()
        .filter_map(|e| match e {
            Effect::Remake(id, seat) => Some((*id, seat.as_ref().map(|s| s.user))),
            _ => None,
        })
        .collect()
}

fn logs(fx: &[Effect]) -> String {
    fx.iter()
        .filter_map(|e| match e {
            Effect::Log(l) => Some(l.as_str()),
            _ => None,
        })
        .collect::<Vec<_>>()
        .join("\n")
}

fn pick(p: &Party, id: u64) -> String {
    let g = p.guests.iter().find(|g| g.id == id).unwrap();
    p.pick_json(g, Instant::now())["pick"]
        .as_str()
        .unwrap_or("")
        .to_string()
}

/// A pad that lands on the host's own user is closed at once and made again with nobody on it
/// (the picker shows again), the player and host are told, and the third such pick in 10 minutes
/// leaves the controller off until the host gives it back.
#[test]
fn a_pad_on_the_hosts_user_is_closed_and_made_again_three_times_at_most() {
    let console = "10.88.0.1";
    let mut p = room(console);
    let t = Instant::now();
    let a = player(&mut p, "Ann", 2, t);
    assert_eq!(pick(&p, a), "picking");

    // A new pad reads the user it was made for (the host's, in front) before anyone picks.
    let fx = p.seen_on_pad(2, HOST, Some(HOST), Some(120), t);
    assert!(closes(&fx).is_empty(), "{}", logs(&fx));
    assert!(
        logs(&fx).contains("sits in user 0x00001000 now"),
        "{}",
        logs(&fx)
    );

    for n in 1..=3 {
        // A pad made for another user that now reads the host's: a pick of the host's user.
        let fx = p.seen_on_pad(2, HOST, Some(0x2000), Some(350), t);
        assert_eq!(closes(&fx), vec![2], "closed at once ({n})");
        let line = logs(&fx);
        assert!(line.contains("picked the host's own user"), "{line}");
        assert!(line.contains("the helper read it 350 ms before"), "{line}");
        assert_eq!(
            p.guests
                .iter()
                .find(|g| g.id == a)
                .unwrap()
                .qp
                .wrong_count(t),
            n
        );
        if n < 3 {
            assert_eq!(remakes(&fx), vec![(a, None)], "made again for the picker");
            assert!(line.contains(&format!("wrong pick {n} of 3")), "{line}");
            assert_eq!(pick(&p, a), "host_pick");
            let st = p.guest_status(a).unwrap();
            assert_eq!(st["status"]["host_pick"], true, "{st}");
            assert_eq!(st["status"]["pick"], "host_pick");
            // The turn stays theirs while the pad is made again.
            assert_eq!(p.picks.holder(&p, t), Some(a));
            remade(&mut p, a);
        } else {
            assert!(remakes(&fx).is_empty(), "not again");
            assert_eq!(pick(&p, a), "stopped");
            assert_eq!(p.strip_mask(a), None, "nothing of theirs goes");
        }
    }
    let snap = p.snapshot(t, serde_json::Value::Null);
    assert_eq!(snap["host_fix"]["user"], "Host", "{snap}");
    assert_eq!(snap["guests"][0]["host_picks"], 3);
    set_host_user(console, None);
}

/// A pick of a Quick Play guest then the host's user (same pad), and a pick of the user another
/// player's controller has, are undone the same way ("taken_user").
#[test]
fn a_pad_on_a_user_another_controller_uses_is_undone_too() {
    let console = "10.88.0.2";
    let mut p = room(console);
    let t = Instant::now();
    let a = player(&mut p, "Ann", 2, t);
    let b = player(&mut p, "Bea", 3, t + Duration::from_millis(1));
    // Ann picks Quick Play: a new user, hers from now on (a pad made again is seated in it).
    let fx = p.seen_on_pad(2, 0x5000, Some(HOST), Some(200), t);
    assert!(closes(&fx).is_empty());
    assert!(
        logs(&fx).contains("picked a Quick Play guest"),
        "{}",
        logs(&fx)
    );
    assert!(fx.iter().any(|e| matches!(
        e,
        Effect::Link(link::Cmd::Want {
            slot: 2,
            bind: Some(vpad::Bind { user: 0x5000, .. }),
            ..
        })
    )));
    assert_eq!(pick(&p, a), "playing");
    let row = p.snapshot(t, serde_json::Value::Null)["guests"][0].clone();
    assert_eq!(
        row["picked_user"],
        serde_json::json!({"id": 0x5000, "name": null}),
        "{row}"
    );
    // Bea's pad lands on Ann's user: undone.
    let fx = p.seen_on_pad(3, 0x5000, Some(HOST), Some(200), t);
    assert_eq!(closes(&fx), vec![3]);
    assert!(logs(&fx).contains("a user another player's controller uses"));
    assert_eq!(pick(&p, b), "taken_user");
    // Ann's pad then reads the host's user (PS while playing, another pick): undone too.
    let fx = p.seen_on_pad(2, HOST, Some(HOST), Some(200), t);
    assert_eq!(closes(&fx), vec![2]);
    assert_eq!(pick(&p, a), "host_pick");
    set_host_user(console, None);
}

/// Three players let in together pick one after another: the others wait their turn with a
/// quiet pad and hear their place; each pick ends on their own user, none on the host's; one
/// who leaves mid-turn hands the turn on; an undone pick is retried by the same player first.
#[test]
fn players_pick_one_at_a_time() {
    let console = "10.88.0.3";
    let mut p = room(console);
    let t = Instant::now();
    let a = player(&mut p, "Ann", 2, t);
    let b = player(&mut p, "Bea", 3, t + Duration::from_millis(1));
    let c = player(&mut p, "Cy", 4, t + Duration::from_millis(2));
    let fx = p.tick_turns(t);
    assert!(
        logs(&fx).contains("picking turn on 10.88.0.3: Player 2 (waiting: Player 3, Player 4)"),
        "{}",
        logs(&fx)
    );
    assert_eq!(pick(&p, a), "picking");
    let snap = p.snapshot(t, serde_json::Value::Null);
    let rows = snap["guests"].as_array().unwrap();
    assert_eq!(
        (&rows[1]["pick"], &rows[1]["queue_pos"]),
        (&"queued".into(), &1.into())
    );
    assert_eq!(
        (&rows[2]["pick"], &rows[2]["queue_pos"]),
        (&"queued".into(), &2.into())
    );
    assert_eq!(p.guest_status(c).unwrap()["status"]["queue_pos"], 2);
    // Waiting: nothing of theirs goes, PS included.
    assert_eq!(p.strip_mask(b), None);
    assert!(p
        .saw_input(b, vpad::button::PS, t)
        .unwrap()
        .contains("waiting their turn to pick: taken"));
    assert!(p.strip_mask(a).is_some());

    // Ann picks Quick Play: Bea's turn.
    p.seen_on_pad(2, 0x5001, Some(HOST), Some(100), t);
    let fx = p.tick_turns(t);
    assert!(
        logs(&fx).contains("Player 3 (waiting: Player 4)"),
        "{}",
        logs(&fx)
    );
    assert_eq!(pick(&p, a), "playing");
    assert_eq!(pick(&p, b), "picking");
    assert_eq!(pick(&p, c), "queued");

    // Bea leaves mid-turn: Cy's.
    p.leave(b, "left", t);
    let fx = p.tick_turns(t);
    assert!(
        logs(&fx).contains("Player 4 (waiting: nobody)"),
        "{}",
        logs(&fx)
    );
    // Cy picks the host's user: undone, and the turn stays Cy's while the pad is made again.
    p.seen_on_pad(4, HOST, Some(0x2000), Some(100), t);
    p.tick_turns(t);
    assert_eq!(p.picks.holder(&p, t), Some(c));
    remade(&mut p, c);
    p.seen_on_pad(4, 0x5003, Some(HOST), Some(100), t);
    p.tick_turns(t);
    assert_eq!(p.picks.holder(&p, t), None, "everyone has a user");
    let users: Vec<u32> = p
        .guests
        .iter()
        .filter(|g| g.active())
        .filter_map(|g| g.plays_as.as_ref().map(|u| u.0))
        .collect();
    assert_eq!(users, vec![0x5001, 0x5003]);
    assert!(!users.contains(&HOST));
    set_host_user(console, None);
}

/// A turn with someone else waiting runs out: that player is quiet ("hasn't picked yet") until
/// the host's Try again puts them at the end of the line. Alone, a player keeps the turn (#720).
#[test]
fn a_turn_runs_out_only_while_someone_waits_and_try_again_requeues() {
    let console = "10.88.0.4";
    let mut p = room(console);
    let t = Instant::now();
    let a = player(&mut p, "Ann", 2, t);
    p.tick_turns(t);
    p.tick_turns(t + PICK_TURN_MAX * 3);
    assert_eq!(pick(&p, a), "picking", "alone: still theirs");
    let b = player(&mut p, "Bea", 3, t + Duration::from_millis(1));
    let later = t + PICK_TURN_MAX * 4;
    let fx = p.tick_turns(later);
    assert!(
        logs(&fx).contains("did not pick a user within"),
        "{}",
        logs(&fx)
    );
    assert_eq!(pick(&p, a), "timed_out");
    assert_eq!(p.strip_mask(a), None);
    assert_eq!(p.picks.holder(&p, later), Some(b));
    with_parties(|m| m.insert(host_key(console), p));
    assert_eq!(retry_pick_sel(console, room_api::Sel::Id(a)), Ok(2));
    assert_eq!(
        retry_pick_sel(console, room_api::Sel::Id(a)),
        Err("not_waiting")
    );
    let order = with_party(&host_key(console), |p| p.pick_queue(Instant::now())).unwrap();
    assert_eq!(order, vec![b, a], "back at the end of the line");
    with_parties(|m| m.remove(&host_key(console)));
    set_host_user(console, None);
}

/// Take back closes the pad at once (they stay); Give controller back makes it again in the user
/// they had while it is signed in and free, else with nobody on it; Take back all takes every
/// player's.
#[test]
fn take_back_and_give_back() {
    let console = "10.88.0.5";
    let mut p = room(console);
    let t = Instant::now();
    let a = player(&mut p, "Ann", 2, t);
    let b = player(&mut p, "Bea", 3, t + Duration::from_millis(1));
    p.seen_on_pad(2, 0x5000, Some(HOST), Some(100), t);
    with_seen(console, |s| {
        s.signed_in = vec![user(HOST, "Host", true), user(0x5000, "Guest 1", false)]
    });
    with_parties(|m| m.insert(host_key(console), p));
    let key = host_key(console);

    assert_eq!(take_back_sel(console, room_api::Sel::Id(a)), Ok(2));
    let (open, word, strip) = with_party(&key, |p| {
        let g = p.guests.iter().find(|g| g.id == a).unwrap();
        (g.slot_open, pick(p, a), p.strip_mask(a))
    })
    .unwrap();
    assert_eq!((open, word.as_str(), strip), (false, "taken_back", None));
    assert_eq!(
        take_back_sel(console, room_api::Sel::Player(9)),
        Err("no_guest")
    );

    // Back in the user she had (still signed in, nobody else on it): no picker.
    assert_eq!(give_back_sel(console, room_api::Sel::Id(a)), Ok(2));
    let (given, remaking, word) = with_party(&key, |p| {
        let g = p.guests.iter().find(|g| g.id == a).unwrap();
        (
            g.assigned.as_ref().map(|x| x.user),
            g.qp.remaking,
            pick(p, a),
        )
    })
    .unwrap();
    assert_eq!((given, remaking), (Some(0x5000), true));
    assert_ne!(word, "taken_back");

    // Take back all: both.
    with_party(&key, |p| {
        let g = p.guest_mut(a).unwrap();
        g.slot_open = true;
        g.qp.remaking = false;
    });
    assert_eq!(take_back_all(console), 2);
    let both = with_party(&key, |p| {
        [a, b].map(|id| p.guests.iter().find(|g| g.id == id).unwrap().qp.taken_back)
    })
    .unwrap();
    assert_eq!(both, [true, true]);
    // No longer signed in: given back with nobody on the pad.
    with_seen(console, |s| s.signed_in = vec![user(HOST, "Host", true)]);
    assert_eq!(give_back_sel(console, room_api::Sel::Id(a)), Ok(2));
    let given = with_party(&key, |p| {
        p.guests
            .iter()
            .find(|g| g.id == a)
            .unwrap()
            .assigned
            .clone()
    })
    .unwrap();
    assert_eq!(given, None);
    with_parties(|m| m.remove(&key));
    set_host_user(console, None);
}

/// A Quick Play guest an earlier player left signed in is given to the next player who needs a
/// user (no picker); with 4 users signed in and none free the host is told.
#[test]
fn a_free_guest_goes_to_the_next_player_and_a_full_ps5_is_told() {
    let console = "10.88.0.6";
    let mut p = room(console);
    note_guest_user(console, 0x5000);
    with_seen(console, |s| {
        s.signed_in = vec![user(HOST, "Host", true), user(0x5000, "Guest 1", false)]
    });
    let t = Instant::now();
    let a = player(&mut p, "Ann", 2, t);
    assert_eq!(
        p.guest_status(a).unwrap()["status"]["free_guest"],
        "Guest 1"
    );
    let fx = p.tick_turns(t);
    assert_eq!(remakes(&fx), vec![(a, Some(0x5000))], "{}", logs(&fx));
    assert!(logs(&fx).contains("left signed in (no picker)"));
    {
        let g = p.guest_mut(a).unwrap();
        g.slot_open = true;
        g.pad_made(&link::OpenResult::Seated(0x5000), None);
    }
    let row = p.snapshot(t, serde_json::Value::Null)["guests"][0].clone();
    assert_eq!(
        (&row["pick"], &row["leftover"]),
        (&"user".into(), &true.into()),
        "{row}"
    );

    // 4 signed in, none free, someone needs one: the host is told.
    with_seen(console, |s| {
        s.signed_in = vec![
            user(HOST, "Host", true),
            user(0x5000, "Guest 1", false),
            user(0x6000, "Mom", false),
            user(0x7000, "Dad", false),
        ]
    });
    let _b = player(&mut p, "Bea", 3, t);
    assert_eq!(p.room_pick_json(t)["users_full"], true);
    set_host_user(console, None);
}

/// While picking, only what chooses goes through: PS once (it brings the picker up), again
/// only after ○; once they picked, PS and Create follow the block rule as before.
#[test]
fn ps_goes_through_once_per_picker() {
    let console = "10.88.0.7";
    let mut p = room(console);
    let t = Instant::now();
    let a = player(&mut p, "Ann", 2, t);
    let ps = vpad::button::PS;
    let strip = |p: &Party| p.strip_mask(a).unwrap().1;
    assert_ne!(strip(&p) & ps, 0, "nothing pressed yet");
    assert_ne!(strip(&p) & vpad::button::OPTIONS, 0, "never OPTIONS");
    assert!(p.saw_input(a, ps, t).unwrap().contains("sent to the PS5"));
    assert_eq!(strip(&p) & ps, 0, "the press goes through");
    p.saw_input(a, 0, t);
    assert!(p
        .saw_input(a, ps, t)
        .unwrap()
        .contains("the picker is up; ○ first"));
    assert_ne!(strip(&p) & ps, 0);
    p.saw_input(a, vpad::button::CIRCLE, t);
    p.saw_input(a, 0, t);
    assert!(p.saw_input(a, ps, t).unwrap().contains("sent to the PS5"));
    // A pick (a move, then ✕, the PS5 taking their input): blocked as before.
    p.guest_mut(a).unwrap().trace.counts(1, 0);
    p.saw_input(a, 0, t);
    p.saw_input(a, vpad::button::RIGHT, t);
    p.saw_input(a, 0, t);
    assert!(p
        .saw_input(a, vpad::button::CROSS, t)
        .unwrap()
        .contains("picked a user"));
    assert_eq!(strip(&p), vpad::button::SYSTEM);
    set_host_user(console, None);
}

/// The picking script: buttons, repeats, hold and wait, comments; mistakes are refused.
#[test]
fn the_picking_script_reads_as_written() {
    let s = parse_script(DEFAULT_SCRIPT).unwrap();
    assert_eq!(s.len(), 10);
    assert_eq!(
        s[0],
        Step {
            label: "PS".into(),
            buttons: vpad::button::PS,
            hold_ms: 150,
            wait_ms: 2500
        }
    );
    assert!(s[1..7].iter().all(|x| x.buttons == vpad::button::RIGHT));
    let s = parse_script("# calibrated on the Pro\nPS/2000\nWAIT/1000, DOWN+CROSS:50").unwrap();
    assert_eq!(s.len(), 3);
    assert_eq!((s[0].hold_ms, s[0].wait_ms), (100, 2000));
    assert_eq!((s[1].buttons, s[1].hold_ms, s[1].wait_ms), (0, 0, 1000));
    assert_eq!(
        (s[2].buttons, s[2].hold_ms, s[2].wait_ms),
        (vpad::button::DOWN | vpad::button::CROSS, 50, 500)
    );
    for bad in ["", "JUMP", "PS*0", "PS:x", "PS/99999"] {
        assert!(parse_script(bad).is_err(), "{bad}");
    }
}

/// With the script on, the player's first PS press while picking starts the engine's own run of
/// presses instead (their input is held back meanwhile).
#[test]
fn the_script_takes_over_on_ps() {
    let console = "10.88.0.8";
    let mut p = room(console);
    let t = Instant::now();
    let a = player(&mut p, "Ann", 2, t);
    *TEST_SCRIPT.lock().unwrap() = Some((console.into(), "PS/100".into()));
    let line = p.saw_input(a, vpad::button::PS, t).unwrap();
    *TEST_SCRIPT.lock().unwrap() = None;
    assert!(line.contains("PS5Upload picks Quick Play"), "{line}");
    let g = p.guests.iter().find(|g| g.id == a).unwrap();
    assert!(g.qp.scripted && g.qp.script_due);
    assert_eq!(p.strip_mask(a), None, "their own input waits");
    set_host_user(console, None);
}

/// Player `id` (Player `slot`) on a pad that reads the host's user, as a new pad does: PS (unless
/// `ps` is false), a move, then ✕ that the PS5 takes.
fn cross_on_host_pad(p: &mut Party, id: u64, slot: u8, ps: bool, t: Instant) {
    p.seen_on_pad(slot, HOST, Some(HOST), Some(100), t);
    p.guest_mut(id).unwrap().trace.counts(1, 0);
    if ps {
        p.saw_input(id, vpad::button::PS, t);
        p.saw_input(id, 0, t);
    }
    p.saw_input(id, vpad::button::RIGHT, t);
    p.saw_input(id, 0, t);
    p.saw_input(id, vpad::button::CROSS, t);
    p.saw_input(id, 0, t);
}

/// A pad made in the host's user reads it before anyone picks, so a pick of it changes nothing
/// there: ✕ on the picker with the pad still in the host's user 3 s later is that pick, undone
/// like one seen on the pad.
#[test]
fn a_cross_that_leaves_the_pad_in_the_hosts_user_is_a_host_pick() {
    let console = "10.88.0.20";
    let mut p = room(console);
    let t = Instant::now();
    let a = player(&mut p, "Ann", 2, t);
    p.tick_turns(t);
    cross_on_host_pad(&mut p, a, 2, true, t);
    let fx = p.tick_turns(t + HOST_PICK_CHECK - Duration::from_millis(1));
    assert!(closes(&fx).is_empty(), "{}", logs(&fx));
    let fx = p.tick_turns(t + HOST_PICK_CHECK);
    assert_eq!(closes(&fx), vec![2], "{}", logs(&fx));
    assert_eq!(remakes(&fx), vec![(a, None)]);
    let line = logs(&fx);
    assert!(
        line.contains("Player 2 on 10.88.0.20 pressed ✕ while picking and still sits in the host's user after 3 s: taken as the host's profile"),
        "{line}"
    );
    assert!(line.contains("wrong pick 1 of 3"), "{line}");
    assert_eq!(pick(&p, a), "host_pick");
    let snap = p.snapshot(t, serde_json::Value::Null);
    assert_eq!(snap["host_fix"]["user"], "Host", "{snap}");
    // Once only.
    remade(&mut p, a);
    let fx = p.tick_turns(t + HOST_PICK_CHECK * 3);
    assert!(closes(&fx).is_empty(), "{}", logs(&fx));
    set_host_user(console, None);
}

/// Quick Play (a new user) or a free guest changes the pad's user: no undo.
#[test]
fn a_cross_that_changes_the_pads_user_is_not_a_host_pick() {
    let console = "10.88.0.21";
    let mut p = room(console);
    let t = Instant::now();
    let a = player(&mut p, "Ann", 2, t);
    p.tick_turns(t);
    cross_on_host_pad(&mut p, a, 2, true, t);
    p.seen_on_pad(2, 0x5000, Some(HOST), Some(100), t + Duration::from_secs(1));
    let fx = p.tick_turns(t + HOST_PICK_CHECK * 2);
    assert!(closes(&fx).is_empty(), "{}", logs(&fx));
    assert_eq!(pick(&p, a), "playing");
    set_host_user(console, None);
}

/// ○ after the ✕ (back out of the picker) ends the check.
#[test]
fn circle_after_the_cross_ends_the_host_pick_check() {
    let console = "10.88.0.22";
    let mut p = room(console);
    let t = Instant::now();
    let a = player(&mut p, "Ann", 2, t);
    p.tick_turns(t);
    cross_on_host_pad(&mut p, a, 2, true, t);
    p.saw_input(a, vpad::button::CIRCLE, t + Duration::from_secs(1));
    p.saw_input(a, 0, t + Duration::from_secs(1));
    let fx = p.tick_turns(t + HOST_PICK_CHECK * 2);
    assert!(closes(&fx).is_empty(), "{}", logs(&fx));
    set_host_user(console, None);
}

/// A ✕ from a player waiting their turn, or one before their PS reached the PS5: nothing.
#[test]
fn a_cross_outside_the_turn_or_before_ps_is_not_a_host_pick() {
    let console = "10.88.0.23";
    let mut p = room(console);
    let t = Instant::now();
    let a = player(&mut p, "Ann", 2, t);
    let b = player(&mut p, "Bea", 3, t + Duration::from_millis(1));
    p.tick_turns(t);
    assert_eq!(p.picks.holder(&p, t), Some(a));
    cross_on_host_pad(&mut p, b, 3, true, t);
    cross_on_host_pad(&mut p, a, 2, false, t);
    let fx = p.tick_turns(t + HOST_PICK_CHECK * 2);
    assert!(closes(&fx).is_empty(), "{}", logs(&fx));
    assert!(!logs(&fx).contains("taken as the host's profile"));
    set_host_user(console, None);
}
