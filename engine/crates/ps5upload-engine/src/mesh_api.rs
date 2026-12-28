//! This engine as one of the devices that use a console (8.0.0, `ps5upload_core::mesh`).
//!
//! * `GET  /api/mesh/me`                      -> `{id,name,kind,os,app,docker_volume}`
//! * `POST /api/mesh/me`        `{name}`      -> the same (renames this device everywhere)
//! * `GET  /api/mesh/state?addr=&since=&ev=&client=` -> the console's picture, or `{"same":true}`
//! * `POST /api/mesh/activity`  `{addr,client,items}` -> what one window of this app is doing
//! * `POST /api/mesh/lock`      `{addr,op,name,ttl?,force?,label?}`
//! * `POST /api/mesh/device`    `{addr,op,id,name?}`
//! * `POST /api/mesh/settings`  `{addr,require_approval?,prune_days?}`
//! * `GET  /api/mesh/doc?addr=&name=` / `POST /api/mesh/doc` `{addr,name,base,doc}`
//! * `POST /api/mesh/announce`  `{addr,kind,text?}`
//!
//! Each answer carries `supported`: false when the helper predates the mesh, and the app then
//! behaves as before. The engine says hello to a console before its first mesh call and again
//! every few minutes, and whenever the helper says it has not met us (a restarted helper).
//!
//! Presence: every window of this app (the desktop window, each browser on a Docker engine) posts
//! what it is doing; the engine sends the console the union, and drops a window that stopped
//! posting. On a Docker engine the number of browsers using it rides along as one more item.
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};

use axum::extract::Query;
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use axum::Json;
use ps5upload_core::mesh::{self, Hello, PlayHost};
use serde::Deserialize;
use serde_json::{json, Value};

use crate::json_err;

/// The HTTP port this engine listens on for other devices; 0 until it is listening, or when it
/// listens on its own computer only (the console could not reach it).
static PLAY_PORT: std::sync::atomic::AtomicU16 = std::sync::atomic::AtomicU16::new(0);

/// Called once the engine listens at `at`: the hello then tells each console's PS5Upload Play
/// where to reach this engine (the next hello: one is said every few minutes).
pub(crate) fn set_listening(at: std::net::SocketAddr) {
    PLAY_PORT.store(play_port(at), std::sync::atomic::Ordering::Relaxed);
}

/// The HTTP port the consoles reach this engine on (0: not known yet, or this computer only).
pub(crate) fn play_port_now() -> u16 {
    PLAY_PORT.load(std::sync::atomic::Ordering::Relaxed)
}

/// The port a console reaches an engine listening at `at` on; 0 for a loopback-only listener.
fn play_port(at: std::net::SocketAddr) -> u16 {
    if at.ip().is_loopback() {
        0
    } else {
        at.port()
    }
}

/// What the hello says about PS5Upload Play for an engine listening on `port` (0: not reachable).
fn play_host(port: u16) -> Option<PlayHost> {
    (port != 0).then(|| PlayHost {
        port,
        join_ws: "/api/join/ws".into(),
        app_ws: "/api/play/app".into(),
    })
}

/// Say hello again after this long, so the console's "last seen" and our name stay current.
const HELLO_EVERY: Duration = Duration::from_secs(300);
/// A window that has not posted its activity or polled for this long is gone. Above a minute: a
/// browser throttles a hidden tab's timers to about once a minute, and a tab in the background is
/// still there.
const CLIENT_GONE: Duration = Duration::from_secs(75);
/// How often the engine looks at what the consoles should show, with or without a window.
const PRESENCE_TICK: Duration = Duration::from_secs(10);
/// After a console did not take the update, leave it this long.
const PRESENCE_RETRY: Duration = Duration::from_secs(60);

#[derive(Default)]
struct ConsoleState {
    hello_at: Option<Instant>,
    /// Per window: when it last spoke, and its items.
    clients: HashMap<String, (Instant, Vec<Value>)>,
    /// What the console last accepted from us.
    pushed: Option<Value>,
    /// The helper's version its hello answer gave, and whether it said it serves PS5Upload
    /// Play's loopback app API (`app_api`; None: it did not say).
    helper: Option<(String, Option<bool>)>,
}

/// The first helper with PS5Upload Play's loopback app API (127.0.0.1:9181).
const APP_API_SINCE: (u32, u32, u32) = (13, 0, 0);

/// `"13.0.1"` (or `"13.0.1-beta.2"`) as numbers.
fn version_triple(v: &str) -> Option<(u32, u32, u32)> {
    let mut it = v
        .trim()
        .split(['.', '-', '+'])
        .map(|p| p.parse::<u32>().ok());
    Some((it.next()??, it.next()??, it.next()??))
}

/// What a hello answer says of the helper: its version, and whether it serves the app API (what
/// it said, else by its version).
fn helper_from(reply: &Value) -> Option<(String, Option<bool>)> {
    let v = reply["helper"].as_str().filter(|v| !v.is_empty())?;
    let said = reply["app_api"].as_bool();
    Some((v.to_string(), said))
}

