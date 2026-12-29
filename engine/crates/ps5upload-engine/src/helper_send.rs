//! The one gate every helper send passes, from every front end: the desktop app (through
//! `POST /api/payload/send`), the browser build (`POST /api/pkg/payload-restore`) and anything
//! scripted against the API.
//!
//! Sending the helper replaces the one running: its start-up stops whatever the old one ran, and
//! every device's connection drops. Sent at the wrong moment it has crashed consoles (a helper sent
//! into a console still booting, FW 11.40, three times out of three) and made two app versions
//! replace each other's helper. The client decides when an unattended send is due; this gate makes
//! sure no front end can get round the rules that keep a send safe:
//!
//! - one send per console at a time (the console's loader lock), and none within
//!   [`RESEND_COOLDOWN`] of the last one, checked under that lock;
//! - never into an install, nor over this engine's own running jobs on the console;
//! - unattended (`mode: "auto"`): never over a helper that answers unless the caller says it means
//!   to replace it (an older helper), never when that helper reports work running, never past
//!   [`AUTO_SENDS_PER_HOUR`] sends an hour (kept across restarts), never once the console
//!   restarted twice right after such a send, never with a helper of another version than the
//!   app's, never to an address that now answers as another console, never while the console says
//!   a game is open; and the running helper is
//!   asked to leave only if it is idle (`node.shutdown {if_idle:true}`);
//! - a person's send (`mode: "explicit"`, the default for older callers) is refused only for what
//!   a person may override, and `force: true` (their "Send anyway") overrides it.
//!
//! Every refusal says why with a stable `code` the client keys on.

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::{Mutex, MutexGuard, OnceLock};
use std::time::{Duration, Instant};

use ps5upload_core::ddp::DdpStatus;
use ps5upload_core::payload_lifecycle::{
    self as pl, compare_versions, helper_image_version, Evict, SendFailure, SentPayload,
    PS5_LOADER_PORT,
};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use crate::pkg_install::PkgInstallStateHandle;

/// No second helper this soon after one was sent to the console: it is still starting (taking
/// over, arming its listeners) and answers nothing meanwhile.
pub(crate) const RESEND_COOLDOWN: Duration = Duration::from_secs(45);
/// Unattended sends one console may get in an hour; then they stop until a person sends one.
pub(crate) const AUTO_SENDS_PER_HOUR: usize = 4;
const HOUR_MS: u64 = 3_600_000;
/// Unattended sends stop once the console restarted this many times in a row right after one.
pub(crate) const RESTARTS_BEFORE_STOP: u32 = 2;
/// How long an unattended send waits for another loader operation on the console.
const AUTO_LOADER_WAIT: Duration = Duration::from_secs(15);
/// The status call right before an unattended send.
const STATUS_TIMEOUT: Duration = Duration::from_secs(3);

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Mode {
    /// Nobody asked: the reconnect loop, a queue's recovery, the automatic update.
    Auto,
    /// A person asked (a Send helper button, starting an upload).
    Explicit,
}

/// How a caller asks for a helper send. Every field is optional: an older client sends none and
/// gets an explicit send, as before.
#[derive(Debug, Clone, Default, Deserialize)]
pub(crate) struct SendOpts {
    /// `"auto"` or `"explicit"` (the default).
    #[serde(default)]
    pub mode: Option<String>,
    /// The person confirmed "Send anyway": the refusals a person may override are skipped.
    #[serde(default)]
    pub force: bool,
    /// Unattended only: the caller means to replace a helper that answers (an older one).
    #[serde(default)]
    pub replace: bool,
    /// The caller's app version, which the helper sent must match for an unattended send
    /// (default: this engine's version).
    #[serde(default)]
    pub app_version: Option<String>,
    /// An unattended send that follows a person's press (PS5Upload Play's Host): it may go through
    /// Payload Manager when the loader is closed, as an explicit one does. Set by the engine only.
    #[serde(skip)]
    pub pressed: bool,
}

impl SendOpts {
    pub(crate) fn mode(&self) -> Mode {
        if self.mode.as_deref().map(str::trim) == Some("auto") {
            Mode::Auto
        } else {
            Mode::Explicit
        }
    }

    /// Whether this send may go through Payload Manager when the loader is closed. Never one
    /// nobody asked for: a console went down on that (#903).
    pub(crate) fn may_use_payload_manager(&self) -> bool {
        self.mode() == Mode::Explicit || self.pressed
    }
}

/// Why a send did not go. `forceable`: a person's send may go anyway (`force`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct Refusal {
    pub code: &'static str,
    pub message: String,
    pub retry_after_ms: Option<u64>,
    pub forceable: bool,
}

impl Refusal {
    fn new(code: &'static str, message: impl Into<String>, forceable: bool) -> Self {
        Refusal {
            code,
            message: message.into(),
            retry_after_ms: None,
            forceable,
        }
    }

    fn retry_after(mut self, d: Duration) -> Self {
        self.retry_after_ms = Some(d.as_millis() as u64);
        self
    }

    /// The fields every refusal answers with (`error` stays the code, as `send-check` had it).
    pub(crate) fn fields(&self) -> Value {
        json!({
            "ok": false,
            "error": self.code,
            "refused": self.code,
            "reason": self.code,
            "message": self.message,
            "forceable": self.forceable,
            "retry_after_ms": self.retry_after_ms,
        })
    }
}

/// How a gated send ended when it did not go through.
#[derive(Debug)]
pub(crate) enum GateError {
    Refused(Refusal),
    /// The send failed (loader closed, image not an ELF...): the text says how.
    Failed(String),
}

/// One console's record of unattended sends, kept across engine restarts.
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
pub(crate) struct Book {
    /// When each unattended send of the last hour went (unix ms).
    #[serde(default)]
    pub auto_sends: Vec<u64>,
    /// Restarts in a row right after an unattended send.
    #[serde(default)]
    pub restarts: u32,
    /// An unattended send went and its helper has not answered yet.
    #[serde(default)]
    pub awaiting: bool,
    /// The instance that answered before that send (the new helper is another one).
    #[serde(default)]
    pub awaiting_instance: Option<u64>,
    /// The console stopped answering at all (off, restarting) while waiting.
    #[serde(default)]
    pub went_dark: bool,
    /// The console's DDP host id (its MAC) as last sent to: an address that answers as another
    /// console (two PS5s that swapped DHCP addresses) gets nothing unasked.
    #[serde(default)]
    pub host_id: Option<String>,
    /// nexHEN's package installer has answered on this console: a send waits for it while it
    /// starts (`ps5upload_core::nexhen`), across engine restarts too.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub nexhen: bool,
}

