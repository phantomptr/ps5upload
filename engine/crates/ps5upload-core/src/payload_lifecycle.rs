//! Best-effort "tell the currently-running payload to exit so a fresh
//! one can take its place" RPC.
//!
//! Why this exists: the PS5 ELF loader (port 9021) is fire-and-forget —
//! when the desktop pushes new payload bytes it spawns a fresh process,
//! but the OLD payload process is unaware and keeps running. The two
//! contend for the same listening port (:9120). On most firmwares the
//! new payload's bind fails, the new process exits, and the user is
//! left with the OLD payload still answering — but now with
//! expectations that may not match the desktop's current build. Symptom:
//! the user's "I sent the payload but nothing changed" report.
//!
//! The fix is desktop-side: BEFORE pushing fresh ELF bytes to :9021,
//! ask the running helper to exit with `node.shutdown` over the paired
//! AVA1 session. The payload's shutdown handler sets a flag the main loop
//! honours; the old process exits, its port goes free, the new payload's
//! bind succeeds. A new payload that starts while an old one is alive
//! takes over by itself (the payload's takeover, flag file).
//!
//! Best-effort by design — every error path returns Ok(false) because
//! "no old payload running" is the common case (first session boot,
//! console reboot, etc) and we don't want to block the send.

use std::io::Write;
use std::net::TcpStream;
use std::time::Duration;

use crate::mgmt::{self, m};
use crate::net::resolve_connect_targets;

/// The PS5 ELF loader's well-known port. Bytes written here are executed
/// as a fresh process once the sender half-closes the socket.
pub const PS5_LOADER_PORT: u16 = 9021;

/// What a loader takes, by file extension. A send of a file by its path reads whatever the
/// process can, and a port other than :9021 has no ELF check: without this, a send could stream
/// any file of this computer (a key, a document) to any address.
pub const PAYLOAD_EXTENSIONS: &[&str] = &["elf", "bin", "js", "lua", "jar"];

/// Whether `path` names a payload file by its extension ([`PAYLOAD_EXTENSIONS`], any case).
pub fn is_payload_file_name(path: &str) -> bool {
    std::path::Path::new(path.trim())
        .extension()
        .and_then(|e| e.to_str())
        .is_some_and(|e| {
            PAYLOAD_EXTENSIONS
                .iter()
                .any(|ok| e.eq_ignore_ascii_case(ok))
        })
}

/// The longest the running helper is given to answer `node.shutdown` while a connection to the
/// loader waits. The call itself is bounded at 2 s once a session exists; finding out there is
/// no session can take a few seconds more.
pub const EVICT_BUDGET: Duration = Duration::from_secs(5);
/// How long a running helper that gives no answer to the stop call is asked again, and how often. Longer
/// than a failed session is remembered (ps5upload-ava1 `PROBED_REFUSAL_TTL`, 12 s).
const ASK_AGAIN_FOR: Duration = Duration::from_secs(14);
const ASK_AGAIN_EVERY: Duration = Duration::from_millis(500);
/// How many helpers in a row are asked to stop, when one sent a moment earlier took over meanwhile.
/// One more than three: a helper whose number was not known may be asked twice ([`is_another`]).
const EVICT_ROUNDS: u32 = 4;
/// Grace period for FreeBSD to recycle :9120 after the old helper exits.
pub const EVICT_GRACE: Duration = Duration::from_millis(600);
/// The helper's own port. While it accepts connections, the old helper has not finished stopping.
pub const HELPER_PORT: u16 = 9120;
/// How long to wait for a helper that agreed to stop to close its port (#903). Its stop takes up to
/// about 5 s; one that is wedged is left to the new helper's takeover after this.
const EXIT_WAIT: Duration = Duration::from_secs(20);
/// The helper's "still running" port (13.1.17+): open until its process is gone; only the end of
/// the process closes it. Port 9120 closes when the stop begins, seconds before that (#903: a new
/// helper sent 3 s after 9120 closed met the old one still exiting, and a Pro went down).
const LIFE_PORT: u16 = 9121;
/// The longest the life port is waited for: the old helper's exit watchdog allows up to 60 s while
/// a Sony call runs.
const LIFE_WAIT: Duration = Duration::from_secs(75);
/// After the life port closes, the kernel's last clean-up of the process.
const LIFE_SETTLE: Duration = Duration::from_secs(1);
/// A helper without the life port (before 13.1.17): its exit is not visible, so the new one waits a
/// fixed time after 9120 closes. Its stop took 4-5 s on a Pro, plus the exit barrier.
const NO_LIFE_SETTLE: Duration = Duration::from_secs(15);

/// Whether the helper on `host` has the "still running" port. Asked before it is told to stop.
fn has_life_port(host: &str) -> bool {
    port_is_open(&join_host_port(host, LIFE_PORT), Duration::from_millis(800))
}

/// Waits until `port` on `host` stops accepting connections, at most `limit`. True when it did.
fn wait_port_closed(host: &str, port: u16, limit: Duration, poll: Duration) -> bool {
    let started = std::time::Instant::now();
    loop {
        if !port_is_open(&join_host_port(host, port), Duration::from_millis(800)) {
            return true;
        }
        if started.elapsed() >= limit {
            return false;
        }
        std::thread::sleep(poll);
    }
}

/// How the wait for an old helper ended.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum OldHelper {
    /// Its process is gone (or the wait's limit passed): the new one may go.
    Gone,
    /// Another helper runs there by now: one sent a moment earlier took over. Its ports are the old
    /// one's, open again within a tenth of a second, so waiting for them to close waited 95 s for a
    /// healthy helper that nobody had asked to stop.
    Replaced,
}

/// The number the helper on `host` gave itself at its start, when it says so in time.
fn helper_instance(host: &str) -> Option<u64> {
    let body = mgmt::call_with(
        host,
        m::NODE_STATUS,
        "STATUS",
        b"",
        Some(Duration::from_secs(2)),
    )
    .ok()?;
    serde_json::from_slice::<serde_json::Value>(&body)
        .ok()?
        .get("instance_id")?
        .as_u64()
}

/// Whether the helper that answers with the number `now` is another one than the one asked to stop
/// (`was`, when it said its number). One that was already stopping says none, so whoever answers
/// then may be the next: it counts as another and is asked too, now with its number known. Before,
/// it was never taken for another, and a send waited 95 s for a helper nobody had asked to stop.
fn is_another(was: Option<u64>, now: Option<u64>) -> bool {
    now.is_some() && now != was
}

/// The two waits of [`wait_old_helper_gone`] for a helper with the "still running" port. `open` says
/// whether a port takes connections, `another` whether the helper that answers now is another one.
/// Also whether 9120 was seen closed, and whether the wait ended before its limit.
fn wait_ports_closed(
    mut open: impl FnMut(u16) -> bool,
    mut another: impl FnMut() -> bool,
    exit_wait: Duration,
    life_wait: Duration,
    poll: Duration,
) -> (OldHelper, bool, bool) {
    let started = std::time::Instant::now();
    let mut closed = false;
    while started.elapsed() < exit_wait {
        if !open(HELPER_PORT) {
            closed = true;
            break;
        }
        if another() {
            return (OldHelper::Replaced, false, true);
        }
        std::thread::sleep(poll);
    }
    let started = std::time::Instant::now();
    loop {
        if !open(LIFE_PORT) {
            return (OldHelper::Gone, closed, true);
        }
        // Closed before and open again: only another helper does that.
        let up = open(HELPER_PORT);
        if up && (closed || another()) {
            return (OldHelper::Replaced, closed, true);
        }
        closed |= !up;
        if started.elapsed() >= life_wait {
            return (OldHelper::Gone, closed, false);
        }
        std::thread::sleep(poll);
    }
}

/// After a helper agreed to stop: wait until it has really gone before the new one is streamed.
/// Two helpers at once, or the loader starting a new one while the old is still exiting, can crash
/// the console (#903). `life`: the old helper had the "still running" port before it was stopped;
/// `was`: its own number, when it said it.
fn wait_old_helper_gone(host: &str, life: bool, was: Option<u64>) -> OldHelper {
    if life {
        let started = std::time::Instant::now();
        let (end, closed, ended) = wait_ports_closed(
            |port| port_is_open(&join_host_port(host, port), Duration::from_millis(800)),
            || is_another(was, helper_instance(host)),
            EXIT_WAIT,
            LIFE_WAIT,
            Duration::from_millis(100),
        );
        if end == OldHelper::Replaced {
            crate::clog!(
                Info,
                "payload",
                "old helper on {host}: another one took over after {:.1} s; it is asked to stop too",
                started.elapsed().as_secs_f32()
            );
            return end;
        }
        crate::clog!(
            Info,
            "payload",
            "old helper on {host}: port {}; process {} after {:.1} s; waiting {}s more before sending the new one",
            if closed { "closed" } else { "still open" },
            if ended { "gone" } else { "still there" },
            started.elapsed().as_secs_f32(),
            LIFE_SETTLE.as_secs()
        );
        std::thread::sleep(LIFE_SETTLE);
        return end;
    }
    let gone = wait_port_closed(host, HELPER_PORT, EXIT_WAIT, Duration::from_millis(250));
    crate::clog!(
        Info,
        "payload",
        "old helper on {host}: port {}; it can't say when it is gone (older helper), so waiting {}s before sending the new one",
        if gone { "closed" } else { "still open after 20 s" },
        NO_LIFE_SETTLE.as_secs()
    );
    std::thread::sleep(NO_LIFE_SETTLE);
    OldHelper::Gone
}

/// Why a `dpi-ensure` failed, in a form a UI can branch on. Prose is a bad
/// contract: 5.17.6 collapsed three unrelated causes into one message that
/// told a user to rebuild their engine when the real problem was that their
/// console's ELF loader had stopped answering on :9021.
pub const DPI_REASON_NO_IMAGE: &str = "no_image";
pub const DPI_REASON_LOADER_UNREACHABLE: &str = "loader_unreachable";
pub const DPI_REASON_LOADER_SEND_FAILED: &str = "loader_send_failed";
pub const DPI_REASON_NO_BRINGUP: &str = "no_bringup";

/// Classify a loader-send failure.
///
/// Both senders (`send_elf_to_loader` and `send_payload_image`) report a
/// failure to reach the loader as
/// `connect <addr>: <cause>`; every other failure they can return happens
/// after the socket is up. Keying off that prefix keeps the distinction the
/// user needs — "your loader isn't listening" vs "the send broke" — without a
/// pre-flight probe, which we deliberately avoid: connecting to an ELF loader
/// and closing without sending bytes can make it execute an empty image.
pub fn dpi_send_failure_reason(err: &str) -> &'static str {
    if err.starts_with("connect ") {
        DPI_REASON_LOADER_UNREACHABLE
    } else {
        DPI_REASON_LOADER_SEND_FAILED
    }
}

/// The PS5Upload installer daemon's port. It replaced the old standalone DPI
/// daemon (which listened on :9040); the daemon loads as a companion image on
/// the :9021 loader and binds this port.
pub const INSTALLER_PORT: u16 = 9115;

/// Refuse to stream anything larger than this to the loader. The PS5's
/// loader has no length prefix — it executes whatever it read at EOF — so
/// a wrong file picked up by a path/embed mistake should fail here rather
/// than be handed to the console.
const ELF_SEND_MAX_BYTES: u64 = 64 * 1024 * 1024;

