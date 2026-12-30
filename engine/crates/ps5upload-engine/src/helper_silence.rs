//! "The console went silent right after a helper send" (#1006, #1016), noticed and written down.
//!
//! In both reports the console stopped answering anything (our helper, the payload loader on port
//! 9021) right after a helper send: the old helper had exited cleanly and the new one never wrote
//! its first start-up line. Why is not known; it cannot be found without the console. What this
//! module does instead:
//!
//! - after a send that reached the console ([`after_send`]), it watches the status checks the
//!   engine already runs (`GET /api/ps5/status`, nothing new is sent to the console and the loader
//!   is never asked). When, within [`WATCH`] of the send's end and before the new helper answered,
//!   the checks begin to find the console not answering at all (DDP and the helper's port both
//!   silent, which also means the loader is gone) and go on so for [`CONFIRM`], it records a `helper_send_silence` event: in the engine log,
//!   in the event journal and in the bug report's feature summary ([`diag_summary`]), with the
//!   helper versions, the console's firmware and model, the bytes sent, the seconds from the send
//!   to the silence, the other payloads seen running and whether the send was automatic. Never an
//!   address.
//! - for [`HOLD`] after such a silence, or until a person's send went through, no unattended send
//!   goes to that console ([`auto_send_refusal`], checked by `helper_send`).
//! - the app reads the record (`GET /api/ps5/helper-silence?addr=`, [`current`]) to tell the
//!   person what happened and what to do.

use std::collections::HashMap;
use std::sync::{Mutex, MutexGuard, OnceLock};
use std::time::{Duration, Instant};

use axum::extract::Query;
use axum::response::IntoResponse;
use axum::Json;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use crate::helper_send::Refusal;

/// How long after a send's end a console that stops answering counts as gone silent by it.
pub(crate) const WATCH: Duration = Duration::from_secs(90);
/// How long nothing at all must answer before that counts: a console that hangs never answers again,
/// and one missed answer while a helper is replaced means nothing (#1403: reported 1 s after a send,
/// the new helper was up 2 s later, and the person restarted the PS5 for it).
pub(crate) const CONFIRM: Duration = Duration::from_secs(20);
/// How long unattended sends stay off for a console that went silent after one (a person's
/// successful send ends it sooner).
pub(crate) const HOLD: Duration = Duration::from_secs(30 * 60);
/// Silences kept for the bug report.
const KEEP: usize = 5;
/// Other payloads named at most.
const MAX_PAYLOADS: usize = 16;

/// The refusal code an unattended send gets while a console is held.
pub(crate) const REFUSAL_CODE: &str = "helper_send_silence";

/// What a helper send that reached the console was.
#[derive(Debug, Clone, Default)]
pub(crate) struct SendFacts {
    /// The version of the helper sent, when the image says.
    pub new_version: Option<String>,
    /// The image's size.
    pub bytes: u64,
    /// Unattended (the update prompt's automatic update, the reconnect loop, a queue's recovery).
    pub auto: bool,
    /// The loader took it (false: Payload Manager did).
    pub via_loader: bool,
    /// The whole image went (false: the stream broke after the loader had taken some of it).
    pub complete: bool,
    /// The helper instance that answered right before the send, when one did.
    pub instance_before: Option<u64>,
}

/// The record of one silence. Built to be posted in public: no address, no serial.
#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
pub(crate) struct Silence {
    pub at_unix_ms: u64,
    pub helper_from: Option<String>,
    pub helper_to: Option<String>,
    pub firmware: Option<String>,
    pub model: Option<String>,
    pub bytes_sent: u64,
    /// The whole helper went (false: the stream broke after the loader had taken part of it).
    pub send_complete: bool,
    pub seconds_after_send: u64,
    /// Other payloads the helper last listed (the Processes screen's list), when one was read.
    pub other_payloads: Option<Vec<String>>,
    /// `"automatic"` or `"by_hand"`.
    pub sent_by: &'static str,
    /// `"loader"` or `"payload_manager"`.
    pub via: &'static str,
    /// Unattended sends to this console stay off until then (Unix ms), or a person's send.
    pub hold_until_unix_ms: u64,
}

/// What the status checks and the hardware and process reads last said about a console.
#[derive(Debug, Clone, Default)]
struct Known {
    version: Option<String>,
    instance: Option<u64>,
    firmware: Option<String>,
    model: Option<String>,
    payloads: Option<Vec<String>>,
}