fn now_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

/// Unattended sends that may not go because of the console's record.
pub(crate) fn book_refusal(book: &Book, now: u64) -> Option<Refusal> {
    if book.restarts >= RESTARTS_BEFORE_STOP {
        return Some(Refusal::new(
            "console_restarted_after_sends",
            "The PS5 restarted twice right after the helper was sent to it by itself, so it is not \
             sent by itself any more. Check the console, then press Send helper.",
            false,
        ));
    }
    let recent: Vec<u64> = book
        .auto_sends
        .iter()
        .copied()
        .filter(|&t| now.saturating_sub(t) < HOUR_MS)
        .collect();
    if recent.len() >= AUTO_SENDS_PER_HOUR {
        let oldest = recent.iter().copied().min().unwrap_or(now);
        let wait = (oldest + HOUR_MS).saturating_sub(now);
        return Some(
            Refusal::new(
                "send_budget_spent",
                format!(
                    "The helper was sent {} times in the last hour without staying up, so it is not \
                     sent by itself for now. Press Send helper to send it yourself.",
                    recent.len()
                ),
                false,
            )
            .retry_after(Duration::from_millis(wait)),
        );
    }
    None
}

/// The cooldown after the last send to this console (`ago`: how long since; None: none yet).
pub(crate) fn cooldown_refusal(ago: Option<Duration>, mode: Mode, force: bool) -> Option<Refusal> {
    let ago = ago?;
    if ago >= RESEND_COOLDOWN || (mode == Mode::Explicit && force) {
        return None;
    }
    Some(
        Refusal::new(
            "recent_send",
            format!(
                "A helper was sent to this PS5 {} s ago and may still be starting. Wait a moment \
                 before sending it again.",
                ago.as_secs()
            ),
            mode == Mode::Explicit,
        )
        .retry_after(RESEND_COOLDOWN - ago),
    )
}

/// The helper's busy keys (payload helper_busy.h) in plain words.
const BUSY_WORDS: [(&str, &str); 8] = [
    ("uploads", "a transfer"),
    ("jobs", "a transfer"),
    ("install", "an install"),
    ("extract", "an archive extraction"),
    ("convert", "a conversion"),
    ("dump", "a game dump"),
    ("input", "remote controls"),
    ("pads", "virtual controllers"),
];

/// What the helper's status says is running on the console (its `busy` object, 12.6.15 and
/// later), in plain words; None when nothing, or an older helper that does not say.
pub(crate) fn busy_cause(status: &Value) -> Option<String> {
    let busy = status.get("busy")?.as_object()?;
    let on = |k: &str| match busy.get(k) {
        Some(Value::Bool(b)) => *b,
        Some(Value::Number(n)) => n.as_u64().unwrap_or(0) > 0,
        _ => false,
    };
    let mut what = Vec::new();
    for (key, words) in BUSY_WORDS {
        if on(key) && !what.contains(&words) {
            what.push(words);
        }
    }
    (!what.is_empty()).then(|| what.join(", "))
}

/// A helper answered the status call right before the send: whether that stops the send.
/// `image_version`: the version of the helper being sent, when it says.
pub(crate) fn status_refusal(
    status: &Value,
    mode: Mode,
    opts: &SendOpts,
    image_version: Option<&str>,
) -> Option<Refusal> {
    if mode == Mode::Explicit && opts.force {
        return None;
    }
    if let Some(what) = busy_cause(status) {
        return Some(Refusal::new(
            "console_busy",
            format!(
                "The PS5 is busy ({what}). Sending the helper restarts it and stops that. Send it \
                 when that has finished."
            ),
            mode == Mode::Explicit,
        ));
    }
    if mode == Mode::Explicit {
        return None;
    }
    if !opts.replace {
        return Some(Refusal::new(
            "helper_answers",
            "A helper is running on the PS5 and answers, so none is sent over it by itself.",
            false,
        ));
    }
    let running = status.get("version").and_then(Value::as_str);
    match (running, image_version) {
        (None, _) => Some(Refusal::new(
            "helper_version_unknown",
            "The helper running on the PS5 does not say its version, so it is not replaced by \
             itself.",
            false,
        )),
        (Some(r), Some(img)) => match compare_versions(r, img) {
            None => Some(Refusal::new(
                "helper_version_unknown",
                format!("The PS5's helper says it is version \"{r}\", which is not a version."),
                false,
            )),
            Some(o) if o != std::cmp::Ordering::Less => Some(Refusal::new(
                "already_current",
                format!("The PS5 already runs helper v{r}."),
                false,
            )),
            Some(_) => None,
        },
        (Some(_), None) => None,
    }
}

/// An unattended send's helper is not the app's version (a stale build): never sent unasked.
pub(crate) fn version_refusal(image_version: Option<&str>, app_version: &str) -> Option<Refusal> {
    let v = image_version?;
    (v != app_version).then(|| {
        Refusal::new(
            "helper_version_mismatch",
            format!(
                "This app carries helper v{v} but is v{app_version}, so the helper is not sent by \
                 itself. Reinstall the app; Send helper still sends it."
            ),
            false,
        )
    })
}

/// A status answer reached the console's record: after an unattended send, the new helper's first
/// answer says whether the console restarted in between. True when the record changed.
pub(crate) fn note_status_ok(book: &mut Book, status: &Value) -> bool {
    if !book.awaiting {
        return false;
    }
    let instance = status.get("instance_id").and_then(Value::as_u64);
    if book.awaiting_instance.is_some() && instance == book.awaiting_instance {
        return false; // the helper the send replaces still answers
    }
    // "stale": the record it found is from before the console last started. After the console
    // went dark following our send, that is a restart the send may have caused.
    let restarted = status.get("prior_instance").and_then(Value::as_str) == Some("stale");
    if restarted && book.went_dark {
        book.restarts += 1;
    } else {
        book.restarts = 0;
    }
    book.awaiting = false;
    book.awaiting_instance = None;
    book.went_dark = false;
    true
}

/// A status call found nothing answering at all (off, restarting) while waiting on a send.
pub(crate) fn note_dark(book: &mut Book) -> bool {
    if book.awaiting && !book.went_dark {
        book.went_dark = true;
        return true;
    }
    false
}

