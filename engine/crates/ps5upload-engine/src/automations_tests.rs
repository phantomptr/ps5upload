use super::*;
use std::cell::RefCell;

const LA: &str = "America/Los_Angeles";

fn unix(s: &str) -> i64 {
    s.parse::<Timestamp>().unwrap().as_second()
}

fn when(time: &str, days: &[u8], zone: &str) -> When {
    When {
        time: time.into(),
        days: days.to_vec(),
        date: None,
        zone: zone.into(),
    }
}

fn automation(w: When, handled: &str) -> Automation {
    Automation {
        id: "a".into(),
        name: "Night".into(),
        enabled: true,
        console: "192.0.2.5".into(),
        when: w,
        steps: vec![Step::Rest],
        runs: vec![],
        handled_unix: unix(handled),
        installed: BTreeSet::new(),
    }
}

// ---- the clock ----

#[test]
fn two_at_night_is_the_persons_two_at_night() {
    // The engine's own clock is UTC, as on a NAS. 2:00 in Los Angeles in winter is 10:00 UTC.
    let a = automation(when("02:00", &[], LA), "2026-12-22T00:00:00Z");
    assert_eq!(due(&a, unix("2026-12-22T09:59:59Z")), Due::No);
    let t = unix("2026-12-22T10:00:00Z");
    assert_eq!(due(&a, t + 10), Due::Now(t));
    // In summer it is 9:00 UTC, with nobody changing anything.
    let a = automation(when("02:00", &[], LA), "2026-07-01T00:00:00Z");
    assert_eq!(
        due(&a, unix("2026-07-01T09:00:05Z")),
        Due::Now(unix("2026-07-01T09:00:00Z"))
    );
}

#[test]
fn the_nights_the_clocks_change_run_once() {
    // 2026-03-08: 2:30 does not exist there; it runs at 3:30 daylight time.
    let a = automation(when("02:30", &[], LA), "2026-03-08T05:00:00Z");
    let t = unix("2026-03-08T10:30:00Z");
    assert_eq!(due(&a, t + 1), Due::Now(t));
    // 2026-11-01: 1:30 comes twice; only the first one counts.
    let mut a = automation(when("01:30", &[], LA), "2026-11-01T05:00:00Z");
    let first = unix("2026-11-01T08:30:00Z");
    assert_eq!(due(&a, first + 1), Due::Now(first));
    a.handled_unix = first;
    assert_eq!(due(&a, first + 3600 + 1), Due::No, "the second 1:30");
}

#[test]
fn a_day_of_the_week_and_a_single_day() {
    // 2026-12-22 is a Tuesday (2). Mondays and Wednesdays only.
    let a = automation(when("08:00", &[1, 3], "UTC"), "2026-12-21T09:00:00Z");
    assert_eq!(due(&a, unix("2026-12-22T08:00:30Z")), Due::No);
    assert_eq!(
        due(&a, unix("2026-12-23T08:00:30Z")),
        Due::Now(unix("2026-12-23T08:00:00Z"))
    );
    assert_eq!(
        a.when.around(unix("2026-12-23T09:00:00Z")).1,
        Some(unix("2026-12-28T08:00:00Z")),
        "next Monday"
    );
    let mut w = when("08:00", &[], "UTC");
    w.date = Some("2026-12-31".into());
    let a = automation(w, "2026-12-22T00:00:00Z");
    assert_eq!(due(&a, unix("2026-12-30T08:00:00Z")), Due::No);
    assert_eq!(
        due(&a, unix("2026-12-31T08:00:00Z")),
        Due::Now(unix("2026-12-31T08:00:00Z"))
    );
}

#[test]
fn late_is_missed_and_never_a_surprise() {
    let mut a = automation(when("02:00", &[], "UTC"), "2026-12-21T12:00:00Z");
    let t = unix("2026-12-22T02:00:00Z");
    assert_eq!(due(&a, t + LATE_MAX), Due::Now(t));
    assert_eq!(
        due(&a, unix("2026-12-22T08:00:00Z")),
        Due::Missed(t),
        "the engine was off"
    );
    a.handled_unix = t;
    assert_eq!(due(&a, unix("2026-12-22T08:00:00Z")), Due::No, "said once");
    a.enabled = false;
    assert_eq!(due(&a, unix("2026-12-23T02:00:00Z")), Due::No);
}