#[derive(Debug, Clone)]
struct Watch {
    ended: Instant,
    facts: SendFacts,
    old_version: Option<String>,
    old_instance: Option<u64>,
    /// Since when no check found anything answering.
    silent_since: Option<Instant>,
}

#[derive(Debug, Default)]
struct Console {
    known: Known,
    watch: Option<Watch>,
    /// The last silence, while it is the console's news.
    silence: Option<Silence>,
    /// Something answered from the console again since that silence.
    answered_since: bool,
    hold_until: Option<Instant>,
    /// The end of a hold that an earlier run of the app left (Unix ms): news it has told already.
    reloaded_until: Option<u64>,
}

struct Book {
    consoles: HashMap<String, Console>,
    /// The last few silences, newest last, for the bug report.
    recent: Vec<Silence>,
}

fn book() -> MutexGuard<'static, Book> {
    static M: OnceLock<Mutex<Book>> = OnceLock::new();
    M.get_or_init(|| {
        // #1266: a hold outlives an app restart. Kept in memory only, closing and opening the
        // app ended it, and the next automatic send went to a console that had just gone silent.
        let now = now_ms();
        let consoles = load_holds()
            .into_iter()
            .filter(|(_, until)| *until > now)
            .map(|(k, until)| {
                let c = Console {
                    hold_until: Some(Instant::now() + Duration::from_millis(until - now)),
                    reloaded_until: Some(until),
                    ..Console::default()
                };
                (k, c)
            })
            .collect();
        Mutex::new(Book {
            consoles,
            recent: Vec::new(),
        })
    })
    .lock()
    .unwrap_or_else(|e| e.into_inner())
}

/// Where the holds are kept across restarts: console key -> until (Unix ms).
fn holds_path() -> Option<std::path::PathBuf> {
    if cfg!(test) {
        return None; // tests never touch the person's data folder
    }
    ps5upload_core::state_dir::state_dir().map(|d| d.join("helper_send_holds.json"))
}

fn load_holds() -> HashMap<String, u64> {
    holds_path()
        .and_then(|p| std::fs::read(p).ok())
        .and_then(|b| serde_json::from_slice(&b).ok())
        .unwrap_or_default()
}

/// Writes the holds that still run. Called with the book locked, so writes never interleave.
fn save_holds(b: &Book) {
    let Some(p) = holds_path() else { return };
    let now = now_ms();
    let all: HashMap<&str, u64> = b
        .consoles
        .iter()
        .filter_map(|(k, c)| {
            let left = c.hold_until?.checked_duration_since(Instant::now())?;
            Some((k.as_str(), now + left.as_millis() as u64))
        })
        .collect();
    if let Some(dir) = p.parent() {
        let _ = std::fs::create_dir_all(dir);
    }
    if let Ok(bytes) = serde_json::to_vec(&all) {
        let tmp = p.with_extension("json.tmp");
        if std::fs::write(&tmp, bytes).is_ok() {
            let _ = std::fs::rename(&tmp, &p);
        }
    }
}

fn key(host: &str) -> String {
    crate::helper_stop::console_key(host)
}

fn now_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

/// A helper send reached `console` (it went, or broke after the loader took some of it): the
/// next [`WATCH`] is watched. A person's send that went through ends a hold.
pub(crate) fn after_send(console: &str, facts: SendFacts) {
    let mut b = book();
    let c = b.consoles.entry(key(console)).or_default();
    if !facts.auto && facts.complete {
        if c.hold_until.take().is_some() {
            crate::log_info!(
                "helper send: sent by hand after the console went silent; automatic sends are on again"
            );
            c.silence = None;
            save_holds(&b);
        } else {
            c.silence = None;
        }
    }
    let c = b.consoles.entry(key(console)).or_default();
    c.watch = Some(Watch {
        ended: Instant::now(),
        old_version: c.known.version.clone(),
        old_instance: facts.instance_before.or(c.known.instance),
        silent_since: None,
        facts,
    });
}