/// A send went (or broke after the connection was up: it may run all the same).
pub(crate) fn note_sent(book: &mut Book, mode: Mode, now: u64, instance_before: Option<u64>) {
    match mode {
        Mode::Explicit => {
            book.auto_sends.clear();
            book.restarts = 0;
            book.awaiting = false;
            book.awaiting_instance = None;
            book.went_dark = false;
        }
        Mode::Auto => {
            book.auto_sends.retain(|&t| now.saturating_sub(t) < HOUR_MS);
            book.auto_sends.push(now);
            book.awaiting = true;
            book.awaiting_instance = instance_before;
            book.went_dark = false;
        }
    }
}

fn store_path() -> Option<PathBuf> {
    if cfg!(test) {
        return None; // tests never touch the person's data folder
    }
    ps5upload_core::state_dir::state_dir().map(|d| d.join("helper_sends.json"))
}

fn books() -> MutexGuard<'static, HashMap<String, Book>> {
    static M: OnceLock<Mutex<HashMap<String, Book>>> = OnceLock::new();
    M.get_or_init(|| {
        let loaded = store_path()
            .and_then(|p| std::fs::read(p).ok())
            .and_then(|b| serde_json::from_slice(&b).ok())
            .unwrap_or_default();
        Mutex::new(loaded)
    })
    .lock()
    .unwrap_or_else(|e| e.into_inner())
}

fn save(map: &HashMap<String, Book>) {
    let Some(path) = store_path() else { return };
    if let Ok(bytes) = serde_json::to_vec_pretty(map) {
        if let Some(dir) = path.parent() {
            let _ = std::fs::create_dir_all(dir);
        }
        let tmp = path.with_extension("json.tmp");
        if std::fs::write(&tmp, bytes).is_ok() {
            let _ = std::fs::rename(&tmp, &path);
        }
    }
}

fn with_book<T>(host: &str, f: impl FnOnce(&mut Book) -> (T, bool)) -> T {
    let mut map = books();
    let book = map
        .entry(crate::helper_stop::console_key(host))
        .or_default();
    let (out, changed) = f(book);
    if changed {
        save(&map);
    }
    out
}

/// Keep the console's record of nexHEN in step with what the send learned: set when its installer
/// answered, cleared when a wait for it ended without it or its sighting expired.
fn sync_nexhen_record(console: &str) {
    let now = ps5upload_core::nexhen::seen(console);
    if book_of(console).nexhen != now {
        with_book(console, |b| {
            b.nexhen = now;
            ((), true)
        });
    }
}

/// A copy of a console's record (the status route, tests).
pub(crate) fn book_of(host: &str) -> Book {
    books()
        .get(&crate::helper_stop::console_key(host))
        .cloned()
        .unwrap_or_default()
}

/// The consoles a helper was sent to that said which they are: `(address, id)`.
pub(crate) fn console_ids() -> Vec<(String, String)> {
    let mut out: Vec<(String, String)> = books()
        .iter()
        .filter_map(|(addr, b)| Some((addr.clone(), b.host_id.clone()?)))
        .collect();
    out.sort();
    out
}

/// The status route answered for `console`.
pub(crate) fn after_status_ok(console: &str, status: &Value) {
    with_book(console, |b| ((), note_status_ok(b, status)));
}

/// The status route found the console not answering at all (`power`: what DDP said).
pub(crate) fn after_status_failed(console: &str, power: Option<ps5upload_core::ddp::Power>) {
    if power == Some(ps5upload_core::ddp::Power::Unreachable) {
        with_book(console, |b| ((), note_dark(b)));
    }
}

fn last_sends() -> MutexGuard<'static, HashMap<String, Instant>> {
    static M: OnceLock<Mutex<HashMap<String, Instant>>> = OnceLock::new();
    M.get_or_init(|| Mutex::new(HashMap::new()))
        .lock()
        .unwrap_or_else(|e| e.into_inner())
}

/// How long ago a helper was last sent to this console by this engine (None: not this run).
pub(crate) fn sent_ago(host: &str) -> Option<Duration> {
    last_sends()
        .get(&crate::helper_stop::console_key(host))
        .map(|t| t.elapsed())
}

/// Test seam: a helper was sent to `host` just now.
#[cfg(test)]
pub(crate) fn tests_note_sent(host: &str) {
    last_sends().insert(crate::helper_stop::console_key(host), Instant::now());
}

fn console_host(host: &str) -> String {
    crate::install::console_id(host.trim())
}

/// What the console says about itself (DDP), asked quickly. None when it does not answer (Remote
/// Play off, a lost packet), and in a test that set no answer.
#[cfg(not(test))]
fn discovery(host: &str) -> Option<DdpStatus> {
    ps5upload_core::ddp::probe(host, Duration::from_millis(800)).ok()
}

/// Test seam: what each console answers.
#[cfg(test)]
fn discovery(host: &str) -> Option<DdpStatus> {
    tests::discovery_answers().get(host).cloned()
}

/// A game is open on the console, by its own word: a new helper's start has powered consoles off
/// with one open (elfldr_guard's `game_running` keeps the loader swap away for the same reason). An
/// empty or missing title id is "not known", never a reason to hold a send back.
pub(crate) fn game_refusal(said: &DdpStatus, opts: &SendOpts) -> Option<Refusal> {
    if opts.mode() != Mode::Auto || opts.pressed {
        return None;
    }
    let id = said.running_app_titleid.trim().to_ascii_uppercase();
    crate::elfldr_guard::is_game_id(&id).then(|| {
        Refusal::new(
            "game_open",
            format!(
                "A game or app ({id}) is open on the PS5, so the helper is not sent by itself. It \
                 is sent once that is closed, or press Send helper."
            ),
            false,
        )
    })
}

/// The refusals that need no lock and nothing from the console.
pub(crate) fn early_refusal(
    installs: &PkgInstallStateHandle,
    host: &str,
    image: &[u8],
    opts: &SendOpts,
) -> Option<Refusal> {
    let mode = opts.mode();
    let console = console_host(host);
    if installs.jobs.active_for(&console) {
        return Some(Refusal::new(
            "pkg_install_busy",
            "An install is running on this PS5. Send the helper once it has finished.",
            false,
        ));
    }
    if crate::helper_stop::is_busy(&console) && !(mode == Mode::Explicit && opts.force) {
        return Some(Refusal::new(
            "helper_busy",
            "A transfer or file operation is running on this PS5, and sending the helper stops it.",
            mode == Mode::Explicit,
        ));
    }
    if mode == Mode::Auto {
        let app = opts
            .app_version
            .as_deref()
            .map(str::trim)
            .filter(|v| !v.is_empty())
            .unwrap_or(env!("CARGO_PKG_VERSION"));
        let image_version = helper_image_version(image);
        if let Some(r) = version_refusal(image_version.as_deref(), app) {
            crate::log_error!(
                "helper send: {console}: refusing an unattended send: {}",
                r.message
            );
            return Some(r);
        }
        if let Some(r) = book_refusal(&book_of(&console), now_ms()) {
            return Some(r);
        }
        // #1006/#1016: the console went silent right after the last send (helper_silence.rs).
        if let Some(r) = crate::helper_silence::auto_send_refusal(&console) {
            return Some(r);
        }
    }
    None
}