/// The helper on `console` as its last hello answer gave it: `(version, app_api)`. `app_api` is
/// what it said, else whether its version has the app API; None when unknown.
pub(crate) fn helper_info(console: &str) -> (Option<String>, Option<bool>) {
    let want = crate::vinput_api::host_key(console);
    let map = lock_consoles();
    let newest = map
        .iter()
        .filter(|(addr, _)| crate::vinput_api::host_key(addr) == want)
        .filter_map(|(_, c)| Some((c.hello_at?, c.helper.clone()?)))
        .max_by_key(|(t, _)| *t)
        .map(|(_, h)| h);
    match newest {
        None => (None, None),
        Some((v, said)) => {
            let by_version = version_triple(&v).map(|t| t >= APP_API_SINCE);
            (Some(v), said.or(by_version))
        }
    }
}

fn consoles() -> &'static Mutex<HashMap<String, ConsoleState>> {
    static C: OnceLock<Mutex<HashMap<String, ConsoleState>>> = OnceLock::new();
    C.get_or_init(Default::default)
}

fn lock_consoles() -> std::sync::MutexGuard<'static, HashMap<String, ConsoleState>> {
    consoles().lock().unwrap_or_else(|e| e.into_inner())
}

/// The consoles this engine has greeted or been asked about since it started, sorted.
pub(crate) fn greeted_consoles() -> Vec<String> {
    let mut consoles: Vec<String> = lock_consoles().keys().cloned().collect();
    consoles.sort();
    consoles
}

/// How long ago the helper on `console` last answered our hello (seconds), or None when it never
/// did since this engine started.
pub(crate) fn helper_seen_s(console: &str) -> Option<u64> {
    let want = crate::vinput_api::host_key(console);
    let now = Instant::now();
    lock_consoles()
        .iter()
        .filter(|(addr, _)| crate::vinput_api::host_key(addr) == want)
        .filter_map(|(_, c)| c.hello_at)
        .map(|t| now.saturating_duration_since(t).as_secs())
        .min()
}

/// The mesh for a bug report: what kind of device this engine is and, per console it greets,
/// how many app windows are active and whether the console took our presence. No names.
pub(crate) fn diag_summary() -> Value {
    let now = Instant::now();
    let consoles: Vec<Value> = lock_consoles()
        .values()
        .map(|c| {
            json!({
                "hello_s_ago": c.hello_at.map(|t| now.saturating_duration_since(t).as_secs()),
                "windows": c.clients.values().filter(|(t, _)| now.saturating_duration_since(*t) < CLIENT_GONE).count(),
                "presence_pushed": c.pushed.is_some(),
            })
        })
        .collect();
    json!({ "kind": kind(), "consoles": consoles })
}

// ---- who we are ----

pub fn kind() -> &'static str {
    if cfg!(target_os = "android") {
        "android"
    } else if cfg!(target_os = "ios") {
        "ios"
    } else if is_docker() {
        "docker"
    } else {
        "desktop"
    }
}

fn is_docker() -> bool {
    crate::pkg_install::in_container()
}

fn os_label() -> String {
    match std::env::consts::OS {
        "macos" => "macOS".into(),
        "windows" => "Windows".into(),
        "linux" => "Linux".into(),
        "android" => "Android".into(),
        "ios" => "iOS".into(),
        other => other.into(),
    }
}

fn me_path() -> Option<PathBuf> {
    Some(ps5upload_core::state_dir::state_dir()?.join("mesh-me.json"))
}

fn saved_name() -> Option<String> {
    let text = std::fs::read_to_string(me_path()?).ok()?;
    let v: Value = serde_json::from_str(&text).ok()?;
    let n = v.get("name")?.as_str()?.trim().to_string();
    (!n.is_empty()).then_some(n)
}

/// The computer's own name, without starting a program on a phone.
fn host_name() -> Option<String> {
    let clean = |s: String| {
        let s = s.trim().to_string();
        (!s.is_empty()).then_some(s)
    };
    if let Ok(n) = std::env::var("PS5UPLOAD_DEVICE_NAME") {
        if let Some(n) = clean(n) {
            return Some(n);
        }
    }
    if cfg!(target_os = "android") || cfg!(target_os = "ios") {
        return None;
    }
    if cfg!(target_os = "windows") {
        return std::env::var("COMPUTERNAME").ok().and_then(clean);
    }
    if cfg!(target_os = "macos") {
        if let Ok(o) = std::process::Command::new("scutil")
            .args(["--get", "ComputerName"])
            .output()
        {
            if let Some(n) = clean(String::from_utf8_lossy(&o.stdout).into_owned()) {
                return Some(n);
            }
        }
    }
    if is_docker() {
        return None; // the container's host name is its id: say "Docker" instead
    }
    std::fs::read_to_string("/etc/hostname")
        .ok()
        .and_then(clean)
}

fn default_name() -> String {
    match kind() {
        "android" => "Android device".into(),
        "ios" => "iPhone or iPad".into(),
        "docker" => host_name().unwrap_or_else(|| "Docker".into()),
        _ => host_name().unwrap_or_else(|| format!("{} computer", os_label())),
    }
}

fn name() -> String {
    mesh_name(&saved_name().unwrap_or_else(default_name))
}