/// A status check answered: the helper's version and instance are noted, and a new helper (not the
/// one the send replaced) ends the watch.
pub(crate) fn after_status_ok(console: &str, status: &Value) {
    let mut b = book();
    let c = b.consoles.entry(key(console)).or_default();
    let instance = status.get("instance_id").and_then(Value::as_u64);
    let version = status
        .get("version")
        .and_then(Value::as_str)
        .map(str::to_string);
    if let Some(w) = &mut c.watch {
        w.silent_since = None;
        let new_one = w.old_instance.is_none() || instance != w.old_instance;
        if new_one {
            c.watch = None;
        }
    }
    if c.silence.is_some() {
        c.answered_since = true;
    }
    c.known.instance = instance;
    if version.is_some() {
        c.known.version = version;
    }
    // The hardware read names no firmware by default; the status does.
    if let Some(fw) = crate::game_doctor::firmware_in_status(status) {
        c.known.firmware = Some(fw.to_string());
    }
}

/// A status check found nothing answering. `power` is what DDP said: only
/// [`Power::Unreachable`](ps5upload_core::ddp::Power::Unreachable) (DDP and the helper's port
/// silent) counts as the console gone silent; rest mode does not. The record, when one is made.
pub(crate) fn after_status_failed(
    console: &str,
    power: Option<ps5upload_core::ddp::Power>,
) -> Option<Silence> {
    let silence = {
        let mut b = book();
        // Only a console a send was watched for: a failed check of any other address adds nothing.
        let c = b.consoles.get_mut(&key(console))?;
        let w = c.watch.as_mut()?;
        let unreachable = power == Some(ps5upload_core::ddp::Power::Unreachable);
        if !unreachable {
            w.silent_since = None;
        }
        let after = w
            .silent_since
            .unwrap_or_else(Instant::now)
            .duration_since(w.ended);
        if after > WATCH {
            crate::log_info!(
                "helper send: no new helper had answered when a check failed {} s after the \
                 send, past the {} s watched; no silence recorded",
                after.as_secs(),
                WATCH.as_secs()
            );
            c.watch = None;
            return None;
        }
        if !unreachable {
            return None;
        }
        if w.silent_since.get_or_insert_with(Instant::now).elapsed() < CONFIRM {
            return None;
        }
        let w = c.watch.take()?;
        let now = now_ms();
        let s = Silence {
            at_unix_ms: now,
            helper_from: w.old_version,
            helper_to: w.facts.new_version,
            firmware: c.known.firmware.clone(),
            model: c.known.model.clone(),
            bytes_sent: w.facts.bytes,
            send_complete: w.facts.complete,
            seconds_after_send: after.as_secs(),
            other_payloads: c.known.payloads.clone(),
            sent_by: if w.facts.auto { "automatic" } else { "by_hand" },
            via: if w.facts.via_loader {
                "loader"
            } else {
                "payload_manager"
            },
            hold_until_unix_ms: now + HOLD.as_millis() as u64,
        };
        c.silence = Some(s.clone());
        c.answered_since = false;
        c.hold_until = Some(Instant::now() + HOLD);
        save_holds(&b);
        b.recent.push(s.clone());
        let over = b.recent.len().saturating_sub(KEEP);
        b.recent.drain(..over);
        s
    };
    let text = describe(&silence);
    crate::log_error!("helper_send_silence: {text}");
    ps5upload_core::events::emit_detail(
        ps5upload_core::events::Cat::Helper,
        ps5upload_core::events::Level::Error,
        REFUSAL_CODE,
        None,
        format!("The PS5 stopped answering right after the helper was sent: {text}"),
        serde_json::to_value(&silence).unwrap_or(Value::Null),
    );
    Some(silence)
}

/// One line of the record, for the log.
fn describe(s: &Silence) -> String {
    let or_unknown = |v: &Option<String>| v.clone().unwrap_or_else(|| "unknown".into());
    format!(
        "helper {} -> {}, firmware {}, model {}, {} bytes sent{}, silent {} s after the send, \
         other payloads: {}, sent {} through the {}",
        or_unknown(&s.helper_from),
        or_unknown(&s.helper_to),
        or_unknown(&s.firmware),
        or_unknown(&s.model),
        s.bytes_sent,
        if s.send_complete {
            ""
        } else {
            " (the stream broke)"
        },
        s.seconds_after_send,
        s.other_payloads
            .as_ref()
            .map_or("not read".into(), |p| if p.is_empty() {
                "none".into()
            } else {
                p.join(", ")
            }),
        if s.sent_by == "automatic" {
            "automatically"
        } else {
            "by hand"
        },
        if s.via == "loader" {
            "loader"
        } else {
            "Payload Manager"
        },
    )
}

