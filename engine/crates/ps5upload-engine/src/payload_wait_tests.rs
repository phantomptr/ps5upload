//! A console is a listener on its own loopback address here: the loader's lock and its record are
//! kept per address, and other tests use 127.0.0.1. macOS has only that one, so there the tests
//! that send end early.

use super::*;
use std::io::Read;
use std::net::TcpListener;
use std::sync::atomic::{AtomicUsize, Ordering};

const ELF: &[u8] = b"\x7fELF a payload";

fn healthy(health: Health) -> HealthAnswer {
    HealthAnswer {
        health,
        probed: true,
        reason: None,
        not_a_ps5: false,
        on_ps5: None,
    }
}

fn checks() -> Checks {
    Checks {
        resting: |_| false,
        away: |_| None,
        loader: |_, _| healthy(Health::Healthy),
        hangs: |_| None,
        same: |_, _| Box::pin(async { false }),
        running: |_| Ok(BTreeSet::from(["PPSA01234".to_string()])),
    }
}

/// A loader that counts the payloads it got.
struct Loader {
    host: &'static str,
    port: u16,
    got: Arc<Mutex<Vec<Vec<u8>>>>,
}

impl Loader {
    fn start(host: &'static str) -> Option<Self> {
        let l = TcpListener::bind((host, 0)).ok()?;
        let port = l.local_addr().unwrap().port();
        let got: Arc<Mutex<Vec<Vec<u8>>>> = Arc::default();
        let into = got.clone();
        std::thread::spawn(move || {
            for c in l.incoming() {
                let mut image = Vec::new();
                let _ = c.unwrap().read_to_end(&mut image);
                lock(&into).push(image);
            }
        });
        Some(Self { host, port, got })
    }

    fn order(&self) -> Order {
        order(self.host, self.port)
    }

    /// The payloads that arrived, once there are `n` (the reading thread is not the sending one).
    fn payloads(&self, n: usize) -> Vec<Vec<u8>> {
        for _ in 0..500 {
            if lock(&self.got).len() >= n {
                break;
            }
            std::thread::sleep(Duration::from_millis(10));
        }
        lock(&self.got).clone()
    }
}

fn order(host: &str, port: u16) -> Order {
    Order {
        host: host.into(),
        port,
        to_loader: true,
        label: "/home/me/menu.elf".into(),
        source: Source::Image(ELF.to_vec()),
        wait: Duration::from_secs(60),
        only_if_running: None,
        checks: checks(),
    }
}

fn begin(order: Order) -> (PkgInstallStateHandle, String, Uuid) {
    let installs = PkgInstallStateHandle::default();
    let install = installs.jobs.begin(&order.host).unwrap();
    let (id, job) = start(&installs, order).unwrap();
    assert_eq!(job["state"], "waiting");
    assert_eq!(job["waiting_for"], "install");
    assert_eq!(job["payload"], "menu.elf");
    (installs, install, id)
}

/// The job once it is over. Time is paused, so the limit is not a wait.
async fn over(installs: &PkgInstallStateHandle, id: Uuid) -> Value {
    tokio::time::timeout(
        Duration::from_secs(24 * 3600),
        installs.payload_waits.ended_any(id),
    )
    .await
    .expect("the job ends")
}

/// Real time: the paused clock stands still while a send runs on its own thread.
async fn for_state(installs: &PkgInstallStateHandle, id: Uuid, want: &str) -> Value {
    for _ in 0..5_000 {
        let job = installs.payload_waits.get(id).unwrap();
        if job["state"] == want {
            return job;
        }
        std::thread::sleep(Duration::from_millis(2));
        tokio::task::yield_now().await;
    }
    panic!("never {want}: {}", installs.payload_waits.get(id).unwrap());
}