/// The most a console keeps of a device name, in bytes (the helper's 64-byte field, `mesh.c`).
const NAME_BYTES: usize = 63;

/// A device name as every console keeps it: a control character is a space, and it is cut to
/// [`NAME_BYTES`] on a character boundary, as the helper cuts it (`clean_field`). A longer one
/// used to be dropped whole by the helper, so the consoles went on showing the old name, while
/// this engine wrote the new one into its drives.
pub(crate) fn mesh_name(s: &str) -> String {
    let s: String = s
        .chars()
        .map(|c| if c < ' ' || c == '\u{7f}' { ' ' } else { c })
        .collect();
    let mut end = s.len().min(NAME_BYTES);
    while !s.is_char_boundary(end) {
        end -= 1;
    }
    s[..end].to_string()
}

/// This device's name, as the consoles list it.
pub(crate) fn device_name() -> String {
    name()
}

fn hello_info() -> Hello {
    Hello {
        name: name(),
        kind: kind().into(),
        os: os_label(),
        app: env!("CARGO_PKG_VERSION").into(),
        play: play_host(PLAY_PORT.load(std::sync::atomic::Ordering::Relaxed)),
    }
}

pub(crate) fn id_hex() -> Option<String> {
    let id = crate::ava1_api::identity()?;
    Some(id.public().iter().map(|b| format!("{b:02x}")).collect())
}

/// Docker only: whether the engine's data folder (/data, or wherever PS5UPLOAD_DATA_DIR points)
/// is on a volume the host keeps (a named volume or a folder), not the anonymous one Docker makes
/// when none was given (a new one, so a new device, on every update). None outside Docker or when
/// it cannot be told.
fn docker_volume_kept() -> Option<bool> {
    if kind() != "docker" {
        return None;
    }
    let info = std::fs::read_to_string("/proc/self/mountinfo").ok()?;
    let dir = ps5upload_core::state_dir::state_dir()?;
    Some(kept_mount(&info, &dir.to_string_lossy()))
}

/// Whether the mount holding `dir` (the longest mount point it is under) is a kept volume.
fn kept_mount(mountinfo: &str, dir: &str) -> bool {
    let under = |mp: &str| mp == "/" || dir == mp || dir.starts_with(&format!("{mp}/"));
    let best = mountinfo
        .lines()
        .filter_map(|line| {
            let f: Vec<&str> = line.split(' ').collect();
            (f.len() > 4 && under(f[4])).then(|| (f[4], f[3]))
        })
        .max_by_key(|(mp, _)| mp.len());
    match best {
        // The container's own disk: gone with the container.
        None | Some(("/", _)) => false,
        // Field 4 is the source path inside its filesystem. An anonymous volume is
        // .../volumes/<64 hex>/_data.
        Some((_, root)) => {
            !(root
                .split('/')
                .any(|p| p.len() == 64 && p.bytes().all(|b| b.is_ascii_hexdigit()))
                && root.ends_with("/_data"))
        }
    }
}

#[cfg(test)]
mod volume_tests {
    use super::kept_mount;

    const INFO: &str = "1 0 0:1 / / rw - overlay overlay rw\n\
        2 1 0:2 /Users/me/ps5u/config /config rw - virtiofs x rw\n\
        3 1 0:3 /var/lib/docker/volumes/0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef/_data /data rw - ext4 y rw\n\
        4 1 0:4 /var/lib/docker/volumes/ps5u/_data /named rw - ext4 z rw";

    #[test]
    fn the_mount_holding_the_data_folder_decides() {
        assert!(kept_mount(INFO, "/config"));
        assert!(kept_mount(INFO, "/config/.ps5upload"));
        assert!(!kept_mount(INFO, "/data")); // anonymous volume
        assert!(!kept_mount(INFO, "/data/.ps5upload"));
        assert!(kept_mount(INFO, "/named/x"));
        assert!(!kept_mount(INFO, "/elsewhere")); // the container's own disk
        assert!(!kept_mount(INFO, "/configx")); // not under /config
    }
}

fn me_json() -> Value {
    json!({
        "id": id_hex(),
        "name": name(),
        "kind": kind(),
        "os": os_label(),
        "app": env!("CARGO_PKG_VERSION"),
        "docker_volume": docker_volume_kept(),
    })
}

pub async fn me_get() -> Response {
    let v = tokio::task::spawn_blocking(me_json)
        .await
        .unwrap_or(Value::Null);
    Json(v).into_response()
}

#[derive(Deserialize)]
pub struct MeSet {
    name: String,
}

pub async fn me_set(Json(req): Json<MeSet>) -> Response {
    // Kept as the consoles will keep it, so this device shows the name they show.
    let n = mesh_name(req.name.trim());
    let r = tokio::task::spawn_blocking(move || -> anyhow::Result<Value> {
        let path = me_path().ok_or_else(|| anyhow::anyhow!("no data directory"))?;
        if n.is_empty() {
            let _ = std::fs::remove_file(&path);
        } else {
            std::fs::write(&path, serde_json::to_vec(&json!({ "name": n }))?)?;
        }
        // Every console hears the new name on our next call. A hello on its way still says the old
        // one: it must not count as this one (`said`).
        NAMED.fetch_add(1, Ordering::SeqCst);
        for c in lock_consoles().values_mut() {
            c.hello_at = None;
        }
        Ok(me_json())
    })
    .await
    .map_err(anyhow::Error::from)
    .and_then(|r| r);
    answer_result(r)
}