const ELF_CONNECT_TIMEOUT: Duration = Duration::from_secs(5);

/// How long a send may make no progress at all before it is given up: the loader stopped reading,
/// or the link went. A fixed deadline for the whole image (60 s) killed sends on a slow link that
/// were moving the whole time, after the running helper had already been stopped for them.
pub const SEND_STALL_TIMEOUT: Duration = Duration::from_secs(20);

/// The slowest whole send that is still waited for: 30 s plus one second per 32 KiB, so a 2 MiB
/// helper gets about a minute and a half on a link that moves at least that.
pub fn send_time_cap(len: usize) -> Duration {
    Duration::from_secs(30) + Duration::from_secs(len as u64 / (32 * 1024))
}

/// Ends a connection with a reset (RST) instead of a normal close (FIN). A loader takes EOF as
/// "run what you read", and a third-party listener on :9021 may do that with a probe's request or
/// with half an image. A reset is a broken connection, which nothing executes.
pub fn abort_with_rst(stream: &TcpStream) {
    let _ = socket2::SockRef::from(stream).set_linger(Some(Duration::ZERO));
}

/// Writes `image` on `stream`, giving up when nothing moves for [`SEND_STALL_TIMEOUT`] or the
/// whole send takes longer than [`send_time_cap`]. On a failure the connection is reset (see
/// [`abort_with_rst`]) so the loader never runs a part of the image.
fn write_image(stream: &mut TcpStream, image: &[u8], addr: &str) -> Result<(), String> {
    write_image_within(
        stream,
        image,
        addr,
        SEND_STALL_TIMEOUT,
        send_time_cap(image.len()),
    )
}

/// The words a broken send ends with: how much of the image had gone into the connection.
fn written_note(written: usize, total: usize) -> String {
    format!(" (after {written} of {total} bytes)")
}

/// How much of an image went before a send broke, read back from its error ([`written_note`]).
pub fn bytes_before_break(err: &str) -> Option<u64> {
    let tail = err.rsplit_once(" (after ")?.1;
    tail.split_once(" of ")?.0.parse().ok()
}

fn write_image_within(
    stream: &mut TcpStream,
    image: &[u8],
    addr: &str,
    stall: Duration,
    cap: Duration,
) -> Result<(), String> {
    let give_up = std::time::Instant::now() + cap;
    let r = (|| {
        stream
            .set_write_timeout(Some(stall))
            .map_err(|e| format!("set write timeout: {e}"))?;
        let mut written = 0usize;
        for chunk in image.chunks(64 * 1024) {
            if std::time::Instant::now() >= give_up {
                return Err(format!(
                    "send timed out: {addr} took more than {} s for {} bytes{}",
                    cap.as_secs(),
                    image.len(),
                    written_note(written, image.len())
                ));
            }
            // #1266: a broken send says how far it got (the record said the whole size).
            stream.write_all(chunk).map_err(|e| match e.kind() {
                std::io::ErrorKind::TimedOut | std::io::ErrorKind::WouldBlock => format!(
                    "send timed out: {addr} took nothing for {} s{}",
                    stall.as_secs(),
                    written_note(written, image.len())
                ),
                _ => format!("write {addr}: {e}{}", written_note(written, image.len())),
            })?;
            written += chunk.len();
        }
        stream.flush().map_err(|e| format!("flush {addr}: {e}"))
    })();
    if r.is_err() {
        abort_with_rst(stream);
    }
    r
}

/// What a running helper said to `node.shutdown`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ShutdownOutcome {
    /// It agreed to exit.
    Acked,
    /// It is working (`if_idle`): an install, an upload, an extraction... It keeps running. The
    /// text is the helper's own refusal (`{"ok":false,"err":"helper_working","busy":"..."}`).
    Busy(String),
    /// No answer: nothing running, not paired, or too slow. Nothing to displace.
    NoAnswer,
}

/// The token a helper's busy refusal carries.
pub const HELPER_BUSY_TOKEN: &str = "helper_working";

/// Ask the helper at `mgmt_addr` to exit; with `if_idle` only when nothing runs on it (a helper of
/// 12.6.15 or later answers [`ShutdownOutcome::Busy`] then; an older one ignores the condition and
/// exits, so callers keep their own checks).
pub fn shutdown_running_payload_with(mgmt_addr: &str, if_idle: bool) -> ShutdownOutcome {
    let body: &[u8] = if if_idle { br#"{"if_idle":true}"# } else { b"" };
    match mgmt::call_with(
        mgmt_addr,
        m::NODE_SHUTDOWN,
        "SHUTDOWN",
        body,
        Some(Duration::from_secs(2)),
    ) {
        Ok(_) => ShutdownOutcome::Acked,
        Err(e) => {
            let text = format!("{e:#}");
            if if_idle && text.contains(HELPER_BUSY_TOKEN) {
                ShutdownOutcome::Busy(text)
            } else {
                ShutdownOutcome::NoAnswer
            }
        }
    }
}

/// Ask the helper running at `mgmt_addr` (the console's host; a `:port` suffix is ignored, the
/// AVA1 session uses its own port) to exit: `node.shutdown` over the paired session.
///
/// Returns Ok(true) iff the helper acknowledged. Ok(false) on any failure (nothing listening, not
/// paired, ACK timeout): the caller proceeds as if there were no payload to displace, which is the
/// right behaviour for the "first-send-of-the-session" path. The 2 s deadline is the old one: the
/// handler is a flag flip and a tiny reply; if it takes longer we would rather give up and let
/// the new payload's own takeover (or the bind error) say what is really wrong.
pub fn shutdown_running_payload(mgmt_addr: &str) -> std::io::Result<bool> {
    // `node.shutdown` through the management seam: over AVA1. Any failure, a refusal for not being paired included, is "nothing to displace".
    Ok(mgmt::call_with(
        mgmt_addr,
        m::NODE_SHUTDOWN,
        "SHUTDOWN",
        &[],
        Some(Duration::from_secs(2)),
    )
    .is_ok())
}

/// Join a bare host/IP with a port. A bare IPv6 literal has to be
/// bracketed or `resolve_connect_targets` parses the last hextet as the
/// port — the same trap `strip_host_port` documents on the engine side.
pub fn join_host_port(host: &str, port: u16) -> String {
    if host.contains(':') && !host.starts_with('[') {
        format!("[{host}]:{port}")
    } else {
        format!("{host}:{port}")
    }
}

/// True when `addr` accepts a TCP connection within `timeout`.
///
/// Used to answer "is the DPI daemon already listening on :9040?" without
/// speaking its protocol — a connect is the same liveness signal the
/// desktop client's `dpi_ensure` uses, and it must stay cheap because the
/// install cascade calls it before and after loading the daemon.
pub fn port_is_open(addr: &str, timeout: Duration) -> bool {
    // #1006: never the loader of a console being sent a helper, or a minute after: not checked.
    if crate::loader_gate::held_addr(addr, "port check").is_some() {
        return false;
    }
    let Ok(targets) = resolve_connect_targets(addr) else {
        return false;
    };
    crate::loader_gate::note_connect_addr(addr, "port check");
    // A reset, not a plain close: a loader may take an empty connection's EOF as "run it".
    let open = targets.iter().any(|sa| {
        TcpStream::connect_timeout(sa, timeout)
            .map(|s| abort_with_rst(&s))
            .is_ok()
    });
    // #1265: the loader coming up after being closed starts its boot window.
    crate::loader_gate::note_probe_addr(addr, open);
    open
}

/// Probe `host:port`, keeping "the name never resolved" distinct from
/// "nothing answered".
///
/// The desktop client's `port_check` learned to separate these in #272:
/// collapsing them made a DNS typo read as "your PS5 isn't jailbroken".
/// The browser has no sockets of its own, so a self-hosted web UI has to
/// borrow the engine's — and the engine is the better prober anyway, since
/// it sits on the console's LAN while the browser may not.
pub fn probe_port(host: &str, port: u16, timeout: Duration) -> Result<(), String> {
    // #1006: never the loader of a console being sent a helper, or a minute after. The answer is
    // `loader_gate::NOT_CHECKED`, which callers show as "not checked", never as "closed".
    if crate::loader_gate::held(host, port, "port check").is_some() {
        return Err(crate::loader_gate::NOT_CHECKED.to_string());
    }
    let addr = join_host_port(host, port);
    let targets = resolve_connect_targets(&addr).map_err(|e| format!("resolve {host}: {e}"))?;
    if targets.is_empty() {
        return Err(format!("resolve {host}: no addresses"));
    }
    crate::loader_gate::note_connect(host, port, "port check");
    let mut last = String::from("no addresses to try");
    for sa in &targets {
        match TcpStream::connect_timeout(sa, timeout) {
            Ok(s) => {
                abort_with_rst(&s);
                crate::loader_gate::note_probe(host, port, true);
                return Ok(());
            }
            Err(e) => last = format!("connect {sa}: {e}"),
        }
    }
    crate::loader_gate::note_probe(host, port, false);
    Err(last)
}

/// What is being loaded, which decides whether a payload already running
/// on the console has to be shut down first.
///
/// Only ps5upload binds :9120. Sending it while an older instance is
/// still alive means the new process loses the bind and the console keeps
/// answering with the old one — the "I sent the payload but nothing
/// changed" class of report. A companion daemon binds other ports and must
/// load ALONGSIDE the helper instead; evicting for one would tear the
/// helper down on every patch install.
///
/// This is a caller declaration rather than a sniff of the bytes on
/// purpose. The obvious heuristic — look for the "ps5upload" ASCII
/// signature — does not work on a bounded read: in the shipped payload
/// that string first appears about 1.4 MB in, past any window small enough
/// to be worth scanning. Every caller here already knows which image it
/// holds, so it says so.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum LoaderImage {
    /// The ps5upload payload itself.
    Ps5Upload,
    /// A daemon that coexists with it (the DPI installer on :9040, scene
    /// tools).
    Companion,
}

/// Stream raw ELF bytes to the PS5's loader and half-close so it executes
/// them: the ELF-magic gate, old-payload eviction and half-close of
/// `send_payload_image`, without its stamping or Payload Manager fallback,
/// for the images the install cascade loads itself.
///
/// It exists because the install cascade's DPI fallback — the only path
/// that lands a game *patch* — needs to load a daemon onto the console,
/// and a browser can neither open a TCP socket nor reach the desktop
/// client's embedded copy of that daemon (the web UI half of #152).
///
/// Whether to shut a running payload down before streaming these bytes.
///
/// Pulled out as a pure predicate because getting it wrong is silent in
/// both directions: too eager tears the helper down on every patch
/// install, too lax leaves the old process holding its port while the new one
/// exits. A non-loader port is a scene loader on its own port, which never
/// contends with our helper.
fn should_evict_running_payload(port: u16, image: LoaderImage) -> bool {
    port == PS5_LOADER_PORT && image == LoaderImage::Ps5Upload
}

/// Wait out a homebrew enabler that is starting on `host` before its loader is sent anything
/// ([`crate::nexhen::settle_before_loader_send`]); true when a refused loader should be retried
/// for longer than usual.
fn settle_for_loader(host: &str) -> bool {
    let s = crate::nexhen::settle_before_loader_send(host);
    if let Some(note) = &s.note {
        crate::clog!(Info, "payload", "loader {host}: {note}");
    }
    s.patient
}