/// The engine's install state, for the sends this engine starts by itself (PS5Upload Play's host
/// intent, host_helper.rs); set once at start-up. Unset (a test, a tool): those sends do not go.
static INSTALLS: OnceLock<PkgInstallStateHandle> = OnceLock::new();

/// Start-up: the install state the gate checks for the sends the engine starts itself.
pub(crate) fn set_installs(installs: PkgInstallStateHandle) {
    let _ = INSTALLS.set(installs);
}

/// The install state set at start-up (None before, or in a test that set none).
pub(crate) fn installs() -> Option<PkgInstallStateHandle> {
    INSTALLS.get().cloned()
}

/// Sends the helper this engine carries to `host` through the gate, stamped with this engine's
/// AVA1 trust (`ava1_api::stamped_helper`): what `POST /api/pkg/payload-restore` sends. Blocking.
pub(crate) fn send_bundled_helper(
    installs: &PkgInstallStateHandle,
    host: &str,
    opts: &SendOpts,
) -> Result<SentPayload, GateError> {
    let image = crate::bundled_payload::image_bytes(crate::bundled_payload::Image::Payload)
        .map_err(GateError::Failed)?;
    send_helper(
        installs,
        host,
        "ps5upload.elf",
        &image,
        opts,
        &mut |b: &mut Vec<u8>| *b = crate::ava1_api::stamped_helper(b),
    )
}

/// Sends `image` (a helper) to `host`'s loader through the gate. Blocking.
///
/// `stamp` writes this engine's AVA1 trust into the image (`ava1_api::stamped_helper`).
pub(crate) fn send_helper(
    installs: &PkgInstallStateHandle,
    host: &str,
    label: &str,
    image: &[u8],
    opts: &SendOpts,
    stamp: &mut dyn FnMut(&mut Vec<u8>),
) -> Result<SentPayload, GateError> {
    send_helper_on(installs, host, label, image, opts, stamp, PS5_LOADER_PORT)
}