/// Whether an unattended send to `console` must not go: it went silent after a send less than
/// [`HOLD`] ago and nobody has sent one by hand since.
pub(crate) fn auto_send_refusal(console: &str) -> Option<Refusal> {
    let b = book();
    let until = b.consoles.get(&key(console))?.hold_until?;
    let left = until.checked_duration_since(Instant::now())?;
    Some(Refusal {
        code: REFUSAL_CODE,
        message: "The PS5 stopped answering right after the helper was last sent to it, so the \
                  helper is not sent by itself for now. Restart the PS5, run the jailbreak, then \
                  press Send helper."
            .into(),
        retry_after_ms: Some(left.as_millis() as u64),
        forceable: false,
    })
}

/// The firmware `console` last said it runs, when a status check or a hardware read has answered
/// since the engine started. The console is not asked.
pub(crate) fn known_firmware(console: &str) -> Option<String> {
    book().consoles.get(&key(console))?.known.firmware.clone()
}

/// The hardware read answered: the firmware and model are noted (never the serial).
pub(crate) fn note_hw(console: &str, hw: &ps5upload_core::hw::HwInfo) {
    let firmware =
        crate::game_doctor::firmware_from(hw.kernel_fw_version, &hw.os).map(|f| f.to_string());
    let model = Some(hw.model.trim().to_string()).filter(|m| !m.is_empty());
    let mut b = book();
    let c = b.consoles.entry(key(console)).or_default();
    if firmware.is_some() {
        c.known.firmware = firmware;
    }
    if model.is_some() {
        c.known.model = model;
    }
}

/// The process list answered: the payloads other than the helper itself are noted, by name.
pub(crate) fn note_processes(console: &str, list: &ps5upload_core::process_mgr::ProcessListResult) {
    let mut names: Vec<String> = Vec::new();
    for p in &list.processes {
        if p.kind != "payload" || p.is_self {
            continue;
        }
        let name = if p.name.trim().is_empty() {
            p.comm.trim()
        } else {
            p.name.trim()
        };
        if !name.is_empty() && !names.iter().any(|n| n == name) && names.len() < MAX_PAYLOADS {
            names.push(name.to_string());
        }
    }
    book()
        .consoles
        .entry(key(console))
        .or_default()
        .known
        .payloads = Some(names);
}

/// What the app shows for `console`: the last silence, whether the console answered since, and
/// whether unattended sends are still held. Null when there is nothing to say.
pub(crate) fn current(console: &str) -> Value {
    let b = book();
    let Some(c) = b.consoles.get(&key(console)) else {
        return Value::Null;
    };
    let held = c.hold_until.is_some_and(|u| u > Instant::now());
    let Some(s) = &c.silence else {
        // A hold reloaded after an app restart (#1266) has no record with it: the sends are still
        // held, which the app must know (or it offers a send the engine then refuses).
        if !held {
            return Value::Null;
        }
        // The same time at every read, and "answered": the person was told when it happened. Worked
        // out anew each time, it was a new event to the app every 10 s (#1403).
        let at = c
            .reloaded_until
            .unwrap_or_default()
            .saturating_sub(HOLD.as_millis() as u64);
        return json!({
            "silence": { "at_unix_ms": at, "sent_by": "automatic", "seconds_after_send": 0 },
            "answered_since": true,
            "held": true,
        });
    };
    json!({
        "silence": s,
        "answered_since": c.answered_since,
        "held": held,
    })
}

/// The bug report's part (`/api/diag/features`): the last few silences, no addresses.
pub(crate) fn diag_summary() -> Value {
    let b = book();
    json!({
        "recent": b.recent,
        "watching": b.consoles.values().filter(|c| c.watch.is_some()).count(),
        "held": b
            .consoles
            .values()
            .filter(|c| c.hold_until.is_some_and(|u| u > Instant::now()))
            .count(),
    })
}

#[derive(Debug, Deserialize)]
pub(crate) struct SilenceQuery {
    #[serde(alias = "console", alias = "host")]
    addr: String,
}