impl PayloadWaits {
    async fn ended_any(&self, id: Uuid) -> Value {
        loop {
            let job = self.get(id).unwrap();
            if job["status"] != "running" {
                return job;
            }
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
    }
}

#[tokio::test(start_paused = true)]
async fn it_goes_once_when_the_install_is_over() {
    let Some(loader) = Loader::start("127.0.14.1") else {
        return;
    };
    let (installs, install, id) = begin(loader.order());
    tokio::time::sleep(Duration::from_secs(30)).await;
    assert_eq!(installs.payload_waits.get(id).unwrap()["state"], "waiting");
    assert!(loader.payloads(0).is_empty());
    installs.jobs.finish(&install);
    let job = over(&installs, id).await;
    assert_eq!(job["state"], "sent", "{job}");
    assert_eq!(job["status"], "done");
    assert_eq!(job["bytes_sent"], ELF.len());
    assert!(job.get("error").is_none());
    // Another install that comes and goes does not wake it again.
    let next = installs.jobs.begin(loader.host).unwrap();
    installs.jobs.finish(&next);
    tokio::time::sleep(Duration::from_secs(120)).await;
    assert_eq!(loader.payloads(1), [ELF]);
    assert_eq!(installs.payload_waits.cancel(id), Some(false));
    assert_eq!(installs.payload_waits.get(id).unwrap()["state"], "sent");
}

#[tokio::test(start_paused = true)]
async fn an_install_on_another_console_holds_nothing_up() {
    let Some(loader) = Loader::start("127.0.14.2") else {
        return;
    };
    let installs = PkgInstallStateHandle::default();
    installs.jobs.begin("192.0.2.9").unwrap();
    let (id, job) = start(&installs, loader.order()).unwrap();
    assert!(job.get("waiting_for").is_none());
    assert_eq!(over(&installs, id).await["state"], "sent");
}

#[tokio::test(start_paused = true)]
async fn cancel_and_expiry_send_nothing() {
    let Some(loader) = Loader::start("127.0.14.3") else {
        return;
    };
    let (installs, install, id) = begin(loader.order());
    let (late, _) = start(&installs, loader.order()).unwrap();
    assert_eq!(installs.payload_waits.cancel(id), Some(true));
    let job = installs.payload_waits.get(id).unwrap();
    assert_eq!(job["state"], "cancelled");
    assert_eq!(job["status"], "failed");
    assert_eq!(job["error_reason"], "cancelled");
    assert_eq!(installs.payload_waits.cancel(id), Some(false));
    assert_eq!(installs.payload_waits.cancel(Uuid::new_v4()), None);

    tokio::time::sleep(Duration::from_secs(61)).await;
    let job = installs.payload_waits.get(late).unwrap();
    assert_eq!(job["state"], "expired");
    assert_eq!(job["error_reason"], "expired");
    installs.jobs.finish(&install);
    tokio::time::sleep(Duration::from_secs(61)).await;
    assert!(loader.payloads(0).is_empty());
}

/// The engine stops (or, on a phone, serves again in the same process): nothing goes out later.
#[tokio::test(start_paused = true)]
async fn a_stopping_engine_sends_nothing() {
    let Some(loader) = Loader::start("127.0.14.4") else {
        return;
    };
    let (installs, install, id) = begin(loader.order());
    installs.payload_waits.stop_all();
    installs.jobs.finish(&install);
    tokio::time::sleep(Duration::from_secs(5)).await;
    let job = installs.payload_waits.get(id).unwrap();
    assert_eq!(job["error_reason"], "engine_stopped");
    assert!(loader.payloads(0).is_empty());
}

/// An install that begins while the last checks are made: the payload waits for that one too.
#[tokio::test(start_paused = true)]
async fn an_install_that_starts_in_between_is_waited_for() {
    static STATE: Mutex<Option<(PkgInstallStateHandle, String)>> = Mutex::new(None);
    static LOOKS: AtomicUsize = AtomicUsize::new(0);
    let Some(loader) = Loader::start("127.0.14.5") else {
        return;
    };
    let mut order = loader.order();
    order.checks.loader = |host, _| {
        if LOOKS.fetch_add(1, Ordering::SeqCst) == 0 {
            if let Some((installs, job)) = lock(&STATE).as_mut() {
                *job = installs.jobs.begin(host).unwrap();
            }
        }
        healthy(Health::Healthy)
    };
    let (installs, install, id) = begin(order);
    *lock(&STATE) = Some((installs.clone(), String::new()));
    installs.jobs.finish(&install);
    while LOOKS.load(Ordering::SeqCst) == 0 {
        tokio::time::sleep(Duration::from_millis(5)).await;
    }
    tokio::time::sleep(Duration::from_secs(10)).await;
    let job = installs.payload_waits.get(id).unwrap();
    assert_eq!(job["state"], "waiting");
    assert_eq!(job["waiting_for"], "install");
    assert!(loader.payloads(0).is_empty());
    let (_, second) = lock(&STATE).take().unwrap();
    installs.jobs.finish(&second);
    assert_eq!(over(&installs, id).await["state"], "sent");
    assert_eq!(loader.payloads(1), [ELF]);
    assert_eq!(LOOKS.load(Ordering::SeqCst), 2, "every check ran again");
}

/// Two for one console: the second's checks begin when the first is over.
#[tokio::test(start_paused = true)]
async fn two_for_one_console_go_one_after_the_other() {
    static INSIDE: AtomicUsize = AtomicUsize::new(0);
    static MOST: AtomicUsize = AtomicUsize::new(0);
    let Some(loader) = Loader::start("127.0.14.6") else {
        return;
    };
    let order = || {
        let mut order = loader.order();
        // Not a loader's: its lock alone would keep them apart.
        order.to_loader = false;
        order.checks.resting = |_| {
            MOST.fetch_max(INSIDE.fetch_add(1, Ordering::SeqCst) + 1, Ordering::SeqCst);
            std::thread::sleep(Duration::from_millis(50));
            INSIDE.fetch_sub(1, Ordering::SeqCst);
            false
        };
        order
    };
    let (installs, install, first) = begin(order());
    let (second, _) = start(&installs, order()).unwrap();
    installs.jobs.finish(&install);
    assert_eq!(over(&installs, first).await["state"], "sent");
    assert_eq!(over(&installs, second).await["state"], "sent");
    assert_eq!(MOST.load(Ordering::SeqCst), 1);
    assert_eq!(loader.payloads(2).len(), 2);
}

/// What the checks say right before the send ends the job, and nothing reaches the loader.
#[tokio::test(start_paused = true)]
async fn each_check_can_end_it() {
    let Some(loader) = Loader::start("127.0.14.7") else {
        return;
    };
    type Change = fn(&mut Order);
    let cases: [(Change, &str, &str); 8] = [
        (|o| o.checks.resting = |_| true, "failed", "console_resting"),
        (
            |o| o.checks.away = |_| Some("away".into()),
            "failed",
            "tailnet_away",
        ),
        (
            |o| o.checks.loader = |_, _| healthy(Health::Stuck),
            "failed",
            "loader_stuck",
        ),
        (
            |o| o.only_if_running = Some("PPSA09999".into()),
            "cancelled",
            "game_not_running",
        ),
        (
            |o| {
                o.only_if_running = Some("PPSA01234".into());
                o.checks.running = |_| Err("no answer".into());
            },
            "failed",
            "running_game_unknown",
        ),
        (
            |o| o.source = Source::Image(b"\x7fELF PS5UPLOAD_HELPER_VERSION=13.0.9;".to_vec()),
            "failed",
            "payload_is_helper",
        ),
        (
            |o| o.source = Source::OnConsole("/data/menu.elf".into()),
            "failed",
            "payload_unreadable",
        ),
        (
            // Nothing listens there.
            |o| (o.host, o.port) = ("127.0.14.11".into(), 1),
            "failed",
            "loader_unreachable",
        ),
    ];
    for (change, state, reason) in cases {
        let mut order = loader.order();
        change(&mut order);
        let installs = PkgInstallStateHandle::default();
        let (id, _) = start(&installs, order).unwrap();
        let job = over(&installs, id).await;
        assert_eq!(job["state"], state, "{job}");
        assert_eq!(job["error_reason"], reason, "{job}");
        assert_eq!(job["status"], "failed");
    }
    assert!(loader.payloads(0).is_empty());

    let mut order = loader.order();
    order.only_if_running = Some("PPSA01234".into());
    let installs = PkgInstallStateHandle::default();
    let (id, _) = start(&installs, order).unwrap();
    assert_eq!(over(&installs, id).await["state"], "sent");
}

#[tokio::test(start_paused = true)]
async fn a_loader_in_use_is_waited_for() {
    let Some(loader) = Loader::start("127.0.14.8") else {
        return;
    };
    let in_use = crate::elfldr_guard::loader_lock(loader.host);
    let (held, is_held) = std::sync::mpsc::channel::<()>();
    let (free, freed) = std::sync::mpsc::channel::<()>();
    let holder = std::thread::spawn(move || {
        let _held = in_use.lock().unwrap();
        held.send(()).unwrap();
        let _ = freed.recv();
    });
    is_held.recv().unwrap();
    let installs = PkgInstallStateHandle::default();
    let (id, _) = start(&installs, loader.order()).unwrap();
    for_state_waiting_for(&installs, id, "loader").await;
    free.send(()).unwrap();
    holder.join().unwrap();
    assert_eq!(over(&installs, id).await["state"], "sent");
}

async fn for_state_waiting_for(installs: &PkgInstallStateHandle, id: Uuid, what: &str) {
    while for_state(installs, id, "waiting").await["waiting_for"] != what {
        tokio::time::sleep(Duration::from_millis(5)).await;
    }
}

/// The loader takes the connection and resets it in the middle: nobody knows what runs, and
/// nothing is sent a second time.
#[tokio::test(start_paused = true)]
async fn a_send_that_breaks_is_unknown_and_not_made_again() {
    let host = "127.0.14.9";
    let Ok(l) = TcpListener::bind((host, 0)) else {
        return;
    };
    let port = l.local_addr().unwrap().port();
    let connections = Arc::new(AtomicUsize::new(0));
    let count = connections.clone();
    std::thread::spawn(move || {
        for c in l.incoming() {
            count.fetch_add(1, Ordering::SeqCst);
            let mut c = c.unwrap();
            let _ = c.read(&mut [0u8; 16]);
            pl::abort_with_rst(&c);
        }
    });
    let mut order = order(host, port);
    // More than the sockets hold, so the write meets the reset.
    let mut image = ELF.to_vec();
    image.resize(64 * 1024 * 1024, 0);
    order.source = Source::Image(image);
    let (installs, install, id) = begin(order);
    installs.jobs.finish(&install);
    let job = over(&installs, id).await;
    assert_eq!(job["state"], "unknown", "{job}");
    assert_eq!(job["status"], "failed");
    assert_eq!(job["error_reason"], "outcome_unknown");
    tokio::time::sleep(Duration::from_secs(3600)).await;
    assert_eq!(connections.load(Ordering::SeqCst), 1);
}

/// Cancel and the expiry come too late once the send began: the job ends as the send does.
#[tokio::test(start_paused = true)]
async fn a_send_that_began_is_not_cancelled() {
    let host = "127.0.14.10";
    let Ok(l) = TcpListener::bind((host, 0)) else {
        return;
    };
    let mut order = order(host, l.local_addr().unwrap().port());
    let mut image = ELF.to_vec();
    image.resize(64 * 1024 * 1024, 0);
    let size = image.len();
    order.source = Source::Image(image);
    let (read, go) = std::sync::mpsc::channel::<()>();
    let reader = std::thread::spawn(move || {
        let (mut c, _) = l.accept().unwrap();
        go.recv().unwrap();
        let mut image = Vec::new();
        c.read_to_end(&mut image).unwrap();
        image.len()
    });
    let (installs, install, id) = begin(order);
    installs.jobs.finish(&install);
    for_state(&installs, id, "sending").await;
    assert_eq!(installs.payload_waits.cancel(id), Some(false));
    assert!(!expire(&installs.payload_waits, id));
    read.send(()).unwrap();
    assert_eq!(over(&installs, id).await["state"], "sent");
    assert_eq!(reader.join().unwrap(), size);
}

/// A check that panics ends the job instead of leaving it waiting for ever.
#[tokio::test(start_paused = true)]
async fn a_broken_task_ends_its_job() {
    let mut order = order("192.0.2.14", 1);
    order.checks.resting = |_| panic!("a broken check");
    let installs = PkgInstallStateHandle::default();
    let (id, _) = start(&installs, order).unwrap();
    assert_eq!(over(&installs, id).await["error_reason"], "internal");
}

#[tokio::test(start_paused = true)]
async fn only_so_many_wait_and_only_so_many_are_remembered() {
    let (installs, _, first) = begin(order("192.0.2.15", 1));
    for _ in 1..MAX_WAITING {
        start(&installs, order("192.0.2.15", 1)).unwrap();
    }
    assert!(start(&installs, order("192.0.2.15", 1)).is_none());
    installs.payload_waits.cancel(first);
    for _ in 0..KEEP_ENDED + 10 {
        let (id, _) = start(&installs, order("192.0.2.15", 1)).unwrap();
        installs.payload_waits.cancel(id);
    }
    let rows = installs.payload_waits.rows();
    let waiting = rows.iter().filter(|r| r.2["status"] == "running").count();
    assert_eq!(waiting, MAX_WAITING - 1);
    assert!(rows.len() <= MAX_WAITING + KEEP_ENDED);
}

/// The engine's routes, with an install running on `host`.
fn app(host: &str) -> (axum::Router, PkgInstallStateHandle, String) {
    let installs = PkgInstallStateHandle::default();
    let install = installs.jobs.begin(host).unwrap();
    let (events_tx, _) = tokio::sync::broadcast::channel(64);
    let app = crate::build_app(
        crate::AppState {
            jobs: Default::default(),
            default_ps5_addr: "192.0.2.1".into(),
            events_tx,
        },
        installs.clone(),
        crate::LoopbackGuardConfig {
            allowed_ips: Vec::new().into(),
        },
        "",
    );
    (app, installs, install)
}

async fn call(app: &axum::Router, method: &str, path: &str, body: Value) -> (u16, Value) {
    call_with(
        app,
        method,
        path,
        "application/json",
        body.to_string().into(),
    )
    .await
}

async fn call_with(
    app: &axum::Router,
    method: &str,
    path: &str,
    content: &str,
    body: Vec<u8>,
) -> (u16, Value) {
    use tower::ServiceExt;
    let peer: std::net::SocketAddr = "127.0.0.1:50000".parse().unwrap();
    let mut request = axum::http::Request::builder()
        .method(method)
        .uri(path)
        .header("host", "127.0.0.1:19113")
        .header("content-type", content)
        .body(axum::body::Body::from(body))
        .unwrap();
    request
        .extensions_mut()
        .insert(axum::extract::ConnectInfo(peer));
    let reply = app.clone().oneshot(request).await.unwrap();
    let status = reply.status().as_u16();
    let bytes = axum::body::to_bytes(reply.into_body(), 1 << 20)
        .await
        .unwrap();
    (status, serde_json::from_slice(&bytes).unwrap())
}

#[tokio::test]
async fn the_route_answers_with_a_job_the_jobs_api_knows() {
    let host = "192.0.2.16";
    let dir = crate::test_tmp::temp_path(format!("ps5upload-wait-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    let file = dir.join("menu.elf");
    std::fs::write(&file, ELF).unwrap();
    let (app, installs, _) = app(host);
    let send = "/api/payload/send";

    // As ever without the option.
    let plain = json!({"host": host, "path": file});
    let (status, answer) = call(&app, "POST", send, plain).await;
    assert_eq!(
        (status, &answer["error"]),
        (409, &json!("pkg_install_busy"))
    );
    assert!(installs.payload_waits.rows().is_empty());

    let wait = json!({"host": host, "path": file, "wait_for_install": true, "wait_s": 600,
                      "only_if_running": "ppsa01234"});
    let (status, answer) = call(&app, "POST", send, wait).await;
    assert_eq!(status, 202, "{answer}");
    assert_eq!(answer["sent"], false);
    assert_eq!(answer["job"]["state"], "waiting");
    let id = answer["job_id"].as_str().unwrap().to_string();

    let (_, rows) = call(&app, "GET", "/api/jobs", Value::Null).await;
    let row = rows.as_array().unwrap().iter().find(|r| r["job_id"] == *id);
    let row = row.expect("the job is listed");
    assert_eq!(row["kind"], "payload");
    assert_eq!(row["status"], "running");
    let since = row["seq"].as_u64().unwrap();
    assert!(since > 0);

    let path = format!("/api/jobs/{id}");
    let (status, job) = call(&app, "GET", &path, Value::Null).await;
    assert_eq!(status, 200);
    assert_eq!(job["status"], "running");
    assert_eq!(job["waiting_for"], "install");
    assert_eq!(job["payload"], "menu.elf");
    assert_eq!(job["only_if_running"], "PPSA01234");
    let (started, expires) = (&job["started_at_ms"], &job["expires_at_ms"]);
    assert_eq!(
        expires.as_u64().unwrap() - started.as_u64().unwrap(),
        600_000
    );

    let (_, answer) = call(&app, "POST", &format!("{path}/cancel"), Value::Null).await;
    assert_eq!(answer["cancelled"], true);
    let (_, answer) = call(&app, "POST", &format!("{path}/cancel"), Value::Null).await;
    assert_eq!(answer["cancelled"], false);
    let changed = format!("/api/jobs?since_seq={since}");
    let (_, rows) = call(&app, "GET", &changed, Value::Null).await;
    let row = rows.as_array().unwrap().iter().find(|r| r["job_id"] == *id);
    assert_eq!(row.expect("a change is found")["job"]["state"], "cancelled");
    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn the_route_refuses_what_can_not_wait() {
    let host = "192.0.2.17";
    let dir = crate::test_tmp::temp_path(format!("ps5upload-wait2-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    let write = |name: &str, bytes: &[u8]| {
        let file = dir.join(name);
        std::fs::write(&file, bytes).unwrap();
        file
    };
    let menu = write("menu.elf", ELF);
    let text = write("text.elf", b"not a program");
    let helper = write(
        "renamed.elf",
        b"\x7fELF\x02\x01\x01 x PS5UPLOAD_HELPER_VERSION=13.0.9;",
    );
    let (app, installs, _) = app(host);
    for (body, status, error) in [
        (json!({"path": helper}), 409, "helper_never_waits"),
        (json!({"bundled": true}), 409, "helper_never_waits"),
        (json!({"path": menu, "wait_s": 0}), 400, "wait_s must"),
        (json!({"path": menu, "wait_s": 999_999}), 400, "wait_s must"),
        (
            json!({"path": menu, "only_if_running": ""}),
            400,
            "only_if_running must",
        ),
        // Sent whatever runs, if the option were ignored.
        (
            json!({"path": menu, "only_if_running": "PPSA01234", "wait_for_install": false}),
            400,
            "wait_s and only_if_running go with",
        ),
        (json!({"path": text}), 400, "That file is not an ELF"),
        (json!({"path": dir.join("gone.elf")}), 502, "open "),
        (
            json!({"console_path": "/data/a.pkg"}),
            400,
            "console_path must",
        ),
    ] {
        let mut asked = json!({"host": host, "wait_for_install": true});
        for (name, value) in body.as_object().unwrap() {
            asked[name] = value.clone();
        }
        let (got, answer) = call(&app, "POST", "/api/payload/send", asked).await;
        assert_eq!(got, status, "{body}: {answer}");
        let said = answer["error"].as_str().unwrap();
        assert!(said.starts_with(error), "{body}: {answer}");
    }
    assert!(installs.payload_waits.rows().is_empty());
    let _ = std::fs::remove_dir_all(&dir);
}

/// The bytes form takes the same options from the query.
#[tokio::test]
async fn a_file_from_a_browser_can_wait() {
    let (app, installs, _) = app("192.0.2.18");
    let path = "/api/payload/send?host=192.0.2.18&wait_for_install=true&wait_s=60";
    let bytes = "application/octet-stream";
    let (status, answer) = call_with(&app, "POST", path, bytes, ELF.to_vec()).await;
    assert_eq!(status, 202, "{answer}");
    assert_eq!(answer["job"]["waiting_for"], "install");
    let helper = b"\x7fELF PS5UPLOAD_HELPER_VERSION=13.0.9;".to_vec();
    let (status, answer) = call_with(&app, "POST", path, bytes, helper).await;
    assert_eq!(status, 409);
    assert_eq!(answer["error"], "helper_never_waits");
    assert_eq!(installs.payload_waits.rows().len(), 1);
}

/// A stopped install frees its slot while Sony's call still runs on the PS5.
#[tokio::test(start_paused = true)]
async fn a_call_a_stopped_install_left_behind_is_waited_for() {
    let Some(loader) = Loader::start("127.0.14.21") else {
        return;
    };
    let (installs, install, id) = begin(loader.order());
    let left_behind = installs.abandoned.begin(loader.host);
    installs.jobs.finish(&install);
    tokio::time::sleep(Duration::from_secs(30)).await;
    let job = installs.payload_waits.get(id).unwrap();
    assert_eq!(job["state"], "waiting", "{job}");
    assert_eq!(job["waiting_for"], "install");
    assert!(loader.payloads(0).is_empty());
    drop(left_behind);
    assert_eq!(over(&installs, id).await["state"], "sent");
    assert_eq!(loader.payloads(1), [ELF]);
}

/// A sleeping computer stops the timers and not the clock: the job is over by the clock.
#[tokio::test(start_paused = true)]
async fn the_clock_ends_it_when_the_timers_stood_still() {
    let (installs, install, id) = begin(order("192.0.2.21", 1));
    let (late, _) = start(&installs, order("192.0.2.21", 1)).unwrap();
    for id in [id, late] {
        let mut jobs = lock(&installs.payload_waits.jobs);
        let job = jobs.get_mut(&id).unwrap();
        job.deadline += Duration::from_secs(3600);
        job.expires_at_ms = crate::now_ms() - 1;
    }
    // Free at the very moment it wakes: still too late.
    installs.jobs.finish(&install);
    assert!(!installs.payload_waits.claim(id));
    tokio::time::sleep(LOOK * 2).await;
    for id in [id, late] {
        assert_eq!(installs.payload_waits.get(id).unwrap()["state"], "expired");
    }
}

/// A clock set back gives it no more time than it asked for.
#[tokio::test(start_paused = true)]
async fn a_clock_set_back_does_not_lengthen_the_wait() {
    let (installs, _, id) = begin(order("192.0.2.22", 1));
    lock(&installs.payload_waits.jobs)
        .get_mut(&id)
        .unwrap()
        .expires_at_ms += 24 * 3600 * 1000;
    tokio::time::sleep(Duration::from_secs(61)).await;
    assert_eq!(installs.payload_waits.get(id).unwrap()["state"], "expired");
}

#[test]
fn one_address_has_one_spelling() {
    for here in [
        "localhost",
        "127.0.0.1",
        "::1",
        "[::1]:9120",
        "::ffff:127.0.0.1",
    ] {
        assert_eq!(plain(here), "127.0.0.1", "{here}");
    }
    assert_eq!(plain("FE80:0::1"), plain("fe80::1"));
    assert_eq!(plain("PS5.local:9120"), "ps5.local");
    assert_ne!(plain("192.0.2.1"), plain("192.0.2.2"));
}

/// An install at another address of the same PS5 counts; another PS5's does not. Each address is
/// asked about once.
#[tokio::test(start_paused = true)]
async fn an_install_at_another_address_of_this_ps5_is_waited_for() {
    static ASKED: AtomicUsize = AtomicUsize::new(0);
    let Some(loader) = Loader::start("127.0.14.22") else {
        return;
    };
    let mut order = loader.order();
    order.checks.same = |other, _| {
        ASKED.fetch_add(1, Ordering::SeqCst);
        Box::pin(async move { other == "192.0.2.23" })
    };
    let installs = PkgInstallStateHandle::default();
    let here = installs.jobs.begin("192.0.2.23").unwrap();
    installs.jobs.begin("192.0.2.24").unwrap();
    let (id, _) = start(&installs, order).unwrap();
    tokio::time::sleep(Duration::from_secs(30)).await;
    let job = installs.payload_waits.get(id).unwrap();
    assert_eq!(job["waiting_for"], "install", "{job}");
    assert_eq!(ASKED.load(Ordering::SeqCst), 2);
    installs.jobs.finish(&here);
    assert_eq!(over(&installs, id).await["state"], "sent");
    assert_eq!(ASKED.load(Ordering::SeqCst), 2);
}

/// A listener that reads until the sender closes answers no check, and takes a payload all the
/// same. It is sent to when the PS5 says that no elfldr runs there.
#[tokio::test(start_paused = true)]
async fn a_loader_that_reads_to_the_end_gets_its_payload() {
    let host = "127.0.14.23";
    let Ok(l) = TcpListener::bind((host, 0)) else {
        return;
    };
    let port = l.local_addr().unwrap().port();
    let got: Arc<Mutex<Vec<Vec<u8>>>> = Arc::default();
    let into = got.clone();
    std::thread::spawn(move || {
        for c in l.incoming() {
            let mut image = Vec::new();
            // The check ends with a reset: nothing to run.
            if c.unwrap().read_to_end(&mut image).is_ok() {
                lock(&into).push(image);
            }
        }
    });
    let check = |host: &str, port| {
        let (connect, reply) = (Duration::from_secs(5), Duration::from_millis(100));
        healthy(crate::elfldr_guard::probe(host, port, connect, reply))
    };
    for (hangs, state) in [
        (Some(true), "failed"),
        (None, "failed"),
        (Some(false), "sent"),
    ] {
        let mut order = order(host, port);
        order.checks.loader = check;
        order.checks.hangs = match hangs {
            Some(true) => |_| Some(true),
            Some(false) => |_| Some(false),
            None => |_| None,
        };
        let installs = PkgInstallStateHandle::default();
        let (id, _) = start(&installs, order).unwrap();
        let job = over(&installs, id).await;
        assert_eq!(job["state"], state, "{hangs:?}: {job}");
        if state == "failed" {
            assert_eq!(job["error_reason"], "loader_stuck");
        }
    }
    for _ in 0..500 {
        if !lock(&got).is_empty() {
            break;
        }
        std::thread::sleep(Duration::from_millis(10));
    }
    assert_eq!(*lock(&got), [ELF]);
}

#[tokio::test(start_paused = true)]
async fn the_waiting_files_share_a_limit() {
    let installs = PkgInstallStateHandle::default();
    installs.jobs.begin("192.0.2.25").unwrap();
    let sized = |bytes: u64| {
        let mut order = order("192.0.2.25", 1);
        // Zeroed memory that is never touched takes none.
        order.source = Source::Image(vec![0; bytes as usize]);
        order
    };
    let (big, _) = start(&installs, sized(MAX_KEPT / 2)).unwrap();
    assert!(start(&installs, sized(MAX_KEPT / 2)).is_some());
    assert!(start(&installs, sized(1)).is_none());
    installs.payload_waits.cancel(big);
    assert!(start(&installs, sized(1)).is_some());
}

/// The app doesn't shut the computer down, and a phone keeps its service, while one waits.
#[tokio::test]
async fn a_waiting_payload_is_known_as_work() {
    let host = "192.0.2.26";
    let (app, installs, _) = app(host);
    let (id, _) = start(&installs, order(host, 1)).unwrap();
    let id = id.to_string();
    let of = |list: &Value| {
        let rows = list.as_array().unwrap().iter();
        rows.filter(|r| r["id"] == *id).cloned().collect::<Vec<_>>()
    };
    let (_, work) = call(&app, "GET", "/api/at-work", Value::Null).await;
    assert_eq!(work["busy"], true);
    assert!(work["why"].as_array().unwrap().contains(&json!("payload")));
    let (_, activity) = call(&app, "GET", "/api/activity", Value::Null).await;
    let row = &of(&activity["active"])[0];
    assert_eq!(
        (&row["kind"], &row["label"]),
        (&json!("payload"), &json!("menu.elf"))
    );

    call(&app, "POST", &format!("/api/jobs/{id}/cancel"), Value::Null).await;
    let (_, work) = call(&app, "GET", "/api/at-work", Value::Null).await;
    assert!(!work["why"].as_array().unwrap().contains(&json!("payload")));
    let (_, activity) = call(&app, "GET", "/api/activity", Value::Null).await;
    assert!(of(&activity["active"]).is_empty());
    assert_eq!(of(&activity["finished"])[0]["cancelled"], true);
}

/// The options count in the address too when the body is JSON.
#[tokio::test]
async fn a_json_body_takes_the_options_of_the_query() {
    let host = "192.0.2.27";
    let dir = crate::test_tmp::temp_path(format!("ps5upload-wait3-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    let file = dir.join("menu.elf");
    std::fs::write(&file, ELF).unwrap();
    let (app, installs, _) = app(host);
    let send = |query: &str, more: Value| {
        let mut body = json!({"host": host, "path": file});
        for (name, value) in more.as_object().unwrap() {
            body[name] = value.clone();
        }
        let path = format!("/api/payload/send?{query}");
        let app = app.clone();
        async move { call(&app, "POST", &path, body).await }
    };
    let all = "wait_for_install=true&wait_s=60&only_if_running=ppsa01234";
    for (query, more) in [
        (all, json!({})),
        (
            "wait_s=60",
            json!({"wait_for_install": true, "only_if_running": "PPSA01234"}),
        ),
        (
            all,
            json!({"wait_for_install": true, "wait_s": 60, "only_if_running": "PPSA01234"}),
        ),
    ] {
        let (status, answer) = send(query, more).await;
        assert_eq!(status, 202, "{query}: {answer}");
        let job = &answer["job"];
        assert_eq!(job["only_if_running"], "PPSA01234");
        let waits = job["expires_at_ms"].as_u64().unwrap() - job["started_at_ms"].as_u64().unwrap();
        assert_eq!(waits, 60_000);
    }
    for (query, more) in [
        ("wait_for_install=true", json!({"wait_for_install": false})),
        ("wait_for_install=true&wait_s=60", json!({"wait_s": 61})),
        (all, json!({"only_if_running": "PPSA09999"})),
        ("only_if_running=PPSA01234", json!({})),
    ] {
        let (status, answer) = send(query, more).await;
        assert_eq!(status, 400, "{query}: {answer}");
    }
    assert_eq!(installs.payload_waits.rows().len(), 3);
    let _ = std::fs::remove_dir_all(&dir);
}

impl PayloadWaits {
    /// As if a job had waited for nothing it can see for long enough.
    pub(crate) fn tests_age_work(&self) {
        for job in lock(&self.jobs).values_mut() {
            job.work_until = Instant::now();
        }
    }
}

/// Waits in real time: the send runs on its own thread, and the paused clock stands still.
async fn until(what: &str, mut is: impl FnMut() -> bool) {
    for _ in 0..5_000 {
        if is() {
            return;
        }
        std::thread::sleep(Duration::from_millis(2));
        tokio::task::yield_now().await;
    }
    panic!("never: {what}");
}

fn waits_for(installs: &PkgInstallStateHandle, id: Uuid) -> Value {
    installs.payload_waits.get(id).unwrap()["waiting_for"].clone()
}

/// The loader's own port, closed: the send tries it again for seconds.
fn closed_loader(host: &str) -> Option<Order> {
    // macOS has only 127.0.0.1 on the loopback.
    TcpListener::bind((host, 0)).ok()?;
    let mut order = order(host, 9021);
    order.checks.loader = |_, _| healthy(Health::Absent);
    Some(order)
}

fn count_on(host: &str) -> Arc<AtomicUsize> {
    let l = TcpListener::bind((host, 9021)).unwrap();
    let count = Arc::new(AtomicUsize::new(0));
    let into = count.clone();
    std::thread::spawn(move || {
        for c in l.incoming() {
            let _ = std::io::copy(&mut c.unwrap(), &mut std::io::sink());
            into.fetch_add(1, Ordering::SeqCst);
        }
    });
    count
}

/// An install that begins while a closed loader is tried again does not get the payload.
#[tokio::test(start_paused = true)]
async fn an_install_that_starts_between_two_connects_is_waited_for() {
    let host = "127.0.14.24";
    let Some(order) = closed_loader(host) else {
        return;
    };
    let installs = PkgInstallStateHandle::default();
    let (id, _) = start(&installs, order).unwrap();
    until("a refused connect", || waits_for(&installs, id) == "loader").await;
    let install = installs.jobs.begin(host).unwrap();
    until("seen", || waits_for(&installs, id) == "install").await;
    let connections = count_on(host);
    tokio::time::sleep(Duration::from_secs(20)).await;
    assert_eq!(connections.load(Ordering::SeqCst), 0);
    installs.jobs.finish(&install);
    assert_eq!(over(&installs, id).await["state"], "sent");
    until("one send", || connections.load(Ordering::SeqCst) == 1).await;
}

#[tokio::test(start_paused = true)]
async fn a_cancel_between_two_connects_holds() {
    let host = "127.0.14.25";
    let Some(order) = closed_loader(host) else {
        return;
    };
    let installs = PkgInstallStateHandle::default();
    let (id, _) = start(&installs, order).unwrap();
    until("a refused connect", || waits_for(&installs, id) == "loader").await;
    until("a cancel that is taken", || {
        installs.payload_waits.cancel(id) == Some(true)
    })
    .await;
    let connections = count_on(host);
    // The closed loader is tried every half second.
    std::thread::sleep(Duration::from_millis(1200));
    assert_eq!(connections.load(Ordering::SeqCst), 0);
    assert_eq!(
        installs.payload_waits.get(id).unwrap()["state"],
        "cancelled"
    );
}

/// An install that ended without this engine knowing whether the PS5 is done may go on there. The
/// last one of the console decides.
#[tokio::test(start_paused = true)]
async fn an_install_with_an_unknown_end_sends_nothing() {
    use crate::install::status::{FailReason, Phase, Verdict};
    let Some(loader) = Loader::start("127.0.14.26") else {
        return;
    };
    let end = |installs: &PkgInstallStateHandle, job: &str, verdict, reason| {
        installs.jobs.update(job, |st| {
            st.phase = Phase::Failed;
            st.verdict = Some(verdict);
            st.reason = reason;
        });
        installs.jobs.finish(job);
    };
    for (verdict, reason, state) in [
        (Verdict::Failed, Some(FailReason::ReplyLost), "failed"),
        (Verdict::Failed, Some(FailReason::Stalled), "failed"),
        (Verdict::Unverified, None, "failed"),
        (Verdict::Failed, Some(FailReason::SonyRefused), "sent"),
    ] {
        let (installs, install, id) = begin(loader.order());
        end(&installs, &install, verdict, reason);
        let job = over(&installs, id).await;
        assert_eq!(job["state"], state, "{reason:?}: {job}");
        if state == "failed" {
            assert_eq!(job["error_reason"], "install_lost");
        }
    }
    assert_eq!(loader.payloads(1).len(), 1);

    let (installs, install, id) = begin(loader.order());
    end(
        &installs,
        &install,
        Verdict::Failed,
        Some(FailReason::ReplyLost),
    );
    // Begun before the job looks again, and newer by its time.
    let again = installs.jobs.begin(loader.host).unwrap();
    installs.jobs.update(&again, |st| {
        st.phase = Phase::Done;
        st.verdict = Some(Verdict::Installed);
    });
    installs.jobs.update(&install, |st| st.hint = None);
    installs.jobs.tests_date(&install, 1);
    installs.jobs.finish(&again);
    assert_eq!(over(&installs, id).await["state"], "sent");
}

/// An install the slots don't show: one still being checked, or one the helper makes by itself.
#[tokio::test(start_paused = true)]
async fn an_install_without_a_slot_is_waited_for() {
    let Some(loader) = Loader::start("127.0.14.27") else {
        return;
    };
    let installs = PkgInstallStateHandle::default();
    // A transfer there is no reason to wait.
    let _transfer = crate::helper_stop::enter(loader.host);
    let checking = crate::helper_stop::try_enter_installing(loader.host).unwrap();
    let (id, _) = start(&installs, loader.order()).unwrap();
    tokio::time::sleep(Duration::from_secs(20)).await;
    assert_eq!(waits_for(&installs, id), "install");
    assert!(loader.payloads(0).is_empty());
    drop(checking);
    assert_eq!(over(&installs, id).await["state"], "sent");
}

/// While it is sent the console counts as in use: no automation rests it, no helper is stopped.
#[tokio::test(start_paused = true)]
async fn the_console_is_in_use_during_the_send() {
    static BUSY: AtomicUsize = AtomicUsize::new(0);
    let Some(loader) = Loader::start("127.0.14.28") else {
        return;
    };
    let mut order = loader.order();
    order.checks.loader = |host, _| {
        BUSY.fetch_add(
            usize::from(crate::helper_stop::jobs_running(host)),
            Ordering::SeqCst,
        );
        healthy(Health::Healthy)
    };
    let installs = PkgInstallStateHandle::default();
    // Nor does it go while the helper is being stopped.
    let stopping = crate::helper_stop::begin_stopping(loader.host).unwrap();
    let (id, _) = start(&installs, order).unwrap();
    tokio::time::sleep(Duration::from_secs(10)).await;
    assert_eq!(waits_for(&installs, id), "loader");
    drop(stopping);
    assert_eq!(over(&installs, id).await["state"], "sent");
    assert_eq!(BUSY.load(Ordering::SeqCst), 1);
    assert!(!crate::helper_stop::is_busy(loader.host));
}

/// A name is the same in any capitals.
#[tokio::test(start_paused = true)]
async fn a_name_with_capitals_is_the_same_console() {
    let mut order = order("PS5-Wait.Invalid", 1);
    order.checks.same = |_, _| panic!("nothing to ask");
    let installs = PkgInstallStateHandle::default();
    installs.jobs.begin("ps5-wait.INVALID:9120").unwrap();
    let (id, job) = start(&installs, order).unwrap();
    assert_eq!(job["waiting_for"], "install");
    tokio::time::sleep(Duration::from_secs(10)).await;
    assert_eq!(installs.payload_waits.get(id).unwrap()["state"], "waiting");
}

/// It keeps the computer awake while its console installs, and a while after.
#[tokio::test(start_paused = true)]
async fn it_is_work_only_while_something_installs() {
    let (installs, _, id) = begin(order("192.0.2.28", 1));
    let waits = &installs.payload_waits;
    waits.tests_age_work();
    assert!(waits.activity().is_empty());
    tokio::time::sleep(LOOK * 2).await;
    assert_eq!(waits.activity().len(), 1, "an install runs");
    assert_eq!(waits.get(id).unwrap()["state"], "waiting");
}

/// The install route checks for seconds before its install has a slot.
#[tokio::test]
async fn an_install_request_counts_from_its_start() {
    let installs = PkgInstallStateHandle::default();
    let host = "192.0.2.29";
    let request = json!({"ps5_addr": host, "source": {"console_path": "/data/one.pkg"}});
    let request = serde_json::from_value(request).unwrap();
    let handler = crate::install::install_handler(
        axum::extract::State(installs.clone()),
        axum::Json(request),
    );
    // Kept after the look: dropping the request ends what it marks.
    tokio::pin!(handler);
    tokio::select! {
        biased;
        _ = &mut handler => panic!("it answers after its checks"),
        _ = std::future::ready(()) => {}
    }
    assert!(!installs.jobs.active_for(host));
    assert!(crate::helper_stop::installing().contains(&host.to_string()));
}