#[test]
fn a_run_past_its_next_time_is_neither_missed_nor_forgotten() {
    let s = Store::open(None);
    let a = automation(when("02:00", &[], "UTC"), "2026-12-21T12:00:00Z");
    let mut b = a.clone();
    b.id = "b".into();
    s.lock().extend([a.clone(), b.clone()]);
    let t = unix("2026-12-22T02:00:00Z");
    let late = t + LATE_MAX + 60;
    let none = HashMap::new();
    assert_eq!(s.turn(&a, t + 5, &none), Turn::Start(t));
    // Started by hand at 1:50 and still at it.
    let stop = s.claim(&a).unwrap();
    assert_eq!(s.turn(&a, t + 5, &none), Turn::Covered(t));
    assert_eq!(s.turn(&a, late, &none), Turn::Covered(t));
    // The other one waits for the same PS5, and is not "missed" for it.
    assert!(s.claim(&b).is_none());
    let waiting = HashMap::from([("b".to_string(), t)]);
    assert_eq!(s.turn(&b, late, &waiting), Turn::Start(t));
    assert_eq!(s.turn(&b, late, &none), Turn::Missed(t));
    // Noting a miss leaves a run under way alone: it can still be stopped.
    let missed = Run {
        started_unix: t,
        ended_unix: late,
        outcome: Outcome::Missed,
        steps: vec![],
    };
    s.note("a", missed, BTreeSet::new());
    assert!(s.runs_now("a") && !stop.load(Ordering::SeqCst));
}

// ---- what is kept ----

fn input(v: Value) -> Input {
    serde_json::from_value(v).unwrap()
}

fn whole() -> Value {
    json!({
        "name": "Night", "console": "192.0.2.5:9120",
        "when": { "time": "02:00", "zone": LA },
        "steps": [{ "do": "wake" }, { "do": "install_folder", "path": "/games/new" }, { "do": "rest" }],
    })
}

#[test]
fn only_what_can_run_is_kept() {
    let s = Store::open(None);
    let why = |k: &str, v: Value| {
        let mut w = whole();
        w[k] = v;
        s.put(None, input(w), 0).unwrap_err().0
    };
    assert_eq!(why("when", json!({ "time": "2:00", "zone": LA })), "time");
    assert_eq!(why("when", json!({ "time": "24:00", "zone": LA })), "time");
    assert_eq!(
        why("when", json!({ "time": "02:00", "zone": "Mars/Base" })),
        "zone"
    );
    assert_eq!(
        why("when", json!({ "time": "02:00", "zone": LA, "days": [7] })),
        "days"
    );
    assert_eq!(why("steps", json!([])), "steps");
    assert_eq!(
        why(
            "steps",
            json!([{ "do": "install_folder", "path": "games" }])
        ),
        "folder"
    );
    assert_eq!(why("console", json!("")), "console");
    assert!(s.lock().is_empty());
    let a = s.put(None, input(whole()), 100).unwrap();
    assert_eq!((a.console.as_str(), a.handled_unix), ("192.0.2.5", 100));
    // What it installed counts for that PS5 only.
    s.lock()[0].installed.insert("x.pkg|1|2".into());
    let to = |c: &str| {
        let i = input(json!({ "console": c }));
        s.put(Some(&a.id), i, 100).unwrap().installed.len()
    };
    assert_eq!((to("192.0.2.5"), to("192.0.2.6")), (1, 0));
}