// ---- calls ----

fn unsupported() -> Value {
    json!({ "supported": false })
}

fn with_supported(v: Option<Value>) -> Value {
    match v {
        None => unsupported(),
        Some(Value::Object(mut o)) => {
            o.insert("supported".into(), true.into());
            Value::Object(o)
        }
        Some(other) => json!({ "supported": true, "value": other }),
    }
}

/// Hello if due, then `f`; a helper that has not met us (it restarted) gets a hello and the call
/// once more. `Ok(None)`: the helper predates the mesh.
pub(crate) fn call(
    addr: &str,
    f: impl Fn() -> anyhow::Result<Option<Value>>,
) -> anyhow::Result<Option<Value>> {
    let due = lock_consoles()
        .get(addr)
        .and_then(|c| c.hello_at)
        .is_none_or(|t| t.elapsed() >= HELLO_EVERY);
    if due && !hello(addr)? {
        return Ok(None);
    }
    match f() {
        Err(e) if mesh::needs_hello(&e) => {
            if !hello(addr)? {
                return Ok(None);
            }
            f()
        }
        r => r,
    }
}

/// Says hello on a session that just opened (ps5upload_ava1::pool::on_new_session): any work
/// opens one, not only mesh calls, and a console lists a device that never said hello as an
/// app from before 8.0.0. Best effort: an old helper or a dropped session is tried again later.
pub(crate) fn greet(addr: &str) {
    if let Err(e) = hello(addr) {
        crate::log_debug!("mesh hello to {addr} on a new session: {e:#}");
    }
    // A new session may be a restarted helper, which forgot the grant for PS5Upload Play.
    crate::play_app::push_grant(addr);
}

/// How often this device got a new name.
static NAMED: AtomicU64 = AtomicU64::new(0);

/// A console heard our hello, made when we had been named `named` times. Renamed since: it knows
/// the old name, so the next call says hello again. Called with the consoles locked, as the rename
/// clears them.
fn said(c: &mut ConsoleState, named: u64) {
    c.hello_at = (NAMED.load(Ordering::SeqCst) == named).then(Instant::now);
}

/// false: the helper predates the mesh.
fn hello(addr: &str) -> anyhow::Result<bool> {
    let named = NAMED.load(Ordering::SeqCst);
    let r = mesh::hello(addr, &hello_info())?;
    let mut map = lock_consoles();
    let c = map.entry(addr.to_string()).or_default();
    said(c, named);
    c.helper = r.as_ref().and_then(helper_from);
    // A restarted helper forgot our presence: send it again.
    c.pushed = None;
    Ok(r.is_some())
}

#[cfg(test)]
mod helper_tests {
    use super::*;

    /// Renamed while a hello with the old name was on its way: that hello counted, and the PS5
    /// showed the old name for up to five minutes.
    #[test]
    fn a_hello_from_before_a_rename_is_said_again() {
        let mut c = ConsoleState::default();
        let before = NAMED.fetch_add(1, Ordering::SeqCst);
        said(&mut c, before);
        assert!(c.hello_at.is_none());
        // One made with the name of now counts. (Another test may rename meanwhile: then again.)
        for _ in 0..100 {
            said(&mut c, NAMED.load(Ordering::SeqCst));
            if c.hello_at.is_some() {
                return;
            }
        }
        panic!("a hello with the current name never counted");
    }

    #[test]
    fn the_helpers_version_and_app_api_come_from_its_hello_answer() {
        assert_eq!(version_triple("13.0.0"), Some((13, 0, 0)));
        assert_eq!(version_triple("12.6.45-beta.1"), Some((12, 6, 45)));
        assert_eq!(version_triple("x"), None);
        assert_eq!(helper_from(&json!({"ok": true, "helper": ""})), None);
        assert_eq!(helper_from(&json!({"ok": true})), None);
        let t0 = Instant::now();
        let n = std::cell::Cell::new(0u64);
        let at = |addr: &str, reply: Value| {
            n.set(n.get() + 1);
            let mut map = lock_consoles();
            let c = map.entry(addr.to_string()).or_default();
            c.hello_at = Some(t0 + Duration::from_millis(n.get()));
            c.helper = helper_from(&reply);
        };
        assert_eq!(helper_info("10.1.2.3"), (None, None));
        // An old helper: its version, and no app API by its version.
        at("10.1.2.3", json!({"ok": true, "helper": "12.6.40"}));
        assert_eq!(
            helper_info("10.1.2.3"),
            (Some("12.6.40".into()), Some(false))
        );
        // A new one by its version, the port of the address left out.
        at("10.1.2.3:9120", json!({"ok": true, "helper": "13.0.1"}));
        assert_eq!(helper_info("10.1.2.3"), (Some("13.0.1".into()), Some(true)));
        // What it says wins over its version.
        at(
            "10.1.2.4",
            json!({"ok": true, "helper": "12.6.45", "app_api": true}),
        );
        assert_eq!(helper_info("10.1.2.4").1, Some(true));
        at("10.1.2.5", json!({"ok": true, "helper": "weird"}));
        assert_eq!(helper_info("10.1.2.5"), (Some("weird".into()), None));
    }
}

