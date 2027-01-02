//! Lists of links as the engine works through them, against a scripted console and link server.
//! The console's queue in between is the real one.

use crate::archive_links::{router, ArchiveLinks};
use crate::queue_api::{self, QueueState, Timing};
use axum::{
    body::{to_bytes, Body},
    extract::{Path, Query, State},
    http::{header, Method, Request, StatusCode},
    routing::{get, post},
    Json, Router,
};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tower::ServiceExt;

const FAST: Timing = Timing {
    tick: Duration::from_millis(5),
    settle: Duration::from_millis(5),
};
const CONSOLE: &str = "192.0.2.77";
const SECRET: &str = "token=S3CRETS3CRET";

/// What the scripted engine routes did and what they answer.
#[derive(Default)]
struct World {
    /// Every start: a link's file, an unpack's archive, an install's package.
    log: Vec<String>,
    /// download id → its status.
    downloads: HashMap<String, Value>,
    /// Downloads stay unfinished until a test ends them.
    hold_downloads: bool,
    /// Link files that fail, and how often.
    broken: HashMap<String, usize>,
    jobs: HashMap<String, Value>,
    /// Jobs stay running.
    hold_jobs: bool,
    /// Packages whose install fails.
    bad: Vec<String>,
    password: Option<String>,
    room: Option<u64>,
    deleted: Vec<String>,
    /// Where the downloads land, when a test put real files there.
    folder: Option<PathBuf>,
    /// The packages of the archive, when not the usual two.
    names: Vec<String>,
    /// The PS5 takes no package out of an archive.
    refuses_in_place: bool,
    /// The packages of each archive, by its file's name, in a list with more than one.
    contents: HashMap<String, Vec<String>>,
    /// Packages without a header of their own where they were unpacked to: later parts of a set.
    headless: Vec<String>,
    /// As a PS4 does: an update is refused while its game is not installed.
    ps4: bool,
    /// As a PS5 does: an update installs without its game, and the game after it is refused, as
    /// it would erase what is there.
    ps5: bool,
    /// What was installed: the title, and whether it was an update.
    installed: Vec<(String, bool)>,
    /// Starts of a download that find another one writing its file: how many more, and that
    /// one's id.
    busy: HashMap<String, (usize, String)>,
    /// What a download's cancel was asked with.
    cancels: Vec<Value>,
    /// The folders that were made on the console.
    made: Vec<String>,
    /// The console's other drives, each with its free bytes.
    drives: Vec<(String, u64)>,
    /// How often an archive was opened without its password, or with another one.
    locked_out: usize,
    /// The passwords the unpacks were asked with.
    unpacked_with: Vec<Value>,
    /// What the unpacks were asked to keep of their archive.
    unpacked_keeping: Vec<Value>,
    /// Raw bodies passed to `/api/pkg/remote/download/start`.
    download_starts: Vec<Value>,
}

type W = State<Arc<Mutex<World>>>;

async fn download_start(State(w): W, Json(b): Json<Value>) -> (StatusCode, Json<Value>) {
    let mut w = w.lock().unwrap();
    w.download_starts.push(b.clone());
    let url = b["url"].as_str().unwrap();
    assert!(url.contains(SECRET), "the whole link is what is fetched");
    let file = url.rsplit('/').next().unwrap();
    let file = file.split('?').next().unwrap().to_string();
    w.log.push(format!("get {file}"));
    if let Some((left, other)) = w.busy.get_mut(&file).filter(|(n, _)| *n > 0) {
        *left -= 1;
        let e = json!({ "error": format!("/dl/{file} is already being downloaded."), "download_id": other });
        return (StatusCode::CONFLICT, Json(e));
    }
    if let Some(left) = w.broken.get_mut(&file).filter(|n| **n > 0) {
        *left -= 1;
        let e = format!("could not reach {url}: refused");
        return (StatusCode::BAD_REQUEST, Json(json!({ "error": e })));
    }
    let done = !w.hold_downloads;
    let at = match &w.folder {
        Some(d) => d.join(&file).to_string_lossy().into_owned(),
        None => format!("/dl/{file}"),
    };
    let state = json!({ "path": at, "written": 5, "total": 10, "done": done });
    w.downloads.insert(file.clone(), state);
    (StatusCode::OK, Json(json!({ "download_id": file })))
}

async fn download_status(
    State(w): W,
    Query(q): Query<HashMap<String, String>>,
) -> (StatusCode, Json<Value>) {
    match w.lock().unwrap().downloads.get(&q["id"]) {
        Some(d) => (StatusCode::OK, Json(d.clone())),
        None => (StatusCode::NOT_FOUND, Json(json!({ "error": "gone" }))),
    }
}

async fn download_cancel(State(w): W, Json(b): Json<Value>) -> Json<Value> {
    let mut w = w.lock().unwrap();
    w.cancels.push(b.clone());
    if let Some(d) = w.downloads.get_mut(b["id"].as_str().unwrap()) {
        d["cancelled"] = json!(true);
    }
    Json(json!({}))
}

async fn packages(State(w): W, Json(b): Json<Value>) -> (StatusCode, Json<Value>) {
    let want = w.lock().unwrap().password.clone();
    if want.is_some() && b["password"].as_str() != want.as_deref() {
        w.lock().unwrap().locked_out += 1;
        let e = json!({ "error": "rar_password_required" });
        return (StatusCode::BAD_REQUEST, Json(e));
    }
    let archive = b["archive_path"].as_str().unwrap_or("");
    let archive = archive.rsplit('/').next().unwrap_or("");
    let names = {
        let w = w.lock().unwrap();
        w.contents.get(archive).unwrap_or(&w.names).clone()
    };
    if !names.is_empty() {
        let list: Vec<Value> = names
            .iter()
            .map(|n| json!({ "path": n, "size": 100 }))
            .collect();
        return (StatusCode::OK, Json(json!({ "packages": list })));
    }
    // In the order a wrong run would install them: the update first.
    let list = json!({ "packages": [
        { "path": "a-update.pkg", "size": 100 }, { "path": "b-game.pkg", "size": 1000 },
    ]});
    (StatusCode::OK, Json(list))
}

fn job(w: &mut World, what: String, state: Value) -> String {
    w.log.push(what);
    let id = format!("job-{}", w.jobs.len());
    let state = if w.hold_jobs {
        json!({ "status": "running", "phase": "deliver" })
    } else {
        state
    };
    w.jobs.insert(id.clone(), state);
    id
}

async fn unpack(State(w): W, Json(b): Json<Value>) -> Json<Value> {
    let mut w = w.lock().unwrap();
    let archive = b["archive_path"].as_str().or(b["zip_path"].as_str());
    let what = format!("unpack {}", archive.unwrap());
    w.unpacked_with.push(b["password"].clone());
    w.unpacked_keeping.push(b["excludes"].clone());
    let end = if w.password.is_some() && b["password"].as_str() != w.password.as_deref() {
        w.locked_out += 1;
        json!({ "status": "failed", "error": "rar_password_wrong" })
    } else {
        json!({ "status": "done" })
    };
    Json(json!({ "job_id": job(&mut w, what, end) }))
}

/// The title a scripted package is of, and whether it is an update: from its name.
fn what_is(name: &str) -> (&'static str, bool) {
    let title = if name.contains("two") {
        "CUSA00002"
    } else {
        "CUSA00001"
    };
    (title, name.contains("update"))
}

async fn install(State(w): W, Json(b): Json<Value>) -> Json<Value> {
    let mut w = w.lock().unwrap();
    let s = &b["source"];
    let mut in_place = false;
    let path = if let Some(at) = s["remote"]["path"].as_str() {
        assert_eq!(s["remote"]["connection"], "@archive");
        in_place = true;
        let at = format!("remote://@archive/{at}");
        crate::archive_slices::parse_remote(&at).unwrap().1
    } else {
        let path = s["console_path"].as_str().or(s["host_file"].as_str());
        path.unwrap().to_string()
    };
    let name = path.rsplit('/').next().unwrap().to_string();
    let how = if in_place {
        "install in place"
    } else {
        "install"
    };
    let (title, update) = what_is(&name);
    let has = |w: &World, update: bool| w.installed.contains(&(title.to_string(), update));
    let end = if in_place && w.refuses_in_place {
        // The PS5 never fetched it: it can't reach this computer.
        json!({ "status": "x", "phase": "failed", "reason": "stream_unreachable", "hint": "no way back" })
    } else if w.bad.contains(&name) {
        json!({ "status": "x", "phase": "failed", "reason": "no", "hint": "it broke" })
    } else if w.ps4 && update && !has(&w, false) {
        json!({ "status": "x", "phase": "failed", "reason": "base_missing", "hint": "the game is not installed" })
    } else if w.ps5 && !update && has(&w, true) {
        json!({ "status": "x", "phase": "failed", "reason": "destructive_guard", "hint": "this would erase it" })
    } else {
        w.installed.push((title.to_string(), update));
        json!({ "status": "x", "phase": "done", "verdict": "installed" })
    };
    Json(json!({ "job": job(&mut w, format!("{how} {name}"), end) }))
}

/// A package in parts: the route answers when the PS5 is done with it.
async fn install_parts(State(w): W, Json(b): Json<Value>) -> (StatusCode, Json<Value>) {
    let mut w = w.lock().unwrap();
    let path = b["path"].as_str().unwrap().to_string();
    let name = path.rsplit('/').next().unwrap().to_string();
    w.log.push(format!("install parts {name}"));
    if w.bad.contains(&name) {
        let e = format!("payload rejected PKG_INSTALL({path}): pkg_part_missing: Game_2.pkg");
        return (StatusCode::BAD_GATEWAY, Json(json!({ "error": e })));
    }
    let done = json!({ "ok": true, "verdict": "installed", "title_id": "CUSA00001" });
    (StatusCode::OK, Json(done))
}

async fn job_state(State(w): W, Path(id): Path<String>) -> (StatusCode, Json<Value>) {
    match w.lock().unwrap().jobs.get(&id) {
        Some(j) => (StatusCode::OK, Json(j.clone())),
        None => (StatusCode::NOT_FOUND, Json(json!({}))),
    }
}