#[test]
fn switching_on_or_moving_the_time_owes_nothing_from_before() {
    let s = Store::open(None);
    let id = s.put(None, input(whole()), 100).unwrap().id;
    s.put(Some(&id), input(json!({ "enabled": false })), 200)
        .unwrap();
    assert_eq!(s.lock()[0].handled_unix, 100);
    assert_eq!(
        s.put(Some(&id), input(json!({ "enabled": true })), 300)
            .unwrap()
            .handled_unix,
        300
    );
    assert_eq!(
        s.put(Some(&id), input(json!({ "name": "x" })), 400)
            .unwrap()
            .handled_unix,
        300
    );
    let moved = json!({ "when": { "time": "03:00", "zone": LA } });
    assert_eq!(
        s.put(Some(&id), input(moved), 500).unwrap().handled_unix,
        500
    );
    assert_eq!(
        s.put(Some("gone"), Input::default(), 0).unwrap_err().0,
        "not_found"
    );
}

#[test]
fn one_at_a_time_on_a_ps5() {
    let s = Store::open(None);
    let a = s.put(None, input(whole()), 0).unwrap();
    let b = s.put(None, input(whole()), 0).unwrap();
    let mut other = whole();
    other["console"] = json!("192.0.2.6");
    let c = s.put(None, input(other), 0).unwrap();
    assert!(s.claim(&a).is_some());
    assert!(s.claim(&a).is_none() && s.claim(&b).is_none());
    assert!(s.claim(&c).is_some(), "another PS5");
    let run = |outcome| Run {
        started_unix: 1,
        ended_unix: 2,
        outcome,
        steps: vec![],
    };
    s.record(&a.id, run(Outcome::Done), BTreeSet::from(["k".into()]));
    assert!(s.claim(&b).is_some());
    let view = s.view(unix("2026-12-22T00:00:00Z"));
    assert_eq!(view["automations"][0]["runs"][0]["outcome"], "done");
    assert_eq!(
        view["automations"][0]["next_unix"],
        unix("2026-12-22T10:00:00Z")
    );
    assert_eq!(view["automations"][1]["running"], true);
    assert!(view["automations"][0].get("installed").is_none());
}

#[test]
fn a_new_package_is_found_and_one_still_arriving_is_left() {
    let d = crate::test_scratch(
        std::env::temp_dir().join(format!("ps5upload-auto-{}", std::process::id())),
    );
    let _ = std::fs::remove_dir_all(&d);
    std::fs::create_dir_all(d.join("folder.pkg")).unwrap();
    let old = std::time::SystemTime::now() - Duration::from_secs(3600);
    for (n, t) in [
        ("B.PKG", Some(old)),
        ("a.pkg", Some(old)),
        ("now.pkg", None),
        ("x.txt", Some(old)),
        (".h.pkg", Some(old)),
    ] {
        let f = std::fs::File::create(d.join(n)).unwrap();
        if let Some(t) = t {
            f.set_modified(t).unwrap();
        }
    }
    let got = packages_in(&d).unwrap();
    let names: Vec<_> = got
        .iter()
        .map(|(p, _)| p.file_name().unwrap().to_str().unwrap())
        .collect();
    assert_eq!(names, ["B.PKG", "a.pkg"]);
    assert!(got[1].1.starts_with("a.pkg|0|"));
    assert!(packages_in(&d.join("none")).is_err());
}

// ---- the steps, on a pretend PS5 ----

