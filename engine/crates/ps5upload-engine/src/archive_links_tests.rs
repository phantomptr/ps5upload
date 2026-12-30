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
}

type W = State<Arc<Mutex<World>>>;

async fn download_start(State(w): W, Json(b): Json<Value>) -> (StatusCode, Json<Value>) {
    let mut w = w.lock().unwrap();
    let url = b["url"].as_str().unwrap();
    assert!(url.contains(SECRET), "the whole link is what is fetched");
    let file = url.rsplit('/').next().unwrap();
    let file = file.split('?').next().unwrap().to_string();
    w.log.push(format!("get {file}"));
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
    if let Some(d) = w.downloads.get_mut(b["id"].as_str().unwrap()) {
        d["cancelled"] = json!(true);
    }
    Json(json!({}))
}

async fn packages(State(w): W, Json(b): Json<Value>) -> (StatusCode, Json<Value>) {
    let want = w.lock().unwrap().password.clone();
    if want.is_some() && b["password"].as_str() != want.as_deref() {
        let e = json!({ "error": "rar_password_required" });
        return (StatusCode::BAD_REQUEST, Json(e));
    }
    let names = w.lock().unwrap().names.clone();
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
    Json(json!({ "job_id": job(&mut w, what, json!({ "status": "done" })) }))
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
    let end = if in_place && w.refuses_in_place {
        // The PS5 never fetched it: it can't reach this computer.
        json!({ "status": "x", "phase": "failed", "reason": "stream_unreachable", "hint": "no way back" })
    } else if w.bad.contains(&name) {
        json!({ "status": "x", "phase": "failed", "reason": "no", "hint": "it broke" })
    } else {
        json!({ "status": "x", "phase": "done", "verdict": "installed" })
    };
    Json(json!({ "job": job(&mut w, format!("{how} {name}"), end) }))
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

async fn probe(Json(b): Json<Value>) -> Json<Value> {
    let update = b["path"].as_str().unwrap().contains("update");
    let category = if update { "gp" } else { "gd" };
    Json(json!({ "category": category, "title_id": "CUSA00001", "app_ver": "01.00" }))
}

async fn volumes(State(w): W) -> Json<Value> {
    let room = w.lock().unwrap().room.unwrap_or(1 << 40);
    Json(json!({ "volumes": [{ "path": "/user", "allocatable_bytes": room }] }))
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
}

/// An engine whose files are in `dir`.
fn engine(dir: &std::path::Path, world: &Arc<Mutex<World>>, on: bool) -> Engine {
    let on = Arc::new(AtomicBool::new(on));
    let queue = QueueState::for_test(Some(dir.join("engine-queue.json")), on.clone(), FAST);
    let links = ArchiveLinks::new(Some(dir.join("archive-links.json")), queue.clone());
    queue.set_links(links.clone());
    let app = Router::new()
        .route("/api/pkg/remote/download/start", post(download_start))
        .route("/api/pkg/remote/download/status", get(download_status))
        .route("/api/pkg/remote/download/cancel", post(download_cancel))
        .route("/api/rar/packages", post(packages))
        .route("/api/transfer/rar", post(unpack))
        .route("/api/transfer/zip", post(unpack))
        .route("/api/pkg/install", post(install))
        .route("/api/jobs/{id}", get(job_state))
        .route("/api/jobs/{id}/cancel", post(job_cancel))
        .route("/api/pkg/console-probe", post(probe))
        .route("/api/ps5/volumes", get(volumes))
        .route("/api/ps5/fs/mkdir", post(|| async { Json(json!({})) }))
        .route("/api/ps5/fs/delete", post(delete))
        .with_state(world.clone())
        .merge(queue_api::router(queue.clone()))
        .merge(router(links.clone()));
    queue.attach(app.clone(), Default::default());
    links.start();
    Engine {
        app,
        world: world.clone(),
        on,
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