/// GET /api/ps5/helper-silence?addr= — whether the console stopped answering right after the
/// last helper send: `{silence: {...}, answered_since, held}`, or `{silence: null}`. Read from
/// what the engine noted; the console is not asked.
pub(crate) async fn route(Query(q): Query<SilenceQuery>) -> impl IntoResponse {
    let v = current(q.addr.trim());
    Json(if v.is_null() {
        json!({ "silence": null })
    } else {
        v
    })
}

/// Test seam: makes the last send to `host` look `by` older.
#[cfg(test)]
pub(crate) fn tests_age_send(host: &str, by: Duration) {
    if let Some(w) = book()
        .consoles
        .get_mut(&key(host))
        .and_then(|c| c.watch.as_mut())
    {
        w.ended = w.ended.checked_sub(by).unwrap_or(w.ended);
    }
}

/// Test seam: as if nothing had answered from `host` for `by` longer than it has.
#[cfg(test)]
pub(crate) fn tests_age_silence(host: &str, by: Duration) {
    if let Some(at) = book()
        .consoles
        .get_mut(&key(host))
        .and_then(|c| c.watch.as_mut())
        .and_then(|w| w.silent_since.as_mut())
    {
        *at = at.checked_sub(by).unwrap_or(*at);
    }
}

/// Test seam: makes the hold on `host` end now.
#[cfg(test)]
pub(crate) fn tests_end_hold(host: &str) {
    if let Some(c) = book().consoles.get_mut(&key(host)) {
        c.hold_until = Some(Instant::now());
    }
}