async fn job_cancel(State(w): W, Path(id): Path<String>) -> Json<Value> {
    let state = json!({ "status": "failed", "error": "transfer_cancelled" });
    w.lock().unwrap().jobs.insert(id, state);
    Json(json!({}))
}

async fn probe(State(w): W, Json(b): Json<Value>) -> (StatusCode, Json<Value>) {
    let path = b["path"].as_str().unwrap();
    let name = path.rsplit('/').next().unwrap();
    if w.lock().unwrap().headless.iter().any(|n| n == name) {
        let e = "that file does not look like a PS4/PS5 package (no readable PKG header)";
        return (StatusCode::BAD_GATEWAY, Json(json!({ "error": e })));
    }
    let (title, update) = what_is(name);
    let category = if update { "gp" } else { "gd" };
    let what = json!({ "category": category, "title_id": title, "app_ver": "01.00" });
    (StatusCode::OK, Json(what))
}

async fn volumes(State(w): W) -> Json<Value> {
    let w = w.lock().unwrap();
    let mut all = vec![json!({ "path": "/user", "allocatable_bytes": w.room.unwrap_or(1 << 40) })];
    for (path, room) in &w.drives {
        all.push(json!({ "path": path, "allocatable_bytes": room, "writable": true }));
    }
    Json(json!({ "volumes": all }))
}

async fn mkdir(State(w): W, Json(b): Json<Value>) -> Json<Value> {
    let path = b["path"].as_str().unwrap().to_string();
    w.lock().unwrap().made.push(path);
    Json(json!({}))
}

async fn delete(State(w): W, Json(b): Json<Value>) -> Json<Value> {
    let path = b["path"].as_str().unwrap().to_string();
    w.lock().unwrap().deleted.push(path);
    Json(json!({}))
}

struct Engine {
    app: Router,
    world: Arc<Mutex<World>>,
    on: Arc<AtomicBool>,
    /// The archive passwords this engine has saved.
    saved: crate::archive_passwords::Saved,
    links: ArchiveLinks,
}

/// An engine whose files are in `dir`.
fn engine(dir: &std::path::Path, world: &Arc<Mutex<World>>, on: bool) -> Engine {
    let on = Arc::new(AtomicBool::new(on));
    let queue = QueueState::for_test(Some(dir.join("engine-queue.json")), on.clone(), FAST);
    let links = ArchiveLinks::new(Some(dir.join("archive-links.json")), queue.clone());
    queue.set_links(links.clone());
    let saved = crate::archive_passwords::Saved::new(Some(dir.join("archive-passwords.json")));
    links.set_passwords(saved.clone());
    let app = Router::new()
        .route("/api/pkg/remote/download/start", post(download_start))
        .route("/api/pkg/remote/download/status", get(download_status))
        .route("/api/pkg/remote/download/cancel", post(download_cancel))
        .route("/api/rar/packages", post(packages))
        .route("/api/transfer/rar", post(unpack))
        .route("/api/transfer/zip", post(unpack))
        .route("/api/pkg/install", post(install))
        .route("/api/pkg/install-parts", post(install_parts))
        .route("/api/jobs/{id}", get(job_state))
        .route("/api/jobs/{id}/cancel", post(job_cancel))
        .route("/api/pkg/console-probe", post(probe))
        .route("/api/ps5/volumes", get(volumes))
        .route("/api/ps5/fs/mkdir", post(mkdir))
        .route("/api/ps5/fs/delete", post(delete))
        .with_state(world.clone())
        .merge(queue_api::router(queue.clone()))
        .merge(router(links.clone()))
        .merge(crate::archive_passwords::router(saved.clone()));
    queue.attach(app.clone(), Default::default());
    links.start();
    Engine {
        app,
        world: world.clone(),
        on,
        saved,
        links,
    }
}

fn scratch(name: &str) -> PathBuf {
    let id = uuid::Uuid::new_v4().simple();
    let dir = crate::test_tmp::temp_path(format!("ps5u-links-{name}-{id}"));
    std::fs::create_dir_all(&dir).unwrap();
    dir
}

impl Engine {
    async fn send(&self, method: Method, path: &str, body: Value) -> (StatusCode, Value) {
        let request = Request::builder()
            .method(method)
            .uri(path)
            .header(header::CONTENT_TYPE, "application/json")
            .body(Body::from(body.to_string()))
            .unwrap();
        let answer = self.app.clone().oneshot(request).await.unwrap();
        let status = answer.status();
        let bytes = to_bytes(answer.into_body(), 1 << 20).await.unwrap();
        (
            status,
            serde_json::from_slice(&bytes).unwrap_or(Value::Null),
        )
    }

    async fn add(&self, files: &[&str], install: bool) -> Value {
        let links: Vec<String> = files
            .iter()
            .map(|f| format!("https://files.example/{f}?{SECRET}"))
            .collect();
        let body = json!({ "console": CONSOLE, "links": links, "install": install });
        let (status, list) = self.send(Method::POST, "/api/archive-links", body).await;
        assert_eq!(status, StatusCode::CREATED, "{list}");
        list
    }

    async fn list(&self) -> Value {
        let all = self
            .send(Method::GET, "/api/archive-links", json!({}))
            .await
            .1;
        assert!(!all.to_string().contains("S3CRET"), "{all}");
        all["lists"][0].clone()
    }

    async fn act(&self, list: &Value, what: &str, body: Value) -> StatusCode {
        let path = format!("/api/archive-links/{}/{what}", list["id"].as_str().unwrap());
        self.send(Method::POST, &path, body).await.0
    }