/// A transfer this engine runs against a console: what its window would say if it had one.
struct NotedJob {
    host: String,
    kind: &'static str,
    title: String,
    /// When it was noted: the job is not in the job map until its planning is done (a stat of
    /// every file for a big list), and is not forgotten for that meanwhile.
    at: Instant,
}

/// How long a noted transfer may take to show up in the job map before it counts as one that
/// never started.
const NOTED_PLANNING: Duration = Duration::from_secs(600);

/// Whether a noted job stays: running, or not in the map yet and still within its planning time.
fn noted_stays(state: Option<&crate::JobState>, noted_at: Instant, now: Instant) -> bool {
    match state {
        Some(crate::JobState::Running { .. }) => true,
        Some(_) => false,
        None => now.saturating_duration_since(noted_at) < NOTED_PLANNING,
    }
}

fn noted_jobs() -> &'static Mutex<HashMap<uuid::Uuid, NotedJob>> {
    static NOTED: OnceLock<Mutex<HashMap<uuid::Uuid, NotedJob>>> = OnceLock::new();
    NOTED.get_or_init(Default::default)
}

/// A transfer started. It keeps running when the tab that asked for it closes, and the other
/// devices should still see it: the helper would otherwise be restarted under it.
pub(crate) fn note_job(job: uuid::Uuid, addr: &str, kind: &'static str, dest: &str) {
    let title: String = dest
        .trim_end_matches('/')
        .rsplit('/')
        .next()
        .unwrap_or("")
        .chars()
        .take(80)
        .collect();
    noted_jobs()
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .insert(
            job,
            NotedJob {
                host: ps5upload_core::events::console_host(addr),
                kind,
                title,
                at: Instant::now(),
            },
        );
}

type JobMap = std::sync::Arc<Mutex<HashMap<uuid::Uuid, crate::JobState>>>;

fn job_map() -> &'static OnceLock<JobMap> {
    static JOBS: OnceLock<JobMap> = OnceLock::new();
    &JOBS
}

/// Percent to the nearest ten: a percent every few seconds would be a write to the console for
/// each, in the middle of the transfer it describes.
fn rough_pct(sent: u64, total: u64) -> Option<u64> {
    (total > 0).then(|| (sent.saturating_mul(10) / total).min(10) * 10)
}

/// The presence items for the transfers this engine runs against `addr`. Finished jobs are
/// forgotten here.
fn engine_job_items(addr: &str) -> Vec<Value> {
    let Some(jobs) = job_map().get() else {
        return Vec::new();
    };
    let host = ps5upload_core::events::console_host(addr);
    let jobs = jobs.lock().unwrap_or_else(|e| e.into_inner());
    let mut noted = noted_jobs().lock().unwrap_or_else(|e| e.into_inner());
    let now = Instant::now();
    noted.retain(|id, n| noted_stays(jobs.get(id), n.at, now));
    noted
        .iter()
        .filter(|(_, n)| n.host == host)
        .filter_map(|(id, n)| match jobs.get(id) {
            Some(crate::JobState::Running {
                bytes_sent,
                total_bytes,
                ..
            }) => Some(json!({
                "kind": n.kind,
                "title": n.title,
                "pct": rough_pct(*bytes_sent, *total_bytes),
            })),
            _ => None,
        })
        .collect()
}

/// The union of every live window's items (plus, on Docker, how many browsers use this engine), if
/// it differs from what the console has. With no window left, what this engine itself is running.
fn presence_due(addr: &str, now: Instant) -> Option<Value> {
    let own_jobs = engine_job_items(addr);
    let mut map = lock_consoles();
    let c = map.entry(addr.to_string()).or_default();
    c.clients
        .retain(|_, (t, _)| now.duration_since(*t) < CLIENT_GONE);
    let mut items: Vec<Value> = c.clients.values().flat_map(|(_, i)| i.clone()).collect();
    if c.clients.is_empty() {
        items.extend(own_jobs);
    }
    if kind() == "docker" && !c.clients.is_empty() {
        items.push(json!({ "kind": "browsers", "count": c.clients.len() }));
    }
    // The console keeps 1.5 KiB per device: the newest items first, cut to fit.
    let mut v = Value::Array(items);
    while serde_json::to_vec(&v).map_or(0, |b| b.len()) > 1400 {
        match &mut v {
            Value::Array(a) if !a.is_empty() => {
                a.pop();
            }
            _ => break,
        }
    }
    if c.pushed.as_ref() == Some(&v) {
        None
    } else {
        Some(v)
    }
}

fn push_presence(addr: &str) -> anyhow::Result<()> {
    if let Some(items) = presence_due(addr, Instant::now()) {
        if call(addr, || mesh::activity(addr, &items))?.is_some() {
            lock_consoles().entry(addr.to_string()).or_default().pushed = Some(items);
        }
    }
    Ok(())
}