/// Test seam: forgets `host`.
#[cfg(test)]
pub(crate) fn tests_forget(host: &str) {
    book().consoles.remove(&key(host));
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::helper_send::{GateError, SendOpts};
    use crate::pkg_install::PkgInstallStateHandle;
    use ps5upload_core::ddp::Power;

    /// A loader stand-in that takes one helper and reads it to the end.
    fn loader() -> (u16, std::thread::JoinHandle<usize>) {
        use std::io::Read;
        let l = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let port = l.local_addr().unwrap().port();
        let h = std::thread::spawn(move || {
            let (mut s, _) = l.accept().unwrap();
            let mut got = Vec::new();
            let _ = s.read_to_end(&mut got);
            got.len()
        });
        (port, h)
    }

    fn by_hand() -> SendOpts {
        // `force`: the gate asks nothing of the console first (no status call to this machine).
        SendOpts {
            force: true,
            ..Default::default()
        }
    }

    fn auto() -> SendOpts {
        SendOpts {
            mode: Some("auto".into()),
            ..Default::default()
        }
    }

    fn send(host: &str, port: u16, image: &[u8], opts: &SendOpts) -> Result<(), GateError> {
        let installs: PkgInstallStateHandle = Default::default();
        crate::helper_send::send_helper_on(
            &installs,
            host,
            "ps5upload.elf",
            image,
            opts,
            &mut |_| {},
            port,
        )
        .map(|_| ())
    }

    /// The helper a status check finds (a fake helper's answer).
    fn helper(instance: u64, version: &str) -> Value {
        json!({ "instance_id": instance, "version": version,
                "ps5_kernel": "r229358/releases/13.60 Jul 17 2026 02:16:29" })
    }

    /// Nothing answers from `host`, and goes on so for [`CONFIRM`].
    fn stays_silent(host: &str) -> Option<Silence> {
        assert!(
            after_status_failed(host, Some(Power::Unreachable)).is_none(),
            "one check that nothing answered says nothing yet"
        );
        tests_age_silence(host, CONFIRM);
        after_status_failed(host, Some(Power::Unreachable))
    }

    /// #1403: one missed answer 1 s after the send, and the new helper up 2 s later. It was told as
    /// "stopped answering", and the person restarted the PS5.
    #[test]
    fn a_console_that_answers_again_did_not_go_silent() {
        let host = "silence-moment.invalid";
        tests_forget(host);
        let sent = || {
            after_send(
                host,
                SendFacts {
                    complete: true,
                    via_loader: true,
                    instance_before: Some(1),
                    ..Default::default()
                },
            )
        };
        sent();
        assert!(after_status_failed(host, Some(Power::Unreachable)).is_none());
        after_status_ok(host, &helper(2, "14.0.14"));
        tests_age_silence(host, CONFIRM);
        assert!(after_status_failed(host, Some(Power::Unreachable)).is_none());
        assert!(current(host).is_null());
        assert!(auto_send_refusal(host).is_none());
        // Something else on it answers in between: counted from the start again.
        sent();
        assert!(after_status_failed(host, Some(Power::Unreachable)).is_none());
        tests_age_silence(host, CONFIRM);
        assert!(after_status_failed(host, Some(Power::Awake)).is_none());
        assert!(stays_silent(host).is_some());
        tests_forget(host);
    }

    /// One test, run in order on one console name, so no other test's send shares its record.
    #[test]
    fn a_console_that_goes_silent_after_a_send_is_recorded_and_held() {
        let host = "127.0.0.1";
        tests_forget(host);
        let image = b"\x7FELF stand-in helper".to_vec();
        // What the engine knew before: the old helper, the console's firmware, model, payloads.
        after_status_ok(host, &helper(1, "13.0.6"));
        note_hw(
            host,
            &ps5upload_core::hw::HwInfo {
                model: "CFI-7016".into(),
                serial: "SECRET-SERIAL".into(),
                // What a console answers: no firmware here.
                kernel_fw_version: 0,
                ..Default::default()
            },
        );

        // 1. A normal start: the new helper answers, the console later going away is no event.
        let (port, got) = loader();
        assert!(send(host, port, &image, &by_hand()).is_ok());
        assert_eq!(got.join().unwrap(), image.len());
        after_status_failed(host, Some(Power::Awake)); // the old one gone, the new one starting
        after_status_ok(host, &helper(2, "13.0.7"));
        assert!(after_status_failed(host, Some(Power::Unreachable)).is_none());
        assert!(current(host).is_null());

        // 2. A send that never reached the loader: nothing is watched.
        let closed = {
            let l = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
            l.local_addr().unwrap().port()
        };
        assert!(matches!(
            send(host, closed, &image, &by_hand()),
            Err(GateError::Failed(_))
        ));
        assert!(after_status_failed(host, Some(Power::Unreachable)).is_none());
        assert!(current(host).is_null());
        assert!(auto_send_refusal(host).is_none());

        // 3. The loader takes the helper, then nothing answers at all: the event.
        let processes: ps5upload_core::process_mgr::ProcessListResult =
            serde_json::from_value(json!({"processes": [
                {"pid": 1, "name": "ps5upload", "kind": "payload", "is_self": true},
                {"pid": 2, "name": "elfldr", "kind": "payload"},
                {"pid": 3, "name": "SceShellUI", "kind": "system"}
            ], "truncated": false}))
            .unwrap();
        note_processes(host, &processes);
        let (port, got) = loader();
        assert!(send(host, port, &image, &by_hand()).is_ok());
        got.join().unwrap();
        // DDP still answers while the helper starts: not silence.
        assert!(after_status_failed(host, Some(Power::Awake)).is_none());
        // The old helper (same instance) answering is not the new one starting.
        after_status_ok(host, &helper(2, "13.0.7"));
        let s = stays_silent(host).expect("the event");
        assert_eq!(s.helper_from.as_deref(), Some("13.0.7"));
        assert_eq!(s.firmware.as_deref(), Some("13.60"));
        assert_eq!(s.model.as_deref(), Some("CFI-7016"));
        assert_eq!(s.bytes_sent, image.len() as u64);
        assert_eq!(s.other_payloads, Some(vec!["elfldr".to_string()]));
        assert_eq!(
            (s.sent_by, s.via, s.send_complete),
            ("by_hand", "loader", true)
        );
        assert!(s.seconds_after_send < 5);
        // Once: the next failed check makes no second record.
        assert!(after_status_failed(host, Some(Power::Unreachable)).is_none());
        let v = current(host);
        assert_eq!(v["held"], true);
        assert_eq!(v["answered_since"], false);
        // In the bug report, without the address or the serial.
        let diag = diag_summary().to_string();
        assert!(diag.contains("CFI-7016"), "{diag}");
        assert!(
            !diag.contains("127.0.0.1") && !diag.contains("SECRET"),
            "{diag}"
        );
        // And in the engine log.
        assert!(crate::engine_log::tail_since(0)
            .iter()
            .any(|e| e.msg.starts_with("helper_send_silence: helper 13.0.7 ->")));

        // 4. No unattended send meanwhile: refused before anything connects to the loader.
        let r = auto_send_refusal(host).expect("held");
        assert_eq!(r.code, REFUSAL_CODE);
        assert!(!r.forceable);
        assert!(r.retry_after_ms.unwrap() > (HOLD - Duration::from_secs(5)).as_millis() as u64);
        let (port, got) = loader();
        match send(host, port, &image, &auto()) {
            Err(GateError::Refused(r)) => assert_eq!(r.code, REFUSAL_CODE),
            other => panic!("{:?}", other.map_err(|e| format!("{e:?}"))),
        }
        // The console answering again does not lift the hold.
        after_status_ok(host, &helper(3, "13.0.7"));
        assert_eq!(current(host)["answered_since"], true);
        assert!(auto_send_refusal(host).is_some());

        // 5. A person's send that went through lifts it (and the loader stand-in gets that one).
        assert!(send(host, port, &image, &by_hand()).is_ok());
        assert_eq!(got.join().unwrap(), image.len());
        assert!(auto_send_refusal(host).is_none());
        assert!(current(host).is_null());
        after_status_ok(host, &helper(4, "13.0.7"));

        // 6. A silence after an automatic send, held until 30 minutes pass.
        // (The 45 s cooldown after the person's send would refuse an unattended send here: the
        // piece after the gate is driven directly.)
        after_send(
            host,
            SendFacts {
                new_version: Some("13.0.8".into()),
                bytes: 10,
                auto: true,
                via_loader: true,
                complete: true,
                instance_before: Some(4),
            },
        );
        let s = stays_silent(host).expect("the event");
        assert_eq!(s.sent_by, "automatic");
        assert!(auto_send_refusal(host).is_some());
        tests_end_hold(host);
        assert!(auto_send_refusal(host).is_none());
        assert_eq!(current(host)["held"], false);

        // 7. Silence later than the watch: the console simply went away, no event.
        after_status_ok(host, &helper(5, "13.0.8"));
        after_send(
            host,
            SendFacts {
                auto: true,
                complete: true,
                via_loader: true,
                instance_before: Some(5),
                ..Default::default()
            },
        );
        tests_age_send(host, WATCH + Duration::from_secs(1));
        assert!(after_status_failed(host, Some(Power::Unreachable)).is_none());
        tests_forget(host);
    }

    /// A stream that broke after the loader took part of it is still a send that reached it.
    #[test]
    fn a_broken_stream_is_watched_and_says_so() {
        let host = "silence-broken.invalid";
        tests_forget(host);
        after_send(
            host,
            SendFacts {
                bytes: 3,
                via_loader: true,
                complete: false,
                ..Default::default()
            },
        );
        let s = stays_silent(host).unwrap();
        assert!(!s.send_complete);
        assert!(describe(&s).contains("(the stream broke)"));
        assert!(describe(&s).contains("other payloads: not read"));
        // A broken send by hand does not lift a hold: it did not go through.
        after_send(
            host,
            SendFacts {
                complete: false,
                ..Default::default()
            },
        );
        assert!(auto_send_refusal(host).is_some());
        tests_forget(host);
    }

    /// A hold reloaded after a restart has no silence record: the app is still told it holds.
    #[test]
    fn a_reloaded_hold_is_still_reported_as_held() {
        let host = "silence-reloaded.invalid";
        tests_forget(host);
        book().consoles.insert(
            key(host),
            Console {
                hold_until: Some(Instant::now() + Duration::from_secs(60)),
                reloaded_until: Some(now_ms() + 60_000),
                ..Console::default()
            },
        );
        let v = current(host);
        assert_eq!(v["held"], true);
        assert!(v["silence"]["at_unix_ms"].as_u64().is_some());
        // Old news, and the same at every read: the app told it anew every 10 s (#1403).
        assert_eq!(v["answered_since"], true);
        std::thread::sleep(Duration::from_millis(5));
        assert_eq!(v, current(host));
        tests_forget(host);
        assert!(current(host).is_null());
    }

    /// Rest mode after a send is the console resting, not going silent.
    #[test]
    fn rest_mode_is_not_silence() {
        let host = "silence-rest.invalid";
        tests_forget(host);
        after_send(
            host,
            SendFacts {
                complete: true,
                via_loader: true,
                ..Default::default()
            },
        );
        assert!(after_status_failed(host, Some(Power::Rest)).is_none());
        assert!(after_status_failed(host, None).is_none());
        tests_forget(host);
    }
}