    /// Waits until the first list is as `like` says.
    async fn until(&self, like: impl Fn(&Value) -> bool) -> Value {
        for _ in 0..4000 {
            let list = self.list().await;
            if like(&list) {
                return list;
            }
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
        panic!("never got there: {}", self.list().await);
    }

    async fn state(&self, want: &str) -> Value {
        self.until(|l| l["state"] == want).await
    }

    fn log(&self) -> Vec<String> {
        self.world.lock().unwrap().log.clone()
    }
}

const PARTS: [&str; 2] = ["G.part1.rar", "G.part2.rar"];
const WHOLE_RUN: [&str; 5] = [
    "get G.part1.rar",
    "get G.part2.rar",
    "unpack /dl/G.part1.rar",
    "install b-game.pkg",
    "install a-update.pkg",
];

#[tokio::test]
async fn a_list_is_downloaded_unpacked_and_installed_with_nobody_watching() {
    let e = engine(&scratch("whole"), &Default::default(), true);
    e.add(&PARTS, true).await;
    let list = e.state("done").await;
    assert_eq!(e.log(), WHOLE_RUN);
    let dest = list["units"][0]["dest"].as_str().unwrap().to_string();
    assert!(dest.starts_with("/user/data/ps5upload/pkg_library/rar_G_"));
    assert_eq!(e.world.lock().unwrap().deleted, [dest]);
}

/// What waits for a console's installs must not slip in between two packages of one list (#1464).
#[tokio::test]
async fn the_console_is_taken_from_the_unpack_to_the_last_install_and_not_before() {
    let e = engine(&scratch("taken"), &Default::default(), true);
    e.add(&PARTS, true).await;
    let (mut free, mut taken) = (0, 0);
    loop {
        let before = e.log();
        let on = e.links.installing_on();
        let list = e.list().await;
        if list["state"] == "done" {
            break;
        }
        if before.iter().any(|l| l.starts_with("unpack")) {
            assert_eq!(on.len(), 1, "{before:?}");
            taken += 1;
        } else if e.log().len() < 2 {
            assert!(on.is_empty(), "{before:?}");
            free += 1;
        }
        tokio::time::sleep(Duration::from_millis(1)).await;
    }
    assert!(free > 0 && taken > 0, "{free} {taken}");
    assert!(e.links.installing_on().is_empty());
}

#[tokio::test]
async fn it_waits_while_the_ps5_is_off_and_goes_on_by_itself() {
    let e = engine(&scratch("off"), &Default::default(), false);
    e.add(&PARTS, true).await;
    e.state("waiting_console").await;
    assert_eq!(e.log(), WHOLE_RUN[..2], "the downloads don't need the PS5");
    e.on.store(true, Ordering::SeqCst);
    e.state("done").await;
    assert_eq!(e.log(), WHOLE_RUN);
}

/// Runs a list in an engine of its own, which stops, wherever its work is, once `stop` says so.
async fn run_until_stopped(
    dir: &std::path::Path,
    world: &Arc<Mutex<World>>,
    stop: impl Fn(&mut World, &Value) -> bool + Send + 'static,
) {
    let (dir, world) = (dir.to_path_buf(), world.clone());
    tokio::task::spawn_blocking(move || {
        let runtime = tokio::runtime::Runtime::new().unwrap();
        runtime.block_on(async {
            let e = engine(&dir, &world, true);
            e.add(&PARTS, true).await;
            e.until(|l| stop(&mut world.lock().unwrap(), l)).await;
        });
        runtime.shutdown_timeout(Duration::from_secs(5));
    })
    .await
    .unwrap();
}

/// The unpack goes on; an install is not started a second time by itself, because the PS5 may have
/// gone on with it.
#[tokio::test]
async fn a_restart_goes_on_with_the_unpack_but_never_installs_twice() {
    let dir = scratch("jobs");
    let world: Arc<Mutex<World>> = Default::default();
    world.lock().unwrap().hold_jobs = true;
    run_until_stopped(&dir, &world, |w, _| w.log.len() == 3).await;
    // It was unpacking: the next engine unpacks again, and stops while it installs.
    let e = engine(&dir, &world, true);
    e.until(|_| e.log().len() == 4).await;
    assert_eq!(e.log()[3], "unpack /dl/G.part1.rar");
    let unpacked = |w: &mut World| {
        w.jobs.insert("job-1".into(), json!({ "status": "done" }));
    };
    unpacked(&mut world.lock().unwrap());
    e.until(|_| e.log().len() == 5).await;
    let kept = scratch("jobs-later");
    for file in ["archive-links.json", "connections.key", "engine-queue.json"] {
        std::fs::copy(dir.join(file), kept.join(file)).unwrap();
    }
    world.lock().unwrap().hold_jobs = false;
    let later = engine(&kept, &world, true);
    let list = later.state("failed").await;
    let game = &list["units"][0]["packages"][0];
    assert!(
        game["message"].as_str().unwrap().contains("resume"),
        "{game}"
    );
    assert_eq!(later.log().len(), 5, "neither the game nor its update");
    assert!(world.lock().unwrap().deleted.is_empty());
}

/// The engine stops in the middle of the second download and starts again with the same files.
#[tokio::test]
async fn a_restart_of_the_engine_goes_on_with_the_list_and_the_link_is_not_readable_on_disk() {
    let dir = scratch("restart");
    let world: Arc<Mutex<World>> = Default::default();
    world.lock().unwrap().hold_downloads = true;
    run_until_stopped(&dir, &world, |w, l| {
        if let Some(first) = w.downloads.get_mut(PARTS[0]) {
            first["done"] = json!(true);
        }
        l["links"][1]["path"] == "/dl/G.part2.rar"
    })
    .await;
    let kept = std::fs::read_to_string(dir.join("archive-links.json")).unwrap();
    assert!(!kept.contains("S3CRET") && !kept.contains("files.example"));
    world.lock().unwrap().hold_downloads = false;
    let e = engine(&dir, &world, true);
    e.state("done").await;
    let mut want: Vec<&str> = WHOLE_RUN.to_vec();
    want.insert(2, "get G.part2.rar");
    assert_eq!(e.log(), want, "the first part is not fetched again");
}

#[tokio::test]
async fn a_failed_part_holds_the_unpack_until_it_is_retried() {
    let world: Arc<Mutex<World>> = Default::default();
    world.lock().unwrap().broken.insert(PARTS[0].to_string(), 3);
    let e = engine(&scratch("failed"), &world, true);
    e.add(&PARTS, true).await;
    let list = e.state("failed").await;
    let error = list["links"][0]["error"].as_str().unwrap();
    assert!(error.contains("refused"), "{error}");
    assert_eq!(list["links"][1]["status"], "done", "the others go on");
    assert!(!e.log().iter().any(|l| l.starts_with("unpack")));
    let item = json!({ "item": list["links"][0]["id"] });
    assert_eq!(e.act(&list, "retry", item).await, StatusCode::OK);
    e.state("done").await;
}

#[tokio::test]
async fn an_update_is_skipped_and_the_unpacked_files_stay_when_the_game_fails() {
    let world: Arc<Mutex<World>> = Default::default();
    world.lock().unwrap().bad.push("b-game.pkg".to_string());
    let e = engine(&scratch("base"), &world, true);
    e.add(&PARTS, true).await;
    let list = e.state("failed").await;
    assert_eq!(e.log(), WHOLE_RUN[..4]);
    assert!(world.lock().unwrap().deleted.is_empty());
    assert_eq!(list["units"][0]["packages"][0]["message"], "it broke");
    // The retry installs from what is unpacked.
    world.lock().unwrap().bad.clear();
    e.act(&list, "retry", json!({})).await;
    e.state("done").await;
    assert_eq!(e.log()[4..], WHOLE_RUN[3..]);
}

#[tokio::test]
async fn a_cancel_stops_the_download_and_nothing_after_it_starts() {
    let world: Arc<Mutex<World>> = Default::default();
    world.lock().unwrap().hold_downloads = true;
    let e = engine(&scratch("cancel"), &world, true);
    let list = e.add(&PARTS, true).await;
    e.until(|l| l["links"][0]["path"].is_string()).await;
    assert_eq!(
        e.act(&list, "remove", json!({})).await,
        StatusCode::CONFLICT
    );
    e.act(&list, "cancel", json!({})).await;
    e.until(|l| l["active"] == false).await;
    assert_eq!(e.list().await["state"], "cancelled");
    assert_eq!(world.lock().unwrap().downloads[PARTS[0]]["cancelled"], true);
    assert_eq!(e.log(), ["get G.part1.rar"]);
    assert_eq!(e.act(&list, "remove", json!({})).await, StatusCode::OK);
}

#[tokio::test]
async fn a_cancel_takes_the_unpack_off_the_queue() {
    let world: Arc<Mutex<World>> = Default::default();
    world.lock().unwrap().hold_jobs = true;
    let e = engine(&scratch("unpack"), &world, true);
    let list = e.add(&PARTS, true).await;
    e.until(|_| e.log().len() == 3).await;
    e.act(&list, "cancel", json!({})).await;
    e.until(|l| l["active"] == false).await;
    assert_eq!(e.list().await["state"], "cancelled");
    let queue = e.send(Method::GET, "/api/queue", json!({})).await.1;
    assert_eq!(queue["items"], json!([]));
}

#[tokio::test]
async fn a_password_is_asked_for_and_too_little_room_is_said_before_anything_is_sent() {
    let world: Arc<Mutex<World>> = Default::default();
    world.lock().unwrap().password = Some("open sesame".to_string());
    world.lock().unwrap().room = Some(1099);
    let dir = scratch("password");
    let e = engine(&dir, &world, true);
    let list = e.add(&PARTS, true).await;
    let asks = e.state("needs_password").await;
    assert_eq!(asks["units"][0]["code"], "rar_password_required");
    e.act(&list, "password", json!({ "password": "open sesame" }))
        .await;
    let full = e.state("failed").await;
    assert_eq!(full["units"][0]["code"], "no_space");
    let kept = std::fs::read_to_string(dir.join("archive-links.json")).unwrap();
    assert!(!kept.contains("sesame"));
    assert_eq!(e.log().len(), 2);
    world.lock().unwrap().room = Some(1100);
    e.act(&list, "retry", json!({})).await;
    e.state("done").await;
}

#[tokio::test]
async fn only_downloading_ends_with_the_archive_ready_to_open() {
    let e = engine(&scratch("only"), &Default::default(), false);
    e.add(&["notes.txt", PARTS[1], PARTS[0]], false).await;
    let list = e.state("done").await;
    assert_eq!(list["first_archive"], "/dl/G.part1.rar");
    assert_eq!(e.log().len(), 3);
}

#[tokio::test]
async fn a_link_that_is_none_is_named_by_its_place() {
    let e = engine(&scratch("bad"), &Default::default(), true);
    let links = json!([
        format!("https://a.example/x.zip?{SECRET}"),
        format!("ftp://a/{SECRET}")
    ]);
    let body = json!({ "console": CONSOLE, "links": links });
    let (status, answer) = e.send(Method::POST, "/api/archive-links", body).await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert!(answer["error"].as_str().unwrap().contains("link 2"));
    assert!(!answer.to_string().contains("S3CRET"));
}

/// A ZIP with these packages, stored or packed, downloaded into `dir`; what the engine then did.
fn zip_world(dir: &std::path::Path, names: &[&str], how: zip::CompressionMethod) -> PathBuf {
    use std::io::Write;
    std::fs::create_dir_all(dir).unwrap();
    let path = dir.join("Set.zip");
    let mut z = zip::ZipWriter::new(std::fs::File::create(&path).unwrap());
    for n in names {
        let options = zip::write::SimpleFileOptions::default().compression_method(how);
        z.start_file(*n, options).unwrap();
        let kind = if n.contains("update") { 0x1B } else { 0x1A };
        let id = "EP0001-CUSA00001_00-INPLACETEST00000";
        z.write_all(&crate::install::certainly_a_game_tests::ps4_pkg_with_id(
            kind, id,
        ))
        .unwrap();
    }
    z.finish().unwrap();
    path
}

async fn run_zip(
    tag: &str,
    names: &[&str],
    how: zip::CompressionMethod,
    bend: bool,
    refuse: bool,
) -> Vec<String> {
    run_zip_to(tag, names, how, bend, refuse, &[], "done").await
}

/// [`run_zip`] with packages whose install fails (`bad`), until the list is `end`.
async fn run_zip_to(
    tag: &str,
    names: &[&str],
    how: zip::CompressionMethod,
    bend: bool,
    refuse: bool,
    bad: &[&str],
    end: &str,
) -> Vec<String> {
    let dir = scratch(tag);
    let path = zip_world(&dir, names, how);
    if bend {
        // One byte of the package's data, far behind its header.
        let mut b = std::fs::read(&path).unwrap();
        let at = b.len() / 2;
        b[at] ^= 0xff;
        std::fs::write(&path, b).unwrap();
    }
    let world = Arc::new(Mutex::new(World {
        folder: Some(dir.clone()),
        names: names.iter().map(|n| n.to_string()).collect(),
        refuses_in_place: refuse,
        bad: bad.iter().map(|n| n.to_string()).collect(),
        ..World::default()
    }));
    let e = engine(&dir, &world, true);
    e.add(&["Set.zip"], true).await;
    let list = e.state(end).await;
    let deleted = world.lock().unwrap().deleted.len();
    let unpacked = e.log().iter().any(|l| l.starts_with("unpack"));
    assert_eq!(
        deleted,
        usize::from(unpacked),
        "only what was unpacked is deleted: {list}"
    );
    e.log()
        .into_iter()
        .map(|l| l.replace(&dir.to_string_lossy().into_owned(), ""))
        .collect()
}

#[tokio::test]
async fn a_package_that_is_only_stored_is_installed_from_the_archive() {
    let stored = zip::CompressionMethod::Stored;
    let log = run_zip("inplace", &["in/game.pkg"], stored, false, false).await;
    assert_eq!(log, ["get Set.zip", "install in place game.pkg"]);
}

#[tokio::test]
async fn anything_doubtful_is_unpacked_as_before() {
    let unpacked = |n: &str| {
        vec![
            "get Set.zip".to_string(),
            "unpack /Set.zip".to_string(),
            format!("install {n}"),
        ]
    };
    let (stored, packed) = (
        zip::CompressionMethod::Stored,
        zip::CompressionMethod::Deflated,
    );
    // Compressed; damaged (its checksum is not the archive's); a file of a package in parts.
    let one = ["in/game.pkg"];
    assert_eq!(
        run_zip("ip-packed", &one, packed, false, false).await,
        unpacked("game.pkg")
    );
    assert_eq!(
        run_zip("ip-bent", &one, stored, true, false).await,
        unpacked("game.pkg")
    );
    let part = ["in/Game_0.pkg"];
    assert_eq!(
        run_zip("ip-part", &part, stored, false, false).await,
        unpacked("Game_0.pkg")
    );
    // The PS5 did not take it from the archive: tried once, then unpacked.
    let log = run_zip("ip-refused", &one, stored, false, true).await;
    assert_eq!(log[1], "install in place game.pkg");
    assert_eq!(log[2..], unpacked("game.pkg")[1..]);
}

/// An install from the archive that failed for any other reason is the PS5's business (it may
/// have fetched the package, or still be at it): nothing is unpacked and installed after it.
#[tokio::test]
async fn an_install_from_the_archive_that_failed_is_not_tried_a_second_way() {
    let stored = zip::CompressionMethod::Stored;
    let one = ["in/game.pkg"];
    let log = run_zip_to(
        "ip-failed",
        &one,
        stored,
        false,
        false,
        &["game.pkg"],
        "failed",
    )
    .await;
    assert_eq!(log, ["get Set.zip", "install in place game.pkg"]);
}

/// The engine stops while the PS5 installs from the archive: the next one does not start it again,
/// neither from the archive nor unpacked.
#[tokio::test]
async fn a_restart_never_installs_from_the_archive_twice() {
    let dir = scratch("ip-restart");
    zip_world(&dir, &["in/game.pkg"], zip::CompressionMethod::Stored);
    let world = Arc::new(Mutex::new(World {
        folder: Some(dir.clone()),
        names: vec!["in/game.pkg".to_string()],
        hold_jobs: true,
        ..World::default()
    }));
    let (d, w) = (dir.clone(), world.clone());
    tokio::task::spawn_blocking(move || {
        let runtime = tokio::runtime::Runtime::new().unwrap();
        runtime.block_on(async {
            let e = engine(&d, &w, true);
            e.add(&["Set.zip"], true).await;
            e.until(|_| e.log().len() == 2).await;
            assert_eq!(e.log()[1], "install in place game.pkg");
        });
        runtime.shutdown_timeout(Duration::from_secs(5));
    })
    .await
    .unwrap();
    world.lock().unwrap().hold_jobs = false;
    let later = engine(&dir, &world, true);
    let list = later.state("failed").await;
    assert_eq!(later.log().len(), 2, "nothing was started again: {list}");
    assert!(world.lock().unwrap().deleted.is_empty());
}

/// One archive of a list stopped by itself: the list is not "done".
#[tokio::test]
async fn a_list_whose_archive_was_cancelled_is_not_done() {
    let world: Arc<Mutex<World>> = Default::default();
    world.lock().unwrap().hold_jobs = true;
    let e = engine(&scratch("unit-cancel"), &world, true);
    e.add(&PARTS, true).await;
    let list = e
        .until(|l| e.log().len() == 3 && l["units"][0]["status"] == "running")
        .await;
    let unit = list["units"][0]["id"].as_str().unwrap().to_string();
    let cancelled = e.act(&list, "cancel", json!({ "item": unit })).await;
    assert_eq!(cancelled, StatusCode::OK);
    e.until(|l| l["active"] == false).await;
    let list = e.list().await;
    assert_eq!(list["units"][0]["status"], "cancelled", "{list}");
    assert_eq!(list["state"], "cancelled", "{list}");
}

/// A package that came in parts (`Game_0.pkg`, `Game_1.pkg`) is one package: the later part is
/// none of its own, the PS5 installs them from where they were unpacked to, and a retry does not
/// unpack them again.
#[tokio::test]
async fn a_package_in_parts_is_installed_as_one_and_not_unpacked_again_for_a_retry() {
    let world = Arc::new(Mutex::new(World {
        names: vec!["in/Game_0.pkg".to_string(), "in/Game_1.pkg".to_string()],
        headless: vec!["Game_1.pkg".to_string()],
        bad: vec!["Game_0.pkg".to_string()],
        ..World::default()
    }));
    let e = engine(&scratch("parts"), &world, true);
    e.add(&PARTS, true).await;
    let list = e.state("failed").await;
    let unit = &list["units"][0];
    // What went wrong with the set, and no second package that "is not readable".
    let error = unit["error"].as_str().unwrap();
    assert!(error.contains("Game_2.pkg"), "{unit}");
    let names: Vec<&str> = unit["packages"]
        .as_array()
        .unwrap()
        .iter()
        .map(|p| p["name"].as_str().unwrap())
        .collect();
    assert_eq!(names, ["Game_0.pkg"], "{unit}");
    world.lock().unwrap().bad.clear();
    e.act(&list, "retry", json!({})).await;
    e.state("done").await;
    let log = e.log();
    let unpacks = log.iter().filter(|l| l.starts_with("unpack")).count();
    assert_eq!(unpacks, 1, "{log:?}");
    assert_eq!(
        log[3..],
        ["install parts Game_0.pkg", "install parts Game_0.pkg"]
    );
    assert_eq!(world.lock().unwrap().deleted.len(), 1);
}

/// A PS5 package in parts keeps its header in its last file (`Game_sc.pkg`): the first part can't
/// be read alone, and is installed with the others all the same. The last file is none of its
/// own either.
#[tokio::test]
async fn a_package_whose_header_is_in_its_last_file_is_installed_as_one() {
    let names = ["in/Game_0.pkg", "in/Game_1.pkg", "in/Game_sc.pkg"];
    let world = Arc::new(Mutex::new(World {
        names: names.iter().map(|n| n.to_string()).collect(),
        headless: vec!["Game_0.pkg".to_string(), "Game_1.pkg".to_string()],
        ..World::default()
    }));
    let e = engine(&scratch("parts-sc"), &world, true);
    e.add(&PARTS, true).await;
    let list = e.state("done").await;
    assert_eq!(e.log()[3..], ["install parts Game_0.pkg"], "{list}");
    assert_eq!(list["units"][0]["packages"].as_array().unwrap().len(), 1);
}

/// The same package as links of their own: this computer serves its parts as one.
#[tokio::test]
async fn the_parts_of_a_package_as_links_of_their_own_end_done() {
    let dir = scratch("parts-loose");
    let first = crate::install::certainly_a_game_tests::ps4_pkg_with_id(
        0x1A,
        "EP0001-CUSA00001_00-INPLACETEST00000",
    );
    std::fs::write(dir.join("Game_0.pkg"), first).unwrap();
    std::fs::write(dir.join("Game_1.pkg"), vec![7u8; 4096]).unwrap();
    let world = Arc::new(Mutex::new(World {
        folder: Some(dir.clone()),
        ..World::default()
    }));
    let e = engine(&dir, &world, true);
    e.add(&["Game_0.pkg", "Game_1.pkg"], true).await;
    let list = e.state("done").await;
    assert_eq!(
        e.log(),
        ["get Game_0.pkg", "get Game_1.pkg", "install Game_0.pkg"]
    );
    assert_eq!(list["units"][0]["packages"].as_array().unwrap().len(), 1);
}

/// Two archives, the update's first: what the engine did, on a console that refuses as a PS4 or
/// as a PS5 does.
async fn update_before_its_game(tag: &str, ps4: bool) -> Vec<String> {
    let contents = [
        ("U.zip", vec!["up/a-update.pkg".to_string()]),
        ("G.rar", vec!["g/b-game.pkg".to_string()]),
    ];
    let world = Arc::new(Mutex::new(World {
        contents: contents.map(|(a, p)| (a.to_string(), p)).into(),
        ps4,
        ps5: !ps4,
        ..World::default()
    }));
    let e = engine(&scratch(tag), &world, true);
    e.add(&["U.zip", "G.rar"], true).await;
    let list = e.state("done").await;
    assert_eq!(world.lock().unwrap().deleted.len(), 2, "{list}");
    e.log()
}

/// A PS4 refuses an update whose game is not there; a PS5 takes it, and then refuses the game.
#[tokio::test]
async fn the_game_goes_first_when_its_update_is_in_an_earlier_archive() {
    for (tag, ps4) in [("order-ps4", true), ("order-ps5", false)] {
        let log = update_before_its_game(tag, ps4).await;
        assert_eq!(
            log,
            [
                "get U.zip",
                "get G.rar",
                "unpack /dl/U.zip",
                "unpack /dl/G.rar",
                "install b-game.pkg",
                "install a-update.pkg",
            ],
            "{tag}"
        );
    }
}

/// Each archive has the game the other's update is for, so neither can go first as a whole. The
/// update that is refused because its game is not there yet is tried once more after the other
/// archive, and nothing was sent to the PS5 for it the first time.
#[tokio::test]
async fn an_update_refused_for_want_of_its_game_is_tried_once_more_after_the_others() {
    let contents = [
        (
            "A.zip",
            vec!["a/game-two.pkg".to_string(), "a/update-one.pkg".to_string()],
        ),
        (
            "B.zip",
            vec!["b/game-one.pkg".to_string(), "b/update-two.pkg".to_string()],
        ),
    ];
    let world = Arc::new(Mutex::new(World {
        contents: contents.map(|(a, p)| (a.to_string(), p)).into(),
        ps4: true,
        ..World::default()
    }));
    let e = engine(&scratch("order-ring"), &world, true);
    e.add(&["A.zip", "B.zip"], true).await;
    let list = e.state("done").await;
    assert_eq!(
        e.log()[4..],
        [
            "install game-two.pkg",
            "install update-one.pkg",
            "install game-one.pkg",
            "install update-two.pkg",
            "install update-one.pkg",
        ],
        "{list}"
    );
    // The refused try is not left on the console's queue beside the one that went through.
    let queue = e.send(Method::GET, "/api/queue", json!({})).await.1;
    let failed = |i: &&Value| i["status"] == "failed";
    assert_eq!(
        queue["items"]
            .as_array()
            .unwrap()
            .iter()
            .filter(failed)
            .count(),
        0
    );

    // With no other archive to wait for, it fails at once and for good.
    let alone = Arc::new(Mutex::new(World {
        names: vec!["up/update-one.pkg".to_string()],
        ps4: true,
        ..World::default()
    }));
    let e = engine(&scratch("order-alone"), &alone, true);
    e.add(&PARTS, true).await;
    e.state("failed").await;
    assert_eq!(e.log()[3..], ["install update-one.pkg"]);
}

/// Runs a list of `files` in an engine of its own with its jobs held, lets the unpack end, and
/// stops the engine, wherever its work is, once the first install runs and `then` has been done.
async fn stopped_in_the_first_install<F, Fut>(
    dir: &std::path::Path,
    world: &Arc<Mutex<World>>,
    then: F,
) where
    F: FnOnce(Engine, Value) -> Fut + Send + 'static,
    Fut: std::future::Future<Output = ()>,
{
    world.lock().unwrap().hold_jobs = true;
    let (dir, held) = (dir.to_path_buf(), world.clone());
    tokio::task::spawn_blocking(move || {
        let world = held;
        let runtime = tokio::runtime::Runtime::new().unwrap();
        runtime.block_on(async {
            let e = engine(&dir, &world, true);
            e.add(&PARTS, true).await;
            e.until(|_| e.log().len() == 3).await;
            let unpacked = json!({ "status": "done" });
            world.lock().unwrap().jobs.insert("job-0".into(), unpacked);
            let list = e
                .until(|l| {
                    e.log().len() == 4 && l["units"][0]["packages"][0]["status"] == "running"
                })
                .await;
            then(e, list).await;
        });
        runtime.shutdown_timeout(Duration::from_secs(5));
    })
    .await
    .unwrap();
    world.lock().unwrap().hold_jobs = false;
}

/// X on an archive's row while its first package installs: the install can't be taken back, so
/// the archive is only marked. A restart before that install ends must not go on with the rest.
#[tokio::test]
async fn an_archive_cancelled_during_an_install_stays_cancelled_over_a_restart() {
    let dir = scratch("unit-cancel-restart");
    let world = Arc::new(Mutex::new(World {
        names: vec!["a-one.pkg".to_string(), "b-two.pkg".to_string()],
        ..World::default()
    }));
    stopped_in_the_first_install(&dir, &world, |e, list| async move {
        let unit = list["units"][0]["id"].as_str().unwrap().to_string();
        let cancelled = e.act(&list, "cancel", json!({ "item": unit })).await;
        assert_eq!(cancelled, StatusCode::OK);
        // The install goes on, so the archive is not over yet.
        assert_eq!(e.list().await["units"][0]["status"], "running");
    })
    .await;
    let later = engine(&dir, &world, true);
    later.until(|l| l["active"] == false).await;
    // A moment for anything that should not start.
    tokio::time::sleep(Duration::from_millis(100)).await;
    let list = later.list().await;
    assert_eq!(later.log().len(), 4, "nothing new: {list}");
    assert_eq!(list["units"][0]["status"], "cancelled", "{list}");
    assert_eq!(list["state"], "cancelled", "{list}");
}

/// The engine is killed after the console's queue kept a new item and before the list wrote down
/// which one: the next engine finds the list's own item there instead of adding another.
#[tokio::test]
async fn an_item_the_list_had_not_written_down_is_found_and_not_added_again() {
    let dir = scratch("orphan");
    let world: Arc<Mutex<World>> = Default::default();
    stopped_in_the_first_install(&dir, &world, |_, _| async {}).await;
    // The list as it was on disk a moment earlier: the package still waits for its item.
    let path = dir.join("archive-links.json");
    let mut kept: Value = serde_json::from_slice(&std::fs::read(&path).unwrap()).unwrap();
    let package = &mut kept["lists"][0]["units"][0]["packages"][0];
    assert!(package["queue_item"].is_string(), "{package}");
    package["queue_item"] = Value::Null;
    package["status"] = json!("waiting");
    std::fs::write(&path, kept.to_string()).unwrap();

    let later = engine(&dir, &world, true);
    later.until(|l| l["active"] == false).await;
    let list = later.list().await;
    assert_eq!(later.log().len(), 4, "no second install: {list}");
    let queue = later.send(Method::GET, "/api/queue", json!({})).await.1;
    let installs = |i: &&Value| i["kind"] == "install";
    let count = queue["items"]
        .as_array()
        .unwrap()
        .iter()
        .filter(installs)
        .count();
    assert_eq!(count, 1, "{queue}");
    // It ran when the engine stopped: said, and not started again.
    let game = &list["units"][0]["packages"][0];
    assert_eq!(game["status"], "failed", "{game}");
    assert!(game["message"].is_string(), "{game}");
}

/// The same for the unpack: the item that was added is the one that goes on, with what it had
/// sent, and no second one is put beside it.
#[tokio::test]
async fn an_unpack_the_list_had_not_written_down_goes_on_as_the_same_item() {
    let dir = scratch("orphan-unpack");
    let world: Arc<Mutex<World>> = Default::default();
    world.lock().unwrap().hold_jobs = true;
    run_until_stopped(&dir, &world, |w, _| w.log.len() == 3).await;
    let path = dir.join("archive-links.json");
    let mut kept: Value = serde_json::from_slice(&std::fs::read(&path).unwrap()).unwrap();
    let unit = &mut kept["lists"][0]["units"][0];
    assert!(unit["queue_item"].is_string(), "{unit}");
    unit["queue_item"] = Value::Null;
    std::fs::write(&path, kept.to_string()).unwrap();

    world.lock().unwrap().hold_jobs = false;
    let later = engine(&dir, &world, true);
    later.state("done").await;
    let queue = later.send(Method::GET, "/api/queue", json!({})).await.1;
    let unpacks = |i: &&Value| i["kind"] == "upload_rar";
    let items: Vec<&Value> = queue["items"]
        .as_array()
        .unwrap()
        .iter()
        .filter(unpacks)
        .collect();
    assert_eq!(items.len(), 1, "{queue}");
    assert_eq!(items[0]["runs"], 2, "it went on, as the same transfer");
}

/// A ZIP of stored files, each with its own bytes.
fn zip_of(dir: &std::path::Path, files: &[(&str, Vec<u8>)]) {
    use std::io::Write;
    let mut z = zip::ZipWriter::new(std::fs::File::create(dir.join("Set.zip")).unwrap());
    for (name, bytes) in files {
        let stored = zip::CompressionMethod::Stored;
        let options = zip::write::SimpleFileOptions::default().compression_method(stored);
        z.start_file(*name, options).unwrap();
        z.write_all(bytes).unwrap();
    }
    z.finish().unwrap();
}

/// Two packages installed from the archive. The first ran when the engine stopped, so it is not
/// started again; the second the PS5 can't fetch, so the archive is unpacked for it. That must
/// not start the first one a second time.
#[tokio::test]
async fn unpacking_for_a_package_the_ps5_could_not_fetch_starts_no_other_one_again() {
    let dir = scratch("ip-two");
    let names = ["in/a-one.pkg", "in/b-two.pkg"];
    zip_world(&dir, &names, zip::CompressionMethod::Stored);
    let world = Arc::new(Mutex::new(World {
        folder: Some(dir.clone()),
        names: names.iter().map(|n| n.to_string()).collect(),
        hold_jobs: true,
        ..World::default()
    }));
    let (d, w) = (dir.clone(), world.clone());
    tokio::task::spawn_blocking(move || {
        let runtime = tokio::runtime::Runtime::new().unwrap();
        runtime.block_on(async {
            let e = engine(&d, &w, true);
            e.add(&["Set.zip"], true).await;
            e.until(|_| e.log().len() == 2).await;
            assert_eq!(e.log()[1], "install in place a-one.pkg");
        });
        runtime.shutdown_timeout(Duration::from_secs(5));
    })
    .await
    .unwrap();
    {
        let mut w = world.lock().unwrap();
        w.hold_jobs = false;
        w.refuses_in_place = true;
    }
    let later = engine(&dir, &world, true);
    let list = later.state("failed").await;
    let log: Vec<String> = later
        .log()
        .into_iter()
        .map(|l| l.replace(&dir.to_string_lossy().into_owned(), ""))
        .collect();
    assert_eq!(
        log,
        [
            "get Set.zip",
            "install in place a-one.pkg",
            "install in place b-two.pkg",
            "unpack /Set.zip",
            "install b-two.pkg",
        ],
        "{list}"
    );
}

/// A package that could not be read in the archive, beside one the PS5 could not fetch from it:
/// once the archive is unpacked for the second, a retry reads the first where it was unpacked to,
/// and does not unpack again.
#[tokio::test]
async fn a_retry_after_unpacking_for_the_ps5_does_not_unpack_again() {
    let dir = scratch("ip-unreadable");
    let good = crate::install::certainly_a_game_tests::ps4_pkg_with_id(
        0x1A,
        "EP0001-CUSA00001_00-INPLACETEST00000",
    );
    zip_of(
        &dir,
        &[("in/a-odd.pkg", vec![9u8; 5000]), ("in/b-game.pkg", good)],
    );
    let world = Arc::new(Mutex::new(World {
        folder: Some(dir.clone()),
        names: vec!["in/a-odd.pkg".to_string(), "in/b-game.pkg".to_string()],
        refuses_in_place: true,
        ..World::default()
    }));
    let e = engine(&dir, &world, true);
    e.add(&["Set.zip"], true).await;
    let list = e.state("failed").await;
    e.act(&list, "retry", json!({})).await;
    e.state("done").await;
    let log = e.log();
    let unpacks = log.iter().filter(|l| l.starts_with("unpack")).count();
    assert_eq!(unpacks, 1, "{log:?}");
    assert_eq!(log.last().unwrap(), "install a-odd.pkg");
}

/// Someone else downloads the same file (another list, the app's own download): the list waits
/// for that to end. It is not the list's download, so the list never stops it.
#[tokio::test]
async fn a_download_someone_else_runs_is_waited_for_and_never_cancelled() {
    let world: Arc<Mutex<World>> = Default::default();
    {
        let mut w = world.lock().unwrap();
        let theirs = json!({ "path": "/dl/G.part1.rar", "written": 5, "total": 10, "done": false });
        w.downloads.insert("theirs".to_string(), theirs);
        w.busy
            .insert(PARTS[0].to_string(), (usize::MAX, "theirs".to_string()));
    }
    let e = engine(&scratch("busy"), &world, true);
    let list = e.add(&PARTS, true).await;
    e.until(|l| l["links"][0]["status"] == "running" && !e.log().is_empty())
        .await;
    e.act(&list, "cancel", json!({})).await;
    e.until(|l| l["active"] == false).await;
    {
        let w = world.lock().unwrap();
        let theirs = &w.downloads["theirs"]["cancelled"];
        assert!(theirs.is_null(), "{:?}", w.cancels);
        assert!(w.cancels.is_empty(), "{:?}", w.cancels);
    }
    assert_eq!(e.list().await["links"][0]["status"], "cancelled");

    // Once theirs has ended, the list's own download starts.
    let world: Arc<Mutex<World>> = Default::default();
    {
        let mut w = world.lock().unwrap();
        let theirs = json!({ "path": "/dl/G.part1.rar", "written": 10, "total": 10, "done": true });
        w.downloads.insert("theirs".to_string(), theirs);
        w.busy
            .insert(PARTS[0].to_string(), (2, "theirs".to_string()));
    }
    let e = engine(&scratch("busy-then"), &world, true);
    e.add(&PARTS, true).await;
    e.state("done").await;
    assert_eq!(
        e.log().iter().filter(|l| *l == "get G.part1.rar").count(),
        3
    );
}

/// Retry pressed right after Cancel: the cancelled download is still on its way out, and holds
/// the file. The retry waits for it instead of ending "cancelled" with it.
#[tokio::test]
async fn a_retry_right_after_a_cancel_downloads_again() {
    let world: Arc<Mutex<World>> = Default::default();
    world.lock().unwrap().hold_downloads = true;
    let e = engine(&scratch("cancel-retry"), &world, true);
    let list = e.add(&PARTS, true).await;
    e.until(|l| l["links"][0]["path"].is_string()).await;
    e.act(&list, "cancel", json!({})).await;
    e.until(|l| l["active"] == false).await;
    {
        let mut w = world.lock().unwrap();
        assert_eq!(w.downloads[PARTS[0]]["cancelled"], true);
        w.hold_downloads = false;
        w.busy
            .insert(PARTS[0].to_string(), (2, PARTS[0].to_string()));
    }
    e.act(&list, "retry", json!({})).await;
    e.state("done").await;
}

/// What a cancelled download had fetched is kept for the retry, under a name no finished file
/// has, and goes when the list is removed. A finished file is never deleted.
#[tokio::test]
async fn a_cancel_keeps_what_was_downloaded_until_the_list_is_removed() {
    let dir = scratch("partial");
    let world = Arc::new(Mutex::new(World {
        hold_downloads: true,
        folder: Some(dir.clone()),
        ..World::default()
    }));
    let e = engine(&dir, &world, true);
    let list = e.add(&PARTS, false).await;
    e.until(|l| {
        if let Some(first) = world.lock().unwrap().downloads.get_mut(PARTS[0]) {
            first["done"] = json!(true);
        }
        l["links"][1]["path"].is_string()
    })
    .await;
    // As the engine's downloads leave them: the finished file, and the unfinished one's two.
    let files = [
        "G.part1.rar",
        "G.part2.rar.partial",
        "G.part2.rar.partial.json",
        "other.rar.partial",
    ];
    for file in files {
        std::fs::write(dir.join(file), b"bytes").unwrap();
    }
    e.act(&list, "cancel", json!({})).await;
    e.until(|l| l["active"] == false).await;
    let asked = world.lock().unwrap().cancels.clone();
    assert_eq!(
        asked,
        [json!({ "id": "G.part2.rar", "keep_partial": true })]
    );
    assert_eq!(e.act(&list, "remove", json!({})).await, StatusCode::OK);
    let left = |file: &str| dir.join(file).exists();
    assert!(
        !left(files[1]) && !left(files[2]),
        "the unfinished file goes"
    );
    assert!(left(files[0]), "a downloaded file is never deleted");
    assert!(left(files[3]), "nor anything that is not this list's");
}

/// A person who keeps packages on another drive of the PS5: the list unpacks there, asks that
/// drive for room, and deletes its folder there. Without the drive it is internal storage.
#[tokio::test]
async fn an_archive_is_unpacked_to_the_drive_chosen_for_packages() {
    let run = |tag: &'static str, drives: Vec<(String, u64)>, drive: &'static str| async move {
        let world = Arc::new(Mutex::new(World {
            drives,
            ..World::default()
        }));
        let e = engine(&scratch(tag), &world, true);
        let links: Vec<String> = PARTS
            .iter()
            .map(|f| format!("https://files.example/{f}?{SECRET}"))
            .collect();
        let body = json!({ "console": CONSOLE, "links": links, "install": true, "drive": drive });
        let (status, list) = e.send(Method::POST, "/api/archive-links", body).await;
        assert_eq!(status, StatusCode::CREATED, "{list}");
        let list = e.until(|l| l["active"] == false).await;
        let made = world.lock().unwrap().made.clone();
        let deleted = world.lock().unwrap().deleted.clone();
        (list, made, deleted)
    };
    let ext = |room: u64| vec![("/mnt/ext1".to_string(), room)];

    let (list, made, deleted) = run("drive", ext(5000), "/mnt/ext1/").await;
    assert_eq!(list["state"], "done", "{list}");
    let dest = list["units"][0]["dest"].as_str().unwrap().to_string();
    assert!(
        dest.starts_with("/mnt/ext1/ps5upload/pkg_library/rar_G_"),
        "{dest}"
    );
    let library = "/mnt/ext1/ps5upload/pkg_library";
    assert_eq!(made, ["/mnt/ext1/ps5upload", library, dest.as_str()]);
    assert_eq!(deleted, [dest]);

    // The room is that drive's, whatever internal storage has: the two packages need 1100.
    let (list, made, _) = run("drive-full", ext(1099), "/mnt/ext1").await;
    assert_eq!(list["units"][0]["code"], "no_space", "{list}");
    assert!(list["units"][0]["error"]
        .as_str()
        .unwrap()
        .contains("/mnt/ext1"));
    assert!(made.is_empty(), "nothing was sent");

    // The drive is not there (unplugged): internal storage, as the app does.
    let (list, _, deleted) = run("drive-gone", Vec::new(), "/mnt/ext1").await;
    assert_eq!(list["state"], "done", "{list}");
    let dest = list["units"][0]["dest"].as_str().unwrap();
    assert!(
        dest.starts_with("/user/data/ps5upload/pkg_library/rar_G_"),
        "{dest}"
    );
    assert_eq!(deleted, [dest]);

    // No drive at all is refused when the list is added.
    let e = engine(&scratch("drive-bad"), &Default::default(), true);
    let body = json!({ "console": CONSOLE, "links": ["https://a.example/x.zip"], "drive": "../x" });
    let (status, answer) = e.send(Method::POST, "/api/archive-links", body).await;
    assert_eq!(status, StatusCode::BAD_REQUEST, "{answer}");
}

/// The archive was cancelled while its install still waited in the console's queue, and the
/// engine stopped before it had taken that item off: the next engine does, before anything runs.
#[tokio::test]
async fn a_cancelled_archives_waiting_install_does_not_run_after_a_restart() {
    // Its own console: something else is at work on it, which every queue in this process sees.
    let console = "192.0.2.78";
    let dir = scratch("unit-cancel-queued");
    let world: Arc<Mutex<World>> = Default::default();
    world.lock().unwrap().hold_jobs = true;
    let (d, w) = (dir.clone(), world.clone());
    let busy = tokio::task::spawn_blocking(move || {
        let runtime = tokio::runtime::Runtime::new().unwrap();
        let busy = runtime.block_on(async {
            let e = engine(&d, &w, true);
            let links: Vec<String> = PARTS
                .iter()
                .map(|f| format!("https://files.example/{f}?{SECRET}"))
                .collect();
            let body = json!({ "console": console, "links": links, "install": true });
            let (status, list) = e.send(Method::POST, "/api/archive-links", body).await;
            assert_eq!(status, StatusCode::CREATED, "{list}");
            e.until(|_| e.log().len() == 3).await;
            // From here the queue starts nothing on this console: the install is put on it, and
            // waits there.
            let busy = crate::helper_stop::enter(console);
            let unpacked = json!({ "status": "done" });
            w.lock().unwrap().jobs.insert("job-0".into(), unpacked);
            e.until(|l| l["units"][0]["packages"][0]["status"] == "running")
                .await;
            busy
        });
        runtime.shutdown_timeout(Duration::from_secs(5));
        busy
    })
    .await
    .unwrap();
    world.lock().unwrap().hold_jobs = false;
    // As the cancel left it on disk: the archive marked, its item still on the queue.
    let path = dir.join("archive-links.json");
    let mut kept: Value = serde_json::from_slice(&std::fs::read(&path).unwrap()).unwrap();
    let unit = &mut kept["lists"][0]["units"][0];
    assert_eq!(unit["status"], "running", "{unit}");
    unit["cancel"] = json!(true);
    std::fs::write(&path, kept.to_string()).unwrap();

    let later = engine(&dir, &world, true);
    drop(busy);
    later.until(|l| l["active"] == false).await;
    tokio::time::sleep(Duration::from_millis(150)).await;
    let list = later.list().await;
    assert_eq!(later.log().len(), 3, "no install: {list}");
    assert_eq!(list["units"][0]["status"], "cancelled", "{list}");
    let game = &list["units"][0]["packages"][0];
    assert_eq!(game["status"], "cancelled", "{list}");
    let queue = later.send(Method::GET, "/api/queue", json!({})).await.1;
    let installs = |i: &&Value| i["kind"] == "install";
    let left = queue["items"]
        .as_array()
        .unwrap()
        .iter()
        .filter(installs)
        .count();
    assert_eq!(left, 0, "{queue}");
}

// ─── Saved archive passwords (#1436) ─────────────────────────────────────────

/// RAR's own password-protected archives (`payload/extractor/tests/fixtures`), put where the
/// scripted download lands: the list reads the real file to find its password.
fn locked_archive(dir: &std::path::Path, fixture: &str, name: &str) {
    let from = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("../../../payload/extractor/tests/fixtures")
        .join(fixture);
    std::fs::copy(&from, dir.join(name)).unwrap_or_else(|e| panic!("{}: {e}", from.display()));
}

const PW5: &str = "pässwörd RAR5";
const PW4: &str = "this is a long RAR 4 password, 46 characters!!";

fn unrar_built() -> bool {
    let built = ps5upload_core::rar_helper::helper_path().is_file();
    if !built {
        eprintln!("skipped: the ps5upload-unrar helper is not built");
    }
    built
}

/// Nothing an engine wrote, and nothing it answers, has `secret` in it.
async fn nowhere(e: &Engine, dir: &std::path::Path, secret: &str) {
    for file in std::fs::read_dir(dir).unwrap().flatten() {
        if file.path().extension().is_some_and(|x| x == "json") {
            let text = std::fs::read_to_string(file.path()).unwrap();
            assert!(!text.contains(secret), "{}: {text}", file.path().display());
        }
    }
    for path in ["/api/archive-links", "/api/queue", "/api/archive-passwords"] {
        let answer = e.send(Method::GET, path, json!({})).await.1;
        assert!(!answer.to_string().contains(secret), "{path}: {answer}");
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn a_saved_password_opens_a_locked_archive_and_nobody_is_asked() {
    if !unrar_built() {
        return;
    }
    // Names encrypted and only the data: RAR 5 both.
    for fixture in ["pw-rar5-headers.rar", "pw-rar5-data.rar"] {
        let dir = scratch("saved");
        locked_archive(&dir, fixture, "Locked.rar");
        let world: Arc<Mutex<World>> = Default::default();
        world.lock().unwrap().password = Some(PW5.to_string());
        world.lock().unwrap().folder = Some(dir.clone());
        let e = engine(&dir, &world, true);
        for password in ["not this one", PW4, PW5, "nor this"] {
            e.saved.add(password).unwrap();
        }
        e.add(&["Locked.rar"], true).await;
        let list = e.state("done").await;
        let at = dir.join("Locked.rar").to_string_lossy().into_owned();
        assert_eq!(
            e.log(),
            [
                "get Locked.rar".to_string(),
                format!("unpack {at}"),
                "install b-game.pkg".to_string(),
                "install a-update.pkg".to_string(),
            ],
            "{fixture}: {list}"
        );
        {
            let w = world.lock().unwrap();
            assert_eq!(
                w.locked_out, 0,
                "{fixture}: it was opened without its password"
            );
            assert_eq!(w.unpacked_with, [json!(PW5)], "{fixture}");
        }
        nowhere(&e, &dir, PW5).await;
        nowhere(&e, &dir, "pässw").await;
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn saved_passwords_that_do_not_open_the_archive_leave_it_asking_as_before() {
    if !unrar_built() {
        return;
    }
    let dir = scratch("unsaved");
    locked_archive(&dir, "pw-rar4-headers.rar", "Old.rar");
    let world: Arc<Mutex<World>> = Default::default();
    world.lock().unwrap().password = Some(PW4.to_string());
    world.lock().unwrap().folder = Some(dir.clone());
    let e = engine(&dir, &world, true);
    e.saved.add("not this one").unwrap();
    e.saved.add(PW5).unwrap();
    let list = e.add(&["Old.rar"], true).await;
    let asks = e.state("needs_password").await;
    assert_eq!(asks["units"][0]["code"], "rar_password_required");
    assert_eq!(e.log(), ["get Old.rar"]);
    // A wrong one, with the tick: the archive refuses it, so it is not saved, and the list asks
    // again.
    let typo = json!({ "password": "this is a typo", "remember": true });
    assert_eq!(e.act(&list, "password", typo).await, StatusCode::OK);
    e.until(|l| l["state"] == "needs_password" && l["active"] == false)
        .await;
    assert_eq!(e.saved.count(), 2);
    // The right one without the tick is used and not saved.
    let dir2 = scratch("unsaved-2");
    locked_archive(&dir2, "pw-rar4-headers.rar", "Old.rar");
    let world2: Arc<Mutex<World>> = Default::default();
    world2.lock().unwrap().password = Some(PW4.to_string());
    world2.lock().unwrap().folder = Some(dir2.clone());
    let other = engine(&dir2, &world2, true);
    other.saved.add("not this one").unwrap();
    let list2 = other.add(&["Old.rar"], true).await;
    other.state("needs_password").await;
    other
        .act(&list2, "password", json!({ "password": PW4 }))
        .await;
    other.state("done").await;
    assert_eq!(other.saved.count(), 1);
    // With the tick it is saved, and the list goes on with it.
    let right = json!({ "password": PW4, "remember": true });
    assert_eq!(e.act(&list, "password", right).await, StatusCode::OK);
    e.state("done").await;
    assert_eq!(e.saved.count(), 3);
    assert_eq!(world.lock().unwrap().unpacked_with, [json!(PW4)]);
    nowhere(&e, &dir, PW4).await;
    nowhere(&e, &dir, "typo").await;
    // The next list with that archive asks nobody.
    let before = world.lock().unwrap().locked_out;
    let next = scratch("unsaved-3");
    locked_archive(&next, "pw-rar4-headers.rar", "Old.rar");
    std::fs::copy(
        dir.join("archive-passwords.json"),
        next.join("archive-passwords.json"),
    )
    .unwrap();
    std::fs::copy(dir.join("connections.key"), next.join("connections.key")).unwrap();
    world.lock().unwrap().folder = Some(next.clone());
    world.lock().unwrap().log.clear();
    let later = engine(&next, &world, true);
    assert_eq!(later.saved.count(), 3);
    later.add(&["Old.rar"], true).await;
    later.state("done").await;
    assert_eq!(world.lock().unwrap().locked_out, before);
}

/// With nothing saved the archive is not read for a password at all: the list goes its old way.
#[tokio::test]
async fn with_nothing_saved_a_list_reads_no_archive_for_its_password() {
    let dir = scratch("nothing-saved");
    // No archive at all where the download lands: reading it would fail.
    let world: Arc<Mutex<World>> = Default::default();
    world.lock().unwrap().folder = Some(dir.join("nowhere"));
    let e = engine(&dir, &world, true);
    e.add(&["G.rar"], true).await;
    e.state("done").await;
    assert_eq!(e.log().len(), 4);
}

// ─── What a bug report has of a list ─────────────────────────────────────────

/// The steps a list wrote, as a bug report has them, and the same lines in the engine's log.
fn steps_of(e: &Engine) -> (Value, Vec<String>, Vec<crate::engine_log::LogEntry>) {
    let summary = e.links.summary();
    let list = &summary["lists"][0];
    let steps: Vec<String> = list["steps"]
        .as_array()
        .unwrap()
        .iter()
        .map(|s| s["step"].as_str().unwrap().to_string())
        .collect();
    let tag = format!("links[{}]", list["id"].as_str().unwrap());
    let logged = crate::engine_log::tail_since(0)
        .into_iter()
        .filter(|l| l.msg.starts_with(&tag))
        .collect();
    (summary, steps, logged)
}

/// A list that could not install from the archive and then failed an install: the log says why
/// at each step, a bug report has the same steps, and neither has anything of the link but its
/// host, nor the archive's name.
#[tokio::test]
async fn a_list_that_failed_says_at_which_step_and_why_without_its_link() {
    let dir = scratch("steps");
    let names = ["in/a-update.pkg", "in/b-game.pkg"];
    zip_world(&dir, &names, zip::CompressionMethod::Deflated);
    let world = Arc::new(Mutex::new(World {
        folder: Some(dir.clone()),
        names: names.iter().map(|n| n.to_string()).collect(),
        bad: vec!["b-game.pkg".to_string()],
        ..World::default()
    }));
    let e = engine(&dir, &world, true);
    e.add(&["Set.zip"], true).await;
    e.state("failed").await;
    let (summary, steps, logged) = steps_of(&e);
    let has = |words: &str| steps.iter().any(|s| s.contains(words));
    // The download: its host, never the link.
    assert!(
        has("download 1 of 1: starts from files.example (try 1 of 3)"),
        "{steps:#?}"
    );
    assert!(has("download 1 of 1: done: 5 of 10 bytes"), "{steps:#?}");
    assert!(
        has("1 new archive(s), 0 new package(s) of their own"),
        "{steps:#?}"
    );
    assert!(
        has("archive 1 (zip): lists 2 package file(s), 200 bytes"),
        "{steps:#?}"
    );
    // Why it is not installed from where it lies.
    assert!(
        has("archive 1 (zip): unpacks first: a-update.pkg: compressed"),
        "{steps:#?}"
    );
    assert!(has("archive 1 (zip): unpack to internal storage is on the PS5's queue (upload_zip, 200 bytes)"), "{steps:#?}");
    assert!(has("archive 1 (zip): unpacked to the PS5"), "{steps:#?}");
    assert!(
        has("archive 1 (zip): 2 package(s) read on the PS5: b-game.pkg: game CUSA00001 01.00; a-update.pkg: update CUSA00001 01.00"),
        "{steps:#?}"
    );
    // The install that failed, with what it ended as and why; and what did not run for it.
    assert!(
        has("b-game.pkg: install is on the PS5's queue (from the PS5)"),
        "{steps:#?}"
    );
    assert!(
        has("b-game.pkg: not installed (failed, no): it broke"),
        "{steps:#?}"
    );
    assert!(
        has("a-update.pkg: not installed: its game CUSA00001 did not install"),
        "{steps:#?}"
    );
    assert!(
        has("archive 1 (zip): failed at \"install\" (not_installed): it broke"),
        "{steps:#?}"
    );
    assert!(has("nothing more to do by itself: failed"), "{steps:#?}");
    // The same lines are in the engine's log, as installs are, and what failed is a warning.
    let line = |words: &str| logged.iter().find(|l| l.msg.contains(words));
    let why = line("unpacks first: a-update.pkg: compressed").expect("in the log");
    assert_eq!((why.cat, why.level), ("install", "info"));
    let failed = line("b-game.pkg: not installed (failed, no)").expect("in the log");
    assert_eq!((failed.cat, failed.level), ("install", "warn"));
    // Nothing of the link but its host, no archive name, no folder named after it.
    let all = format!(
        "{summary} {}",
        logged
            .iter()
            .map(|l| l.msg.as_str())
            .collect::<Vec<_>>()
            .join("\n")
    );
    for secret in [
        "S3CRET",
        "token=",
        "https://",
        "files.example/",
        "Set.zip",
        "zip_Set",
    ] {
        assert!(!all.contains(secret), "{secret} in {all}");
    }
    // What the report has of the list itself: states, counts, the words it failed with.
    let list = &summary["lists"][0];
    assert_eq!(list["state"], "failed");
    assert_eq!(list["links"]["done"], 1);
    let unit = &list["units"][0];
    assert_eq!(
        (
            &unit["kind"],
            &unit["why"],
            &unit["in_place"],
            &unit["unpacked"]
        ),
        (
            &json!("zip"),
            &json!("not_installed"),
            &json!(false),
            &json!(true)
        )
    );
    assert_eq!(unit["packages"][0]["name"], "b-game.pkg");
    assert_eq!(unit["packages"][0]["status"], "failed");
    for field in [
        "\"code\"",
        "\"password\"",
        "\"url\"",
        "\"token\"",
        "\"key\"",
    ] {
        assert!(!summary.to_string().contains(field), "{field} in {summary}");
    }
}

/// The reason is said for each way an archive can't be installed from where it lies, and for
/// the way it can.
#[tokio::test]
async fn why_an_archive_is_or_is_not_installed_from_where_it_lies_is_said() {
    let (stored, packed) = (
        zip::CompressionMethod::Stored,
        zip::CompressionMethod::Deflated,
    );
    for (tag, names, how, bend, said) in [
        (
            "why-stored",
            ["in/game.pkg"],
            stored,
            false,
            "installs from the archive: every package is only stored there",
        ),
        (
            "why-packed",
            ["in/game.pkg"],
            packed,
            false,
            "unpacks first: game.pkg: compressed",
        ),
        (
            "why-bent",
            ["in/game.pkg"],
            stored,
            true,
            "unpacks first: game.pkg: its checksum differs from the archive's",
        ),
        (
            "why-part",
            ["in/Game_0.pkg"],
            stored,
            false,
            "unpacks first: Game_0.pkg is a part of a package in parts",
        ),
    ] {
        let dir = scratch(tag);
        let path = zip_world(&dir, &names, how);
        if bend {
            let mut b = std::fs::read(&path).unwrap();
            let at = b.len() / 2;
            b[at] ^= 0xff;
            std::fs::write(&path, b).unwrap();
        }
        let world = Arc::new(Mutex::new(World {
            folder: Some(dir.clone()),
            names: names.iter().map(|n| n.to_string()).collect(),
            ..World::default()
        }));
        let e = engine(&dir, &world, true);
        e.add(&["Set.zip"], true).await;
        e.state("done").await;
        let (_, steps, _) = steps_of(&e);
        assert!(steps.iter().any(|s| s.contains(said)), "{tag}: {steps:#?}");
    }
    // The PS5 could not fetch it from the archive: said, and then why it is unpacked.
    let dir = scratch("why-refused");
    zip_world(&dir, &["in/game.pkg"], stored);
    let world = Arc::new(Mutex::new(World {
        folder: Some(dir.clone()),
        names: vec!["in/game.pkg".to_string()],
        refuses_in_place: true,
        ..World::default()
    }));
    let e = engine(&dir, &world, true);
    e.add(&["Set.zip"], true).await;
    e.state("done").await;
    let (_, steps, _) = steps_of(&e);
    let has = |words: &str| steps.iter().any(|s| s.contains(words));
    assert!(has("game.pkg: refused (stream_unreachable): the PS5 fetched nothing: put back, to be unpacked"), "{steps:#?}");
    assert!(
        has("the PS5 could not fetch a package from the archive (no way back): unpacks it instead"),
        "{steps:#?}"
    );
    assert!(
        has("every package installed: the unpacked copy was deleted from the PS5"),
        "{steps:#?}"
    );
}

/// The wait for the PS5 is one step when it starts and one when it ends, however long it lasts;
/// a cancel, a retry and what a restart found are steps too.
#[tokio::test]
async fn the_wait_for_the_ps5_a_cancel_a_retry_and_a_restart_are_steps() {
    let dir = scratch("steps-wait");
    let world: Arc<Mutex<World>> = Default::default();
    let e = engine(&dir, &world, false);
    let list = e.add(&PARTS, true).await;
    e.state("waiting_console").await;
    tokio::time::sleep(Duration::from_millis(150)).await;
    e.on.store(true, Ordering::SeqCst);
    e.state("done").await;
    let (_, steps, _) = steps_of(&e);
    let count = |words: &str| steps.iter().filter(|s| s.contains(words)).count();
    assert_eq!(count("waits for the PS5"), 1, "{steps:#?}");
    assert_eq!(count("the PS5 answers again"), 1, "{steps:#?}");
    assert_eq!(
        count("added for 192.0.2.77: 2 link(s), install=true, unpacks to internal storage"),
        1,
        "{steps:#?}"
    );
    e.act(&list, "retry", json!({})).await;
    e.act(&list, "cancel", json!({})).await;
    e.until(|l| l["active"] == false).await;
    let (_, steps, _) = steps_of(&e);
    assert!(
        steps.iter().any(|s| s.starts_with("retry: the whole list")),
        "{steps:#?}"
    );
    assert!(
        steps.iter().any(|s| s == "cancel: the whole list"),
        "{steps:#?}"
    );
    // No more than the last forty are kept.
    assert!(steps.len() <= 40, "{}", steps.len());
    // A restart: what it found is the list's first step afterwards.
    let world: Arc<Mutex<World>> = Default::default();
    world.lock().unwrap().hold_downloads = true;
    let dir = scratch("steps-restart");
    let (d, w) = (dir.clone(), world.clone());
    tokio::task::spawn_blocking(move || {
        let runtime = tokio::runtime::Runtime::new().unwrap();
        runtime.block_on(async {
            let e = engine(&d, &w, true);
            e.add(&PARTS, true).await;
            e.until(|l| l["links"][0]["status"] == "running" && l["links"][0]["path"].is_string())
                .await;
        });
        runtime.shutdown_timeout(Duration::from_secs(5));
    })
    .await
    .unwrap();
    world.lock().unwrap().hold_downloads = false;
    let later = engine(&dir, &world, true);
    later.state("done").await;
    let (_, steps, _) = steps_of(&later);
    assert!(
        steps[0]
            .starts_with("after a restart: 1 that ran go on, 0 that someone stopped stay stopped"),
        "{steps:#?}"
    );
}

/// A package in parts named after its first file (`Game.pkg`, `Game.pkg.0`, …, or a counted
/// `Old.pkg.001`, `Old.pkg.002`): the parts are unpacked with it and it is installed as the one
/// package it is.
#[tokio::test]
async fn the_parts_named_after_their_package_are_unpacked_and_go_in_with_it() {
    for (tag, names, first) in [
        (
            "after",
            ["in/Game.pkg", "in/Game.pkg.0", "in/Game.pkg.1"],
            "Game.pkg",
        ),
        (
            "counted",
            ["in/Old.pkg.001", "in/Old.pkg.002", "in/Old.pkg.003"],
            "Old.pkg.001",
        ),
    ] {
        let world = Arc::new(Mutex::new(World {
            names: names.iter().map(|n| n.to_string()).collect(),
            // The later files have no header of their own.
            headless: names[1..]
                .iter()
                .map(|n| n.rsplit('/').next().unwrap().to_string())
                .collect(),
            ..World::default()
        }));
        let e = engine(&scratch(tag), &world, true);
        e.add(&["Set.zip"], true).await;
        let list = e.state("done").await;
        assert_eq!(
            e.log(),
            [
                "get Set.zip".to_string(),
                "unpack /dl/Set.zip".to_string(),
                format!("install parts {first}"),
            ],
            "{tag}: {list}"
        );
        let packages = list["units"][0]["packages"].as_array().unwrap().clone();
        assert_eq!(packages.len(), 1, "{tag}: {list}");
        assert_eq!(packages[0]["name"], first);
        // The unpack keeps the parts beside the packages.
        let kept = world.lock().unwrap().unpacked_keeping.clone();
        assert_eq!(kept, [json!(["!*.pkg", "!*.fpkg", "!*.pkg.#"])], "{tag}");
    }
}

/// Detailed link objects (`{url, filename, headers}`) forward their filename override and custom
/// HTTP headers to `/api/pkg/remote/download/start`, seal the headers on disk, and never leak
/// header values in API answers or saved JSON.
#[tokio::test]
async fn detailed_links_forward_headers_and_seal_them_on_disk() {
    let world: Arc<Mutex<World>> = Default::default();
    let dir = scratch("detailed-headers");
    let e = engine(&dir, &world, true);
    let cookie = "session=SUPER_SECRET_COOKIE_999";
    let body = json!({
        "console": CONSOLE,
        "install": false,
        "links": [
            {
                "url": format!("https://files.example/dl/blob?{SECRET}"),
                "filename": "Game.part1.rar",
                "headers": {
                    "Cookie": cookie,
                    "Referer": "https://pan.example/s/123",
                    "User-Agent": "NetdiskUA/1.0"
                }
            }
        ]
    });
    let (status, created) = e.send(Method::POST, "/api/archive-links", body).await;
    assert_eq!(status, StatusCode::CREATED, "{created}");
    let list = e.state("done").await;
    assert!(
        !list.to_string().contains(cookie),
        "GET /api/archive-links must never expose header secrets: {list}"
    );
    let on_disk = std::fs::read_to_string(dir.join("archive-links.json")).unwrap();
    assert!(
        !on_disk.contains(cookie),
        "archive-links.json must seal headers on disk"
    );
    let starts = world.lock().unwrap().download_starts.clone();
    assert_eq!(starts.len(), 1);
    assert_eq!(starts[0]["filename"], "Game.part1.rar");
    assert_eq!(starts[0]["headers"]["Cookie"], cookie);
    assert_eq!(starts[0]["headers"]["Referer"], "https://pan.example/s/123");
    assert_eq!(starts[0]["headers"]["User-Agent"], "NetdiskUA/1.0");
}