/// The consoles to keep current: those this engine has greeted, also when it was renamed since.
fn greeted() -> Vec<String> {
    lock_consoles()
        .iter()
        .filter(|(_, c)| c.hello_at.is_some() || c.helper.is_some())
        .map(|(a, _)| a.clone())
        .collect()
}

/// The console knows this device, and not by the name it has now.
fn unheard(addr: &str) -> bool {
    lock_consoles()
        .get(addr)
        .is_some_and(|c| c.hello_at.is_none() && c.helper.is_some())
}

/// The presence used to move only when a window called: with none left, the console went on
/// showing the last list ("Docker: Remote Play" long after it ended), and nothing ever said an
/// upload was still running with its tab closed. Sends nothing unless the list changed.
pub(crate) fn spawn_presence(jobs: JobMap) {
    let _ = job_map().set(jobs);
    tokio::spawn(async {
        let mut wait_until: HashMap<String, Instant> = HashMap::new();
        loop {
            tokio::time::sleep(PRESENCE_TICK).await;
            for addr in greeted() {
                let now = Instant::now();
                if wait_until.get(&addr).is_some_and(|t| now < *t) {
                    continue;
                }
                let target = addr.clone();
                // Renamed since its last hello, with nothing new to show: it would go on with the old
                // name until something calls it. Only over a connection that is there anyway.
                let mut heard = true;
                if unheard(&addr) && ps5upload_ava1::pool::pool().has_session(&addr).await {
                    let target = addr.clone();
                    heard = tokio::task::spawn_blocking(move || hello(&target))
                        .await
                        .is_ok_and(|r| r.is_ok());
                }
                // A console that refuses the hello is left alone for a while too.
                let pushed = heard
                    && tokio::task::spawn_blocking(move || push_presence(&target))
                        .await
                        .is_ok_and(|r| r.is_ok());
                if pushed {
                    wait_until.remove(&addr);
                } else {
                    wait_until.insert(addr, now + PRESENCE_RETRY);
                }
            }
        }
    });
}

fn seen(addr: &str, client: Option<&str>) {
    if let Some(cl) = client.filter(|c| !c.is_empty() && c.len() <= 64) {
        let mut map = lock_consoles();
        let c = map.entry(addr.to_string()).or_default();
        let e = c
            .clients
            .entry(cl.to_string())
            .or_insert_with(|| (Instant::now(), Vec::new()));
        e.0 = Instant::now();
    }
}

async fn answer(f: impl FnOnce() -> anyhow::Result<Value> + Send + 'static) -> Response {
    let r = tokio::task::spawn_blocking(f)
        .await
        .map_err(anyhow::Error::from)
        .and_then(|r| r);
    answer_result(r)
}

fn answer_result(r: anyhow::Result<Value>) -> Response {
    match r {
        Ok(v) => (StatusCode::OK, Json(v)).into_response(),
        Err(e) => json_err(StatusCode::BAD_GATEWAY, format!("{e:#}")).into_response(),
    }
}

#[derive(Deserialize)]
pub struct StateQuery {
    #[serde(alias = "console", alias = "host")]
    addr: Option<String>,
    since: Option<u64>,
    ev: Option<u64>,
    client: Option<String>,
}

pub async fn state(Query(q): Query<StateQuery>) -> Response {
    let Some(addr) = crate::required_console_addr(q.addr) else {
        return crate::missing_console_addr();
    };
    answer(move || {
        seen(&addr, q.client.as_deref());
        // Presence first, so the answer already shows it.
        let _ = push_presence(&addr);
        let r = call(&addr, || {
            mesh::state(&addr, q.since.unwrap_or(0), q.ev.unwrap_or(0))
        })?;
        Ok(with_supported(r))
    })
    .await
}

#[derive(Deserialize)]
pub struct ActivityReq {
    #[serde(alias = "console", alias = "host")]
    addr: Option<String>,
    client: String,
    #[serde(default)]
    items: Vec<Value>,
}

pub async fn activity(Json(req): Json<ActivityReq>) -> Response {
    let Some(addr) = crate::required_console_addr(req.addr) else {
        return crate::missing_console_addr();
    };
    answer(move || {
        if req.client.is_empty() || req.client.len() > 64 {
            anyhow::bail!("bad client id");
        }
        lock_consoles()
            .entry(addr.clone())
            .or_default()
            .clients
            .insert(
                req.client,
                (Instant::now(), req.items.into_iter().take(16).collect()),
            );
        push_presence(&addr)?;
        Ok(json!({ "supported": true, "ok": true }))
    })
    .await
}

#[derive(Deserialize)]
pub struct LockReq {
    #[serde(alias = "console", alias = "host")]
    addr: Option<String>,
    op: String,
    name: String,
    ttl: Option<u64>,
    #[serde(default)]
    force: bool,
    #[serde(default)]
    label: String,
    /// The window asking (a browser of this engine): its locks are its own.
    #[serde(default)]
    owner: String,
}