/// Eviction is gated on `image` — see `LoaderImage` for why that is a
/// declaration and not a guess.
pub fn send_elf_to_loader(
    ip: &str,
    port: u16,
    bytes: &[u8],
    image: LoaderImage,
) -> Result<u64, String> {
    let size = bytes.len() as u64;
    if size > ELF_SEND_MAX_BYTES {
        return Err(format!(
            "payload is too large ({size} bytes > {ELF_SEND_MAX_BYTES} cap)"
        ));
    }
    if bytes.len() < 4 || &bytes[..4] != b"\x7FELF" {
        return Err(format!(
            "not an ELF image (first bytes {:02x?})",
            &bytes[..bytes.len().min(4)]
        ));
    }
    // #1266: a refused loader is tried again, as the helper's own send does. elfldr closes its port
    // for a few seconds after a failed accept, and the loader swap sends right after its read
    // check reset a connection: sent at once, it was refused every time on a stock loader.
    let retry_refused = if port != PS5_LOADER_PORT {
        Duration::ZERO
    } else if settle_for_loader(ip) {
        crate::nexhen::PATIENT_REFUSED_RETRY
    } else {
        LOADER_REFUSED_RETRY
    };
    let evict_host = should_evict_running_payload(port, image).then(|| ip.to_string());
    let sent = connect_evict_stream(ip, port, bytes, retry_refused, move || {
        if let Some(host) = evict_host {
            evict_running_helper(host);
        }
    });
    match sent {
        // Nothing answered on the loader, and no helper was stopped for it: launch through
        // the console's Payload Manager instead. A wedged elfldr leaves :9021 dead while
        // Payload Manager stays up (#344).
        Err(e) if falls_back_to_payload_manager(port, image, &e) => {
            match crate::payload_manager::launch_helper(ip, bytes) {
                Ok(()) => Ok(size),
                Err(pm) => Err(format!("{e} (and no fallback: {pm})")),
            }
        }
        r => r,
    }
}

/// Only the helper, only on the loader port, and only when nothing took the connection: a send
/// that broke after connecting may already be running on the console.
fn falls_back_to_payload_manager(port: u16, image: LoaderImage, err: &str) -> bool {
    port == PS5_LOADER_PORT && image == LoaderImage::Ps5Upload && err.starts_with("connect ")
}

/// Connect to the loader, run `evict`, then write the image on that same connection.
///
/// The order is the point. Stopping the running helper first and only then finding the loader
/// closed left a console with no helper and no way to send one. Connecting first means a closed
/// loader costs nothing, and holding the connection means no second, bare one is opened: a
/// loader handed a connection and no bytes must not be left waiting on it. elfldr serves one
/// connection at a time and waits for the first bytes, so a silent connection only blocks it
/// for as long as `evict` runs: [`EVICT_BUDGET`] plus [`EVICT_GRACE`], well under the 15 s read
/// deadline of our patched elfldr (the stock one has no deadline, and gets the bytes all the
/// same).
fn connect_evict_stream(
    ip: &str,
    port: u16,
    bytes: &[u8],
    retry_refused: Duration,
    evict: impl FnOnce(),
) -> Result<u64, String> {
    connect_evict_stream_within(ip, port, bytes, retry_refused, evict, LOADER_IDLE_SAFE)
}

/// How long the held loader connection may stay silent. Waiting for the old helper to be gone
/// (#903) can take far longer than the patched elfldr's 15 s read deadline, after which it drops
/// the connection and the write breaks.
const LOADER_IDLE_SAFE: Duration = Duration::from_secs(10);

/// [`connect_evict_stream`]; when `evict` ran longer than `idle_safe`, the held connection (which
/// carried nothing) is reset and the image goes on a fresh one. A refused connection is tried
/// again for `retry_refused` (zero: once); a timeout is not.
fn connect_evict_stream_within(
    ip: &str,
    port: u16,
    bytes: &[u8],
    retry_refused: Duration,
    evict: impl FnOnce(),
    idle_safe: Duration,
) -> Result<u64, String> {
    let addr = join_host_port(ip, port);
    let targets = resolve_connect_targets(&addr).map_err(|e| format!("resolve {addr}: {e}"))?;
    let connect = |why: &str| -> Result<TcpStream, String> {
        let give_up = std::time::Instant::now() + retry_refused;
        let mut tries = 0u32;
        loop {
            crate::loader_gate::note_connect(ip, port, why);
            tries += 1;
            let mut last_err = format!("connect {addr}: no addresses to try");
            let mut refused = false;
            for sa in &targets {
                match TcpStream::connect_timeout(sa, ELF_CONNECT_TIMEOUT) {
                    Ok(s) => {
                        if tries > 1 {
                            crate::clog!(
                                Info,
                                "payload",
                                "loader {addr}: answered on try {tries} after refusing"
                            );
                        }
                        return Ok(s);
                    }
                    Err(e) => {
                        refused = e.kind() == std::io::ErrorKind::ConnectionRefused;
                        last_err = format!("connect {addr}: {e}");
                    }
                }
            }
            if !refused || std::time::Instant::now() >= give_up {
                return Err(last_err);
            }
            std::thread::sleep(LOADER_REFUSED_POLL);
        }
    };
    let mut stream = connect("send a payload")?;
    let started = std::time::Instant::now();
    evict();
    if started.elapsed() > idle_safe {
        abort_with_rst(&stream);
        drop(stream);
        crate::clog!(
            Info,
            "payload",
            "loader {addr}: waited {:.1} s for the old helper; sending on a new connection",
            started.elapsed().as_secs_f32()
        );
        // Not "connect ...": the old helper is already stopped, so no Payload Manager fallback.
        stream = connect("send a payload after the wait")
            .map_err(|e| format!("loader closed after the wait: {e}"))?;
    }
    write_image(&mut stream, bytes, &addr)?;
    // The loader treats EOF on the write side as "go execute". A failure
    // here is not fatal on its own — the bytes are already in the kernel's
    // send buffer — but report it so a wedged console is visible.
    stream
        .shutdown(std::net::Shutdown::Write)
        .map_err(|e| format!("half-close {addr}: {e}"))?;
    Ok(bytes.len() as u64)
}

/// The stop call to `host`'s helper, at most [`EVICT_BUDGET`] a time. `up`: a helper runs there, so a
/// call without an answer is made again for a while. One that has just started may not take
/// sessions yet, and a failure to reach it a moment ago is remembered and answers for it: it was
/// never asked, and its end was then waited for 95 s.
fn ask_to_stop(host: &str, if_idle: bool, up: bool) -> ShutdownOutcome {
    ask_to_stop_with(
        up,
        || {
            let (tx, rx) = std::sync::mpsc::channel();
            let h = host.to_string();
            std::thread::spawn(move || {
                let _ = tx.send(shutdown_running_payload_with(&h, if_idle));
            });
            rx.recv_timeout(EVICT_BUDGET)
                .unwrap_or(ShutdownOutcome::NoAnswer)
        },
        || {
            port_is_open(
                &join_host_port(host, HELPER_PORT),
                Duration::from_millis(800),
            )
        },
        ASK_AGAIN_FOR,
        ASK_AGAIN_EVERY,
    )
}

fn ask_to_stop_with(
    up: bool,
    mut ask: impl FnMut() -> ShutdownOutcome,
    mut still_up: impl FnMut() -> bool,
    limit: Duration,
    every: Duration,
) -> ShutdownOutcome {
    let started = std::time::Instant::now();
    loop {
        let outcome = ask();
        if outcome != ShutdownOutcome::NoAnswer || !up || started.elapsed() >= limit {
            return outcome;
        }
        std::thread::sleep(every);
        // Its port closed: it is stopping (one may exit before it replies).
        if !still_up() {
            return outcome;
        }
    }
}

/// [`shutdown_running_payload`], given at most [`EVICT_BUDGET`] (the connection to the loader is
/// waiting), then [`EVICT_GRACE`] for the port to free. An answer that comes later changes
/// nothing: a new helper that finds an old one alive takes over by itself.
fn evict_running_helper(host: String) {
    for _ in 0..EVICT_ROUNDS {
        let life = has_life_port(&host);
        // A helper whose port answers is running, whatever its stop call says (one may exit before
        // it replies): it is waited for. With the port closed and no answer, nothing runs there.
        let was_up = life
            || port_is_open(
                &join_host_port(&host, HELPER_PORT),
                Duration::from_millis(800),
            );
        let was = if life { helper_instance(&host) } else { None };
        let outcome = ask_to_stop(&host, false, was_up);
        // Not known yet when it had only just started; it still answers for a moment after its yes.
        let was = was.or_else(|| {
            (life && outcome == ShutdownOutcome::Acked)
                .then(|| helper_instance(&host))
                .flatten()
        });
        std::thread::sleep(EVICT_GRACE);
        // Only a helper that agreed to stop is waited for. A call that came back without an answer
        // (nothing runs there) used to wait 15 s all the same (#1266).
        if !was_up && outcome != ShutdownOutcome::Acked {
            return;
        }
        if wait_old_helper_gone(&host, life, was) == OldHelper::Gone {
            return;
        }
    }
}

/// A send that reached the console.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SentPayload {
    pub bytes: u64,
    /// :9021 did not answer, so the file was launched through Payload Manager on :8084.
    pub via_payload_manager: bool,
    /// One line for the user or a log, the same wording on every front end.
    pub status: String,
}

/// The most a payload file may be. The loader has no length prefix and runs whatever it reads at
/// EOF, so a wrong file picked up by mistake should stop here.
const PAYLOAD_FILE_MAX_BYTES: u64 = 128 * 1024 * 1024;
const PAYLOAD_CONNECT_TIMEOUT: Duration = Duration::from_secs(3);
/// A host name gets its own budget, separate from the connect one: a slow first lookup could
/// spend all of it, and the send then said "port not open" for a name that was only slow (#272).
const PAYLOAD_RESOLVE_TIMEOUT: Duration = Duration::from_secs(10);
/// How long a refused :9021 is tried again before it counts as closed: elfldr leaves it closed for
/// about a second whenever it is replaced, and for 3 s after a failed accept. A desktop send has no
/// lock to wait on for that gap (the auto-loader, a playlist step).
const LOADER_REFUSED_RETRY: Duration = Duration::from_secs(8);
const LOADER_REFUSED_POLL: Duration = Duration::from_millis(500);

fn memmem_ascii(haystack: &[u8], needle: &[u8]) -> bool {
    !needle.is_empty()
        && haystack.len() >= needle.len()
        && haystack.windows(needle.len()).any(|w| w == needle)
}

/// The AVA1 trust slot (`ava1::trust::MAGIC`) every helper since AVA1 carries.
const AVA1_TRUST_MAGIC: &[u8] = b"AVA1TRUST";

/// True when the file about to be sent is a ps5upload helper. Only those bind :9120, so only
/// those contend with a running helper and warrant evicting it. `image` is the whole file: the
/// helper's version marker sits megabytes in.
///
/// A helper is told by its own version marker ([`HELPER_VERSION_MARKER`]). A helper from before
/// the marker (12.6.15) counts only under a helper's file name *and* with the AVA1 trust slot.
/// Any other ELF is not the helper, whatever its strings say: a test payload that wrote to
/// "/data/ps5upload-….txt" was taken for the helper by its "ps5upload" string, the running
/// helper was stopped for it, and the console had none for minutes.
pub fn is_ps5upload_payload(path: &str, image: &[u8]) -> bool {
    // Only the helper carries the marker (it also carries the installer daemon whole, so the
    // daemon's own strings say nothing about an image).
    if helper_image_version(image).is_some() {
        return true;
    }
    // Our installer daemon is a companion that runs alongside the helper, and the patched elfldr
    // is the console's loader: neither is the helper under any name.
    let name = path.to_ascii_lowercase();
    let base = name.rsplit(['/', '\\']).next().unwrap_or(&name);
    !base.contains("installer")
        && !base.contains("elfldr")
        && base.starts_with("ps5upload")
        && base.ends_with(".elf")
        && memmem_ascii(image, AVA1_TRUST_MAGIC)
}

