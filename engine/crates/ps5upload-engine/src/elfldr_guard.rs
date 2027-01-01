//! Keep a console's elfldr from getting stuck.
//!
//! elfldr serves one connection at a time, and the stock build waits on a silent client
//! forever: after a dropped link or a sleep mid-send it stays in the process list but never
//! answers on :9021 again (users had to load elfldr again). ps5upload carries a patched build
//! (third_party/elfldr), which a person can put in place of the console's stock one.

use std::collections::HashMap;
use std::io::{Read, Write};
use std::net::{TcpStream, ToSocketAddrs};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};

use ps5upload_core::payload_lifecycle::{self as pl, join_host_port, LoaderImage};
use ps5upload_core::process_mgr::process_list;
use serde::Serialize;

use crate::bundled_payload::{image_bytes, Image};

/// The loader port and the process name elfldr gives itself.
const LOADER_PORT: u16 = 9021;
const ELFLDR_NAME: &str = "elfldr.elf";

/// A request elfldr answers without running anything: it asks for a file that isn't there,
/// so the reply is an error line. (A bare connect-and-close must not be used: a loader handed a
/// connection and no bytes waits on it.)
const PROBE: &[u8] = b"GET /?uri=file:/data/ps5upload/.elfldr-probe HTTP/1.1\r\n\r\n";

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Health {
    /// It answered.
    Healthy,
    /// It took the connection and never answered: the stuck state.
    Stuck,
    /// Nothing is listening.
    Absent,
}

/// The loader's state, and whether it was asked for it just now.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct HealthAnswer {
    /// Says how the loader is now only with `probed`: otherwise it is what is assumed of one nobody
    /// asked, and a screen that shows it says "not checked yet".
    pub health: Health,
    /// False when the loader was not connected to: `health` is then no finding.
    pub probed: bool,
    /// Why it was not asked (`helper_send_settling`, `console_booting`).
    pub reason: Option<&'static str>,
    /// It took the connection and stayed silent, and so does every other port there: a VPN's own
    /// server or the like, not a PS5.
    pub not_a_ps5: bool,
    /// How the port looks on the PS5 itself, when it is `absent` from here and a helper runs there
    /// to say so (#1333). Only when asked for: the helper tries every port, about a second.
    pub on_ps5: Option<ps5upload_core::diagnostics::LoaderPort>,
}

/// What `GET /api/ps5/elfldr/health` answers. While a helper is being sent to the console, or
/// was less than a minute ago, the loader is not asked (#1006: a second connection in the middle
/// of a send), nor right after the console started (#1265). The answer then has `probed: false`
/// and the reason, and its `health` is an assumption: `healthy` unless the last send found no
/// loader.
pub fn health_answer(host: &str, port: u16) -> HealthAnswer {
    let console = crate::install::console_id(host);
    if let Some(q) = ps5upload_core::loader_gate::quiet(&console) {
        // The send that went through Payload Manager found no loader; any other took it, or
        // holds its connection now.
        let health = if q.loader_answered == Some(false) {
            Health::Absent
        } else {
            Health::Healthy
        };
        crate::log_info!(
            "elfldr on {console}: not checked, {} (answering {health:?})",
            q.why()
        );
        return HealthAnswer {
            health,
            probed: false,
            reason: Some(if q.booting {
                "console_booting"
            } else {
                "helper_send_settling"
            }),
            not_a_ps5: false,
            on_ps5: None,
        };
    }
    let health = probe(
        &console,
        port,
        Duration::from_secs(3),
        Duration::from_secs(5),
    );
    let not_a_ps5 = health == Health::Stuck
        && (console.as_str(), port)
            .to_socket_addrs()
            .is_ok_and(|mut a| a.any(|a| ps5upload_core::discover::answers_everything(a.ip())));
    if not_a_ps5 {
        crate::log_info!("elfldr on {console}: this address answers on every port, not a PS5");
    }
    HealthAnswer {
        health,
        probed: true,
        reason: None,
        not_a_ps5,
        on_ps5: None,
    }
}

/// [`health_answer`], and for an `absent` loader what the helper on the PS5 sees of its port.
pub fn health_answer_seen_there(host: &str, port: u16) -> HealthAnswer {
    let mut answer = health_answer(host, port);
    if answer.probed && answer.health == Health::Absent {
        let console = crate::install::console_id(host);
        answer.on_ps5 = ps5upload_core::diagnostics::loader_port_on_console(&join_host_port(
            &console,
            pl::HELPER_PORT,
        ));
        crate::log_info!(
            "elfldr on {console}: port {port} does not answer; on the PS5 itself: {:?}",
            answer.on_ps5
        );
    }
    answer
}

/// The answer `ensure` gives instead of touching the loader while a helper is being sent or is
/// still starting: the one a settling console gets, so the app asks again a little later.
fn send_settling(host: &str) -> Option<Outcome> {
    let q = ps5upload_core::loader_gate::quiet(host)?;
    crate::log_info!("elfldr on {host}: left for later, {}", q.why());
    Some(Outcome {
        action: "skipped",
        health: None,
        reason: Some("console_settling"),
        pid: None,
    })
}