pub async fn lock(Json(req): Json<LockReq>) -> Response {
    let Some(addr) = crate::required_console_addr(req.addr) else {
        return crate::missing_console_addr();
    };
    answer(move || {
        let r = call(&addr, || {
            mesh::lock(
                &addr,
                &req.op,
                &req.name,
                req.ttl.unwrap_or(60),
                req.force,
                &req.label,
                &req.owner,
            )
        })?;
        Ok(with_supported(r))
    })
    .await
}

#[derive(Deserialize)]
pub struct DeviceReq {
    #[serde(alias = "console", alias = "host")]
    addr: Option<String>,
    op: String,
    id: String,
    name: Option<String>,
}

pub async fn device(Json(req): Json<DeviceReq>) -> Response {
    let Some(addr) = crate::required_console_addr(req.addr) else {
        return crate::missing_console_addr();
    };
    // A new name, cut as the console keeps it.
    let name = req.name.as_deref().map(mesh_name);
    answer(move || {
        let r = call(&addr, || {
            mesh::device(&addr, &req.op, &req.id, name.as_deref())
        })?;
        Ok(with_supported(r))
    })
    .await
}

#[derive(Deserialize)]
pub struct SettingsReq {
    #[serde(alias = "console", alias = "host")]
    addr: Option<String>,
    require_approval: Option<bool>,
    prune_days: Option<u64>,
}

pub async fn settings(Json(req): Json<SettingsReq>) -> Response {
    let Some(addr) = crate::required_console_addr(req.addr) else {
        return crate::missing_console_addr();
    };
    answer(move || {
        let r = call(&addr, || {
            mesh::settings(&addr, req.require_approval, req.prune_days)
        })?;
        Ok(with_supported(r))
    })
    .await
}

#[derive(Deserialize)]
pub struct DocQuery {
    #[serde(alias = "console", alias = "host")]
    addr: Option<String>,
    name: String,
}

pub async fn doc_get(Query(q): Query<DocQuery>) -> Response {
    let Some(addr) = crate::required_console_addr(q.addr) else {
        return crate::missing_console_addr();
    };
    answer(move || {
        Ok(with_supported(call(&addr, || {
            mesh::doc_get(&addr, &q.name)
        })?))
    })
    .await
}

#[derive(Deserialize)]
pub struct DocPut {
    #[serde(alias = "console", alias = "host")]
    addr: Option<String>,
    name: String,
    base: u64,
    doc: Value,
}

pub async fn doc_put(Json(req): Json<DocPut>) -> Response {
    let Some(addr) = crate::required_console_addr(req.addr) else {
        return crate::missing_console_addr();
    };
    if !req.doc.is_object() {
        return json_err(StatusCode::BAD_REQUEST, "doc must be an object").into_response();
    }
    answer(move || {
        let r = call(&addr, || {
            mesh::doc_put(&addr, &req.name, req.base, &req.doc)
        })?;
        Ok(with_supported(r))
    })
    .await
}

#[derive(Deserialize)]
pub struct AnnounceReq {
    #[serde(alias = "console", alias = "host")]
    addr: Option<String>,
    kind: String,
    #[serde(default)]
    text: String,
}