/// Whether `send_payload_image` will send `image` (named `label`) as the helper: what a caller
/// checks before the send (a running transfer the helper's restart would stop) must be decided
/// the same way, or a helper slips past that check.
pub fn image_is_helper(label: &str, image: &[u8]) -> bool {
    is_ps5upload_payload(label, image)
}

/// Orders two app/helper versions (`12.6.15`, `12.7.0-rc.1`) the way the client's
/// `compareVersions` does: the numeric triple, then a pre-release below the release, pre-release
/// identifiers by SemVer's rule. `None` when either does not read as a version.
pub fn compare_versions(a: &str, b: &str) -> Option<std::cmp::Ordering> {
    use std::cmp::Ordering;
    fn parse(v: &str) -> Option<([u64; 3], Option<&str>)> {
        let v = v.trim().trim_start_matches(['v', 'V']);
        let v = v.split('+').next()?;
        let (core, pre) = match v.split_once('-') {
            Some((c, p)) if !p.is_empty() => (c, Some(p)),
            Some(_) => return None,
            None => (v, None),
        };
        let mut parts = [0u64; 3];
        let mut n = 0;
        for (i, p) in core.split('.').enumerate() {
            if i >= 3 || p.is_empty() || !p.bytes().all(|b| b.is_ascii_digit()) {
                return None;
            }
            parts[i] = p.parse().ok()?;
            n += 1;
        }
        (n >= 2).then_some((parts, pre))
    }
    let (pa, xa) = parse(a)?;
    let (pb, xb) = parse(b)?;
    Some(pa.cmp(&pb).then_with(|| match (xa, xb) {
        (None, None) => Ordering::Equal,
        (Some(_), None) => Ordering::Less,
        (None, Some(_)) => Ordering::Greater,
        (Some(x), Some(y)) => {
            let (xs, ys): (Vec<&str>, Vec<&str>) = (x.split('.').collect(), y.split('.').collect());
            for (p, q) in xs.iter().zip(ys.iter()) {
                if p == q {
                    continue;
                }
                let (pn, qn) = (p.parse::<u64>().ok(), q.parse::<u64>().ok());
                return match (pn, qn) {
                    (Some(p), Some(q)) => p.cmp(&q),
                    (Some(_), None) => Ordering::Less,
                    (None, Some(_)) => Ordering::Greater,
                    (None, None) => p.cmp(q),
                };
            }
            xs.len().cmp(&ys.len())
        }
    }))
}

/// The marker a helper of 12.6.15 or later carries in its read-only data, followed by its
/// version and a `;` (payload/src/main.c `ps5upload_helper_version_marker`).
pub const HELPER_VERSION_MARKER: &[u8] = b"PS5UPLOAD_HELPER_VERSION=";

/// The version a helper image says it is, from [`HELPER_VERSION_MARKER`]; `None` for an image
/// without it (a helper before 12.6.15, a stand-in built for tests, another payload). Only the
/// characters a version has are read, up to the `;`.
pub fn helper_image_version(image: &[u8]) -> Option<String> {
    let m = HELPER_VERSION_MARKER;
    let first = m[0];
    let mut i = 0;
    while i + m.len() <= image.len() {
        let at = image[i..].iter().position(|&b| b == first)? + i;
        if image.len() - at < m.len() {
            return None;
        }
        if &image[at..at + m.len()] == m {
            let rest = &image[at + m.len()..];
            let end = rest.iter().position(|&b| b == b';')?;
            let v = &rest[..end];
            let ok = !v.is_empty()
                && v.len() <= 64
                && v.iter()
                    .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'-' | b'+'));
            return ok.then(|| String::from_utf8_lossy(v).into_owned());
        }
        i = at + 1;
    }
    None
}

/// Resolve on its own budget, so no lookup can hold a send for longer than that.
fn resolve_within(host: &str, addr: &str) -> Result<Vec<std::net::SocketAddr>, String> {
    let (tx, rx) = std::sync::mpsc::channel();
    let name = addr.to_string();
    std::thread::Builder::new()
        .name("payload-resolve".into())
        .spawn(move || {
            let _ = tx.send(resolve_connect_targets(&name));
        })
        .map_err(|e| format!("cannot resolve \"{host}\": {e}"))?;
    match rx.recv_timeout(PAYLOAD_RESOLVE_TIMEOUT) {
        Ok(Ok(t)) => Ok(t),
        Ok(Err(e)) => Err(format!("cannot resolve \"{host}\": {e}")),
        Err(_) => Err(format!(
            "cannot resolve \"{host}\": name lookup timed out after {}s",
            PAYLOAD_RESOLVE_TIMEOUT.as_secs()
        )),
    }
}

/// What a send tells its gate. A refused loader is tried again for seconds, and what was true when
/// the send began may not be at the connect that is taken.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Dial {
    /// A connect follows at once. False holds the send back.
    Now,
    /// It did not get through. Another may follow.
    Failed,
}

/// The gate of a send nothing holds back.
fn open_gate(_: Dial) -> bool {
    true
}

/// Connect, run `before`, stream `image`, half-close. A failure to reach the loader starts with
/// `connect `, and then `before` has not run: stopping the running helper and only then finding the
/// loader closed left the console with neither. A refused connect is tried again for
/// `retry_refused`; a timeout already took its full budget. `before` may refuse the send (an
/// `Err`): the connection is then reset with nothing written.
fn stream_to_port(
    host: &str,
    port: u16,
    image: &[u8],
    retry_refused: Duration,
    before: impl FnOnce() -> Result<(), String>,
    gate: &mut dyn FnMut(Dial) -> bool,
) -> Result<u64, SendFailure> {
    stream_to_port_within(
        host,
        port,
        image,
        retry_refused,
        before,
        LOADER_IDLE_SAFE,
        gate,
    )
}

/// [`stream_to_port`]; when `before` ran longer than `idle_safe` (waiting for the old helper to be
/// gone, #903), the held connection carried nothing and the loader may have dropped it: it is
/// reset and the image goes on a fresh connection.
fn stream_to_port_within(
    host: &str,
    port: u16,
    image: &[u8],
    retry_refused: Duration,
    before: impl FnOnce() -> Result<(), String>,
    idle_safe: Duration,
    gate: &mut dyn FnMut(Dial) -> bool,
) -> Result<u64, SendFailure> {
    let addr = join_host_port(host, port);
    let targets = resolve_within(host, &addr).map_err(SendFailure::Unreached)?;
    let mut connect = |retry_refused: Duration, why: &str| -> Result<TcpStream, SendFailure> {
        let give_up = std::time::Instant::now() + retry_refused;
        let mut stream = None;
        while stream.is_none() {
            crate::loader_gate::note_connect(host, port, why);
            let mut last = format!("connect {addr}: no addresses to try");
            let mut was_refused = false;
            for sa in &targets {
                if !gate(Dial::Now) {
                    return Err(SendFailure::Held);
                }
                let dialled = TcpStream::connect_timeout(sa, PAYLOAD_CONNECT_TIMEOUT);
                if dialled.is_err() {
                    gate(Dial::Failed);
                }
                match dialled {
                    Ok(s) => {
                        stream = Some(s);
                        break;
                    }
                    Err(e) if e.kind() == std::io::ErrorKind::TimedOut => {
                        was_refused = false;
                        last = format!("connect {addr}: timeout");
                    }
                    Err(e) => {
                        was_refused = e.kind() == std::io::ErrorKind::ConnectionRefused;
                        last = format!("connect {addr}: {e}");
                    }
                }
            }
            if stream.is_none() {
                if !was_refused || std::time::Instant::now() >= give_up {
                    return Err(SendFailure::Unreached(last));
                }
                std::thread::sleep(LOADER_REFUSED_POLL);
            }
        }
        stream.ok_or_else(|| SendFailure::Unreached(format!("connect {addr}: no connection")))
    };
    let mut stream = connect(retry_refused, "send a payload")?;
    let started = std::time::Instant::now();
    if let Err(why) = before() {
        // Nothing was written: end the connection so the loader does not run an empty image.
        abort_with_rst(&stream);
        return Err(SendFailure::Refused(why));
    }
    if started.elapsed() > idle_safe {
        abort_with_rst(&stream);
        drop(stream);
        crate::clog!(
            Info,
            "payload",
            "loader {addr}: waited {:.1} s for the old helper; sending on a new connection",
            started.elapsed().as_secs_f32()
        );
        stream = connect(retry_refused, "send a payload after the wait").map_err(|e| {
            SendFailure::LoaderClosed(format!(
                "The PS5's payload loader (port {port}) stopped answering while the old helper was \
                 closing, so nothing was sent. Wait a minute, then press Send helper. ({})",
                e.message()
            ))
        })?;
    }
    write_image(&mut stream, image, &addr).map_err(SendFailure::Broke)?;
    // The loader takes EOF as "go execute". The bytes are already in the kernel's buffer, so this
    // only fails on a socket that is really gone.
    stream
        .shutdown(std::net::Shutdown::Write)
        .map_err(|e| SendFailure::Broke(format!("shutdown: {e}")))?;
    Ok(image.len() as u64)
}

/// Why a send did not go through, by how far it got: what decides whether the console may be
/// running some of it, and so whether it counts as a send.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SendFailure {
    /// The image itself was refused (not an ELF, too large, not allowed beside what runs): nothing
    /// was sent.
    Invalid(String),
    /// Nothing was sent: the step before the stream refused (the running helper is working). The
    /// loader's connection was reset.
    Refused(String),
    /// The loader was never reached (`connect …`, `cannot resolve …`): nothing was sent.
    Unreached(String),
    /// The loader is closed while a helper runs, or closed once the old helper had stopped: nothing
    /// was sent, and nothing goes through Payload Manager instead. Replacing a running helper that
    /// way took a PS5 Pro down two times out of three (#903).
    LoaderClosed(String),
    /// The caller's [`Dial`] gate said no right before a connect: nothing was sent.
    Held,
    /// The send broke after the connection was up: the console may have some of it, or all.
    Broke(String),
}

impl SendFailure {
    pub fn message(&self) -> &str {
        match self {
            SendFailure::Invalid(m)
            | SendFailure::Refused(m)
            | SendFailure::Unreached(m)
            | SendFailure::LoaderClosed(m)
            | SendFailure::Broke(m) => m,
            SendFailure::Held => "held back: nothing was sent",
        }
    }

    /// Whether the loader took the connection and some of the image went out: a send that has to
    /// be counted (the console may start it, or crash on it).
    pub fn past_connect(&self) -> bool {
        matches!(self, SendFailure::Broke(_))
    }
}

impl std::fmt::Display for SendFailure {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(self.message())
    }
}