/// [`send_helper`] to a loader on `loader_port` (always 9021 outside tests).
pub(crate) fn send_helper_on(
    installs: &PkgInstallStateHandle,
    host: &str,
    label: &str,
    image: &[u8],
    opts: &SendOpts,
    stamp: &mut dyn FnMut(&mut Vec<u8>),
    loader_port: u16,
) -> Result<SentPayload, GateError> {
    let mode = opts.mode();
    let console = console_host(host);
    if let Some(r) = early_refusal(installs, &console, image, opts) {
        return Err(GateError::Refused(r));
    }
    // One loader operation per console: an elfldr swap, an install's daemon send, another send.
    let lock = crate::elfldr_guard::loader_lock(&console);
    let _loader = match mode {
        Mode::Explicit => lock.lock().unwrap_or_else(|e| e.into_inner()),
        Mode::Auto => {
            let until = Instant::now() + AUTO_LOADER_WAIT;
            loop {
                match lock.try_lock() {
                    Ok(g) => break g,
                    Err(std::sync::TryLockError::Poisoned(p)) => break p.into_inner(),
                    Err(std::sync::TryLockError::WouldBlock) if Instant::now() < until => {
                        std::thread::sleep(Duration::from_millis(200));
                    }
                    Err(std::sync::TryLockError::WouldBlock) => {
                        return Err(GateError::Refused(Refusal::new(
                            "loader_busy",
                            "The PS5's loader is in use (an install or another send).",
                            false,
                        )))
                    }
                }
            }
        }
    };
    // Under the lock, so two callers cannot both read "none sent lately" and both send.
    if let Some(r) = cooldown_refusal(sent_ago(&console), mode, opts.force) {
        return Err(GateError::Refused(r));
    }
    // #1006: from here until this returns, and for a minute after a send that reached the
    // console, nothing else in the engine opens a connection to this console's loader port
    // (`ps5upload_core::loader_gate`). Dropped on every way out, a refusal or a panic included.
    let mut in_flight = ps5upload_core::loader_gate::begin_helper_send(&console);
    // What answers now, right before the send (another device's send may have landed meanwhile).
    let image_version = helper_image_version(image);
    let mut instance_before = None;
    if mode == Mode::Auto || !opts.force {
        let status = ps5upload_core::mgmt::call_with(
            &console,
            ps5upload_core::mgmt::m::NODE_STATUS,
            ps5upload_core::mgmt::m::NODE_STATUS.label,
            b"",
            Some(STATUS_TIMEOUT),
        )
        .ok()
        .and_then(|b| serde_json::from_slice::<Value>(&b).ok());
        if let Some(status) = status {
            instance_before = status.get("instance_id").and_then(Value::as_u64);
            if let Some(r) = status_refusal(&status, mode, opts, image_version.as_deref()) {
                return Err(GateError::Refused(r));
            }
        } else if mode == Mode::Auto
            && loader_port == ps5upload_core::payload_lifecycle::PS5_LOADER_PORT
            && pl::helper_runs(&console)
        {
            // It does not answer, but its process is there: starting, stopping, or sent moments
            // ago by another device. A second one beside it can take the console down (#903).
            return Err(GateError::Refused(Refusal::new(
                "helper_answers",
                "A helper is running on the PS5 but does not answer, so none is sent over it by \
                 itself. Press Send helper to replace it.",
                false,
            )));
        }
    }
    let said = discovery(&console);
    if let Some(r) = said.as_ref().and_then(|s| game_refusal(s, opts)) {
        crate::log_info!(
            "helper send: {console} (unattended): held back: {}",
            r.message
        );
        return Err(GateError::Refused(r));
    }
    let host_id = said.map(|s| s.host_id).filter(|id| !id.is_empty());
    if mode == Mode::Auto {
        let known = book_of(&console).host_id;
        if let (Some(was), Some(now)) = (known.as_deref(), host_id.as_deref()) {
            if !was.eq_ignore_ascii_case(now) {
                return Err(GateError::Refused(Refusal::new(
                    "different_console",
                    "Another PS5 answers at this address now (its network address changed), so the \
                     helper is not sent to it by itself. Check the address, then press Send helper.",
                    false,
                )));
            }
        }
    }
    let evict = if mode == Mode::Explicit && opts.force {
        Evict::Always
    } else {
        Evict::IfIdle
    };
    // nexHEN, when it ran here, is waited for inside the send (`nexhen::settle_*`): it is
    // remembered across engine restarts in the console's record, and forgotten (here and in the
    // record) once a wait for it ends without it answering, or its sighting is old.
    if book_of(&console).nexhen {
        ps5upload_core::nexhen::note_seen_from_record(&console);
    }
    let sent = pl::send_payload_image_with(
        &console,
        loader_port,
        label,
        image,
        stamp,
        evict,
        opts.may_use_payload_manager(),
    );
    sync_nexhen_record(&console);
    let went = matches!(&sent, Ok(_) | Err(SendFailure::Broke(_)));
    if went {
        in_flight.reached_console(!matches!(&sent, Ok(s) if s.via_payload_manager));
        // #1006/#1016: watch whether the console goes silent now (helper_silence.rs).
        crate::helper_silence::after_send(
            &console,
            crate::helper_silence::SendFacts {
                new_version: image_version.clone(),
                // #1266: a stream that broke counts what went before it broke.
                bytes: match &sent {
                    Err(SendFailure::Broke(e)) => {
                        pl::bytes_before_break(e).unwrap_or(image.len() as u64)
                    }
                    _ => image.len() as u64,
                },
                auto: mode == Mode::Auto,
                via_loader: !matches!(&sent, Ok(s) if s.via_payload_manager),
                complete: sent.is_ok(),
                instance_before,
            },
        );
        last_sends().insert(crate::helper_stop::console_key(&console), Instant::now());
        with_book(&console, |b| {
            note_sent(b, mode, now_ms(), instance_before);
            if host_id.is_some() && (mode == Mode::Explicit || b.host_id.is_none()) {
                b.host_id = host_id.clone();
            }
            ((), true)
        });
        crate::log_info!(
            "helper send: {console} ({}{}): {}",
            if mode == Mode::Auto {
                "unattended"
            } else {
                "asked"
            },
            if opts.force { ", sent anyway" } else { "" },
            match &sent {
                Ok(s) => s.status.clone(),
                Err(e) => format!("broke after connecting: {e}"),
            }
        );
    }
    match sent {
        Ok(s) => Ok(s),
        Err(SendFailure::Refused(why)) => {
            let what = why
                .split_once("\"busy\":\"")
                .and_then(|(_, rest)| rest.split('"').next())
                .and_then(|k| BUSY_WORDS.iter().find(|(key, _)| *key == k))
                .map_or("work running", |(_, words)| words);
            Err(GateError::Refused(Refusal::new(
                "console_busy",
                format!(
                    "The PS5 is busy ({what}). Sending the helper restarts it and stops that. Send \
                     it when that has finished."
                ),
                mode == Mode::Explicit,
            )))
        }
        Err(e) => Err(GateError::Failed(e.message().to_string())),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn auto() -> SendOpts {
        SendOpts {
            mode: Some("auto".into()),
            ..Default::default()
        }
    }

    #[test]
    fn the_record_of_nexhen_follows_what_the_send_learned() {
        let host = "nexhen-record.invalid";
        with_book(host, |b| {
            b.nexhen = true;
            ((), false)
        });
        // A new engine run takes the record in once.
        ps5upload_core::nexhen::note_seen_from_record(host);
        sync_nexhen_record(host);
        assert!(book_of(host).nexhen);
        // A wait for it ended without it answering: forgotten here and in the record.
        ps5upload_core::nexhen::forget(host);
        sync_nexhen_record(host);
        assert!(!book_of(host).nexhen);
        // Its installer answering marks it again.
        ps5upload_core::nexhen::note_seen(host);
        sync_nexhen_record(host);
        assert!(book_of(host).nexhen);
        let mut map = books();
        map.remove(&crate::helper_stop::console_key(host));
        save(&map);
    }

    /// What [`discovery`] answers per console in these tests.
    pub(super) fn discovery_answers() -> MutexGuard<'static, HashMap<String, DdpStatus>> {
        static M: OnceLock<Mutex<HashMap<String, DdpStatus>>> = OnceLock::new();
        M.get_or_init(|| Mutex::new(HashMap::new()))
            .lock()
            .unwrap_or_else(|e| e.into_inner())
    }

    fn running(title: &str) -> DdpStatus {
        DdpStatus {
            code: 200,
            running_app_titleid: title.into(),
            ..Default::default()
        }
    }

    #[test]
    fn an_open_game_holds_back_only_what_nobody_asked_for() {
        for id in ["PPSA01234", "cusa07842", " PPSA01234 "] {
            let r = game_refusal(&running(id), &auto()).unwrap();
            assert_eq!(r.code, "game_open", "{id}");
            assert!(!r.forceable);
            assert_eq!(r.retry_after_ms, None);
        }
        // Not known (empty: both FW 13.60 consoles on their home screen), or not a game.
        for id in ["", "  ", "NPXS40008", "PPSA0123", "something"] {
            assert!(game_refusal(&running(id), &auto()).is_none(), "{id:?}");
        }
        let pressed = SendOpts {
            pressed: true,
            ..auto()
        };
        assert!(game_refusal(&running("PPSA01234"), &pressed).is_none());
        assert!(game_refusal(&running("PPSA01234"), &SendOpts::default()).is_none());
        // A real reply's field reads into it, and one without the field is "not known".
        let with = ps5upload_core::ddp::parse_reply(
            "HTTP/1.1 200 Ok\nhost-id:A0\nrunning-app-titleid:PPSA01234\n",
        )
        .unwrap();
        assert!(game_refusal(&with, &auto()).is_some());
        let without = ps5upload_core::ddp::parse_reply("HTTP/1.1 200 Ok\nhost-id:A0\n").unwrap();
        assert!(game_refusal(&without, &auto()).is_none());
    }

    /// Refused by the gate itself: nothing reaches the loader, and the record (the hourly limit, the
    /// cooldown, the restarts) stays as it was, however often it is asked. Closed, it goes.
    #[test]
    fn a_send_held_back_by_a_game_counts_as_none_and_goes_once_it_is_closed() {
        let host = "127.0.0.77";
        let l = std::net::TcpListener::bind((host, 0));
        let Ok(l) = l else {
            return; // macOS has only 127.0.0.1 on the loopback
        };
        let port = l.local_addr().unwrap().port();
        let taken = std::thread::spawn(move || {
            use std::io::Read;
            let (mut s, _) = l.accept().unwrap();
            let mut got = Vec::new();
            s.read_to_end(&mut got).unwrap();
            got
        });
        let installs: PkgInstallStateHandle = Default::default();
        let send = || {
            send_helper_on(
                &installs,
                host,
                "ps5upload.elf",
                b"\x7FELF stand-in",
                &auto(),
                &mut |_| {},
                port,
            )
        };
        discovery_answers().insert(host.into(), running("PPSA01234"));
        for _ in 0..AUTO_SENDS_PER_HOUR + 2 {
            match send() {
                Err(GateError::Refused(r)) => assert_eq!(r.code, "game_open"),
                other => panic!("{:?}", other.map(|s| s.status)),
            }
        }
        assert_eq!(book_of(host), Book::default());
        assert!(sent_ago(host).is_none());
        assert!(ps5upload_core::loader_gate::quiet(host).is_none());
        discovery_answers().insert(host.into(), running(""));
        assert!(send().is_ok());
        assert_eq!(book_of(host).auto_sends.len(), 1);
        assert_eq!(taken.join().unwrap(), b"\x7FELF stand-in");
    }

    #[test]
    fn only_a_send_someone_asked_for_goes_through_payload_manager() {
        assert!(SendOpts::default().may_use_payload_manager());
        assert!(!auto().may_use_payload_manager());
        let pressed = SendOpts {
            pressed: true,
            ..auto()
        };
        assert!(pressed.may_use_payload_manager());
        // Not something a client can claim.
        let o: SendOpts = serde_json::from_str(r#"{"mode":"auto","pressed":true}"#).unwrap();
        assert!(!o.may_use_payload_manager());
    }

    #[test]
    fn older_callers_get_an_explicit_send() {
        assert_eq!(SendOpts::default().mode(), Mode::Explicit);
        assert_eq!(auto().mode(), Mode::Auto);
        let o: SendOpts = serde_json::from_str(r#"{"mode":"weird"}"#).unwrap();
        assert_eq!(o.mode(), Mode::Explicit);
    }

    #[test]
    fn the_cooldown_holds_auto_always_and_a_person_until_they_insist() {
        let just = Some(Duration::from_secs(10));
        let r = cooldown_refusal(just, Mode::Auto, true).unwrap();
        assert_eq!(r.code, "recent_send");
        assert!(!r.forceable);
        assert_eq!(r.retry_after_ms, Some(35_000));
        let r = cooldown_refusal(just, Mode::Explicit, false).unwrap();
        assert!(r.forceable);
        assert!(cooldown_refusal(just, Mode::Explicit, true).is_none());
        assert!(cooldown_refusal(Some(RESEND_COOLDOWN), Mode::Auto, false).is_none());
        assert!(cooldown_refusal(None, Mode::Auto, false).is_none());
    }

    #[test]
    fn four_unattended_sends_an_hour_then_none_until_a_person_sends() {
        let mut b = Book::default();
        let t0 = 10 * HOUR_MS;
        for i in 0..AUTO_SENDS_PER_HOUR as u64 {
            assert!(book_refusal(&b, t0 + i).is_none());
            note_sent(&mut b, Mode::Auto, t0 + i * 60_000, None);
        }
        let r = book_refusal(&b, t0 + 5 * 60_000).unwrap();
        assert_eq!(r.code, "send_budget_spent");
        assert_eq!(r.retry_after_ms, Some(HOUR_MS - 5 * 60_000));
        // An hour after the first, one slot is free again.
        assert!(book_refusal(&b, t0 + HOUR_MS).is_none());
        // A person's send starts the budget over.
        note_sent(&mut b, Mode::Explicit, t0 + 6 * 60_000, None);
        assert!(book_refusal(&b, t0 + 6 * 60_000).is_none());
        assert!(b.auto_sends.is_empty());
    }

    #[test]
    fn the_record_survives_a_restart_as_json() {
        let mut b = Book::default();
        note_sent(&mut b, Mode::Auto, 5, Some(7));
        b.host_id = Some("A0B1C2D3E4F5".into());
        let back: Book = serde_json::from_str(&serde_json::to_string(&b).unwrap()).unwrap();
        assert_eq!(back, b);
        // An older file without the newer fields still reads.
        let old: Book = serde_json::from_str(r#"{"auto_sends":[1,2]}"#).unwrap();
        assert_eq!(old.auto_sends, vec![1, 2]);
        assert!(!old.awaiting);
    }

    #[test]
    fn two_restarts_right_after_unattended_sends_stop_them() {
        let mut b = Book::default();
        let stale = json!({"instance_id": 2, "prior_instance": "stale"});
        for round in 1..=2u32 {
            note_sent(&mut b, Mode::Auto, round as u64, Some(1));
            // The old helper still answering changes nothing.
            assert!(!note_status_ok(&mut b, &json!({"instance_id": 1})));
            assert!(note_dark(&mut b));
            assert!(note_status_ok(&mut b, &stale));
            assert_eq!(b.restarts, round);
        }
        let r = book_refusal(&b, 10).unwrap();
        assert_eq!(r.code, "console_restarted_after_sends");
        // A person's send clears it.
        note_sent(&mut b, Mode::Explicit, 11, None);
        assert!(book_refusal(&b, 11).is_none());
    }

    #[test]
    fn a_console_that_booted_before_the_send_is_not_a_restart() {
        // The usual case: the console was switched on, the helper sent at boot finds the record of
        // the helper before the restart ("stale"), but the console never went dark after the send.
        let mut b = Book::default();
        for _ in 0..3 {
            note_sent(&mut b, Mode::Auto, 1, None);
            assert!(note_status_ok(
                &mut b,
                &json!({"instance_id": 9, "prior_instance": "stale"})
            ));
        }
        assert_eq!(b.restarts, 0);
        // Dark, then a clean start: no restart either, and the count starts over.
        b.restarts = 1;
        note_sent(&mut b, Mode::Auto, 2, None);
        note_dark(&mut b);
        note_status_ok(
            &mut b,
            &json!({"instance_id": 3, "prior_instance": "clean"}),
        );
        assert_eq!(b.restarts, 0);
        // Not waiting on a send: nothing changes.
        assert!(!note_dark(&mut b));
        assert!(!note_status_ok(&mut b, &json!({"prior_instance": "stale"})));
    }

    #[test]
    fn busy_work_reads_in_plain_words() {
        let s = json!({"busy": {"uploads": 2, "install": true, "convert": 0, "input": 1}});
        assert_eq!(
            busy_cause(&s).as_deref(),
            Some("a transfer, an install, remote controls")
        );
        assert_eq!(
            busy_cause(&json!({"busy": {"uploads": 0, "install": false}})),
            None
        );
        // An older helper has no busy object.
        assert_eq!(busy_cause(&json!({"version": "12.6.14"})), None);
    }

    #[test]
    fn an_answering_helper_is_replaced_unattended_only_when_older_and_idle() {
        let idle_old = json!({"version": "12.6.14", "busy": {}});
        let o = auto();
        let r = status_refusal(&idle_old, Mode::Auto, &o, Some("12.6.15")).unwrap();
        assert_eq!(r.code, "helper_answers", "not asked to replace it");
        let replace = SendOpts {
            replace: true,
            ..auto()
        };
        assert!(status_refusal(&idle_old, Mode::Auto, &replace, Some("12.6.15")).is_none());
        for v in ["12.6.15", "12.7.0"] {
            let r = status_refusal(
                &json!({ "version": v }),
                Mode::Auto,
                &replace,
                Some("12.6.15"),
            )
            .unwrap();
            assert_eq!(r.code, "already_current", "{v}");
        }
        let r = status_refusal(
            &json!({"version": "x"}),
            Mode::Auto,
            &replace,
            Some("12.6.15"),
        )
        .unwrap();
        assert_eq!(r.code, "helper_version_unknown");
        let r = status_refusal(&json!({}), Mode::Auto, &replace, Some("12.6.15")).unwrap();
        assert_eq!(r.code, "helper_version_unknown");
        let busy = json!({"version": "12.6.14", "busy": {"extract": 1}});
        let r = status_refusal(&busy, Mode::Auto, &replace, Some("12.6.15")).unwrap();
        assert_eq!(r.code, "console_busy");
        assert!(!r.forceable);
    }

    #[test]
    fn a_person_is_asked_about_a_busy_console_and_may_insist() {
        let busy = json!({"version": "12.6.15", "busy": {"dump": true}});
        let r = status_refusal(&busy, Mode::Explicit, &SendOpts::default(), None).unwrap();
        assert_eq!(r.code, "console_busy");
        assert!(r.forceable);
        assert!(r.message.contains("a game dump"), "{}", r.message);
        let force = SendOpts {
            force: true,
            ..Default::default()
        };
        assert!(status_refusal(&busy, Mode::Explicit, &force, None).is_none());
        // A person may replace an answering, idle helper of any version.
        assert!(status_refusal(
            &json!({"version": "12.7.0"}),
            Mode::Explicit,
            &SendOpts::default(),
            Some("12.6.15")
        )
        .is_none());
    }

    #[test]
    fn a_helper_of_another_version_is_never_sent_unattended() {
        let r = version_refusal(Some("12.6.14"), "12.6.15").unwrap();
        assert_eq!(r.code, "helper_version_mismatch");
        assert!(version_refusal(Some("12.6.15"), "12.6.15").is_none());
        // A helper without the marker (an older build, a test stand-in) is not judged.
        assert!(version_refusal(None, "12.6.15").is_none());
    }

    #[test]
    fn a_refusal_carries_its_code_and_whether_a_person_may_override_it() {
        let r = cooldown_refusal(Some(Duration::from_secs(1)), Mode::Explicit, false).unwrap();
        let v = r.fields();
        assert_eq!(v["ok"], false);
        assert_eq!(v["error"], "recent_send");
        assert_eq!(v["refused"], "recent_send");
        assert_eq!(v["forceable"], true);
        assert!(v["retry_after_ms"].as_u64().unwrap() > 0);
    }

    #[test]
    fn an_install_or_a_running_job_stops_the_send_early() {
        let installs: PkgInstallStateHandle = Default::default();
        let host = "192.0.2.91";
        let img = b"\x7FELF stand-in";
        assert!(early_refusal(&installs, host, img, &SendOpts::default()).is_none());
        let busy = crate::helper_stop::enter(host);
        let r = early_refusal(&installs, host, img, &SendOpts::default()).unwrap();
        assert_eq!(r.code, "helper_busy");
        assert!(r.forceable);
        let r = early_refusal(&installs, host, img, &auto()).unwrap();
        assert!(!r.forceable);
        let force = SendOpts {
            force: true,
            ..Default::default()
        };
        assert!(early_refusal(&installs, host, img, &force).is_none());
        drop(busy);
        // A stale build is not sent unattended, with any app version the caller names.
        let mut stale = b"\x7FELF..PS5UPLOAD_HELPER_VERSION=1.0.0;".to_vec();
        stale.extend_from_slice(&[0; 16]);
        let r = early_refusal(&installs, host, &stale, &auto()).unwrap();
        assert_eq!(r.code, "helper_version_mismatch");
        let named = SendOpts {
            app_version: Some("1.0.0".into()),
            ..auto()
        };
        assert!(early_refusal(&installs, host, &stale, &named).is_none());
    }

    /// Two unattended sends at once: the loader lock serialises them and the second, reading the
    /// first one's send under the lock, is refused (a loader on this machine stands in).
    #[test]
    fn two_sends_at_once_send_one_helper() {
        use std::io::Read;
        let l = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let port = l.local_addr().unwrap().port();
        // The gate sends to :9021; this test drives the pieces it is made of instead. A name of its
        // own: another test sends to 127.0.0.1, and its send held these two back.
        let console = "two-sends.invalid".to_string();
        let lock = crate::elfldr_guard::loader_lock(&console);
        let accepted = std::thread::spawn(move || {
            let (mut s, _) = l.accept().unwrap();
            let mut got = Vec::new();
            s.read_to_end(&mut got).unwrap();
            got
        });
        let sends = std::sync::Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let mut handles = Vec::new();
        for _ in 0..2 {
            let lock = lock.clone();
            let console = console.clone();
            let sends = sends.clone();
            handles.push(std::thread::spawn(move || {
                let _g = lock.lock().unwrap();
                if cooldown_refusal(sent_ago(&console), Mode::Auto, false).is_some() {
                    return;
                }
                let mut s = std::net::TcpStream::connect(("127.0.0.1", port)).unwrap();
                std::io::Write::write_all(&mut s, b"\x7FELF").unwrap();
                sends.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                last_sends().insert(crate::helper_stop::console_key(&console), Instant::now());
            }));
        }
        for h in handles {
            h.join().unwrap();
        }
        assert_eq!(sends.load(std::sync::atomic::Ordering::SeqCst), 1);
        assert_eq!(accepted.join().unwrap(), b"\x7FELF");
    }

    /// A loader stand-in: counts the connections it is given, and reads each one only once told
    /// to (a send bigger than the socket buffers then stays in flight until released).
    struct SlowLoader {
        port: u16,
        accepted: std::sync::Arc<std::sync::atomic::AtomicUsize>,
        release: std::sync::mpsc::Sender<()>,
    }

    impl SlowLoader {
        fn start() -> Self {
            use std::io::Read;
            let l = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
            let port = l.local_addr().unwrap().port();
            let accepted = std::sync::Arc::new(std::sync::atomic::AtomicUsize::new(0));
            let (release, held) = std::sync::mpsc::channel::<()>();
            let count = accepted.clone();
            std::thread::spawn(move || {
                let mut first = true;
                for s in l.incoming() {
                    let Ok(mut s) = s else { break };
                    count.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                    if std::mem::take(&mut first) {
                        // The helper send: held until the test lets it finish.
                        let _ = held.recv();
                        let mut sink = Vec::new();
                        let _ = s.read_to_end(&mut sink);
                    }
                }
            });
            Self {
                port,
                accepted,
                release,
            }
        }

        fn connections(&self) -> usize {
            self.accepted.load(std::sync::atomic::Ordering::SeqCst)
        }
    }

    fn asked_and_forced() -> SendOpts {
        SendOpts {
            force: true,
            ..Default::default()
        }
    }

    /// #1006: while a helper is being streamed to the loader, and for the settle window after,
    /// nothing else connects to the loader port: the loader check answers without looking, and
    /// the elfldr swap is left for later.
    #[test]
    fn nothing_else_touches_the_loader_during_a_send_or_the_minute_after() {
        use ps5upload_core::loader_gate;
        // Its own name for this console, so no other test's send or check shares the record.
        let host = "localhost";
        let loader = SlowLoader::start();
        let port = loader.port;
        // Bigger than the loopback socket buffers: the write blocks until the loader reads.
        let image = vec![0x5au8; 24 * 1024 * 1024];
        let send = std::thread::spawn(move || {
            let installs: PkgInstallStateHandle = Default::default();
            send_helper_on(
                &installs,
                host,
                "ps5upload.elf",
                &image,
                &asked_and_forced(),
                &mut |_| {},
                port,
            )
        });
        let until = Instant::now() + Duration::from_secs(10);
        while loader.connections() == 0 {
            assert!(Instant::now() < until, "the send never connected");
            std::thread::sleep(Duration::from_millis(10));
        }
        std::thread::sleep(Duration::from_millis(100));
        assert!(!send.is_finished(), "the send must still be in flight");
        assert!(loader_gate::quiet(host).is_some_and(|q| q.sending));

        let during = crate::elfldr_guard::health_answer(host, port);
        assert!(!during.probed, "{during:?}");
        assert_eq!(during.health, crate::elfldr_guard::Health::Healthy);
        assert_eq!(during.reason, Some("helper_send_settling"));
        let swap = crate::elfldr_guard::ensure(host, true).unwrap();
        assert_eq!(swap.action, "skipped");
        assert_eq!(swap.reason, Some("console_settling"));
        assert!(swap.health.is_none(), "the loader was not probed");
        assert_eq!(loader.connections(), 1, "only the send itself");

        loader.release.send(()).unwrap();
        let sent = send.join().unwrap();
        assert!(sent.is_ok(), "{:?}", sent.err().map(|e| format!("{e:?}")));
        // The settle window: the helper is starting.
        let q = loader_gate::quiet(host).expect("still quiet after the send");
        assert!(!q.sending);
        assert_eq!(q.loader_answered, Some(true));
        let after = crate::elfldr_guard::health_answer(host, port);
        assert!(!after.probed, "{after:?}");
        let swap = crate::elfldr_guard::ensure(host, true).unwrap();
        assert_eq!(swap.reason, Some("console_settling"));
        assert_eq!(loader.connections(), 1, "still only the send itself");

        // Past the window the loader is asked again.
        loader_gate::tests_age_last_send(host, loader_gate::SETTLE + Duration::from_secs(1));
        assert!(loader_gate::quiet(host).is_none());
        let later = crate::elfldr_guard::health_answer(host, port);
        assert!(later.probed, "{later:?}");
        assert_eq!(loader.connections(), 2);
    }

    /// A send that fails before anything reaches the console leaves no mark: the loader is
    /// checked as before, at once. One that breaks after connecting counts as a send.
    #[test]
    fn a_failed_send_clears_the_mark_and_a_broken_one_starts_the_settle_window() {
        use ps5upload_core::loader_gate;
        let installs: PkgInstallStateHandle = Default::default();
        // Nothing listens: never connected.
        let closed = {
            let l = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
            l.local_addr().unwrap().port()
        };
        let host = "LocalHost.";
        let r = send_helper_on(
            &installs,
            host,
            "ps5upload.elf",
            b"\x7FELF stand-in",
            &asked_and_forced(),
            &mut |_| {},
            closed,
        );
        assert!(matches!(r, Err(GateError::Failed(_))));
        assert!(loader_gate::quiet(host).is_none(), "nothing was sent");
        assert!(sent_ago(host).is_none());
        // Refused before the send (an install runs): no mark either.
        let busy = crate::helper_stop::try_enter(host).unwrap();
        let r = send_helper_on(
            &installs,
            host,
            "ps5upload.elf",
            b"\x7FELF stand-in",
            &SendOpts::default(),
            &mut |_| {},
            closed,
        );
        assert!(matches!(r, Err(GateError::Refused(_))));
        assert!(loader_gate::quiet(host).is_none());
        drop(busy);

        // The loader takes the connection and drops it with a reset mid-image. It reads some of
        // the image first: a reset right after its accept can reach this side before its connect
        // has returned, and that connect then fails ("refused") with nothing sent, which is
        // rightly no send at all (it was this test's 1 in 20 failure).
        let l = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let port = l.local_addr().unwrap().port();
        let drops = std::thread::spawn(move || {
            use std::io::Read;
            let (mut s, _) = l.accept().unwrap();
            let mut some = [0u8; 64 * 1024];
            s.read_exact(&mut some).unwrap();
            pl::abort_with_rst(&s);
        });
        let image = vec![0x5au8; 24 * 1024 * 1024];
        let r = send_helper_on(
            &installs,
            host,
            "ps5upload.elf",
            &image,
            &asked_and_forced(),
            &mut |_| {},
            port,
        );
        drops.join().unwrap();
        assert!(matches!(r, Err(GateError::Failed(_))));
        let q = loader_gate::quiet(host).expect("the console may be running some of it");
        assert!(!q.sending);
        loader_gate::tests_age_last_send(host, loader_gate::SETTLE + Duration::from_secs(1));
        assert!(loader_gate::quiet(host).is_none());
    }
}