pub async fn announce(Json(req): Json<AnnounceReq>) -> Response {
    let Some(addr) = crate::required_console_addr(req.addr) else {
        return crate::missing_console_addr();
    };
    answer(move || {
        let r = call(&addr, || mesh::announce(&addr, &req.kind, &req.text))?;
        Ok(with_supported(r))
    })
    .await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_hello_offers_play_only_on_a_port_a_console_can_reach() {
        let at = |s: &str| s.parse::<std::net::SocketAddr>().unwrap();
        assert_eq!(play_port(at("0.0.0.0:19113")), 19113);
        assert_eq!(play_port(at("192.168.1.20:19200")), 19200);
        assert_eq!(play_port(at("127.0.0.1:19113")), 0);
        assert_eq!(play_port(at("[::1]:19113")), 0);
        assert_eq!(play_host(0), None);
        let p = play_host(19113).expect("offered");
        assert_eq!(
            (p.port, p.join_ws.as_str(), p.app_ws.as_str()),
            (19113, "/api/join/ws", "/api/play/app")
        );
        let body = mesh::hello_body(&Hello {
            play: play_host(19113),
            ..Hello::default()
        });
        assert_eq!(body["play"]["port"], 19113);
        let body = mesh::hello_body(&Hello {
            play: play_host(0),
            ..Hello::default()
        });
        assert!(body.get("play").is_none(), "{body}");
    }

    #[test]
    fn presence_is_the_union_of_live_windows_and_only_sent_when_it_changed() {
        let addr = "test-presence-1";
        let now = Instant::now();
        {
            let mut map = lock_consoles();
            let c = map.entry(addr.into()).or_default();
            c.clients.insert(
                "a".into(),
                (now, vec![json!({"kind":"upload","title":"A"})]),
            );
            c.clients.insert(
                "b".into(),
                (
                    now - CLIENT_GONE - Duration::from_secs(1),
                    vec![json!({"kind":"upload","title":"B"})],
                ),
            );
        }
        let v = presence_due(addr, now).expect("first push");
        let s = v.to_string();
        assert!(s.contains("\"A\"") && !s.contains("\"B\""), "{s}");
        lock_consoles().get_mut(addr).unwrap().pushed = Some(v);
        assert!(presence_due(addr, now).is_none());
    }

    #[test]
    fn a_tab_a_browser_has_throttled_to_once_a_minute_is_still_there() {
        let addr = "test-presence-hidden";
        let now = Instant::now();
        lock_consoles()
            .entry(addr.into())
            .or_default()
            .clients
            .insert(
                "hidden".into(),
                (
                    now - Duration::from_secs(60),
                    vec![json!({"kind":"upload","title":"H"})],
                ),
            );
        assert!(presence_due(addr, now)
            .expect("a push")
            .to_string()
            .contains("\"H\""));
    }

    /// A transfer is noted before its job is in the map (it plans first: a stat of every file of
    /// a big list). A look at the presence meanwhile forgot it for good, so it was never shown.
    #[test]
    fn a_noted_transfer_still_planning_is_not_forgotten() {
        let t = Instant::now();
        assert!(noted_stays(None, t, t + Duration::from_secs(30)));
        assert!(!noted_stays(None, t, t + NOTED_PLANNING));
        let failed = crate::JobState::Failed {
            started_at_ms: 0,
            completed_at_ms: 0,
            elapsed_ms: 0,
            error: "x".into(),
            error_reason: None,
            error_detail: None,
            error_console: None,
            error_space: None,
        };
        assert!(!noted_stays(Some(&failed), t, t));
    }

    #[test]
    fn a_noted_transfer_shows_when_no_window_is_left_and_only_then() {
        let addr = "192.0.2.77";
        let id = uuid::Uuid::new_v4();
        note_job(id, addr, "Upload", "/data/homebrew/Game.pkg/");
        let jobs: JobMap = Default::default();
        jobs.lock().unwrap().insert(
            id,
            crate::JobState::Running {
                stage: None,
                started_at_ms: 0,
                bytes_sent: 55,
                total_bytes: 100,
                files: Default::default(),
                skipped_files: 0,
                skipped_bytes: 0,
                files_processing: 0,
                files_finalized: 0,
                files_finalizing_total: 0,
                bytes_finalized: 0,
            },
        );
        let _ = job_map().set(jobs.clone());
        // Another test may have set the map first: then there is nothing of ours to look at.
        if !std::sync::Arc::ptr_eq(job_map().get().unwrap(), &jobs) {
            return;
        }
        let now = Instant::now();
        let shown = presence_due(addr, now).expect("the job is shown");
        assert_eq!(
            shown,
            json!([{"kind": "Upload", "title": "Game.pkg", "pct": 50}])
        );
        // A window speaks for itself.
        lock_consoles()
            .entry(addr.into())
            .or_default()
            .clients
            .insert(
                "w".into(),
                (now, vec![json!({"kind":"Upload","title":"mine"})]),
            );
        let with_window = presence_due(addr, now).unwrap().to_string();
        assert!(!with_window.contains("Game.pkg"), "{with_window}");
    }

    #[test]
    fn a_rough_percent_only_moves_in_tens() {
        assert_eq!(rough_pct(0, 100), Some(0));
        assert_eq!(rough_pct(19, 100), Some(10));
        assert_eq!(rough_pct(100, 100), Some(100));
        assert_eq!(rough_pct(5, 0), None);
    }

    #[test]
    fn presence_is_cut_to_what_the_console_keeps() {
        let addr = "test-presence-2";
        let now = Instant::now();
        let many: Vec<Value> = (0..16)
            .map(|i| json!({"kind":"upload","title": "x".repeat(150), "n": i}))
            .collect();
        lock_consoles()
            .entry(addr.into())
            .or_default()
            .clients
            .insert("a".into(), (now, many));
        let v = presence_due(addr, now).unwrap();
        assert!(serde_json::to_vec(&v).unwrap().len() <= 1400);
        assert!(!v.as_array().unwrap().is_empty());
    }

    /// Cut where the helper cuts it (payload/tests/mesh_selftest.c checks the same names there):
    /// at most 63 bytes, never inside a character, control characters as spaces.
    #[test]
    fn a_device_name_is_cut_as_the_console_cuts_it() {
        assert_eq!(mesh_name("Gaming PC"), "Gaming PC");
        assert_eq!(mesh_name(&"x".repeat(300)), "x".repeat(63));
        // 35 two-byte letters: 31 fit (62 bytes), the 32nd would be cut in half.
        assert_eq!(mesh_name(&"é".repeat(35)), "é".repeat(31));
        // A four-byte character over the edge goes whole.
        let s = format!("{}😀", "a".repeat(61));
        assert_eq!(mesh_name(&s), "a".repeat(61));
        assert_eq!(mesh_name("tab\there\u{7f}"), "tab here ");
        assert!(mesh_name(&"ü".repeat(100)).len() <= NAME_BYTES);
    }

    #[test]
    fn an_older_helper_reads_as_unsupported() {
        assert_eq!(with_supported(None), json!({"supported": false}));
        assert_eq!(
            with_supported(Some(json!({"ok": true}))),
            json!({"ok": true, "supported": true})
        );
    }
}