/// Launch an image through Payload Manager (:8084). The stored copy is removed once it has been
/// launched; the payload keeps running. Our own name, never the file's: Payload Manager files
/// uploads under a folder derived from the name and its cleanup clears that folder, so a user's
/// own "ps5upload" entry must not be the one we land in.
fn launch_through_payload_manager(host: &str, image: &[u8]) -> Result<u64, String> {
    let name = "ps5upload-helper.elf";
    crate::payload_manager::launch_elf(host, name, image)?;
    // Give it a moment to start before the stored copy goes.
    std::thread::sleep(Duration::from_secs(2));
    crate::payload_manager::forget(host, name);
    Ok(image.len() as u64)
}

/// Send an image to the console's loader, the one way every front end does it: refuse a non-ELF
/// on :9021, stamp a helper for this engine's trust, connect, shut down a running helper when this
/// is one, stream and half-close. When nothing answered on :9021 at all (not a send that broke mid-way,
/// which may already be running), launch it through Payload Manager instead: a wedged elfldr
/// leaves :9021 dead while Payload Manager stays up, and the helper could not be put back until
/// the user reloaded elfldr by hand (#344).
///
/// `label` is a file name or path, for the signature check and for messages. `stamp` writes this
/// engine's AVA1 trust into a helper image; a build without a slot comes back unchanged.
pub fn send_payload_image(
    host: &str,
    port: u16,
    label: &str,
    image: &[u8],
    stamp: &mut dyn FnMut(&mut Vec<u8>),
) -> Result<SentPayload, String> {
    send_payload_image_with(host, port, label, image, stamp, Evict::Always, true)
        .map_err(|e| e.message().to_string())
}

/// How a send treats the helper already running on the console when the image is a helper.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Evict {
    /// Ask it to exit, whatever it is doing: a send someone asked for and confirmed.
    Always,
    /// Ask it to exit only when nothing runs on it (`node.shutdown {if_idle:true}`): a helper that
    /// says it is busy keeps running and the send stops with [`SendFailure::Refused`]. An older
    /// helper ignores the condition and exits, which is why callers keep their own checks.
    IfIdle,
}

/// [`evict_running_helper`] with the condition: `Err("helper_busy: …")` when the helper refused.
fn evict_running_helper_with(host: &str, evict: Evict) -> Result<(), String> {
    if evict == Evict::Always {
        evict_running_helper(host.to_string());
        return Ok(());
    }
    for _ in 0..EVICT_ROUNDS {
        let life = has_life_port(host);
        let was = if life { helper_instance(host) } else { None };
        let outcome = ask_to_stop(host, true, life);
        // Not known yet when it had only just started; it still answers for a moment after its yes.
        let was = was.or_else(|| {
            (life && outcome == ShutdownOutcome::Acked)
                .then(|| helper_instance(host))
                .flatten()
        });
        if let ShutdownOutcome::Busy(why) = outcome {
            return Err(format!("{HELPER_BUSY_TOKEN}: {why}"));
        }
        std::thread::sleep(EVICT_GRACE);
        if outcome != ShutdownOutcome::Acked
            || wait_old_helper_gone(host, life, was) == OldHelper::Gone
        {
            break;
        }
    }
    Ok(())
}

/// [`send_payload_image`] that says how far a failed send got, with the eviction `evict`.
/// `payload_manager`: a closed loader may be gone around through Payload Manager. Only for a send
/// a person asked for (#903).
pub fn send_payload_image_with(
    host: &str,
    port: u16,
    label: &str,
    image: &[u8],
    stamp: &mut dyn FnMut(&mut Vec<u8>),
    evict: Evict,
    payload_manager: bool,
) -> Result<SentPayload, SendFailure> {
    send_payload_image_gated(
        host,
        port,
        label,
        image,
        stamp,
        evict,
        payload_manager,
        &mut open_gate,
    )
}

/// [`send_payload_image_with`] that asks `gate` right before each connect to the loader, and tells it
/// of one that did not get through.
#[allow(clippy::too_many_arguments)]
pub fn send_payload_image_gated(
    host: &str,
    port: u16,
    label: &str,
    image: &[u8],
    stamp: &mut dyn FnMut(&mut Vec<u8>),
    evict: Evict,
    payload_manager: bool,
    gate: &mut dyn FnMut(Dial) -> bool,
) -> Result<SentPayload, SendFailure> {
    let size = image.len() as u64;
    if size > PAYLOAD_FILE_MAX_BYTES {
        return Err(SendFailure::Invalid(format!(
            "payload is too large ({size} bytes > {PAYLOAD_FILE_MAX_BYTES} cap)"
        )));
    }
    let mut is_helper = false;
    // Other ports serve .bin/.js/.lua/.jar flows, which don't begin with the ELF magic.
    if port == PS5_LOADER_PORT {
        if size < 4 {
            return Err(SendFailure::Invalid(format!(
                "not an ELF file: {label} (only {size} bytes)"
            )));
        }
        if &image[..4] != b"\x7FELF" {
            return Err(SendFailure::Invalid(format!(
                "not an ELF file: {label} (first 4 bytes {:02x?})",
                &image[..4]
            )));
        }
        is_helper = image_is_helper(label, image);
        if !is_helper {
            refuse_second_mounter(label, image, || {
                crate::kraken::KrakenApi::probe(host).is_some()
            })
            .map_err(SendFailure::Invalid)?;
        }
    }
    let image_kind = if is_helper {
        LoaderImage::Ps5Upload
    } else {
        LoaderImage::Companion
    };
    let stamped;
    let to_send: &[u8] = if is_helper {
        let mut v = image.to_vec();
        stamp(&mut v);
        stamped = v;
        &stamped
    } else {
        image
    };
    if resolve_within(host, &join_host_port(host, port)).is_ok_and(|to| {
        to.iter()
            .any(|a| crate::discover::answers_everything(a.ip()))
    }) {
        return Err(SendFailure::Invalid(not_a_console(host)));
    }
    // A homebrew enabler that replaces the loader may be starting: wait for it first, so this
    // does not land on a loader about to be replaced (`nexhen`).
    let patient = port == PS5_LOADER_PORT && settle_for_loader(host);
    let retry_refused = if patient {
        crate::nexhen::PATIENT_REFUSED_RETRY
    } else if port == PS5_LOADER_PORT {
        LOADER_REFUSED_RETRY
    } else {
        Duration::ZERO
    };
    let should_evict = should_evict_running_payload(port, image_kind);
    let before = || {
        if should_evict {
            evict_running_helper_with(host, evict)
        } else {
            Ok(())
        }
    };
    let sent = stream_to_port(host, port, to_send, retry_refused, before, gate);
    match sent {
        Ok(n) => Ok(SentPayload {
            bytes: n,
            via_payload_manager: false,
            status: format!("sent {n} bytes to {host}:{port}"),
        }),
        Err(SendFailure::Unreached(e))
            if payload_manager && port == PS5_LOADER_PORT && e.starts_with("connect ") =>
        {
            // Only onto a console where no helper runs (its port, or the one it keeps open until
            // its very end): #903.
            if should_evict && helper_runs(host) {
                let seen =
                    crate::diagnostics::loader_port_on_console(&join_host_port(host, HELPER_PORT));
                return Err(SendFailure::LoaderClosed(running_helper_kept(&e, seen)));
            }
            let mut v = image.to_vec();
            stamp(&mut v);
            match launch_through_payload_manager(host, &v) {
                Ok(n) => Ok(SentPayload {
                    bytes: n,
                    via_payload_manager: true,
                    status: format!(
                        "{e}; launched {n} bytes through Payload Manager on {host}:8084 instead"
                    ),
                }),
                // Usually no Payload Manager at all: nothing reached the console.
                Err(pm) => Err(SendFailure::Unreached(format!(
                    "{e} (and no fallback: {pm})"
                ))),
            }
        }
        Err(e) => Err(e),
    }
}

/// A VPN's own server and the like: it takes a connection on every port and swallows what comes, so
/// a payload "sent" there reached no PS5. The app says the rest by the token.
fn not_a_console(host: &str) -> String {
    format!(
        "not_a_console: {host} answers on every port, so it isn't a PS5 (a VPN?); nothing was sent"
    )
}

/// Whether a helper still runs on `host`: it listens, or its process has not ended yet.
pub fn helper_runs(host: &str) -> bool {
    port_is_open(
        &join_host_port(host, HELPER_PORT),
        Duration::from_millis(800),
    ) || has_life_port(host)
}

/// What a person reads when their send was held back to keep the running helper.
fn running_helper_kept(why: &str, on_ps5: Option<crate::diagnostics::LoaderPort>) -> String {
    let seen = on_ps5.map_or(String::new(), |p| format!("{} ", p.meaning()));
    format!(
        "The PS5's payload loader (port 9021) is closed, so the helper that runs now was kept and \
         nothing was sent: replacing it through Payload Manager has crashed a PS5. Start elfldr in \
         Payload Manager on the PS5, then send the helper again. If it doesn't start there, put \
         elfldr at the end of Payload Manager's autoload list and restart the PS5. {seen}({why})"
    )
}

/// Refuse to start ShadowMount+ on a console where Kraken Mount runs: the two must never run
/// together (Kraken Mount looks for ShadowMount+ only when it starts, src/main.rs:534-567 of
/// quer3q/kraken-mount 0.2.0, so one started after it would run beside it). `kraken_runs` asks the
/// console; it is only asked for a ShadowMount+ image.
fn refuse_second_mounter(
    label: &str,
    image: &[u8],
    kraken_runs: impl FnOnce() -> bool,
) -> Result<(), String> {
    if crate::kraken::is_shadowmount_image(label, image) && kraken_runs() {
        return Err(
            "Kraken Mount is running on this PS5, and ShadowMount+ must not run beside it: \
             both mount games and register them on the home screen. Stop Kraken Mount (its \
             page on port 8097, or restart the PS5 without it) before sending ShadowMount+."
                .to_string(),
        );
    }
    Ok(())
}

/// [`send_payload_image`] for a file on this machine. Only a payload file
/// ([`is_payload_file_name`]) is read: every way a path reaches a send (the engine's
/// `/api/payload/send`, the desktop app's own socket when the engine is down) comes here.
pub fn send_payload_file(
    host: &str,
    path: &str,
    port: u16,
    stamp: &mut dyn FnMut(&mut Vec<u8>),
) -> Result<SentPayload, String> {
    if !is_payload_file_name(path) {
        return Err(format!(
            "{path} is not a payload file: send a .elf, .bin, .js, .lua or .jar file"
        ));
    }
    let size = std::fs::metadata(path)
        .map_err(|e| format!("open {path}: {e}"))?
        .len();
    if size > PAYLOAD_FILE_MAX_BYTES {
        return Err(format!(
            "payload is too large ({size} bytes > {PAYLOAD_FILE_MAX_BYTES} cap)"
        ));
    }
    let image = std::fs::read(path).map_err(|e| format!("read {path}: {e}"))?;
    send_payload_image(host, port, path, &image, stamp)
}

#[cfg(test)]
mod tests {