#[derive(Default)]
struct Fake {
    log: RefCell<Vec<String>>,
    clock: RefCell<Duration>,
    /// Looks until it answers; None: it never wakes.
    wakes_after: Option<u32>,
    awake: RefCell<bool>,
    looks: RefCell<u32>,
    asked_use: RefCell<u32>,
    in_use: Option<(&'static str, String)>,
    /// In use only for this many looks.
    in_use_for: Option<u32>,
    /// `(name, how its install ends, its code)`
    files: Vec<(&'static str, &'static str, &'static str)>,
    rows: RefCell<Vec<Row>>,
    ends: RefCell<HashMap<String, (String, String)>>,
    /// The PS5 is busy for this many tries.
    backup_later: RefCell<u32>,
    backup_fails: bool,
    /// Stops the run after this many waits.
    stop_after: Option<(usize, Arc<AtomicBool>)>,
    t0: Option<Instant>,
}

impl Fake {
    fn say(&self, s: impl Into<String>) {
        self.log.borrow_mut().push(s.into());
    }
}

impl World for Fake {
    fn awake(&self, _: &str) -> bool {
        let asked = self.log.borrow().iter().any(|l| l == "wake");
        if asked && self.wakes_after.is_some() {
            *self.looks.borrow_mut() += 1;
            if Some(*self.looks.borrow()) == self.wakes_after {
                *self.awake.borrow_mut() = true;
            }
        }
        *self.awake.borrow()
    }
    fn wake(&self, _: &str) -> Result<(), String> {
        self.say("wake");
        Ok(())
    }
    fn in_use(&self, _: &str) -> Result<Option<(&'static str, String)>, String> {
        *self.asked_use.borrow_mut() += 1;
        let over = self
            .in_use_for
            .is_some_and(|n| *self.asked_use.borrow() > n);
        Ok(self.in_use.clone().filter(|_| !over))
    }
    fn rest(&self, _: &str) -> Result<(), String> {
        self.say("rest");
        *self.awake.borrow_mut() = false;
        Ok(())
    }
    fn packages(&self, _: &str) -> Result<Vec<(PathBuf, String)>, String> {
        Ok(self
            .files
            .iter()
            .map(|(n, ..)| (PathBuf::from(n), format!("key-{n}")))
            .collect())
    }
    fn queue_install(&self, _: &str, file: &Path) -> Result<String, String> {
        let n = file.to_str().unwrap();
        if n == "refused.pkg" {
            return Err("the queue is full".into());
        }
        self.say(format!("install {n}"));
        let f = self.files.iter().find(|f| f.0 == n).unwrap();
        self.ends
            .borrow_mut()
            .insert(n.into(), (f.1.into(), f.2.into()));
        self.rows.borrow_mut().push(Row {
            id: n.into(),
            status: "queued".into(),
            label: n.into(),
            file: n.into(),
            ..Row::default()
        });
        Ok(n.into())
    }
    fn resume_queue(&self, _: &str) -> Result<(), String> {
        self.say("resume");
        for r in self
            .rows
            .borrow_mut()
            .iter_mut()
            .filter(|r| r.status == "paused")
        {
            r.status = "queued".into();
        }
        Ok(())
    }
    fn queue(&self, _: &str) -> Result<Vec<Row>, String> {
        Ok(self.rows.borrow().clone())
    }
    fn back_up(&self, _: &str) -> Planned {
        if *self.backup_later.borrow() > 0 {
            *self.backup_later.borrow_mut() -= 1;
            return Planned::Later;
        }
        self.say("backup");
        if self.backup_fails {
            Planned::Failed("disk full".into())
        } else {
            Planned::Done(3)
        }
    }
    fn sleep(&self, d: Duration) {
        *self.clock.borrow_mut() += d;
        // Each wait, the next thing under way ends.
        if let Some(r) = self.rows.borrow_mut().iter_mut().find(|r| r.going()) {
            let (status, code) = self
                .ends
                .borrow()
                .get(&r.id)
                .cloned()
                .unwrap_or(("done".into(), String::new()));
            r.error = if status == "done" {
                String::new()
            } else {
                "no space".into()
            };
            r.status = status;
            r.code = code;
        }
        if let Some((n, stop)) = &self.stop_after {
            if *self.clock.borrow() >= Duration::from_secs(5) * (*n as u32) {
                stop.store(true, Ordering::SeqCst);
            }
        }
    }
    fn now(&self) -> Instant {
        self.t0.unwrap() + *self.clock.borrow()
    }
}

fn go(
    f: &Fake,
    stop: &AtomicBool,
    seen: &[&str],
    steps: &[Step],
) -> (Outcome, Vec<(String, String)>, BTreeSet<String>) {
    let mut job = Job {
        w: f,
        console: "192.0.2.5",
        stop,
        seen: seen.iter().map(|s| s.to_string()).collect(),
        added: BTreeSet::new(),
    };
    let (o, r) = run_steps(&mut job, steps);
    (
        o,
        r.into_iter().map(|s| (s.code, s.detail)).collect(),
        job.added,
    )
}

fn fake() -> Fake {
    Fake {
        t0: Some(Instant::now()),
        ..Fake::default()
    }
}

fn folder() -> Step {
    Step::InstallFolder {
        path: "/new".into(),
    }
}

fn codes(r: &[(String, String)]) -> Vec<&str> {
    r.iter().map(|x| x.0.as_str()).collect()
}

#[test]
fn a_night_wakes_installs_backs_up_and_rests() {
    let f = Fake {
        wakes_after: Some(3),
        files: vec![("a.pkg", "done", ""), ("old.pkg", "done", "")],
        ..fake()
    };
    f.rows.borrow_mut().push(Row {
        id: "q1".into(),
        status: "paused".into(),
        ..Row::default()
    });
    let steps = [
        Step::Wake,
        folder(),
        Step::RunQueue,
        Step::BackUpSaves,
        Step::Rest,
    ];
    let (o, r, added) = go(&f, &AtomicBool::new(false), &["key-old.pkg"], &steps);
    assert_eq!(o, Outcome::Done);
    assert_eq!(
        codes(&r),
        ["awake", "installed", "installed", "backed_up", "resting"]
    );
    assert_eq!(
        *f.log.borrow(),
        ["wake", "install a.pkg", "resume", "backup", "rest"]
    );
    assert_eq!(
        added,
        BTreeSet::from(["key-a.pkg".to_string()]),
        "not installed again tomorrow"
    );
}

#[test]
fn a_ps5_that_does_not_wake_ends_it() {
    let f = fake();
    let (o, r, _) = go(
        &f,
        &AtomicBool::new(false),
        &[],
        &[Step::Wake, Step::BackUpSaves, Step::Rest],
    );
    assert_eq!((o, codes(&r)), (Outcome::Failed, vec!["no_wake"]));
    assert_eq!(*f.log.borrow(), ["wake"], "nothing else was tried");
}

#[test]
fn a_failed_install_is_tried_again_and_the_ps5_still_rests() {
    let f = Fake {
        awake: RefCell::new(true),
        files: vec![
            ("a.pkg", "failed", ""),
            ("b.pkg", "done", ""),
            ("c.pkg", "failed", "destructive_guard"),
        ],
        ..fake()
    };
    let (o, r, added) = go(&f, &AtomicBool::new(false), &[], &[folder(), Step::Rest]);
    assert_eq!(
        (o, codes(&r)),
        (Outcome::Failed, vec!["some_failed", "resting"])
    );
    assert_eq!(r[0].1, "1/3: a.pkg: no space");
    // a.pkg comes again tomorrow; c.pkg would only be refused again.
    assert_eq!(
        added,
        BTreeSet::from(["key-b.pkg".to_string(), "key-c.pkg".to_string()])
    );
}

#[test]
fn what_is_installed_stays_known_when_the_ps5_only_changes_its_address() {
    let s = Store::open(None);
    let mut a = automation(when("03:00", &[], LA), "2026-12-20T00:00:00Z");
    a.installed.insert("key".into());
    s.lock().push(a);
    let put = |v| s.put(Some("a"), input(v), 0).unwrap();
    let moved = put(json!({ "console": "192.0.2.9", "same_ps5": true }));
    assert_eq!(
        (moved.console.as_str(), moved.installed.len()),
        ("192.0.2.9", 1)
    );
    let other = put(json!({ "console": "192.0.2.7" }));
    assert!(other.installed.is_empty(), "another PS5 has none of it");
}

#[test]
fn a_package_the_ps5_could_not_judge_is_offered_again() {
    let row = |replaces: &str| Row {
        code: "destructive_guard".into(),
        replaces: replaces.into(),
        ..Row::default()
    };
    assert!(row("game").needs_a_person() && row("update").needs_a_person());
    assert!(!row("unknown").needs_a_person());
}

fn missed(t: i64) -> Run {
    Run {
        started_unix: t,
        ended_unix: t,
        outcome: Outcome::Missed,
        steps: Vec::new(),
    }
}

#[test]
fn a_run_that_cannot_be_saved_does_not_come_due_again() {
    let dir = std::env::temp_dir().join(format!("ps5upload-auto-nosave-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    // Its parent is a file, so nothing can be written there.
    let file = dir.join("file");
    std::fs::write(&file, b"x").unwrap();
    let s = Store::open(Some(file.join("automations.json")));
    let a = automation(when("03:00", &[], LA), "2026-12-20T00:00:00Z");
    s.lock().push(a.clone());
    let now = unix("2026-12-21T11:05:00Z"); // 03:05 there
    let t = match s.turn(&a, now, &HashMap::new()) {
        Turn::Start(t) => t,
        _ => panic!("it is due"),
    };
    s.handled(&a.id, t);
    s.note(&a.id, missed(t), BTreeSet::from(["key".to_string()]));
    let kept = s.lock()[0].clone();
    assert!(matches!(s.turn(&kept, now, &HashMap::new()), Turn::No));
    assert!(kept.installed.contains("key") && kept.runs.len() == 1);
    let _ = std::fs::remove_dir_all(dir);
}

#[test]
fn what_was_installed_is_remembered_though_the_step_did_not_end_well() {
    // The second one could not be queued: the first is installed all the same.
    let f = Fake {
        files: vec![("a.pkg", "done", ""), ("refused.pkg", "done", "")],
        ..fake()
    };
    let (o, r, added) = go(&f, &AtomicBool::new(false), &[], &[folder()]);
    assert_eq!((o, codes(&r)), (Outcome::Failed, vec!["install"]));
    assert_eq!(added, BTreeSet::from(["key-a.pkg".to_string()]));
    // Stopped while the second one installs.
    let stop = Arc::new(AtomicBool::new(false));
    let f = Fake {
        files: vec![("a.pkg", "done", ""), ("b.pkg", "done", "")],
        stop_after: Some((1, stop.clone())),
        ..fake()
    };
    let (o, _, added) = go(&f, &stop, &[], &[folder(), Step::Rest]);
    assert_eq!(o, Outcome::Stopped);
    assert_eq!(added, BTreeSet::from(["key-a.pkg".to_string()]));
}

#[test]
fn what_an_earlier_run_left_on_the_queue_is_not_put_there_again() {
    let f = Fake {
        files: vec![("a.pkg", "done", ""), ("b.pkg", "done", "")],
        rows: RefCell::new(vec![Row {
            id: "a.pkg".into(),
            status: "queued".into(),
            file: "a.pkg".into(),
            ..Row::default()
        }]),
        ends: RefCell::new(HashMap::from([(
            "a.pkg".to_string(),
            ("done".to_string(), String::new()),
        )])),
        ..fake()
    };
    let (o, _, added) = go(&f, &AtomicBool::new(false), &[], &[folder()]);
    assert_eq!(o, Outcome::Done);
    assert_eq!(*f.log.borrow(), ["install b.pkg"]);
    assert_eq!(
        added,
        BTreeSet::from(["key-a.pkg".to_string(), "key-b.pkg".to_string()])
    );
}

#[test]
fn it_never_puts_a_ps5_in_use_to_rest() {
    for code in ["game_open", "friends_playing", "busy"] {
        let f = Fake {
            awake: RefCell::new(true),
            in_use: Some((code, "x".into())),
            ..fake()
        };
        let (o, r, _) = go(&f, &AtomicBool::new(false), &[], &[Step::Rest]);
        assert_eq!((o, codes(&r)), (Outcome::Done, vec![code]));
        assert!(f.log.borrow().is_empty(), "{code}");
    }
}

#[test]
fn rest_waits_for_an_install_to_end_but_not_for_a_game() {
    let f = |code, looks| Fake {
        awake: RefCell::new(true),
        in_use: Some((code, String::new())),
        in_use_for: Some(looks),
        ..fake()
    };
    let installing = f("busy", 5);
    let (_, r, _) = go(&installing, &AtomicBool::new(false), &[], &[Step::Rest]);
    assert_eq!(codes(&r), ["resting"]);
    assert_eq!(*installing.log.borrow(), ["rest"]);
    // Someone plays: they are not waited out.
    let playing = f("game_open", 5);
    let (_, r, _) = go(&playing, &AtomicBool::new(false), &[], &[Step::Rest]);
    assert_eq!(codes(&r), ["game_open"]);
    assert_eq!(*playing.asked_use.borrow(), 1);
}

/// Between two items of the queue nothing runs on the PS5 for a moment.
#[test]
fn rest_waits_for_what_is_still_on_the_queue() {
    let row = |id: &str, status: &str| Row {
        id: id.into(),
        status: status.into(),
        ..Row::default()
    };
    let f = Fake {
        awake: RefCell::new(true),
        rows: RefCell::new(vec![
            row("first", "done"),
            row("second", "queued"),
            row("third", "queued"),
            row("held back", "paused"),
        ]),
        ..fake()
    };
    let (_, r, _) = go(&f, &AtomicBool::new(false), &[], &[Step::Rest]);
    assert_eq!(codes(&r), ["resting"]);
    let ends: Vec<_> = f.rows.borrow().iter().map(|r| r.status.clone()).collect();
    assert_eq!(ends, ["done", "done", "done", "paused"], "rested too early");
    assert_eq!(*f.log.borrow(), ["rest"]);
}

#[test]
fn nothing_to_do_is_no_failure() {
    let f = Fake {
        awake: RefCell::new(true),
        ..fake()
    };
    let (o, r, _) = go(
        &f,
        &AtomicBool::new(false),
        &[],
        &[Step::Wake, folder(), Step::RunQueue],
    );
    assert_eq!(
        (o, codes(&r)),
        (
            Outcome::Done,
            vec!["awake_already", "nothing_new", "nothing_waiting"]
        )
    );
}

#[test]
fn a_backup_that_misses_a_save_says_why() {
    let f = Fake {
        awake: RefCell::new(true),
        backup_fails: true,
        ..fake()
    };
    let (o, r, _) = go(&f, &AtomicBool::new(false), &[], &[Step::BackUpSaves]);
    assert_eq!(
        (o, r[0].clone()),
        (Outcome::Failed, ("backup".into(), "disk full".into()))
    );
}

#[test]
fn a_busy_ps5_is_backed_up_later_and_never_called_done() {
    let f = |later| Fake {
        awake: RefCell::new(true),
        backup_later: RefCell::new(later),
        ..fake()
    };
    let soon = f(4);
    let (o, r, _) = go(&soon, &AtomicBool::new(false), &[], &[Step::BackUpSaves]);
    assert_eq!(
        (o, r[0].clone()),
        (Outcome::Done, ("backed_up".into(), "3".into()))
    );
    let never = f(u32::MAX);
    let (o, r, _) = go(&never, &AtomicBool::new(false), &[], &[Step::BackUpSaves]);
    assert_eq!((o, codes(&r)), (Outcome::Failed, vec!["too_long"]));
    assert!(never.log.borrow().is_empty());
}

#[test]
fn stopping_it_stops_before_the_next_step() {
    let stop = Arc::new(AtomicBool::new(false));
    let f = Fake {
        awake: RefCell::new(true),
        files: vec![
            ("a.pkg", "done", ""),
            ("b.pkg", "done", ""),
            ("c.pkg", "done", ""),
        ],
        stop_after: Some((1, stop.clone())),
        ..fake()
    };
    let (o, r, _) = go(&f, &stop, &[], &[folder(), Step::Rest]);
    assert_eq!((o, codes(&r)), (Outcome::Stopped, vec!["stopped"]));
    assert!(!f.log.borrow().iter().any(|l| l == "rest"));
}