/// Ask the loader on `ip:port` the harmless request and classify what comes back.
pub fn probe(ip: &str, port: u16, connect_timeout: Duration, reply_timeout: Duration) -> Health {
    check(ip, port, connect_timeout, reply_timeout, true)
}

/// [`probe`] while this engine replaces the console's elfldr itself: the loader going away and
/// coming back is ours, not the console starting, so it is not told to the loader gate (#1265:
/// it logged "came up" and held the loader for 150 s more).
fn probe_own_restart(
    ip: &str,
    port: u16,
    connect_timeout: Duration,
    reply_timeout: Duration,
) -> Health {
    check(ip, port, connect_timeout, reply_timeout, false)
}

fn check(
    ip: &str,
    port: u16,
    connect_timeout: Duration,
    reply_timeout: Duration,
    record: bool,
) -> Health {
    // A console given with the helper's port (`<ip>:<port>`, as the other routes take it)
    // is still that console: joined as it was, it named no host and read as "absent".
    let ip = crate::install::console_id(ip);
    ps5upload_core::loader_gate::note_connect(&ip, port, "loader check");
    let Ok(targets) = join_host_port(&ip, port).to_socket_addrs() else {
        return Health::Absent;
    };
    let Some(mut c) = targets
        .into_iter()
        .find_map(|sa| TcpStream::connect_timeout(&sa, connect_timeout).ok())
    else {
        if record {
            ps5upload_core::loader_gate::note_probe(&ip, port, false);
        }
        return Health::Absent;
    };
    if record {
        ps5upload_core::loader_gate::note_probe(&ip, port, true);
    }
    let _ = c.set_write_timeout(Some(connect_timeout));
    let _ = c.set_read_timeout(Some(reply_timeout));
    if c.write_all(PROBE).is_err() {
        pl::abort_with_rst(&c);
        return Health::Stuck;
    }
    let mut buf = [0u8; 64];
    match c.read(&mut buf) {
        Ok(n) if n > 0 => Health::Healthy,
        // Closed without a word: something answered (it read, then hung up).
        Ok(_) => Health::Healthy,
        // No reply: end it with a reset. A listener that reads until the sender closes (a
        // jailbreak's own :9021) would otherwise take the probe's request for a payload to run.
        Err(_) => {
            pl::abort_with_rst(&c);
            Health::Stuck
        }
    }
}

/// How long the patched build (third_party/elfldr/ps5upload.patch, `CONN_READ_TIMEOUT_SEC`)
/// lets a connection stay silent before it drops it. The stock build waits forever.
const PATCHED_READ_DEADLINE: Duration = Duration::from_secs(15);

/// What a loader does with a connection that sends nothing.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SilentClient {
    /// It answered and hung up at about the patched build's deadline, after this long: it
    /// carries the fix the swap exists for.
    Dropped(Duration),
    /// It kept the connection waiting past the deadline: the stock build, which a dropped
    /// link wedges for good.
    Kept,
    /// Neither: no connection, a reset, or an answer well before the deadline. Unknown.
    Unclear,
}

/// Whether the loader on `ip:port` drops a silent connection the way the patched build does.
///
/// This is the one difference between the two that shows from outside: their replies are byte
/// for byte the same, both run as `elfldr.elf`, and a copy a user stores in Payload Manager
/// under any file name (#1027: "ELF-loader-(PS5Upload-patched)") cannot be read back from the
/// running process. It costs up to `deadline` plus `margin`, during which the loader serves
/// nobody else (it takes one connection at a time); a stock loader is reset at the end and goes
/// back to accepting.
pub fn silent_client_check(
    ip: &str,
    port: u16,
    connect_timeout: Duration,
    deadline: Duration,
    margin: Duration,
) -> SilentClient {
    let ip = crate::install::console_id(ip);
    ps5upload_core::loader_gate::note_connect(&ip, port, "read-deadline check");
    let Ok(targets) = join_host_port(&ip, port).to_socket_addrs() else {
        return SilentClient::Unclear;
    };
    let Some(mut c) = targets
        .into_iter()
        .find_map(|sa| TcpStream::connect_timeout(&sa, connect_timeout).ok())
    else {
        return SilentClient::Unclear;
    };
    let _ = c.set_read_timeout(Some(deadline + margin));
    let started = Instant::now();
    let mut buf = [0u8; 64];
    let got = c.read(&mut buf);
    let waited = started.elapsed();
    match got {
        // An answer (the patched build writes "Unknown payload format" and closes) or a close.
        // Only one near the deadline is the patched build's; much earlier is something else.
        Ok(_) if waited + margin >= deadline => SilentClient::Dropped(waited),
        Ok(_) => SilentClient::Unclear,
        Err(e)
            if matches!(
                e.kind(),
                std::io::ErrorKind::WouldBlock | std::io::ErrorKind::TimedOut
            ) =>
        {
            // Reset, never a plain close: a loader takes EOF as "run what you read".
            pl::abort_with_rst(&c);
            SilentClient::Kept
        }
        Err(_) => {
            pl::abort_with_rst(&c);
            SilentClient::Unclear
        }
    }
}