    /// #903: the new helper is sent only once the old one's port has closed.
    #[test]
    fn waits_for_the_old_helpers_port_to_close() {
        let l = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let port = l.local_addr().unwrap().port();
        let closer = std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(600));
            drop(l);
        });
        let t = std::time::Instant::now();
        assert!(super::wait_port_closed(
            "127.0.0.1",
            port,
            Duration::from_secs(5),
            Duration::from_millis(50)
        ));
        assert!(
            t.elapsed() >= Duration::from_millis(500),
            "returned before the port closed"
        );
        closer.join().unwrap();
        // A port that stays open: gives up at the limit.
        let l = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let port = l.local_addr().unwrap().port();
        assert!(!super::wait_port_closed(
            "127.0.0.1",
            port,
            Duration::from_millis(300),
            Duration::from_millis(50)
        ));
    }

    use super::*;

    #[test]
    fn shadowmount_is_not_started_beside_kraken_mount() {
        let smp = b"\x7fELF..shadowmountplus.elf../data/shadowmount/..";
        let e = refuse_second_mounter("smp.elf", smp, || true).unwrap_err();
        assert!(e.contains("Kraken Mount is running"), "{e}");
        assert!(refuse_second_mounter("smp.elf", smp, || false).is_ok());
        // Anything else goes without asking the console.
        let asked = std::cell::Cell::new(false);
        assert!(refuse_second_mounter("kstuff.elf", b"\x7fELF", || {
            asked.set(true);
            true
        })
        .is_ok());
        assert!(!asked.get());
    }

    #[test]
    fn a_closed_port_runs_nothing_and_a_refused_one_is_tried_again() {
        use std::io::Read;
        // The port is held bound but not listening, so a connect is refused. Dropping a listener
        // and binding its port again later raced other tests for the freed ephemeral port, and
        // the retried connects could even take it themselves (a TCP self-connect): AddrInUse.
        let closed =
            socket2::Socket::new(socket2::Domain::IPV4, socket2::Type::STREAM, None).unwrap();
        closed
            .bind(&std::net::SocketAddr::from(([127, 0, 0, 1], 0)).into())
            .unwrap();
        let port = closed.local_addr().unwrap().as_socket().unwrap().port();
        let mut ran = false;
        let e = stream_to_port(
            "127.0.0.1",
            port,
            b"x",
            Duration::ZERO,
            || {
                ran = true;
                Ok(())
            },
            &mut open_gate,
        )
        .unwrap_err();
        assert!(matches!(e, SendFailure::Unreached(_)), "{e:?}");
        assert!(e.message().starts_with("connect "), "{e}");
        assert!(!e.past_connect());
        assert!(
            !ran,
            "the helper must not be stopped for a loader that is closed"
        );

        let opens = std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(700));
            closed.listen(1).unwrap();
            let l: std::net::TcpListener = closed.into();
            let (mut s, _) = l.accept().unwrap();
            let mut got = Vec::new();
            s.read_to_end(&mut got).unwrap();
            got
        });
        let mut ran = false;
        let sent = stream_to_port(
            "127.0.0.1",
            port,
            b"abc",
            Duration::from_secs(5),
            || {
                ran = true;
                Ok(())
            },
            &mut open_gate,
        );
        assert_eq!(sent, Ok(3));
        assert!(ran);
        assert_eq!(opens.join().unwrap(), b"abc");
    }

    /// A busy helper that refuses to leave stops the send before a byte goes out, and the
    /// loader's connection ends with a reset: a loader that takes EOF as "run it" gets no EOF.
    #[test]
    fn a_refusal_before_the_stream_sends_nothing_and_resets() {
        use std::io::Read;
        let l = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let port = l.local_addr().unwrap().port();
        let seen = std::thread::spawn(move || {
            let (mut s, _) = l.accept().unwrap();
            let mut got = Vec::new();
            let r = s.read_to_end(&mut got);
            (got, r.map(|_| ()).map_err(|e| e.kind()))
        });
        let e = stream_to_port(
            "127.0.0.1",
            port,
            b"\x7FELFimage",
            Duration::ZERO,
            || Err("helper_busy: installing".into()),
            &mut open_gate,
        )
        .unwrap_err();
        assert_eq!(e, SendFailure::Refused("helper_busy: installing".into()));
        assert!(!e.past_connect());
        let (got, r) = seen.join().unwrap();
        assert!(got.is_empty(), "bytes went out: {got:?}");
        assert_eq!(
            r,
            Err(std::io::ErrorKind::ConnectionReset),
            "a reset, not an EOF"
        );
    }

    /// A loader that stops reading ends the send after the no-progress timeout (not a fixed
    /// deadline), as a send that got past the connect, with a reset.
    #[test]
    fn a_stalled_send_gives_up_on_no_progress_and_counts_as_past_the_connect() {
        let l = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let port = l.local_addr().unwrap().port();
        let hold = std::thread::spawn(move || {
            // Accept and never read: the send fills the buffers and stalls.
            let (s, _) = l.accept().unwrap();
            std::thread::sleep(Duration::from_secs(3));
            drop(s);
        });
        let mut s = TcpStream::connect(("127.0.0.1", port)).unwrap();
        let image = vec![0u8; 64 * 1024 * 1024];
        let t = std::time::Instant::now();
        let e = write_image_within(
            &mut s,
            &image,
            "loader",
            Duration::from_millis(300),
            Duration::from_secs(60),
        )
        .unwrap_err();
        assert!(e.contains("took nothing for"), "{e}");
        // #1266: it says how far it got.
        assert!(bytes_before_break(&e).is_some(), "{e}");
        assert!(t.elapsed() < Duration::from_secs(10), "{:?}", t.elapsed());
        hold.join().unwrap();
        assert!(SendFailure::Broke(e).past_connect());
    }

    #[test]
    fn versions_order_like_the_client() {
        use std::cmp::Ordering::*;
        let c = |a, b| compare_versions(a, b);
        assert_eq!(c("12.6.15", "12.6.15"), Some(Equal));
        assert_eq!(c("12.6.14", "12.6.15"), Some(Less));
        assert_eq!(c("12.10.0", "12.9.9"), Some(Greater));
        assert_eq!(c("12.6.15-rc.1", "12.6.15"), Some(Less));
        assert_eq!(c("12.6.15-rc.9", "12.6.15-rc.10"), Some(Less));
        assert_eq!(c("v12.6.15", "12.6.15"), Some(Equal));
        assert_eq!(c("12.6", "12.6.0"), Some(Equal));
        assert_eq!(c("garbage", "12.6.15"), None);
        assert_eq!(c("", "12.6.15"), None);
        assert_eq!(c("12.6.15-", "12.6.15"), None);
    }

    #[test]
    fn the_time_cap_grows_with_the_image() {
        assert_eq!(send_time_cap(0), Duration::from_secs(30));
        assert_eq!(send_time_cap(2 * 1024 * 1024), Duration::from_secs(94));
        assert!(send_time_cap(64 * 1024 * 1024) > Duration::from_secs(2000));
    }

    #[test]
    fn the_helper_version_is_read_from_its_marker() {
        let mut img = b"\x7FELF\x00junk PS5UPLOAD_HELPER_VERSION".to_vec();
        img.extend_from_slice(b" ... PS5UPLOAD_HELPER_VERSION=12.6.15;\x00 more");
        assert_eq!(helper_image_version(&img).as_deref(), Some("12.6.15"));
        assert!(image_is_helper("upload", &img));
        let pre = b"xxPS5UPLOAD_HELPER_VERSION=12.7.0-rc.1;";
        assert_eq!(helper_image_version(pre).as_deref(), Some("12.7.0-rc.1"));
        for bad in [
            &b"\x7FELF no marker"[..],
            b"PS5UPLOAD_HELPER_VERSION=;",
            b"PS5UPLOAD_HELPER_VERSION=12.6.15",
            b"PS5UPLOAD_HELPER_VERSION=12 6;",
            b"PS5UPLOAD_HELPER_VERSIO",
        ] {
            assert_eq!(helper_image_version(bad), None, "{bad:?}");
        }
        assert!(!image_is_helper("upload", b"\x7FELF other"));
    }

    /// The interesting failure mode for callers is "nothing listening on
    /// that addr" — assert that surfaces as Ok(false), not Err. The
    /// acknowledged path is covered with a scripted transport below.
    #[test]
    fn nothing_listening_returns_ok_false() {
        // 198.51.100.0/24 is RFC 5737 TEST-NET-2; nothing should answer.
        let res = shutdown_running_payload("198.51.100.1");
        match res {
            Ok(false) => {}
            other => panic!("expected Ok(false), got {other:?}"),
        }
    }

    struct Scripted {
        ok: bool,
        seen: std::sync::Mutex<Vec<(u16, Vec<u8>)>>,
    }
    impl crate::mgmt::MgmtTransport for Scripted {
        fn call(
            &self,
            _addr: &str,
            method: crate::mgmt::Method,
            label: &str,
            body: &[u8],
            _timeout: Duration,
        ) -> anyhow::Result<Option<Vec<u8>>> {
            self.seen.lock().unwrap().push((method.id, body.to_vec()));
            if self.ok {
                Ok(Some(b"{}".to_vec()))
            } else {
                Err(crate::mgmt::MgmtError {
                    label: label.to_string(),
                    status: 3,
                    cause: "unpaired".into(),
                }
                .into())
            }
        }
    }

    /// The shutdown goes out as `node.shutdown` (method 5, empty body) through the management
    /// seam, so it rides the paired AVA1 session; a refusal is Ok(false).
    #[test]
    fn shutdown_is_node_shutdown_over_the_seam() {
        let t = std::sync::Arc::new(Scripted {
            ok: true,
            seen: Default::default(),
        });
        let _g = crate::mgmt::scoped_transport(t.clone());
        assert!(shutdown_running_payload("10.0.0.2").unwrap());
        assert_eq!(t.seen.lock().unwrap().as_slice(), &[(5u16, Vec::new())]);

        let t = std::sync::Arc::new(Scripted {
            ok: false,
            seen: Default::default(),
        });
        let _g = crate::mgmt::scoped_transport(t);
        assert!(!shutdown_running_payload("10.0.0.2").unwrap());
    }

    /// A non-ELF blob must never reach the loader. The loader has no
    /// length prefix and executes whatever it read at EOF, so an embed or
    /// path mistake that hands it a text file would run garbage on the
    /// console. Fail in the sender instead.
    #[test]
    fn refuses_bytes_that_are_not_an_elf() {
        let err = send_elf_to_loader(
            "127.0.0.1",
            PS5_LOADER_PORT,
            b"not an elf at all",
            LoaderImage::Companion,
        )
        .expect_err("non-ELF bytes must be rejected");
        assert!(err.contains("not an ELF"), "unexpected error: {err}");
    }

    /// The loader reads until EOF, so the send is only complete once the
    /// write side is half-closed. Assert both halves of that contract: the
    /// listener sees every byte, and its read returns 0 without us closing
    /// the whole socket.
    #[test]
    fn streams_the_image_and_half_closes() {
        use std::io::Read;
        use std::net::TcpListener;

        let listener = TcpListener::bind("127.0.0.1:0").expect("bind");
        let port = listener.local_addr().expect("addr").port();
        let handle = std::thread::spawn(move || {
            let (mut sock, _) = listener.accept().expect("accept");
            let mut got = Vec::new();
            sock.read_to_end(&mut got).expect("read to EOF");
            got
        });

        // Declared a companion, so the send must not try to evict a
        // running helper first.
        let mut image = b"\x7FELF".to_vec();
        image.extend_from_slice(&[0xAAu8; 4096]);
        let sent =
            send_elf_to_loader("127.0.0.1", port, &image, LoaderImage::Companion).expect("send");

        assert_eq!(sent, image.len() as u64);
        assert_eq!(handle.join().expect("joined"), image);
    }

    /// A closed loader must cost the console nothing: the running helper is stopped only once
    /// the loader has taken the connection.
    #[test]
    fn a_closed_loader_never_stops_the_helper() {
        use std::net::TcpListener;
        // Bind and drop: the port is free and refuses.
        let port = TcpListener::bind("127.0.0.1:0")
            .and_then(|l| l.local_addr())
            .expect("free port")
            .port();
        let mut evicted = false;
        let err = connect_evict_stream("127.0.0.1", port, b"\x7FELF", Duration::ZERO, || {
            evicted = true
        })
        .expect_err("nothing listens");
        assert!(err.starts_with("connect "), "{err}");
        assert!(
            !evicted,
            "the helper was stopped for a loader that is not there"
        );
    }

    /// #1266: a loader that refuses for a moment (elfldr after a failed accept) is waited for, and
    /// the image goes to it once it listens again.
    #[test]
    fn a_loader_that_refuses_for_a_moment_is_tried_again() {
        use std::io::Read;
        use std::net::TcpListener;
        let port = TcpListener::bind("127.0.0.1:0")
            .and_then(|l| l.local_addr())
            .expect("free port")
            .port();
        let image = b"\x7FELF-after-a-refusal".to_vec();
        let server = std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(900));
            let l = TcpListener::bind(("127.0.0.1", port)).expect("rebind");
            let (mut c, _) = l.accept().expect("accept");
            let mut got = Vec::new();
            c.read_to_end(&mut got).expect("read");
            got
        });
        let sent = connect_evict_stream("127.0.0.1", port, &image, Duration::from_secs(5), || {})
            .expect("sent once the loader listens again");
        assert_eq!(sent, image.len() as u64);
        assert_eq!(server.join().unwrap(), image);
        // With no retry it fails at once, as before.
        let free = TcpListener::bind("127.0.0.1:0")
            .and_then(|l| l.local_addr())
            .expect("free port")
            .port();
        let started = std::time::Instant::now();
        assert!(connect_evict_stream("127.0.0.1", free, &image, Duration::ZERO, || {}).is_err());
        assert!(started.elapsed() < Duration::from_secs(2));
    }

    /// One connection, opened before the eviction, carries the whole image. A second connection
    /// or a write before the eviction would fail this.
    #[test]
    fn evicts_after_connecting_and_streams_on_the_same_connection() {
        use std::io::Read;
        use std::net::TcpListener;
        let listener = TcpListener::bind("127.0.0.1:0").expect("bind");
        let port = listener.local_addr().expect("addr").port();
        let image = b"\x7FELF-the-new-helper".to_vec();
        let mut seen_at_eviction = None;
        let sent = connect_evict_stream("127.0.0.1", port, &image, Duration::ZERO, || {
            // The loader has the connection and no bytes yet.
            let (mut sock, _) = listener.accept().expect("connected before the eviction");
            sock.set_nonblocking(true).expect("nonblocking");
            let mut b = [0u8; 1];
            assert!(sock.read(&mut b).is_err(), "bytes came before the eviction");
            sock.set_nonblocking(false).expect("blocking");
            seen_at_eviction = Some(sock);
        })
        .expect("send");
        assert_eq!(sent, image.len() as u64);
        let mut got = Vec::new();
        seen_at_eviction
            .expect("eviction ran")
            .read_to_end(&mut got)
            .expect("read to EOF");
        assert_eq!(got, image);
    }

    /// The silent connection has to end well inside the patched elfldr's 15 s read deadline.
    #[test]
    fn the_silent_gap_stays_inside_the_loaders_deadline() {
        assert!(EVICT_BUDGET + EVICT_GRACE < Duration::from_secs(15));
        assert!(LOADER_IDLE_SAFE < Duration::from_secs(15));
    }

    /// #903: the loader was gone once the old helper had stopped. That is not "never reached": it
    /// must not lead to a launch through Payload Manager.
    #[test]
    fn a_loader_that_closes_while_the_old_helper_stops_ends_the_send() {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").expect("bind");
        let port = listener.local_addr().expect("addr").port();
        let e = stream_to_port_within(
            "127.0.0.1",
            port,
            b"\x7FELF-never-sent",
            Duration::ZERO,
            move || {
                let _held = listener.accept().expect("first connection");
                std::thread::sleep(Duration::from_millis(60));
                Ok(())
            },
            Duration::from_millis(10),
            &mut open_gate,
        )
        .unwrap_err();
        assert!(matches!(e, SendFailure::LoaderClosed(_)), "{e:?}");
        assert!(!e.past_connect());
        assert!(e.message().contains("nothing was sent"), "{e}");
    }

    /// The app's send path (`stream_to_port`): a long wait before the stream also moves the image
    /// to a fresh connection, and the held one carries nothing.
    #[test]
    fn a_long_wait_before_streaming_uses_a_fresh_connection() {
        use std::io::Read;
        use std::net::TcpListener;
        let listener = TcpListener::bind("127.0.0.1:0").expect("bind");
        let port = listener.local_addr().expect("addr").port();
        let image = b"\x7FELF-stream-after-a-long-wait".to_vec();
        let mut first = None;
        let sent = stream_to_port_within(
            "127.0.0.1",
            port,
            &image,
            Duration::ZERO,
            || {
                let (sock, _) = listener.accept().expect("first connection");
                first = Some(sock);
                std::thread::sleep(Duration::from_millis(60));
                Ok(())
            },
            Duration::from_millis(10),
            &mut open_gate,
        )
        .expect("send");
        assert_eq!(sent, image.len() as u64);
        let (mut second, _) = listener.accept().expect("second connection");
        let mut got = Vec::new();
        second.read_to_end(&mut got).expect("read to EOF");
        assert_eq!(got, image);
        let mut b = Vec::new();
        let n = first.expect("before ran").read_to_end(&mut b);
        assert!(
            n.is_err() || b.is_empty(),
            "the held connection carried bytes"
        );
    }

    /// #903 test on a Pro: the wait for the old helper outlasted the loader's read deadline and
    /// the write broke. A long eviction now sends on a fresh connection; the first carries nothing.
    #[test]
    fn a_long_eviction_sends_on_a_fresh_connection() {
        use std::io::Read;
        use std::net::TcpListener;
        let listener = TcpListener::bind("127.0.0.1:0").expect("bind");
        let port = listener.local_addr().expect("addr").port();
        let image = b"\x7FELF-after-a-long-wait".to_vec();
        let mut first = None;
        let sent = connect_evict_stream_within(
            "127.0.0.1",
            port,
            &image,
            Duration::ZERO,
            || {
                let (sock, _) = listener.accept().expect("first connection");
                first = Some(sock);
                std::thread::sleep(Duration::from_millis(60));
            },
            Duration::from_millis(10),
        )
        .expect("send");
        assert_eq!(sent, image.len() as u64);
        let (mut second, _) = listener.accept().expect("second connection");
        let mut got = Vec::new();
        second.read_to_end(&mut got).expect("read to EOF");
        assert_eq!(got, image);
        let mut b = Vec::new();
        let n = first.expect("eviction ran").read_to_end(&mut b);
        assert!(
            n.is_err() || b.is_empty(),
            "the held connection carried bytes"
        );
    }

    #[test]
    fn only_a_refused_helper_send_goes_to_payload_manager() {
        let refused = "connect 1.2.3.4:9021: refused";
        assert!(falls_back_to_payload_manager(
            PS5_LOADER_PORT,
            LoaderImage::Ps5Upload,
            refused
        ));
        assert!(!falls_back_to_payload_manager(
            PS5_LOADER_PORT,
            LoaderImage::Companion,
            refused
        ));
        assert!(!falls_back_to_payload_manager(
            9020,
            LoaderImage::Ps5Upload,
            refused
        ));
        // Past the connect: it may already be running.
        assert!(!falls_back_to_payload_manager(
            PS5_LOADER_PORT,
            LoaderImage::Ps5Upload,
            "write 1.2.3.4:9021: broken pipe"
        ));
    }

    /// The DPI daemon binds :9040 and must load ALONGSIDE a running
    /// ps5upload payload; only the helper itself contends for :9120.
    /// Getting this backwards tears the helper down on every patch
    /// install — or, the way it first shipped, silently never evicts,
    /// because the "ps5upload" signature this used to sniff for sits ~1.4
    /// MB into the image, past any bounded read.
    #[test]
    fn only_the_helper_triggers_eviction() {
        assert!(should_evict_running_payload(
            PS5_LOADER_PORT,
            LoaderImage::Ps5Upload
        ));
        assert!(!should_evict_running_payload(
            PS5_LOADER_PORT,
            LoaderImage::Companion
        ));
        // A scene loader on its own port isn't the ELF loader we know how
        // to reason about; leave whatever is running alone.
        assert!(!should_evict_running_payload(9020, LoaderImage::Ps5Upload));
    }

    #[test]
    fn port_is_open_reports_a_live_listener() {
        use std::net::TcpListener;

        let listener = TcpListener::bind("127.0.0.1:0").expect("bind");
        let addr = listener.local_addr().expect("addr").to_string();
        assert!(port_is_open(&addr, Duration::from_secs(2)));
        // TEST-NET-2 — nothing answers, and the probe must say so rather
        // than hang the install cascade.
        assert!(!port_is_open(
            "198.51.100.1:9040",
            Duration::from_millis(300)
        ));
    }

    #[test]
    fn probe_port_separates_a_bad_name_from_a_dead_host() {
        use std::net::TcpListener;

        let listener = TcpListener::bind("127.0.0.1:0").expect("bind");
        let port = listener.local_addr().expect("addr").port();
        assert!(probe_port("127.0.0.1", port, Duration::from_secs(2)).is_ok());

        // A name that cannot resolve and a host that never answers are
        // different problems, and the Connection screen says so (#272).
        // Collapsing them is what made a typo read as "not jailbroken".
        let unresolvable = probe_port("no-such-host.invalid", 9020, Duration::from_millis(300))
            .expect_err("should not resolve");
        assert!(
            unresolvable.starts_with("resolve "),
            "want a resolve error, got: {unresolvable}"
        );

        let unreachable = probe_port("198.51.100.1", 9020, Duration::from_millis(300))
            .expect_err("nothing listens on TEST-NET-2");
        assert!(
            unreachable.starts_with("connect "),
            "want a connect error, got: {unreachable}"
        );
    }

    fn no_stamp() -> impl FnMut(&mut Vec<u8>) {
        |_: &mut Vec<u8>| {}
    }

    /// A file in a folder of its own, removed with the folder when the test ends, whichever way
    /// it ends. One of these is a 128 MiB sparse file; left behind on every run they add up.
    struct TempFile {
        dir: std::path::PathBuf,
        path: std::path::PathBuf,
    }

    impl std::ops::Deref for TempFile {
        type Target = std::path::Path;
        fn deref(&self) -> &std::path::Path {
            &self.path
        }
    }

    impl Drop for TempFile {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.dir);
        }
    }

    fn temp_file(name: &str, content: &[u8]) -> TempFile {
        use std::sync::atomic::{AtomicU64, Ordering};
        static NEXT: AtomicU64 = AtomicU64::new(0);
        let dir = crate::test_tmp::temp_path(format!(
            "ps5upload-send-{}-{}",
            std::process::id(),
            NEXT.fetch_add(1, Ordering::Relaxed)
        ));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join(name);
        std::fs::write(&path, content).unwrap();
        TempFile { dir, path }
    }

    #[test]
    fn a_test_file_goes_with_its_test() {
        let file = temp_file("gone.elf", b"x");
        let dir = file.dir.clone();
        assert!(file.exists());
        drop(file);
        assert!(!dir.exists());
    }

    fn listen_once() -> (u16, std::thread::JoinHandle<Vec<u8>>) {
        use std::io::Read;
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let h = std::thread::spawn(move || {
            let (mut sock, _) = listener.accept().unwrap();
            let mut got = Vec::new();
            sock.read_to_end(&mut got).unwrap();
            got
        });
        (port, h)
    }

    #[test]
    fn a_file_that_is_not_an_elf_stops_before_the_loader_port() {
        let p = temp_file(
            "fake.elf",
            b"NOT AN ELF, ENOUGH BYTES TO PASS THE SIZE CHECK",
        );
        let e = send_payload_file(
            "127.0.0.1",
            p.to_str().unwrap(),
            PS5_LOADER_PORT,
            &mut no_stamp(),
        )
        .unwrap_err();
        assert!(e.contains("not an ELF"), "{e}");
        let p = temp_file("tiny.elf", b"AB");
        let e = send_payload_file(
            "127.0.0.1",
            p.to_str().unwrap(),
            PS5_LOADER_PORT,
            &mut no_stamp(),
        )
        .unwrap_err();
        assert!(e.contains("not an ELF"), "{e}");
    }

    #[test]
    fn other_ports_take_other_file_types() {
        let (port, h) = listen_once();
        let body = b"#!/usr/bin/env lua\nprint('hi')\n";
        let p = temp_file("exploit.lua", body);
        let sent =
            send_payload_file("127.0.0.1", p.to_str().unwrap(), port, &mut no_stamp()).unwrap();
        assert_eq!(sent.bytes, body.len() as u64);
        assert!(!sent.via_payload_manager);
        assert_eq!(h.join().unwrap(), body);
    }

    #[test]
    fn a_companion_elf_is_sent_as_is_and_not_stamped() {
        let (port, h) = listen_once();
        let mut elf = b"\x7FELF".to_vec();
        elf.extend(vec![0xabu8; 200 * 1024]);
        let p = temp_file("ok.elf", &elf);
        let mut stamped = false;
        let sent = send_payload_file("127.0.0.1", p.to_str().unwrap(), port, &mut |_| {
            stamped = true;
        })
        .unwrap();
        assert_eq!(sent.bytes, elf.len() as u64);
        assert_eq!(
            sent.status,
            format!("sent {} bytes to 127.0.0.1:{port}", elf.len())
        );
        assert_eq!(h.join().unwrap(), elf);
        assert!(!stamped);
    }

    #[test]
    fn the_size_cap_applies_before_anything_is_read() {
        let p = temp_file("huge.elf", b"");
        std::fs::File::options()
            .write(true)
            .open(&*p)
            .unwrap()
            .set_len(PAYLOAD_FILE_MAX_BYTES + 1)
            .unwrap();
        let e = send_payload_file(
            "127.0.0.1",
            p.to_str().unwrap(),
            PS5_LOADER_PORT,
            &mut no_stamp(),
        )
        .unwrap_err();
        assert!(e.contains("too large"), "{e}");
    }

    #[test]
    fn a_missing_file_is_named() {
        let e =
            send_payload_file("127.0.0.1", "/no/such/file.elf", 1, &mut no_stamp()).unwrap_err();
        assert!(e.contains("/no/such/file.elf"), "{e}");
    }

    /// A path that is not a payload file is never read or sent, to any port: the send by path
    /// would otherwise hand any file of this computer to any address (the desktop app's own
    /// socket had no such check when the engine was down).
    #[test]
    fn only_a_payload_file_is_read_and_sent() {
        let (port, h) = listen_once();
        let p = temp_file("id_rsa", b"-----BEGIN OPENSSH PRIVATE KEY-----");
        let e =
            send_payload_file("127.0.0.1", p.to_str().unwrap(), port, &mut no_stamp()).unwrap_err();
        assert!(e.contains("not a payload file"), "{e}");
        let p = temp_file("notes.txt", b"\x7FELF and more");
        let e =
            send_payload_file("127.0.0.1", p.to_str().unwrap(), port, &mut no_stamp()).unwrap_err();
        assert!(e.contains("not a payload file"), "{e}");
        // Nothing reached the listener: unblock it and see it got nothing.
        drop(std::net::TcpStream::connect(("127.0.0.1", port)).unwrap());
        assert!(h.join().unwrap().is_empty());

        for ok in ["a.elf", "A.BIN", "x.Js", "/d/y.lua", "z.jar"] {
            assert!(is_payload_file_name(ok), "{ok}");
        }
        for bad in [
            "",
            "elf",
            "a.elf.txt",
            "a.so",
            "/home/u/.ssh/id_ed25519",
            "a.",
        ] {
            assert!(!is_payload_file_name(bad), "{bad}");
        }
    }

    #[test]
    fn a_dead_port_that_is_not_the_loader_gets_no_fallback() {
        let closed = {
            let l = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
            l.local_addr().unwrap().port()
        };
        let e = send_payload_image("127.0.0.1", closed, "x.elf", b"\x7FELFabc", &mut no_stamp())
            .unwrap_err();
        assert!(e.starts_with("connect "), "{e}");
        assert!(
            !e.contains("Payload Manager") && !e.contains("fallback"),
            "{e}"
        );
    }

    #[test]
    fn a_name_that_never_resolves_says_so() {
        let e = send_payload_image(
            "no-such-host.invalid",
            9020,
            "x.elf",
            b"\x7FELFabc",
            &mut no_stamp(),
        )
        .unwrap_err();
        assert!(e.starts_with("cannot resolve"), "{e}");
    }

    #[test]
    fn whoever_answers_for_a_helper_that_gave_no_number_is_asked_too() {
        assert!(is_another(Some(1), Some(2)));
        assert!(!is_another(Some(1), Some(1)));
        // It was stopping already and said none: this may be the next one.
        assert!(is_another(None, Some(2)));
        // Nobody answers: nothing to tell.
        assert!(!is_another(Some(1), None));
        assert!(!is_another(None, None));
    }

    #[test]
    fn an_old_helper_is_not_waited_for_once_another_one_took_over() {
        use std::cell::Cell;
        let ms = Duration::from_millis;
        // `helper`/`life`: when each port is open, by the count of looks at 9120 so far.
        // Time enough on the slowest computer, but where the limit itself is what ends it.
        let long = ms(60_000);
        let run = |helper: fn(u32) -> bool,
                   life: fn(u32) -> bool,
                   another: fn(u32) -> bool,
                   limit: Duration| {
            let n = Cell::new(0);
            wait_ports_closed(
                |port| {
                    if port == HELPER_PORT {
                        n.set(n.get() + 1);
                        helper(n.get())
                    } else {
                        life(n.get())
                    }
                },
                || another(n.get()),
                limit,
                limit,
                ms(1),
            )
        };
        // The ordinary end: 9120 closes, then the process ends.
        assert_eq!(
            run(|n| n < 3, |n| n < 6, |_| false, long),
            (OldHelper::Gone, true, true)
        );
        // 9120 closed and opened again while the "still running" port never looked closed.
        assert_eq!(
            run(|n| n != 3, |_| true, |_| false, long).0,
            OldHelper::Replaced
        );
        // Both gaps were missed: the helper that answers says another number.
        assert_eq!(
            run(|_| true, |_| true, |n| n >= 4, long).0,
            OldHelper::Replaced
        );
        // One that never ends: the limit does.
        assert_eq!(
            run(|_| true, |_| true, |_| false, ms(20)),
            (OldHelper::Gone, false, false)
        );
    }

    #[test]
    fn a_running_helper_that_gave_no_answer_is_asked_again() {
        use ShutdownOutcome::{Acked, Busy, NoAnswer};
        // Time enough on the slowest computer, but where the limit itself is what ends it.
        let long = Duration::from_secs(60);
        let ask = |up: bool, answers: Vec<ShutdownOutcome>, open: bool, limit: Duration| {
            let mut n = 0;
            let out = ask_to_stop_with(
                up,
                || {
                    n += 1;
                    answers[(n - 1).min(answers.len() - 1)].clone()
                },
                || open,
                limit,
                Duration::from_millis(5),
            );
            (out, n)
        };
        assert_eq!(
            ask(true, vec![NoAnswer, NoAnswer, Acked], true, long),
            (Acked, 3)
        );
        assert_eq!(
            ask(true, vec![NoAnswer, Busy("x".into())], true, long),
            (Busy("x".into()), 2)
        );
        // Nothing runs there, or it is on its way out: once is enough.
        assert_eq!(ask(false, vec![NoAnswer], true, long), (NoAnswer, 1));
        assert_eq!(ask(true, vec![NoAnswer], false, long), (NoAnswer, 1));
        // For good: it ends.
        assert_eq!(
            ask(true, vec![NoAnswer], true, Duration::from_millis(20)).0,
            NoAnswer
        );
    }

    /// The app finds its own sentence by this word (client/src/api/ps5.ts).
    #[test]
    fn a_send_to_something_that_is_no_console_is_named() {
        let m = not_a_console("10.2.0.1");
        assert!(m.starts_with("not_a_console: 10.2.0.1 "), "{m}");
        assert!(m.ends_with("nothing was sent"), "{m}");
    }

    #[test]
    fn ps5upload_detection_gates_eviction() {
        // The helper is told by its version marker, under any name, however far in it sits.
        let mut helper = b"\x7FELF\x00".to_vec();
        helper.resize(3 * 1024 * 1024, 0);
        helper.extend_from_slice(b"PS5UPLOAD_HELPER_VERSION=13.0.9;");
        assert!(is_ps5upload_payload("/x/helper.elf", &helper));
        assert!(image_is_helper("upload", &helper));
        // An older helper without the marker: only under its own name and with the trust slot.
        assert!(is_ps5upload_payload(
            "/x/PS5Upload-12.6.1.elf",
            b"\x7FELF .... AVA1TRUST ...."
        ));
        assert!(!is_ps5upload_payload("/x/helper.elf", b"\x7FELF AVA1TRUST"));
        assert!(!is_ps5upload_payload(
            "/x/ps5upload.elf",
            b"\x7FELF\x00garbage"
        ));
        // Another payload that merely mentions ps5upload (a test ELF writing to
        // /data/ps5upload-sleep-test.txt) leaves the running helper alone, by any name.
        let mentions = b"\x7FELF\x00 /data/ps5upload-sleep-test.txt PS5UPLOAD ps5upload";
        assert!(!image_is_helper("upload", mentions));
        assert!(!is_ps5upload_payload("/x/sleep-test.elf", mentions));
        assert!(!is_ps5upload_payload(
            "/x/ps5upload-sleep-test.elf",
            mentions
        ));
        // Nor the patched loader parked under our name.
        assert!(!is_ps5upload_payload(
            "/x/ps5upload-elfldr.elf",
            b"\x7FELF AVA1TRUST"
        ));
        // The installer daemon and other scene ELFs leave a running helper alone.
        assert!(!is_ps5upload_payload(
            "/x/ps5upload-installer.elf",
            b"\x7FELF some other daemon"
        ));
        assert!(!is_ps5upload_payload(
            "/x/daemon.elf",
            b"\x7FELF ps5upload path, PS5Upload installer log marker"
        ));
        assert!(!is_ps5upload_payload("/x/exploit.elf", b"\x7FELF\x00\x00"));
    }
}