/// After [`decide`] said `Upgrade`: whether the swap is still needed, given what the running
/// loader did with a silent connection. One that already drops it is kept (#1027: a patched
/// build that Payload Manager starts at boot was replaced after every boot). One that could not be told
/// apart is kept too: a loader that works is not killed on a guess.
pub fn upgrade_after_check(check: SilentClient) -> Decision {
    match check {
        SilentClient::Dropped(_) => Decision::Skip("already patched"),
        SilentClient::Kept => Decision::Upgrade,
        SilentClient::Unclear => Decision::Skip("could not tell"),
    }
}

/// A decision in words, for the log.
fn decision_words(d: Decision) -> String {
    match d {
        Decision::Upgrade => "check whether it is already the patched build".into(),
        Decision::Recover(why) => format!("leave it ({why})"),
        Decision::Skip("current") => "keep it (this app put it there this boot)".into(),
        Decision::Skip(why) => format!("leave it ({why})"),
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Decision {
    Upgrade,
    /// elfldr is running but not answering, so it can't take the send that would replace it.
    /// Reported and left alone: starting another one another way is a person's call (#903).
    Recover(&'static str),
    Skip(&'static str),
}

/// Whether to replace the running elfldr. Only the standard `elfldr.elf` is touched (another
/// loader on :9021 is someone else's), only when it answers (a stuck one can't take the send),
/// and not when the one running is the one this engine installed.
///
/// And never when more than one process carries the loader's name. A new elfldr starts by
/// killing EVERY process named `elfldr.elf` (third_party/elfldr/socksrv.c: a loop over
/// `elfldr_find_pid`, by thread name), which is right when that is one old loader and fatal
/// when a loader that does not rename what it starts has left kstuff or ShadowMount+ running
/// under its own name: the swap takes them down with it (reported on FW 11.60: "the elfloader
/// is relaunched; ShadowMount and kstuff stop working").
pub fn decide(elfldr_pids: &[i32], installed: Option<i32>, health: Health) -> Decision {
    if elfldr_pids.is_empty() {
        return Decision::Skip("no elfldr");
    }
    if elfldr_pids.len() > 1 {
        return Decision::Skip("other payloads share the loader's name");
    }
    if installed.is_some_and(|pid| elfldr_pids == [pid]) {
        return Decision::Skip("current");
    }
    match health {
        Health::Healthy => Decision::Upgrade,
        Health::Stuck => Decision::Recover("stuck"),
        Health::Absent => Decision::Recover("not listening"),
    }
}

/// The new elfldr's pid once the swap is complete: exactly one `elfldr.elf`, not one of the
/// ones running before, and answering on :9021 (it is listed a few seconds before it listens).
pub fn took_over(before: &[i32], now: &[i32], health: Health) -> Option<i32> {
    match now {
        [pid] if !before.contains(pid) && health == Health::Healthy => Some(*pid),
        _ => None,
    }
}

/// One loader operation per console at a time. Swapping elfldr leaves :9021 closed while the
/// new one kills the old and binds, and the app starts that swap in the background right as an
/// install begins: the install's installer send landed in the gap and failed with "nothing
/// answered on the ELF loader port", then worked on a retry. Everything this engine sends to
/// a console's loader holds this lock, so an install waits for a running swap to finish.
pub fn loader_lock(host: &str) -> Arc<Mutex<()>> {
    static M: OnceLock<Mutex<HashMap<String, Arc<Mutex<()>>>>> = OnceLock::new();
    let key = crate::pkg_install::strip_host_port(host.trim())
        .trim()
        .to_ascii_lowercase();
    M.get_or_init(|| Mutex::new(HashMap::new()))
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .entry(key)
        .or_default()
        .clone()
}

/// The elfldr each console is running that this engine put there, by host: its pid and when the
/// console booted, when that could be asked. A pid from an earlier boot is not ours (#1265: the
/// table outlived a reboot, named the last boot's loader, and a stock loader that got the same
/// pid would have been taken for the patched one).
type Installed = HashMap<String, (i32, Option<i64>)>;

fn installed() -> &'static Mutex<Installed> {
    static M: OnceLock<Mutex<Installed>> = OnceLock::new();
    M.get_or_init(|| Mutex::new(HashMap::new()))
}

/// The pid this engine installed on `host` this boot, from the in-memory table: kept when the
/// boot it was recorded in and the console's boot now are the same, or when no boot was recorded.
/// A boot that can't be asked now does not vouch for a pid recorded in another one (#1265): the
/// loader is then asked itself (`silent_client_check`), which tells the two builds apart.
fn installed_this_boot(entry: Option<(i32, Option<i64>)>, booted_at: Option<i64>) -> Option<i32> {
    let (pid, then) = entry?;
    match (then, booted_at) {
        (Some(then), Some(now)) => remembered_pid(
            Some(Remembered {
                pid,
                booted_at: then,
            }),
            Some(now),
        ),
        (Some(_), None) => None,
        (None, _) => Some(pid),
    }
}

/// An elfldr this engine installed, as it is remembered across engine restarts: its pid and
/// when the console it runs on booted (on this computer's clock).
///
/// The in-memory table alone forgot every swap when the app closed, so each app start found
/// "an elfldr this engine did not install" and replaced the patched build with itself again:
/// a loader relaunch on every launch (reported on FW 11.60, where the phone app starts a new
/// engine each time). A pid means nothing after a reboot, when the stock loader may get the
/// same one, so the record only counts for the boot it was made in.
#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Deserialize, Serialize)]
pub struct Remembered {
    pub pid: i32,
    pub booted_at: i64,
}

/// Two readings of one boot differ by the time the two requests took, and by whatever this
/// computer's clock was corrected in between.
const SAME_BOOT_SLACK_SECS: i64 = 120;

/// The pid to treat as ours: the remembered one, if the console has not rebooted since.
pub fn remembered_pid(r: Option<Remembered>, booted_at: Option<i64>) -> Option<i32> {
    let (r, now) = (r?, booted_at?);
    ((r.booted_at - now).abs() <= SAME_BOOT_SLACK_SECS).then_some(r.pid)
}

fn store_path() -> Option<std::path::PathBuf> {
    if cfg!(test) {
        return None; // tests never touch the person's data folder
    }
    ps5upload_core::state_dir::state_dir().map(|d| d.join("elfldr_installed.json"))
}

fn load_remembered(host: &str) -> Option<Remembered> {
    let all: HashMap<String, Remembered> =
        serde_json::from_slice(&std::fs::read(store_path()?).ok()?).ok()?;
    all.get(host).copied()
}

fn save_remembered(host: &str, r: Remembered) {
    let Some(p) = store_path() else { return };
    let mut all: HashMap<String, Remembered> = std::fs::read(&p)
        .ok()
        .and_then(|b| serde_json::from_slice(&b).ok())
        .unwrap_or_default();
    all.insert(host.to_string(), r);
    if let Some(dir) = p.parent() {
        let _ = std::fs::create_dir_all(dir);
    }
    if let Ok(b) = serde_json::to_vec(&all) {
        let tmp = p.with_extension("json.tmp");
        if std::fs::write(&tmp, b).is_ok() {
            let _ = std::fs::rename(&tmp, &p);
        }
    }
}

/// When the console booted, on this computer's clock. `None` when it cannot be asked: the swap
/// is then remembered for this engine's lifetime only, as before.
fn console_booted_at(mgmt: &str) -> Option<i64> {
    let up = ps5upload_core::hw::hw_power(mgmt).ok()?.operating_time_sec;
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .ok()?
        .as_secs();
    (up > 0).then(|| now as i64 - up as i64)
}

/// Records `pid` as the elfldr this engine put on `host`.
fn record_installed(host: &str, mgmt: &str, pid: i32) {
    let booted_at = console_booted_at(mgmt);
    installed()
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .insert(host.to_string(), (pid, booted_at));
    if let Some(booted_at) = booted_at {
        save_remembered(host, Remembered { pid, booted_at });
    }
}

fn elfldr_pids(mgmt: &str) -> Result<(Vec<i32>, Option<String>), String> {
    let list = process_list(mgmt).map_err(|e| format!("{e:#}"))?;
    let pids = list
        .processes
        .iter()
        .filter(|p| p.name == ELFLDR_NAME)
        .map(|p| p.pid)
        .collect();
    Ok((pids, game_running(&list.processes)))
}

/// Whether a loader that answered no check ([`Health::Stuck`]) hangs. Yes: the console runs
/// elfldr, which answers every check unless it is stuck. No: another program listens there, and one
/// that reads until the sender closes says nothing to a check but takes a payload. None: the
/// console's helper did not say what runs.
pub(crate) fn stuck_loader_hangs(host: &str) -> Option<bool> {
    let (elfldr, _) = elfldr_pids(&crate::console_addr(host)).ok()?;
    Some(!elfldr.is_empty())
}

/// The title id of a game that is running, if any. A swap injects into a system process and
/// writes kernel flags; a forum report (FW 13.40) saw the PS5 power off when the helper came up
/// after a game had been opened, never the other way round. Not proven to be the swap, so it
/// is simply left alone while a game runs.
fn game_running(processes: &[ps5upload_core::process_mgr::ProcessInfo]) -> Option<String> {
    processes
        .iter()
        .map(|p| (p, p.title_id.to_ascii_uppercase()))
        .find(|(p, id)| p.kind == "app" && is_game_id(id))
        .map(|(_, id)| id)
}

/// Whether `id` (upper case) is a game's or an app's title id, not one of the system's own (NPXS:
/// the browser, the store).
pub(crate) fn is_game_id(id: &str) -> bool {
    crate::looks_like_title_id(id) && !id.starts_with("NPXS")
}

#[derive(Debug, Clone, Serialize)]
pub struct Outcome {
    /// `upgraded`, `current` or `skipped`.
    pub action: &'static str,
    /// What the loader probe saw; absent when it was not probed (the console was settling).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub health: Option<Health>,
    /// Why it was skipped.
    pub reason: Option<&'static str>,
    /// The elfldr running afterwards, when known.
    pub pid: Option<i32>,
}

/// The helper's power phase when it is one in which the swap must wait: going to rest (1) or
/// the minute after a wake (2). `None` for normal, an older helper, or no answer (the swap's own
/// checks handle those).
fn unsettled_phase(mgmt: &str) -> Option<u8> {
    ps5upload_core::hw::hw_power(mgmt)
        .ok()
        .map(|p| p.power_phase)
        .filter(|p| settling(*p))
}

/// A power phase in which the swap waits: going to rest (1) or settling after a wake (2).
fn settling(phase: u8) -> bool {
    matches!(phase, 1 | 2)
}

/// Whether the patched build may run on this firmware. It starts programs the way that works up to
/// 13.xx; from 14.00 on that start is another one, which the loader of a jailbreak for 14.xx
/// knows and this build does not (#1312). A loader that works is never swapped for one that may
/// not, so firmware that can't be told right now counts as one it may not run on.
fn may_run_on(firmware: Option<ps5upload_fpkg::package_limit::Firmware>) -> bool {
    firmware.is_some_and(|f| f < ps5upload_fpkg::package_limit::Firmware::new(14, 0))
}

/// Why the swap must not go now, asked once more right before it. A console that does not answer
/// counts as a reason.
fn changed_meanwhile(host: &str, mgmt: &str, before: &[i32]) -> Option<&'static str> {
    if crate::helper_stop::is_busy(host) {
        return Some("work started on it meanwhile");
    }
    if unsettled_phase(mgmt).is_some() {
        return Some("it is going to rest or has just woken");
    }
    match elfldr_pids(mgmt) {
        Err(_) => Some("it stopped answering"),
        Ok((_, Some(_))) => Some("a game was opened meanwhile"),
        Ok((now, None)) if now != before => Some("its loader changed meanwhile"),
        Ok(_) => None,
    }
}

/// Puts the patched elfldr on `host` in place of the standard one. Needs the helper up (it reads the
/// process list). Only when a person `asked`: the app did this by itself after every helper start, and
/// swapping the console's loader unasked took payloads down with it, landed in installs, and was the
/// last thing before a PS5 Pro went silent (#903, #1312). An older app still calls without asking.
pub fn ensure(host: &str, asked: bool) -> Result<Outcome, String> {
    if !asked {
        return Ok(Outcome {
            action: "skipped",
            health: None,
            reason: Some("not_asked"),
            pid: None,
        });
    }
    let mgmt = crate::console_addr(host);
    // One spelling per console for the loader lock, the probe and what is remembered of it.
    let host = &crate::install::console_id(host);
    // #1006: not while a helper is being sent or is still starting. Asked first, before anything
    // is asked of the console and before the loader lock (the send holds it), and again once
    // the lock is ours.
    if let Some(later) = send_settling(host) {
        return Ok(later);
    }
    // #842: a swap kills a process and starts another; not while the console goes to rest or in
    // the minute after a wake (the helper's power phase). Answered at once, before the loader
    // lock (sends must not wait on it), and the app asks again a little later.
    if let Some(phase) = unsettled_phase(&mgmt) {
        let why = if phase == 1 {
            "going to rest"
        } else {
            "still settling after a wake"
        };
        crate::log_info!("elfldr on {host}: left for later, the console is {why}");
        return Ok(Outcome {
            action: "skipped",
            health: None,
            reason: Some("console_settling"),
            pid: None,
        });
    }
    if !may_run_on(crate::game_doctor::console_firmware(&mgmt)) {
        crate::log_info!(
            "elfldr on {host}: left as it is, the patched build is not for this firmware"
        );
        return Ok(Outcome {
            action: "skipped",
            health: None,
            reason: Some("firmware"),
            pid: None,
        });
    }
    let lock = loader_lock(host);
    let _loader = lock.lock().unwrap_or_else(|e| e.into_inner());
    // A send may have run while this waited for the lock.
    if let Some(later) = send_settling(host) {
        return Ok(later);
    }
    let (before, game) = elfldr_pids(&mgmt)?;
    if let Some(game) = game {
        crate::log_info!("elfldr on {host}: left as it is, a game is running ({game})");
        return Ok(Outcome {
            action: "skipped",
            health: None,
            reason: Some("game_running"),
            pid: before.first().copied(),
        });
    }
    let booted_at = console_booted_at(&mgmt);
    let entry = installed()
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .get(host)
        .copied();
    let mine = installed_this_boot(entry, booted_at)
        .or_else(|| remembered_pid(load_remembered(host), booted_at));
    let health = probe(
        host,
        LOADER_PORT,
        Duration::from_secs(3),
        Duration::from_secs(5),
    );
    // #1265: with no window open on entry (after a reboot nothing may have seen the loader come
    // up), this probe can be the sighting that opens it. Then the console has just started and
    // may still be loading its own list: the check and the swap wait like any other call.
    if let Some(later) = send_settling(host) {
        return Ok(later);
    }
    let mut decision = decide(&before, mine, health);
    crate::log_info!(
        "elfldr on {host}: running {before:?}; put there by this app this boot: {}; answers: {health:?} -> {}",
        mine.map_or_else(|| "none".to_string(), |p| format!("pid {p}")),
        decision_words(decision)
    );
    if decision == Decision::Upgrade {
        // #1027: the loader started at boot may already be the patched build (a copy stored in
        // Payload Manager). Ask it the one question that tells them apart before replacing it.
        let check = silent_client_check(
            host,
            LOADER_PORT,
            Duration::from_secs(3),
            PATCHED_READ_DEADLINE,
            Duration::from_secs(4),
        );
        decision = upgrade_after_check(check);
        let running = before.first().copied().unwrap_or_default();
        match check {
            SilentClient::Dropped(after) => crate::log_info!(
                "elfldr on {host}: pid {running} dropped a silent connection after {:.1} s, as the patched build does: kept, not replaced",
                after.as_secs_f32()
            ),
            SilentClient::Kept => crate::log_info!(
                "elfldr on {host}: pid {running} kept a silent connection open past {} s, as the stock build does: replacing it with the patched build",
                PATCHED_READ_DEADLINE.as_secs()
            ),
            SilentClient::Unclear => crate::log_info!(
                "elfldr on {host}: could not tell whether pid {running} is the patched build: left as it is"
            ),
        }
        if let Decision::Skip(_) = decision {
            if check == SilentClient::Unclear {
                return Ok(Outcome {
                    action: "skipped",
                    health: Some(health),
                    reason: Some("could_not_tell"),
                    pid: Some(running),
                });
            }
            // As much ours as one this app sent: not checked again this boot.
            record_installed(host, &mgmt, running);
            return Ok(Outcome {
                action: "current",
                health: Some(health),
                reason: Some("already_patched"),
                pid: Some(running),
            });
        }
    }
    match decision {
        Decision::Skip(reason) => Ok(Outcome {
            action: if reason == "current" {
                "current"
            } else {
                "skipped"
            },
            health: Some(health),
            reason: Some(reason),
            pid: before.first().copied(),
        }),
        // A loader that does not answer can't take the send that would replace it. It used to be
        // started again through Payload Manager here; a PS5 Pro went down right after that (#903).
        Decision::Recover(reason) => Ok(Outcome {
            action: "skipped",
            health: Some(health),
            reason: Some(reason),
            pid: before.first().copied(),
        }),
        Decision::Upgrade => {
            // The checks above are up to half a minute old by now: a game may have been opened, the
            // PS5 may be going to rest, work may have started.
            if let Some(why) = changed_meanwhile(host, &mgmt, &before) {
                crate::log_info!("elfldr on {host}: left as it is, {why}");
                return Ok(Outcome {
                    action: "skipped",
                    health: Some(health),
                    reason: Some("console_settling"),
                    pid: before.first().copied(),
                });
            }
            let bytes = image_bytes(Image::Elfldr)?;
            pl::send_elf_to_loader(host, LOADER_PORT, &bytes, LoaderImage::Companion)?;
            // The new elfldr kills the old one by name and takes the port; wait until it answers.
            let deadline = Instant::now() + Duration::from_secs(20);
            while Instant::now() < deadline {
                std::thread::sleep(Duration::from_millis(500));
                let now = elfldr_pids(&mgmt).unwrap_or_default().0;
                let answering = probe_own_restart(
                    host,
                    LOADER_PORT,
                    Duration::from_secs(2),
                    Duration::from_secs(3),
                );
                if let Some(pid) = took_over(&before, &now, answering) {
                    record_installed(host, &mgmt, pid);
                    crate::log_info!(
                        "elfldr on {host}: replaced pid {:?} with the patched build (pid {pid})",
                        before.first()
                    );
                    return Ok(Outcome {
                        action: "upgraded",
                        health: Some(answering),
                        reason: None,
                        pid: Some(pid),
                    });
                }
            }
            Err("the patched elfldr was sent but was not answering on :9021 within 20 s".into())
        }
    }
}

#[cfg(test)]
mod tests {
    /// Nothing is asked of the console, and nothing is sent to it, unless a person chose the swap.
    #[test]
    fn an_unasked_swap_does_nothing() {
        let out = super::ensure("no-such-console.invalid", false).unwrap();
        assert_eq!((out.action, out.reason), ("skipped", Some("not_asked")));
    }

    #[test]
    fn a_ps5_on_14_keeps_its_own_loader() {
        use super::may_run_on;
        use crate::game_doctor::firmware_from;
        for (word, may) in [
            (0x0510_0000, true),
            (0x1360_0000, true),
            (0x1400_0000, false),
            (0x1423_0000, false),
            (0x1500_0000, false),
        ] {
            assert_eq!(may_run_on(firmware_from(word, "")), may, "{word:#x}");
        }
        assert!(!may_run_on(None));
    }

    #[test]
    fn a_pid_recorded_on_an_earlier_boot_is_not_ours() {
        use super::installed_this_boot;
        // #1265: the console rebooted after the swap; the stock loader may get any pid.
        assert_eq!(
            installed_this_boot(Some((107, Some(1_000))), Some(1_000 + 400)),
            None
        );
        assert_eq!(
            installed_this_boot(Some((107, Some(1_000))), Some(1_030)),
            Some(107)
        );
        assert_eq!(
            installed_this_boot(Some((107, None)), Some(5_000)),
            Some(107)
        );
        assert_eq!(
            installed_this_boot(Some((107, Some(1_000))), None),
            None,
            "a boot that can't be asked does not vouch for it"
        );
        assert_eq!(installed_this_boot(None, Some(1_000)), None);
    }

    #[test]
    fn the_swap_waits_while_the_console_goes_to_rest_or_settles() {
        assert!(!settling(0));
        assert!(settling(1));
        assert!(settling(2));
        // A phase a newer helper adds is not waited on.
        assert!(!settling(3));
    }

    use super::*;
    use std::io::{Read, Write};
    use std::net::TcpListener;
    use std::time::Duration;

    fn short() -> (Duration, Duration) {
        (Duration::from_millis(500), Duration::from_millis(700))
    }

    #[test]
    fn a_loader_that_answers_is_healthy() {
        let l = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = l.local_addr().unwrap().port();
        std::thread::spawn(move || {
            let (mut c, _) = l.accept().unwrap();
            let mut buf = [0u8; 512];
            let _ = c.read(&mut buf);
            let _ =
                c.write_all(b"HTTP/1.1 200 OK\r\n\r\n[elfldr.elf] Error reading HTTP payload\n");
        });
        let (c, r) = short();
        assert_eq!(probe("127.0.0.1", port, c, r), Health::Healthy);
    }

    #[test]
    fn a_console_named_with_the_helpers_port_is_probed_on_the_loaders() {
        let l = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = l.local_addr().unwrap().port();
        std::thread::spawn(move || {
            let (mut c, _) = l.accept().unwrap();
            let mut buf = [0u8; 512];
            let _ = c.read(&mut buf);
            let _ = c.write_all(b"HTTP/1.1 200 OK\r\n\r\n");
        });
        let (c, r) = short();
        assert_eq!(probe("127.0.0.1:1", port, c, r), Health::Healthy);
    }

    #[test]
    fn a_loader_that_accepts_and_says_nothing_is_stuck() {
        let l = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = l.local_addr().unwrap().port();
        // Never accepted: the connection sits in the backlog, as behind a wedged elfldr.
        let (c, r) = short();
        assert_eq!(probe("127.0.0.1", port, c, r), Health::Stuck);
        drop(l);
    }

    #[test]
    fn nothing_listening_is_absent() {
        let port = {
            let l = TcpListener::bind("127.0.0.1:0").unwrap();
            l.local_addr().unwrap().port()
        };
        let (c, r) = short();
        assert_eq!(probe("127.0.0.1", port, c, r), Health::Absent);
    }

    #[test]
    fn a_takeover_is_done_once_the_new_elfldr_answers() {
        // Measured: the new process is listed about 3 s before it listens on :9021.
        assert_eq!(took_over(&[84], &[683], Health::Absent), None);
        assert_eq!(took_over(&[84], &[683], Health::Healthy), Some(683));
        // The old one still running, or two at once: not yet.
        assert_eq!(took_over(&[84], &[84], Health::Healthy), None);
        assert_eq!(took_over(&[84], &[84, 683], Health::Healthy), None);
    }

    #[test]
    fn a_swap_is_remembered_across_engine_restarts_but_not_across_a_console_reboot() {
        use Decision::*;
        let r = Some(Remembered {
            pid: 97,
            booted_at: 1_000_000,
        });
        // A new engine (the app was reopened), same console boot: the elfldr is still ours.
        let mine = remembered_pid(r, Some(1_000_030));
        assert_eq!(mine, Some(97));
        assert_eq!(decide(&[97], mine, Health::Healthy), Skip("current"));
        // The console rebooted: a stock elfldr may hold the same pid, so it is replaced.
        let mine = remembered_pid(r, Some(1_086_400));
        assert_eq!(mine, None);
        assert_eq!(decide(&[97], mine, Health::Healthy), Upgrade);
        // Nothing remembered, or the console cannot say when it booted: as before.
        assert_eq!(remembered_pid(None, Some(1_000_000)), None);
        assert_eq!(remembered_pid(r, None), None);
    }

    #[test]
    fn one_loader_lock_per_console_whatever_the_spelling() {
        let a = loader_lock("192.0.2.7");
        assert!(Arc::ptr_eq(&a, &loader_lock("192.0.2.7:9120")));
        assert!(Arc::ptr_eq(&a, &loader_lock(" 192.0.2.7 ")));
        assert!(!Arc::ptr_eq(&a, &loader_lock("192.0.2.8")));
    }

    /// A loader that takes one connection and, if `deadline` is set, drops it after that long
    /// with the patched build's reply. Without one it waits until the client goes, like the stock
    /// build. Returns the port and what the loader read when the client went (`Err` = a reset).
    fn silent_loader(
        deadline: Option<Duration>,
    ) -> (u16, std::thread::JoinHandle<std::io::Result<usize>>) {
        let l = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = l.local_addr().unwrap().port();
        let h = std::thread::spawn(move || {
            let (mut c, _) = l.accept().unwrap();
            c.set_read_timeout(deadline.or(Some(Duration::from_secs(10))))
                .unwrap();
            let mut buf = [0u8; 4];
            match c.read(&mut buf) {
                Err(e)
                    if deadline.is_some()
                        && matches!(
                            e.kind(),
                            std::io::ErrorKind::WouldBlock | std::io::ErrorKind::TimedOut
                        ) =>
                {
                    let _ = c.write_all(b"[elfldr.elf] Unknown payload format\n\r\0");
                    Ok(0)
                }
                r => r,
            }
        });
        (port, h)
    }

    #[test]
    fn a_loader_that_drops_a_silent_connection_is_the_patched_build_and_is_kept() {
        // #1027: the patched build Payload Manager started at boot was replaced after every boot.
        // Scaled down: a 600 ms deadline stands for the patched build's 15 s.
        let (port, h) = silent_loader(Some(Duration::from_millis(600)));
        let check = silent_client_check(
            "127.0.0.1",
            port,
            Duration::from_millis(500),
            Duration::from_millis(600),
            Duration::from_millis(400),
        );
        assert!(matches!(check, SilentClient::Dropped(_)), "{check:?}");
        assert_eq!(
            upgrade_after_check(check),
            Decision::Skip("already patched")
        );
        h.join().unwrap().unwrap();
    }

    #[test]
    fn a_loader_that_keeps_a_silent_connection_is_the_stock_build_and_is_replaced() {
        let (port, h) = silent_loader(None);
        let check = silent_client_check(
            "127.0.0.1",
            port,
            Duration::from_millis(500),
            Duration::from_millis(300),
            Duration::from_millis(200),
        );
        assert_eq!(check, SilentClient::Kept);
        assert_eq!(upgrade_after_check(check), Decision::Upgrade);
        // The check ends with a reset, so the loader never takes the silence as a payload.
        assert!(
            h.join().unwrap().is_err(),
            "expected a reset, not a plain close"
        );
    }

    #[test]
    fn a_check_that_cannot_tell_leaves_the_swap_as_it_was() {
        // Nothing listening.
        let port = {
            let l = TcpListener::bind("127.0.0.1:0").unwrap();
            l.local_addr().unwrap().port()
        };
        let check = silent_client_check(
            "127.0.0.1",
            port,
            Duration::from_millis(300),
            Duration::from_millis(600),
            Duration::from_millis(200),
        );
        assert_eq!(check, SilentClient::Unclear);
        assert_eq!(upgrade_after_check(check), Decision::Skip("could not tell"));
        // An answer long before the deadline is not the patched build's.
        let l = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = l.local_addr().unwrap().port();
        let h = std::thread::spawn(move || {
            let (mut c, _) = l.accept().unwrap();
            let _ = c.write_all(b"hello\n");
        });
        let check = silent_client_check(
            "127.0.0.1",
            port,
            Duration::from_millis(300),
            Duration::from_secs(3),
            Duration::from_millis(200),
        );
        h.join().unwrap();
        assert_eq!(check, SilentClient::Unclear);
        assert_eq!(upgrade_after_check(check), Decision::Skip("could not tell"));
    }

    #[test]
    fn a_running_game_leaves_the_loader_alone() {
        use ps5upload_core::process_mgr::ProcessInfo;
        let row = |kind: &str, title: &str| {
            let mut p: ProcessInfo = serde_json::from_str("{}").unwrap();
            p.kind = kind.into();
            p.title_id = title.into();
            p
        };
        assert_eq!(game_running(&[row("system", ""), row("payload", "")]), None);
        assert_eq!(game_running(&[row("app", "")]), None);
        // A system app (NPXS: the browser, the store) is not a game.
        assert_eq!(game_running(&[row("app", "NPXS40008")]), None);
        assert_eq!(
            game_running(&[row("system", ""), row("app", "ppsa01234")]),
            Some("PPSA01234".into())
        );
    }

    #[test]
    fn only_a_healthy_stock_elfldr_is_replaced() {
        use Decision::*;
        // Stock elfldr, answering: replace it.
        assert_eq!(decide(&[84], None, Health::Healthy), Upgrade);
        // The one we put there: leave it.
        assert_eq!(decide(&[680], Some(680), Health::Healthy), Skip("current"));
        // A reboot (or an autoloader) started a new stock one: replace it again.
        assert_eq!(decide(&[84], Some(680), Health::Healthy), Upgrade);
        // Several processes carry the loader's name: a new elfldr would kill all of them, and
        // the others are payloads (kstuff, ShadowMount+) an older loader never renamed.
        let shared = Skip("other payloads share the loader's name");
        assert_eq!(decide(&[84, 91, 93], None, Health::Healthy), shared);
        assert_eq!(decide(&[680, 91], Some(680), Health::Healthy), shared);
        assert_eq!(decide(&[84, 91], None, Health::Stuck), shared);
        // No elfldr.elf at all: the loader on :9021 is someone else's (etaHEN, …).
        assert_eq!(decide(&[], None, Health::Healthy), Skip("no elfldr"));
        // Stuck or gone: nothing can be sent through it.
        // #344: elfldr listed but :9021 dead. It can't be replaced through
        // itself, so it is recovered another way.
        assert_eq!(decide(&[84], None, Health::Stuck), Recover("stuck"));
        assert_eq!(
            decide(&[84], None, Health::Absent),
            Recover("not listening")
        );
    }
}
