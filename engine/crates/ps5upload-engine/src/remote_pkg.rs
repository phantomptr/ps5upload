//! Parallel HTTP range proxy for installing a package straight from a link.
//!
//! Sony's installer pulls from a given URL over a single connection, so
//! pointing the console straight at an internet host leaves one TCP stream
//! against a distant, possibly rate-limited origin. Instead the engine fetches
//! the URL itself over many connections at once and re-serves those bytes to
//! the console from the pkg-host on the LAN — the same transport the Stream
//! install path already uses, so the console side is unchanged and already
//! hardware-verified.
//!
//! CORRECTION (2026-09-20): this comment used to claim the console "tops out
//! around 5-10 MB/s no matter how fast the line is". That is wrong and it
//! misled real work — a 79 GB install measured **105.7 MB/s sustained** to a
//! wired console on FW 5.10, and a link install's serve leg logged 73.3 MB/s.
//! The console is not the ceiling on a LAN. When a link install is slow, the
//! constraint is the origin fetch or the PC-to-console path, and the
//! `url-install origin fetch` / `pkg-host serve rate` log lines say which —
//! do not assume a console-side limit that does not exist.
//!
//! Nothing is staged on disk. The proxy keeps a short ring of recently
//! fetched windows in memory, so a 100 GB package needs neither PC disk space
//! nor twice the console's free space.
//!
//! ## Why windows instead of proxying each request 1:1
//!
//! Splitting each incoming console request across N origin connections would
//! be simpler, but BGFT's requests are far smaller than the window at which
//! parallelism pays off — a 256 KiB request cut eight ways is eight
//! latency-bound 32 KiB fetches, which is *slower* than one connection. So a
//! console request instead faults in an aligned window (32 MiB by default),
//! fetched as N contiguous pieces in parallel, and is served from it. Because
//! BGFT reads a package broadly front-to-back, the following requests hit the
//! same cached window and cost no origin traffic at all.

use std::collections::{HashSet, VecDeque};
use std::io::{self, Read};
use std::sync::atomic::{AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

/// Origin connections opened per window fetch.
const DEFAULT_PARALLELISM: usize = 8;

/// Ceiling the ramp may reach when the count is not pinned. Each connection
/// costs a socket and a slot in the agent pool, and beyond this a host is
/// more likely to answer 429 than to serve faster.
const MAX_PARALLELISM: usize = 32;
/// Bytes faulted in per cache miss.
const DEFAULT_WINDOW_MB: u64 = 32;
/// Windows retained in memory. Peak proxy memory is roughly
/// `DEFAULT_WINDOW_MB * DEFAULT_CACHE_WINDOWS`. The effective floor is
/// `readahead + 3` (see `new_with_options`), so at the defaults that is 6
/// windows / 192 MiB rather than this number.
const DEFAULT_CACHE_WINDOWS: usize = 4;

/// How many windows ahead of the console to fetch in the background.
///
/// One is right when the origin is at least as fast as the console: the next
/// window lands while the current one is being served and the pipeline never
/// stalls. It is NOT enough when the origin is the slow leg — with a
/// high-latency or rate-limited host, one window of lead is consumed before
/// the next arrives and throughput collapses back to the origin's
/// per-connection rate.
///
/// Left at 1 by default because raising it costs real memory (each window is
/// `PS5UPLOAD_URL_WINDOW_MB`) and wastes origin traffic on a backward seek.
/// Raise it only with evidence — the `url-install origin fetch` and
/// `pkg-host serve rate` log lines say which leg is actually the constraint.
/// Windows kept in flight ahead of console demand.
///
/// Was 1, which left the fetcher idle 16% of a measured install: it finished a
/// window and then waited for the console to ask before starting the next.
/// Safe to deepen now that `in_flight` caps total connections regardless of
/// how many windows are being fetched at once.
const DEFAULT_READAHEAD_WINDOWS: u64 = 3;
/// Rotate a worker's connection only when another connection to the SAME
/// origin has proven this much faster. Reconnecting is only worth a
/// handshake if a faster slot demonstrably exists.
///
/// An absolute threshold does not work, and made things worse in the field.
/// Set at 600 kB/s it was right for an origin serving one connection at
/// 6.5 MB/s and throttling the rest to 200 — but on an origin that throttles
/// every connection UNIFORMLY to 460-621 kB/s it fired constantly: 20
/// rotations per 32 MiB window against a cap of 24, on 29 of 48 windows,
/// which pushed time-to-first-byte from 652 ms to 1602 ms and bought nothing,
/// because there was no faster slot to find.
const ROTATE_DISPARITY: u64 = 4;

/// Never rotate below this observed best, whatever the ratio. Prevents a
/// pathologically slow origin (best seen 40 kB/s, this chunk 8) from
/// thrashing connections when the whole host is simply slow.
const ROTATE_MIN_BEST_KBPS: u64 = 1_000;

/// A connection already moving this fast is never rotated, whatever the
/// disparity says. Rotation exists to escape a SLOW slot; when the slot is
/// fast there is nothing to escape, and the reconnect costs a handshake.
///
/// Measured against a LAN origin: chunks served from the page cache clocked
/// 1.28 GB/s while chunks served from the disk clocked 1.4-20 MB/s, so the
/// disparity test was true for nearly every disk-served chunk. The fetcher
/// rotated 22-32 times per 32-chunk window, and those windows carried up to
/// 8 stalls and 2250 ms of backoff -- 43 MB/s against 90 MB/s for windows
/// that did not thrash. The reconnects caused the stalls they then blamed on
/// the origin.
const ROTATE_GOOD_KBPS: u64 = 8_000;

/// Cap on connection rotations per worker per window. Without it, a link
/// where every connection is slow would spend the whole window in TLS
/// handshakes instead of transferring.
const MAX_ROTATIONS_PER_WINDOW: u32 = 3;

/// Default work-queue chunk size. See `chunk_ranges` for why this value, and
/// `PS5UPLOAD_URL_CHUNK_MB` to change it without a release: the right size
/// depends on the origin's latency, which we cannot know in advance.
const DEFAULT_CHUNK_MB: u64 = 1;
/// Consecutive *no-progress* attempts tolerated per piece. Only attempts that
/// deliver nothing count against this budget — an attempt that moved the
/// cursor forward resets it. A flaky origin that dribbles a piece out over
/// many short responses therefore still completes, which is exactly the
/// "install fails halfway" class we must survive on a multi-hour 100 GB
/// download.
const PIECE_STALL_ATTEMPTS: u32 = 4;

/// How long to wait on a 429/503 that carries no `Retry-After`.
const RATE_LIMIT_DEFAULT_WAIT: Duration = Duration::from_secs(2);
/// Cap on an honoured `Retry-After`, so a hostile or absurd value cannot
/// park an install for hours. The piece is retried after this regardless.
const RATE_LIMIT_MAX_WAIT: Duration = Duration::from_secs(30);
/// Absolute cap on attempts per piece, so an origin that answers every
/// request with a single byte cannot spin forever.
const PIECE_MAX_ATTEMPTS: u32 = 512;
/// Per-piece timeout. Generous: a piece is a few MiB and the origin may be a
/// slow mirror, but a wedged connection must not hang the console's fetch
/// (BGFT gives up long before an unbounded wait would return).
const PIECE_TIMEOUT: Duration = Duration::from_secs(120);

fn env_u64(key: &str, default: u64, min: u64, max: u64) -> u64 {
    std::env::var(key)
        .ok()
        .and_then(|v| v.trim().parse::<u64>().ok())
        .filter(|v| *v > 0)
        .map(|v| v.clamp(min, max))
        .unwrap_or(default)
}

/// What a probe of the origin established about the package.
#[derive(Debug, Clone)]
pub struct RemoteProbe {
    pub total_size: u64,
    /// The name the response gives its file (Content-Disposition, else the last segment of the URL
    /// it came from, decoded), when it does: a display name, or the start of a local one.
    pub filename: String,
    /// The origin's validators, when it sends them: a resumed download checks them so a
    /// changed file is never spliced onto an older one, and every later request asks for this
    /// revision (see [`OriginValidators`]).
    pub etag: Option<String>,
    pub last_modified: Option<String>,
    /// The origin answers byte ranges (206). False: it sends the file only whole, from the
    /// start, on one connection ([`RemoteSource::open_whole`]); nothing that reads at an offset
    /// (streaming to the console's installer, the parallel fetcher, a resume) can use it.
    pub ranges: bool,
}

impl RemoteProbe {
    pub fn validators(&self) -> OriginValidators {
        OriginValidators {
            etag: self.etag.clone(),
            last_modified: self.last_modified.clone(),
        }
    }
}

/// What an origin said identifies this revision of the file. A link install runs for hours over
/// many connections: a mirror rotating or a re-upload would otherwise splice another file into the
/// package the console is writing.
#[derive(Debug, Clone, Default)]
pub struct OriginValidators {
    pub etag: Option<String>,
    pub last_modified: Option<String>,
}

impl OriginValidators {
    /// What `If-Range` can carry: a strong ETag, else the date. A weak ETag never matches there
    /// (RFC 9110 asks for a strong comparison), so sending one would refuse every range.
    fn if_range(&self) -> Option<&str> {
        let usable = |v: &&str| !v.trim().is_empty();
        self.etag
            .as_deref()
            .filter(usable)
            .filter(|e| !e.trim_start().starts_with("W/"))
            .or(self.last_modified.as_deref().filter(usable))
    }
}

/// What a read fails with once the file behind the link has changed.
pub(crate) const ORIGIN_CHANGED: &str =
    "the file at this link changed while it was being read, so what was \
     read so far can't be finished with it; start again";

/// Why a link stopped giving the file when nothing says the file changed. Recorded when a piece
/// gives up on it, so a stalled install can say so instead of only that it stalled.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum LinkTrouble {
    /// The server refused the request (401, 403, 404, 410): a signed or temporary link expired,
    /// or a host's download limit.
    Refused(u16),
    /// The server sent a web page (or a JSON/text error) where the file was: a download limit,
    /// a login or an "expired" page.
    WebPage,
    /// The server sent the whole file from its start instead of the part asked for, too far in
    /// to skip to: it stopped answering byte ranges.
    NoRanges,
}

impl LinkTrouble {
    /// Whether the link itself is no longer good (a new link fixes it).
    pub fn expired(self) -> bool {
        matches!(self, LinkTrouble::Refused(_) | LinkTrouble::WebPage)
    }
}

impl std::fmt::Display for LinkTrouble {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            LinkTrouble::Refused(status) => write!(
                f,
                "the link stopped giving the file (the server answered {status}); links like \
                 this often expire after a while, so get a new link and start the install again"
            ),
            LinkTrouble::WebPage => write!(
                f,
                "the link sent a web page instead of the file (often a download limit or an \
                 expired link); get a new link and start the install again"
            ),
            LinkTrouble::NoRanges => write!(
                f,
                "the server stopped sending parts of the file and now sends it only whole, \
                 so the install can't go on from where it was; start it again"
            ),
        }
    }
}

/// How many of the file's first bytes are kept from its first read, to tell the same file from
/// another one when an origin stops matching its own validator (see [`judge_whole_answer`]). A
/// package's header is in there, and it carries digests of the whole package.
const HEAD_SAMPLE: u64 = 64 * 1024;

/// How far into the file a 200 (the whole file, from its first byte, where a range was asked for)
/// is read through to reach the part asked for. Further in, the request fails instead: reading
/// gigabytes to throw them away is no answer.
const WHOLE_SKIP_MAX: u64 = 16 * 1024 * 1024;

/// What a 200 to a range request (the whole current file instead of the range) says about it.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum WholeAnswer {
    /// Another file: `.0` names the evidence (for the log).
    Changed(&'static str),
    /// Not a file at all: a web page or an error in its place (an expired link, a quota).
    WebPage,
    /// The same file (its first bytes match): this node just does not match the validator.
    Same,
    /// Nothing that tells it apart from a node with validators of its own: not a change.
    Unknown,
}

/// The headers of a 200 to a range request that [`judge_whole_answer`] looks at.
#[derive(Debug, Default, Clone, Copy)]
struct WholeHeaders<'a> {
    content_length: Option<u64>,
    content_encoding: Option<&'a str>,
    content_type: Option<&'a str>,
    etag: Option<&'a str>,
}

/// A body sent with an encoding (gzip, br) has a Content-Length and bytes that are not the file's.
fn encoded(content_encoding: Option<&str>) -> bool {
    content_encoding.is_some_and(|e| {
        let e = e.trim();
        !e.is_empty() && !e.eq_ignore_ascii_case("identity")
    })
}

/// Two HTTP dates as one origin's nodes may spell them: spacing and letter case aside.
fn same_date(a: &str, b: &str) -> bool {
    let norm = |s: &str| {
        s.split_whitespace()
            .collect::<Vec<_>>()
            .join(" ")
            .to_ascii_lowercase()
    };
    norm(a) == norm(b)
}

/// A strong ETag as given; `None` for a weak (`W/"…"`) or empty one.
fn strong_etag(v: Option<&str>) -> Option<&str> {
    v.map(str::trim)
        .filter(|e| !e.is_empty() && !e.starts_with("W/"))
}

/// A type a page or an API error is sent as, never a package.
fn page_type(content_type: Option<&str>) -> bool {
    content_type.is_some_and(|t| {
        let t = t.trim().to_ascii_lowercase();
        t.starts_with("text/")
            || t.starts_with("application/xhtml")
            || t.starts_with("application/json")
            || t.starts_with("application/problem")
            || t.starts_with("application/xml")
    })
}

/// Bytes that start like markup or JSON (`<!doctype`, `<html`, `{`), leading spaces aside.
fn starts_like_page(bytes: &[u8]) -> bool {
    let b = bytes.trim_ascii_start();
    b.first().is_some_and(|c| *c == b'<' || *c == b'{')
}

/// Whether the file behind a link changed, from a 200 to a range request. Big files are served by
/// many nodes (CDN edges, mirrors behind one name), and each may have its own ETag and
/// Last-Modified for the very same bytes, so a validator that stops matching proves nothing by
/// itself. The file counts as changed only on evidence that holds whichever node answered:
///
/// 0. Not the file at all: a web page or an API error (by its type, or by its first bytes when the
///    file's own do not look like that), of another size than the file. An expired link or a
///    download limit answers like this; it is said as such ([`LinkTrouble::WebPage`]), never as
///    a change.
/// 1. Its size: the 200's Content-Length differs from the size the install started with (only for
///    a body sent as it is, with no Content-Encoding). A 206 whose Content-Range total differs is
///    the same evidence (see `read_into`).
/// 2. Same size, and the file's first bytes are known (kept from its first read): the 200's first
///    bytes against them. Different is a change; the same is the same file, whatever its
///    validators say.
/// 3. Same size, first bytes not known (a read that never reached the start): a strong ETag that
///    differs from the strong one the install started with, and only from an origin that has
///    been consistent (`consistent`): it honoured `If-Range` before, and none of its answers so
///    far carried another date or another strong ETag.
///
/// A date alone, weak ETags, missing validators and validators only some answers carry are
/// unknown, never a change. A change found here is still asked once more, on another connection,
/// before the read is failed (`fetch_piece`).
fn judge_whole_answer(
    known: &OriginValidators,
    total_size: u64,
    whole: WholeHeaders<'_>,
    known_head: Option<&[u8]>,
    got_head: Option<&[u8]>,
    consistent: bool,
) -> WholeAnswer {
    let plain = !encoded(whole.content_encoding);
    let file_is_page = known_head.is_some_and(starts_like_page);
    let looks_like_page = page_type(whole.content_type)
        || got_head.is_some_and(|g| !file_is_page && starts_like_page(g));
    if looks_like_page && whole.content_length != Some(total_size) {
        return WholeAnswer::WebPage;
    }
    if plain && whole.content_length.is_some_and(|l| l != total_size) {
        return WholeAnswer::Changed("its size");
    }
    if let (true, Some(k), Some(g)) = (plain, known_head, got_head) {
        // A body cut short tells nothing about the bytes it did not send.
        if g.len() == k.len() {
            return if k == g {
                WholeAnswer::Same
            } else {
                WholeAnswer::Changed("its first bytes")
            };
        }
    }
    match (strong_etag(known.etag.as_deref()), strong_etag(whole.etag)) {
        (Some(a), Some(b)) if consistent && a != b => WholeAnswer::Changed("its tag"),
        _ => WholeAnswer::Unknown,
    }
}

/// Whether a 206's validators say the origin's nodes disagree with the ones the install started
/// with (another date, or another strong ETag): a date that differs later then says nothing.
fn validators_disagree(
    known: &OriginValidators,
    etag: Option<&str>,
    last_modified: Option<&str>,
) -> bool {
    let other_date = matches!(
        (known.last_modified.as_deref(), last_modified),
        (Some(a), Some(b)) if !same_date(a, b)
    );
    let other_etag = matches!(
        (strong_etag(known.etag.as_deref()), strong_etag(etag)),
        (Some(a), Some(b)) if a != b
    );
    other_date || other_etag
}

/// `bytes 5-9/100` as (5, Some(100)); a `*` total is `None`.
pub(crate) fn parse_content_range(value: &str) -> Option<(u64, Option<u64>)> {
    let spec = value.trim().strip_prefix("bytes")?.trim_start();
    let (range, total) = spec.split_once('/')?;
    let start = range.split_once('-')?.0.trim().parse().ok()?;
    let total = match total.trim() {
        "*" => None,
        t => Some(t.parse().ok()?),
    };
    Some((start, total))
}

/// A package on an HTTP(S) origin, readable by byte range.
pub struct RemoteSource {
    url: String,
    total_size: u64,
    /// What the probe said identifies this revision of the file.
    validators: OriginValidators,
    /// The origin honoured `If-Range` at least once.
    validator_honoured: std::sync::atomic::AtomicBool,
    /// Every 206 so far carried the probe's date and strong ETag, or none: its nodes agree, so a
    /// date that differs later can mean a change (rule 3 of [`judge_whole_answer`]).
    validators_consistent: std::sync::atomic::AtomicBool,
    /// The file's first bytes (up to [`HEAD_SAMPLE`]) as first read, to compare a 200 with.
    head_sample: std::sync::OnceLock<Vec<u8>>,
    /// Its `If-Range` turned out to be unusable (an ETag per response, say): not sent any more.
    validator_off: std::sync::atomic::AtomicBool,
    /// The file changed: every later read fails at once, with the reason.
    origin_changed: std::sync::atomic::AtomicBool,
    /// Why the last piece that gave up did, when the link stopped giving the file without
    /// changing (expired, a web page, no more ranges). Cleared by the next read that delivers.
    link_trouble: Mutex<Option<LinkTrouble>>,
    window_bytes: u64,
    parallelism: usize,
    max_windows: usize,
    /// LRU ring of `(window index, bytes)`, most recently used at the back.
    cache: Mutex<VecDeque<(u64, Arc<Vec<u8>>)>>,
    /// Windows to fetch ahead of demand; see DEFAULT_READAHEAD_WINDOWS.
    readahead: u64,
    /// Work-queue chunk size; see `chunk_ranges`.
    chunk_bytes: u64,
    /// Rotate a connection when it is this many times slower than the best
    /// connection seen on this origin. 0 disables rotation.
    rotate_disparity: u64,
    /// Live connection count, adjusted after each window by
    /// `adapt_parallelism`. Starts at `parallelism` and moves within
    /// `1..=max_parallelism`.
    ///
    /// A fixed count cannot be right for both ends of the range we see: a
    /// local origin saturates at a handful, while a distant one measured
    /// 525 kB/s PER CONNECTION, where throughput simply scales with how many
    /// we open. Rather than guess, measure — and the ramp also answers a
    /// question the logs could not, namely whether a slow origin is limiting
    /// each connection or the client as a whole.
    active: AtomicUsize,
    /// Ceiling for the ramp.
    max_parallelism: usize,
    /// Aggregate MB/s of the previous window, for the improve/regress test.
    last_window_mbps: Mutex<f64>,
    /// Requests in flight across EVERY window being fetched at once.
    ///
    /// Readahead fetches a window on its own thread, so without a global
    /// bound a horizon of 4 windows at 8 connections each would put 32
    /// requests on the origin at once — and with the ramp on top, more. This
    /// permit pool keeps concurrent requests at `active` however many windows
    /// are in flight, which is what makes a deeper horizon safe: it removes
    /// the idle time between windows without leaning harder on the origin.
    ///
    /// It bounds CONCURRENCY, not sockets opened over time: each worker holds
    /// its own agent, so a socket may be closed and reopened underneath. An
    /// early version of the test asserted on cumulative sockets and was
    /// flaky — it passed alone and failed in a full run.
    in_flight: Mutex<usize>,
    in_flight_freed: std::sync::Condvar,
    /// Whether TLS certificate verification is skipped for this source.
    pub(crate) insecure_tls: bool,
    /// Best single-connection throughput observed so far, in kB/s. Rotation
    /// is judged against this rather than a fixed number, so it fires when an
    /// origin plays favourites and stays quiet when it throttles everyone.
    best_conn_kbps: AtomicU64,
    /// One agent per worker slot, kept ACROSS windows.
    ///
    /// These two requirements pull against each other and both matter:
    /// connections must survive from one window to the next (otherwise every
    /// chunk pays a fresh handshake and TCP slow-start), but a worker must
    /// also be able to discard a connection an origin has throttled. A shared
    /// pool cannot do the second, and a per-window agent cannot do the first.
    /// A per-worker agent that outlives the window does both.
    worker_agents: Vec<Mutex<ureq::Agent>>,
    /// Serialises cache misses. Without it two concurrent BGFT requests that
    /// miss the same window each fetch it, doubling origin traffic and peak
    /// memory. Window fetches are internally parallel, so serialising misses
    /// costs no throughput on the sequential access pattern BGFT actually has.
    fetch_lock: Mutex<()>,
    /// Window indices a readahead thread is currently fetching. Stops several
    /// console requests that land inside one window from each spawning their
    /// own thread for the same next window.
    prefetching: Mutex<HashSet<u64>>,
    /// Cumulative origin bytes fetched and nanoseconds spent fetching them.
    /// Kept so the install status can report the DOWNLOAD leg's speed next to
    /// the console leg's, instead of one blended number that hides which of
    /// the two is actually slow.
    origin_bytes: AtomicU64,
    origin_nanos: AtomicU64,
    /// Asked before every request and during every wait: true once the job this source feeds
    /// was cancelled. Without it a fetch outlives its cancel for as long as the origin keeps
    /// answering 429/503 (up to `PIECE_MAX_ATTEMPTS` waits of `RATE_LIMIT_MAX_WAIT` a piece).
    stop: Option<StopCheck>,
    /// Set by [`RemoteSource::stop`]: the same, for an owner that holds the source itself.
    stop_now: std::sync::atomic::AtomicBool,
    /// Optional caller-supplied HTTP headers (such as `User-Agent`, `Referer`, `Cookie`) sent on
    /// every origin request. Already validated by [`sanitize_custom_headers`].
    extra_headers: Vec<(String, String)>,
}

/// Maximum number of custom HTTP headers accepted on a single download link.
const MAX_CUSTOM_HEADERS: usize = 32;
/// Maximum byte length of a single custom HTTP header value.
const MAX_CUSTOM_HEADER_VALUE: usize = 8192;

/// Validates and normalises caller-supplied HTTP headers for a link download.
///
/// Transport-managed headers (`Host`, `Range`, `If-Range`, `Content-Length`,
/// `Transfer-Encoding`, `Connection`, `Accept-Encoding`) are silently ignored so the ranged
/// fetcher keeps control over framing and byte ranges. Control characters and malformed header
/// names are rejected.
pub fn sanitize_custom_headers(
    raw: &std::collections::BTreeMap<String, String>,
) -> Result<Vec<(String, String)>, String> {
    if raw.len() > MAX_CUSTOM_HEADERS {
        return Err(format!(
            "at most {MAX_CUSTOM_HEADERS} custom headers are allowed per link"
        ));
    }
    let mut out = Vec::with_capacity(raw.len());
    for (k, v) in raw {
        let name = k.trim();
        let val = v.trim();
        if name.is_empty()
            || !name.bytes().all(|b| {
                b.is_ascii_alphanumeric()
                    || matches!(
                        b,
                        b'!' | b'#'
                            | b'$'
                            | b'%'
                            | b'&'
                            | b'\''
                            | b'*'
                            | b'+'
                            | b'-'
                            | b'.'
                            | b'^'
                            | b'_'
                            | b'`'
                            | b'|'
                            | b'~'
                    )
            })
        {
            return Err(format!("invalid HTTP header name: {name:?}"));
        }
        if val.len() > MAX_CUSTOM_HEADER_VALUE {
            return Err(format!("HTTP header {name} is too long"));
        }
        if val.bytes().any(|b| b == b'\r' || b == b'\n' || b == 0) {
            return Err(format!("HTTP header {name} contains control characters"));
        }
        if matches!(
            name.to_ascii_lowercase().as_str(),
            "host"
                | "range"
                | "if-range"
                | "content-length"
                | "transfer-encoding"
                | "connection"
                | "accept-encoding"
        ) {
            continue;
        }
        out.push((name.to_string(), val.to_string()));
    }
    Ok(out)
}

/// Applies caller-supplied headers onto a `ureq` GET request, keeping the default `"ps5upload"`
/// `User-Agent` when the caller did not supply one.
pub(crate) fn apply_custom_headers(
    mut req: ureq::RequestBuilder<ureq::typestate::WithoutBody>,
    headers: &[(String, String)],
) -> ureq::RequestBuilder<ureq::typestate::WithoutBody> {
    let has_ua = headers
        .iter()
        .any(|(k, _)| k.eq_ignore_ascii_case("user-agent"));
    if !has_ua {
        req = req.header("User-Agent", "ps5upload");
    }
    for (k, v) in headers {
        req = req.header(k.as_str(), v.as_str());
    }
    req
}

/// See `RemoteSource::stop`.
type StopCheck = Box<dyn Fn() -> bool + Send + Sync>;

/// What a fetch that was stopped fails with.
const FETCH_STOPPED: &str = "the download was cancelled";
/// How often a wait looks at the stop check.
const STOP_POLL: Duration = Duration::from_millis(100);

/// Holds one slot in `RemoteSource::in_flight` until dropped.
struct ConnectionPermit<'a> {
    src: &'a RemoteSource,
}

impl Drop for ConnectionPermit<'_> {
    fn drop(&mut self) {
        let mut n = self.src.in_flight.lock().unwrap_or_else(|e| e.into_inner());
        *n = n.saturating_sub(1);
        // One waiter is enough: each release frees exactly one slot.
        self.src.in_flight_freed.notify_one();
    }
}

/// Why one ranged GET did not deliver.
///
/// `RateLimited` is separate because it needs the opposite response to every
/// other failure: waiting longer, not retrying sooner, and not counting
/// against the no-progress budget. Hosts that serve large files commonly
/// answer a burst of parallel range requests with 429 or 503, and treating
/// that as a dead connection turns a short pause into a failed install.
#[derive(Debug)]
enum FetchErr {
    /// Host asked us to slow down; carries its `Retry-After` when given.
    RateLimited {
        status: u16,
        retry_after: Option<Duration>,
    },
    /// The origin no longer serves the revision this source started on.
    OriginChanged,
    /// The link stopped giving the file, without evidence that the file changed.
    Trouble(LinkTrouble),
    Other(String),
}

impl std::fmt::Display for FetchErr {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            FetchErr::RateLimited {
                status,
                retry_after,
            } => write!(
                f,
                "origin rate-limited us ({status}{})",
                match retry_after {
                    Some(d) => format!(", Retry-After {}s", d.as_secs()),
                    None => String::new(),
                }
            ),
            FetchErr::OriginChanged => write!(f, "{ORIGIN_CHANGED}"),
            FetchErr::Trouble(t) => write!(f, "{t}"),
            FetchErr::Other(m) => write!(f, "{m}"),
        }
    }
}

/// `Retry-After` is either seconds or an HTTP date; we honour the seconds
/// form and ignore the date form rather than pull in a date parser for it.
fn retry_after_of(resp: &ureq::http::Response<ureq::Body>) -> Option<Duration> {
    resp.headers()
        .get("retry-after")?
        .to_str()
        .ok()?
        .trim()
        .parse::<u64>()
        .ok()
        .map(Duration::from_secs)
}

/// Per-piece evidence for one ranged GET, gathered so a slow link install can
/// be diagnosed from a bug report instead of guessed at.
///
/// The field that matters most is not here but derived from these across a
/// window: `sum(took) / window_elapsed`. With N pieces fetched concurrently
/// that ratio approaches N; if it sits near 1 the pieces are effectively
/// SERIALISED, which looks identical from the outside but wants the opposite
/// fix (more connections, not more bandwidth).
#[derive(Debug, Default, Clone, Copy)]
struct PieceStat {
    bytes: u64,
    took: Duration,
    /// Time to first byte of the FIRST attempt — the origin's answer latency,
    /// as distinct from how fast it then sends.
    first_ttfb: Option<Duration>,
    /// Total GETs issued, including resumes after a short read.
    attempts: u32,
    /// Worst consecutive run of zero-progress attempts.
    stalls: u32,
    /// Times the origin closed before sending the whole range.
    short_reads: u32,
    /// Milliseconds spent asleep in retry backoff, previously invisible.
    backoff_ms: u64,
    /// Connections this worker discarded and reopened because the origin was
    /// throttling them. Worth seeing in a bug report: it says whether the
    /// rotation is firing and whether it is helping.
    rotations: u32,
    /// Times the origin answered 429/503. Distinct from `stalls`: it means
    /// the host is healthy and deliberately pacing us, which is worth seeing
    /// in a bug report because it changes the advice (fewer connections, not
    /// more).
    rate_limited: u32,
}

impl PieceStat {
    /// Fold one chunk's result into this worker's running total. `took` is
    /// set by the worker from its own wall clock, not summed, so
    /// `per_conn_kBps` stays "what this single connection achieved".
    fn merge(&mut self, other: &PieceStat) {
        self.bytes += other.bytes;
        if let Some(t) = other.first_ttfb {
            self.record_ttfb(t);
        }
        self.attempts += other.attempts;
        self.stalls = self.stalls.max(other.stalls);
        self.short_reads += other.short_reads;
        self.backoff_ms += other.backoff_ms;
        self.rate_limited += other.rate_limited;
        self.rotations += other.rotations;
    }

    fn record_ttfb(&mut self, ttfb: Duration) {
        if self.first_ttfb.is_none() {
            self.first_ttfb = Some(ttfb);
        }
    }
}

/// `parallelism` is the number of connections a single window fetch opens at
/// once, and the pool must be sized to keep all of them.
///
/// ureq defaults to `max_idle_connections_per_host: 3`. We open 8. So five of
/// every eight connections were dropped after each window and rebuilt for the
/// next one: a fresh TCP and TLS handshake, then TCP slow-start from zero, to
/// move only 4 MiB before being thrown away again. On a long path that is
/// most of the transfer spent ramping up and none of it at speed, which is
/// the shape of the 1.9 MB/s reports — a browser or download manager holds
/// its connections open and never pays this.
/// What a link without byte ranges is told where the file must be read at an offset.
pub const NO_RANGES: &str = "the server sends this file only whole, from the start (it does not \
     support byte ranges), so it cannot be passed straight to the PS5. Choose \"This computer \
     saves the whole package, then installs it\", or save the file to a PS5 folder.";

/// The agent for one whole-file download ([`RemoteSource::open_whole`]): [`build_agent`]
/// without the limit on the whole request, which a large file would always exceed.
fn build_agent_whole(insecure_tls: bool) -> ureq::Agent {
    build_agent_with(
        1,
        insecure_tls,
        links_are_guarded().then_some(link_target_refused),
        true,
    )
}

pub(crate) fn build_agent(parallelism: usize, insecure_tls: bool) -> ureq::Agent {
    build_agent_guarded(
        parallelism,
        insecure_tls,
        links_are_guarded().then_some(link_target_refused),
    )
}

/// Whether link fetches are kept away from this machine and its link-local neighbours. Only when
/// the API is open beyond this computer (PS5UPLOAD_ALLOW_IP): the engine then fetches what other
/// machines name and reports what it found, which must not reach what only it can see (itself, a
/// cloud metadata address). On a loopback-only engine the one asking is on this computer anyway,
/// and a link to a server on it is a real use. A LAN server stays allowed either way.
/// PS5UPLOAD_ALLOW_LOCAL_LINKS=1 opts out.
fn links_are_guarded() -> bool {
    !crate::pkg_install::parse_allow_ips_env().is_empty()
        && std::env::var("PS5UPLOAD_ALLOW_LOCAL_LINKS").as_deref() != Ok("1")
}

/// The addresses a guarded fetch does not connect to: this machine, the unspecified address,
/// link-local (169.254.169.254 is where clouds answer with credentials) and multicast.
fn link_target_refused(addr: std::net::SocketAddr) -> bool {
    use std::net::IpAddr;
    match addr.ip().to_canonical() {
        IpAddr::V4(ip) => {
            ip.is_loopback()
                || ip.is_unspecified()
                || ip.is_link_local()
                || ip.is_multicast()
                || ip.is_broadcast()
        }
        IpAddr::V6(ip) => {
            ip.is_loopback()
                || ip.is_unspecified()
                || ip.is_multicast()
                || (ip.segments()[0] & 0xffc0) == 0xfe80
        }
    }
}

/// Whether a request to `uri` goes through the configured proxy. A host in NO_PROXY is connected to
/// directly though a proxy is set, so a check of the addresses must not be left out for it.
pub(crate) fn goes_through_proxy(config: &ureq::config::Config, uri: &ureq::http::Uri) -> bool {
    config.proxy().is_some_and(|p| !p.is_no_proxy(uri))
}

/// Name resolution that drops refused addresses. At this level it covers every hop of a redirect
/// and a name that resolves differently the second time, which a check of the URL up front cannot.
#[derive(Debug)]
struct GuardedResolver {
    inner: ureq::unversioned::resolver::DefaultResolver,
    refused: fn(std::net::SocketAddr) -> bool,
}

impl ureq::unversioned::resolver::Resolver for GuardedResolver {
    fn resolve(
        &self,
        uri: &ureq::http::Uri,
        config: &ureq::config::Config,
        timeout: ureq::unversioned::transport::NextTimeout,
    ) -> Result<ureq::unversioned::resolver::ResolvedSocketAddrs, ureq::Error> {
        let found = self.inner.resolve(uri, config, timeout)?;
        // Through a proxy it is the proxy that connects, which the operator chose.
        if goes_through_proxy(config, uri) {
            return Ok(found);
        }
        let mut kept = self.empty();
        for addr in found.iter().filter(|a| !(self.refused)(**a)) {
            kept.push(*addr);
        }
        if kept.is_empty() {
            return Err(ureq::Error::Io(std::io::Error::new(
                std::io::ErrorKind::PermissionDenied,
                "this engine is open to the network, so it does not fetch links to its own \
                 machine or to link-local addresses. Use the server's LAN address, or set \
                 PS5UPLOAD_ALLOW_LOCAL_LINKS=1",
            )));
        }
        Ok(kept)
    }
}

fn build_agent_guarded(
    parallelism: usize,
    insecure_tls: bool,
    refused: Option<fn(std::net::SocketAddr) -> bool>,
) -> ureq::Agent {
    build_agent_with(parallelism, insecure_tls, refused, false)
}

/// How many redirects a link fetch follows before it gives up.
pub(crate) const LINK_MAX_REDIRECTS: u32 = 10;

/// The probe's words for a fetch that did not get an answer.
fn unreachable_message(e: &ureq::Error) -> String {
    match e {
        ureq::Error::TooManyRedirects => format!(
            "the link redirects more than {LINK_MAX_REDIRECTS} times without reaching a file"
        ),
        // It can quote where a redirect led, with the key of a signed link.
        e => {
            ps5upload_core::secret_text::log_line(&format!("could not reach the package URL: {e}"))
                .into_owned()
        }
    }
}

fn build_agent_with(
    parallelism: usize,
    insecure_tls: bool,
    refused: Option<fn(std::net::SocketAddr) -> bool>,
    whole: bool,
) -> ureq::Agent {
    let keep = parallelism.max(1);
    let builder = ureq::Agent::config_builder();
    // A ranged piece is bounded as a whole; a whole file only per read and to its first byte.
    let builder = if whole {
        builder
            .timeout_connect(Some(Duration::from_secs(30)))
            .timeout_recv_response(Some(PIECE_TIMEOUT))
            .timeout_per_read(Some(PIECE_TIMEOUT))
    } else {
        builder.timeout_global(Some(PIECE_TIMEOUT))
    };
    let config = builder
        // Certificate verification stays ON unless the caller asked for it to
        // be skipped, per install. With it off, a machine between us and the
        // origin can substitute the package, so this is never a global
        // setting and never a default. Same switch as `curl -k`, and it
        // exists for the same reasons: self-hosted origins, self-signed
        // certificates, and hosts whose certificate has expired.
        .tls_config(
            ureq::tls::TlsConfig::builder()
                .disable_verification(insecure_tls)
                .build(),
        )
        // Read the status ourselves. With ureq's default, a 429 arrives as an
        // opaque error string and is indistinguishable from a dead socket —
        // so it was retried four times in a second and then failed the whole
        // install, instead of waiting the moment the host asked for.
        .http_status_as_error(false)
        // A release download is a redirect to a signed, short-lived storage URL (GitHub sends
        // one of ~1000 characters): every request follows it, ranges and all, and a loop ends.
        .max_redirects(LINK_MAX_REDIRECTS)
        .max_idle_connections_per_host(keep)
        .max_idle_connections(keep.saturating_mul(2).max(10))
        .build();
    match refused {
        None => ureq::Agent::new_with_config(config),
        Some(refused) => ureq::Agent::with_parts(
            config,
            ureq::unversioned::transport::DefaultConnector::default(),
            GuardedResolver {
                inner: Default::default(),
                refused,
            },
        ),
    }
}

/// `bytes 0-0/12345` → `12345`. A `*` total (unknown length) is rejected: the
/// console must be told a real `Content-Range` total or the install cannot be
/// sized.
fn total_from_content_range(value: &str) -> Option<u64> {
    let (_, total) = value.rsplit_once('/')?;
    total.trim().parse::<u64>().ok().filter(|t| *t > 0)
}

/// Deliberately omits the URL: an install link can carry a signed query token
/// and this type is reachable from `InstallSession`'s derived `Debug`, which
/// the engine logs. Only the shape of the transfer is printed.
impl std::fmt::Debug for RemoteSource {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("RemoteSource")
            .field("total_size", &self.total_size)
            .field("window_bytes", &self.window_bytes)
            .field("parallelism", &self.parallelism)
            .field("max_windows", &self.max_windows)
            .finish_non_exhaustive()
    }
}

impl RemoteSource {
    /// Establish the package's size and that the origin honours byte ranges.
    ///
    /// Probes with `Range: bytes=0-0` rather than `HEAD`: plenty of file hosts
    /// and CDNs answer `HEAD` with a wrong length, a redirect to an HTML
    /// landing page, or a 405, and a one-byte GET proves the exact thing we
    /// depend on — that ranged reads work and report a total.
    /// Able to skip certificate verification, because the caller's choice
    /// has to reach BOTH legs of one install.
    ///
    /// The probe used to verify unconditionally, on the reasoning that a
    /// caller opts out "for the download". That made the user-facing option
    /// dead on arrival: the probe runs FIRST, so a self-signed origin failed
    /// here and the download it was meant to govern was never reached.
    /// Hardware-checked against a self-signed origin — with the box ticked,
    /// the install still ended at `invalid peer certificate`.
    ///
    /// The choice belongs to the same install either way, so both legs honour
    /// it. Verification stays on unless the caller explicitly asks.
    pub fn probe_with_options(url: &str, insecure_tls: bool) -> Result<RemoteProbe, String> {
        let probe = Self::probe_any(url, insecure_tls)?;
        if !probe.ranges {
            return Err(NO_RANGES.to_string());
        }
        Ok(probe)
    }

    /// As [`Self::probe_with_options`], but an origin that sends the file only whole (200 to
    /// the ranged request, with its size) is answered with `ranges: false` instead of refused:
    /// what reads the file in order from the start can still use it.
    pub fn probe_any(url: &str, insecure_tls: bool) -> Result<RemoteProbe, String> {
        Self::probe_any_with_headers(url, insecure_tls, &[])
    }

    /// As [`Self::probe_any`], sending caller-supplied HTTP headers (such as `Referer`, `Cookie`,
    /// or `User-Agent`) on the probe request.
    pub fn probe_any_with_headers(
        url: &str,
        insecure_tls: bool,
        headers: &[(String, String)],
    ) -> Result<RemoteProbe, String> {
        // A single one-byte GET; one pooled connection is all it can use.
        let agent = build_agent(1, insecure_tls);
        let probe_started = std::time::Instant::now();
        let resp = apply_custom_headers(agent.get(url), headers)
            .header("Range", "bytes=0-0")
            .call()
            .map_err(|e| unreachable_message(&e))?;
        let round_trip = probe_started.elapsed();
        let final_url = {
            use ureq::ResponseExt;
            resp.get_uri().to_string()
        };

        // Who is on the other end, and how far away.
        //
        // Three bug reports could each say the download was slow and none
        // could say WHY, because nothing recorded the origin or the distance
        // to it. A per-connection rate is meaningless without them: 525 kB/s
        // is a throttle if the host is next door and simple arithmetic if the
        // round trip is 125 ms, and those want opposite fixes.
        //
        // The HOST only — never the path or query, which carry signed tokens
        // on most download links. `Server`/`Via`/`CF-Ray` say whether a CDN is
        // in front, which is what decides who is doing the limiting.
        let host = log_host(url);
        let hdr = |name: &str| {
            resp.headers()
                .get(name)
                .and_then(|v| v.to_str().ok())
                .unwrap_or("-")
                .to_string()
        };
        crate::log_info!(
            "url-install origin: host={} round_trip_ms={} server={} via={} cf_ray={} accept_ranges={}",
            host,
            round_trip.as_millis(),
            hdr("server"),
            hdr("via"),
            hdr("cf-ray"),
            hdr("accept-ranges"),
        );

        let status = resp.status().as_u16();
        let total_size = match status {
            206 => {
                let content_range = resp
                    .headers()
                    .get("content-range")
                    .and_then(|v| v.to_str().ok())
                    .ok_or_else(|| {
                        "the server sent no Content-Range for a range request".to_string()
                    })?;
                total_from_content_range(content_range).ok_or_else(|| {
                    format!("the server sent an unusable Content-Range ({content_range})")
                })?
            }
            // The whole file, whatever was asked for. Usable in order when it says how long
            // it is; the body is dropped here unread (the connection with it).
            200 => resp
                .headers()
                .get("content-length")
                .and_then(|v| v.to_str().ok())
                .and_then(|v| v.trim().parse::<u64>().ok())
                .filter(|t| *t > 0)
                .ok_or_else(|| {
                    "the server sends this file only whole and does not say how big it is, \
                     so it cannot be downloaded here. Download it in a browser and use the \
                     file instead."
                        .to_string()
                })?,
            _ => {
                return Err(format!(
                    "the server answered {status} instead of sending the file. The link is \
                     wrong, has expired, or needs a login; share/preview pages usually do \
                     not work."
                ));
            }
        };

        let validator = |name: &str| {
            resp.headers()
                .get(name)
                .and_then(|v| v.to_str().ok())
                .map(str::to_string)
        };
        Ok(RemoteProbe {
            total_size,
            // Where the link ended up says more than the link itself (a share link, a redirect).
            filename: crate::link::name_from_response(
                validator("content-disposition").as_deref(),
                &final_url,
            ),
            etag: validator("etag"),
            last_modified: validator("last-modified"),
            ranges: status == 206,
        })
    }

    /// The whole file on one connection, from its first byte: for an origin without byte
    /// ranges. Returns the body and the length the origin announced for it. No overall
    /// time limit (a package takes as long as it takes); a connection that delivers nothing
    /// for [`PIECE_TIMEOUT`] fails the read.
    pub fn open_whole(
        url: &str,
        insecure_tls: bool,
    ) -> io::Result<(Box<dyn Read + Send>, Option<u64>)> {
        Self::open_whole_with_headers(url, insecure_tls, &[])
    }

    /// As [`Self::open_whole`], sending caller-supplied HTTP headers on the GET request.
    pub fn open_whole_with_headers(
        url: &str,
        insecure_tls: bool,
        headers: &[(String, String)],
    ) -> io::Result<(Box<dyn Read + Send>, Option<u64>)> {
        let agent = build_agent_whole(insecure_tls);
        let resp = apply_custom_headers(agent.get(url), headers)
            .call()
            .map_err(|e| io::Error::other(format!("could not reach the link: {e}")))?;
        let status = resp.status().as_u16();
        if status != 200 {
            return Err(io::Error::other(format!(
                "the server answered {status} instead of sending the file"
            )));
        }
        let len = resp
            .headers()
            .get("content-length")
            .and_then(|v| v.to_str().ok())
            .and_then(|v| v.trim().parse::<u64>().ok());
        Ok((Box::new(resp.into_body().into_reader()), len))
    }

    /// Verifying constructor. Only the tests use it — the install path always
    /// goes through `new_with_options`, because it always has an explicit
    /// answer for whether the user asked to skip certificate checks.
    #[cfg(test)]
    pub fn new(url: String, total_size: u64) -> Self {
        Self::new_with_options(url, total_size, false)
    }

    /// As `new`, but `insecure_tls` skips certificate verification for every
    /// request this source makes. Off is the only safe default; see
    /// `build_agent`.
    pub fn new_with_options(url: String, total_size: u64, insecure_tls: bool) -> Self {
        let window_bytes =
            env_u64("PS5UPLOAD_URL_WINDOW_MB", DEFAULT_WINDOW_MB, 1, 512) * 1024 * 1024;
        // PS5UPLOAD_URL_THREADS pins the count: if a user sets it, the ramp
        // is disabled and the number is honoured exactly. Unset, we start at
        // the old default and adapt up to MAX_PARALLELISM.
        let pinned = std::env::var("PS5UPLOAD_URL_THREADS").is_ok();
        let parallelism =
            env_u64("PS5UPLOAD_URL_THREADS", DEFAULT_PARALLELISM as u64, 1, 32) as usize;
        let max_parallelism = if pinned { parallelism } else { MAX_PARALLELISM };
        let readahead = env_u64("PS5UPLOAD_URL_READAHEAD", DEFAULT_READAHEAD_WINDOWS, 1, 8);
        let chunk_bytes = env_u64("PS5UPLOAD_URL_CHUNK_MB", DEFAULT_CHUNK_MB, 1, 64) * 1024 * 1024;
        // 0 disables rotation entirely.
        let rotate_disparity =
            env_u64("PS5UPLOAD_URL_ROTATE_DISPARITY", ROTATE_DISPARITY, 0, 1_000);
        let cache_pinned = std::env::var("PS5UPLOAD_URL_CACHE_WINDOWS").is_ok();
        let mut max_windows = env_u64(
            "PS5UPLOAD_URL_CACHE_WINDOWS",
            DEFAULT_CACHE_WINDOWS as u64,
            1,
            64,
        ) as usize;
        // The cache must be able to hold everything in flight at once, or a
        // window is evicted before the reader that asked for it gets to use
        // it -- and the next reader faults it in AGAIN. At the defaults
        // (readahead 3, cache 4) there was no slack at all: the readahead
        // windows plus the one being served exactly filled the cache, so the
        // console's second BGFT connection evicted live entries.
        //
        // Measured on a 101 GiB install: 2530 window fetches delivered only
        // 400 distinct windows, a 6.3x origin amplification, with single
        // windows re-fetched 12 times in 1.5 s. That is invisible on a local
        // origin (the re-reads come from the page cache) and ruinous on the
        // slow or metered origin this mode exists to serve.
        //
        // +3 covers the window being served, the one being read, and slack
        // for a second console connection. An explicit env override still
        // wins, so the memory ceiling stays in the operator's hands.
        if !cache_pinned {
            max_windows = max_windows.max(readahead as usize + 3);
        }
        Self {
            url,
            total_size,
            validators: OriginValidators::default(),
            validator_honoured: std::sync::atomic::AtomicBool::new(false),
            validators_consistent: std::sync::atomic::AtomicBool::new(true),
            head_sample: std::sync::OnceLock::new(),
            validator_off: std::sync::atomic::AtomicBool::new(false),
            origin_changed: std::sync::atomic::AtomicBool::new(false),
            link_trouble: Mutex::new(None),
            window_bytes,
            parallelism,
            active: AtomicUsize::new(parallelism.max(1)),
            max_parallelism,
            last_window_mbps: Mutex::new(0.0),
            in_flight: Mutex::new(0),
            in_flight_freed: std::sync::Condvar::new(),
            readahead,
            chunk_bytes,
            rotate_disparity,
            best_conn_kbps: AtomicU64::new(0),
            // Sized to the CEILING, not the starting count: the ramp indexes
            // this by worker slot and must never run off the end.
            worker_agents: (0..max_parallelism.max(parallelism).max(1))
                .map(|_| Mutex::new(build_agent(1, insecure_tls)))
                .collect(),
            insecure_tls,
            max_windows,
            cache: Mutex::new(VecDeque::new()),
            fetch_lock: Mutex::new(()),
            prefetching: Mutex::new(HashSet::new()),
            origin_bytes: AtomicU64::new(0),
            origin_nanos: AtomicU64::new(0),
            stop: None,
            stop_now: std::sync::atomic::AtomicBool::new(false),
            extra_headers: Vec::new(),
        }
    }

    /// Attach caller-supplied HTTP headers (validated by [`sanitize_custom_headers`]) to every
    /// ranged GET this source issues.
    pub fn with_headers(mut self, headers: Vec<(String, String)>) -> Self {
        self.extra_headers = headers;
        self
    }

    /// Give up every fetch in hand (a body being served, the windows read ahead) and refuse
    /// later ones: the job this source fed was stopped.
    pub fn stop(&self) {
        self.stop_now.store(true, Ordering::Relaxed);
    }

    /// Give up the fetch in hand, and refuse later ones, once `stop` answers true.
    pub fn with_stop(mut self, stop: impl Fn() -> bool + Send + Sync + 'static) -> Self {
        self.stop = Some(Box::new(stop));
        self
    }

    pub(crate) fn stopped(&self) -> bool {
        self.stop_now.load(Ordering::Relaxed) || self.stop.as_ref().is_some_and(|stop| stop())
    }

    /// Sleep for `wait`, waking early when stopped. False when it was stopped.
    fn sleep_unless_stopped(&self, wait: Duration) -> bool {
        let until = std::time::Instant::now() + wait;
        loop {
            if self.stopped() {
                return false;
            }
            let left = until.saturating_duration_since(std::time::Instant::now());
            if left.is_zero() {
                return true;
            }
            std::thread::sleep(left.min(STOP_POLL));
        }
    }

    /// Every request from here on asks for this revision of the file.
    pub fn with_validators(mut self, validators: OriginValidators) -> Self {
        self.validators = validators;
        self
    }

    /// The file behind the link is no longer the one this source started on. Every read fails from
    /// then on.
    pub fn origin_changed(&self) -> bool {
        self.origin_changed.load(Ordering::Relaxed)
    }

    /// Why the link stopped giving the file, when a read gave up on that and none has delivered
    /// since: an expired link or a web page in its place, or no more byte ranges. Not a change of
    /// the file (see [`Self::origin_changed`]).
    pub fn link_trouble(&self) -> Option<LinkTrouble> {
        *self.link_trouble.lock().unwrap_or_else(|e| e.into_inner())
    }

    fn set_link_trouble(&self, trouble: Option<LinkTrouble>) {
        *self.link_trouble.lock().unwrap_or_else(|e| e.into_inner()) = trouble;
    }

    /// Read `[start, end]` inclusive. Blocking: call from `spawn_blocking`.
    pub fn read_range(&self, start: u64, end: u64) -> std::io::Result<Vec<u8>> {
        if self.origin_changed() {
            return Err(std::io::Error::other(ORIGIN_CHANGED));
        }
        if self.total_size == 0 || start >= self.total_size || end < start {
            return Err(std::io::Error::new(
                std::io::ErrorKind::InvalidInput,
                format!(
                    "range {start}-{end} is outside the remote package (size {})",
                    self.total_size
                ),
            ));
        }
        let end = end.min(self.total_size - 1);
        let want = usize::try_from(end - start + 1).map_err(|_| {
            std::io::Error::new(
                std::io::ErrorKind::InvalidInput,
                "range too large for usize",
            )
        })?;

        let mut out = Vec::with_capacity(want);
        let mut cursor = start;
        while cursor <= end {
            let idx = cursor / self.window_bytes;
            let window = self.window(idx)?;
            let w_start = idx * self.window_bytes;
            let offset = usize::try_from(cursor - w_start).unwrap_or(usize::MAX);
            if offset >= window.len() {
                return Err(std::io::Error::new(
                    std::io::ErrorKind::UnexpectedEof,
                    format!("remote window {idx} is shorter than expected"),
                ));
            }
            let take = ((end - cursor + 1) as usize).min(window.len() - offset);
            out.extend_from_slice(&window[offset..offset + take]);
            cursor += take as u64;
        }
        Ok(out)
    }

    fn cache_get(&self, idx: u64) -> Option<Arc<Vec<u8>>> {
        let mut cache = self.cache.lock().unwrap_or_else(|e| e.into_inner());
        let pos = cache.iter().position(|(i, _)| *i == idx)?;
        // Touch: move to the back so the ring evicts genuinely cold windows.
        let entry = cache.remove(pos)?;
        let bytes = entry.1.clone();
        cache.push_back(entry);
        Some(bytes)
    }

    fn window(&self, idx: u64) -> std::io::Result<Arc<Vec<u8>>> {
        if let Some(bytes) = self.cache_get(idx) {
            return Ok(bytes);
        }
        let _miss = self.fetch_lock.lock().unwrap_or_else(|e| e.into_inner());
        // Another request may have faulted this window in while we queued.
        if let Some(bytes) = self.cache_get(idx) {
            return Ok(bytes);
        }
        let bytes = Arc::new(self.fetch_window(idx)?);
        {
            let mut cache = self.cache.lock().unwrap_or_else(|e| e.into_inner());
            cache.push_back((idx, bytes.clone()));
            while cache.len() > self.max_windows {
                cache.pop_front();
            }
        }
        Ok(bytes)
    }

    /// Start fetching the window after `offset` in the background, unless it is
    /// already cached or already in flight.
    ///
    /// Why this exists: `window()` is demand-driven, so without readahead the
    /// console blocks at every window boundary while a whole window is fetched,
    /// then drains it from RAM in a fraction of that time. The origin therefore
    /// never runs faster than the console consumes — reported from the field as
    /// a 1-3 MB/s install on a line that pulls 20-50 MB/s to disk, unchanged by
    /// any amount of rearranging WiFi and LAN, because none of that touches the
    /// stall. The existing parallelism only hides latency *within* a window; it
    /// never overlaps fetching with serving. One window of readahead does.
    ///
    /// Deliberately direction-agnostic. BGFT is not strictly sequential, but a
    /// window wasted after a backward seek is absorbed by the LRU ring, and
    /// tracking direction would cost more complexity than the occasional waste.
    ///
    /// An associated function rather than a method because it must clone the
    /// `Arc` for the thread, and `&Arc<Self>` is not a stable receiver type.
    pub fn prefetch_after(this: &Arc<Self>, offset: u64) {
        if this.total_size == 0 || this.window_bytes == 0 {
            return;
        }
        let here = offset / this.window_bytes;
        let last = (this.total_size - 1) / this.window_bytes;
        for step in 1..=this.readahead {
            let next = here + step;
            if next > last {
                return;
            }
            if this.cache_get(next).is_some() {
                continue;
            }
            {
                let mut inflight = this.prefetching.lock().unwrap_or_else(|e| e.into_inner());
                // `insert` is false when this window is already queued.
                if !inflight.insert(next) {
                    continue;
                }
            }
            let me = Arc::clone(this);
            std::thread::spawn(move || {
                // Errors are deliberately dropped: a failed readahead costs
                // nothing because the demand path refetches the window and
                // surfaces any real error to the caller then.
                let _ = me.window(next);
                let mut inflight = me.prefetching.lock().unwrap_or_else(|e| e.into_inner());
                inflight.remove(&next);
            });
        }
    }

    /// Read `[start, end]` inclusive and nothing around it, past the windows: for the few bytes
    /// a check compares, and for the rest of a window whose start is on the disk already.
    pub fn read_only(&self, start: u64, end: u64) -> std::io::Result<Vec<u8>> {
        if self.origin_changed() {
            return Err(std::io::Error::other(ORIGIN_CHANGED));
        }
        if start >= self.total_size || end < start {
            return Err(std::io::Error::new(
                std::io::ErrorKind::InvalidInput,
                format!(
                    "range {start}-{end} is outside the remote package (size {})",
                    self.total_size
                ),
            ));
        }
        let end = end.min(self.total_size - 1);
        self.fetch_span(start, end - start + 1)
    }

    /// Where the window that `offset` is in ends (past its last byte).
    pub fn window_end(&self, offset: u64) -> u64 {
        ((offset / self.window_bytes + 1) * self.window_bytes).min(self.total_size)
    }

    /// Fetch one aligned window.
    fn fetch_window(&self, idx: u64) -> std::io::Result<Vec<u8>> {
        let w_start = idx * self.window_bytes;
        if w_start >= self.total_size {
            return Err(std::io::Error::new(
                std::io::ErrorKind::UnexpectedEof,
                format!("remote window {idx} starts past the end of the package"),
            ));
        }
        self.fetch_span(w_start, self.window_bytes.min(self.total_size - w_start))
    }

    /// Fetch `w_len` bytes at `w_start` (inside the file) as `parallelism` contiguous pieces at
    /// once.
    fn fetch_span(&self, w_start: u64, w_len: u64) -> std::io::Result<Vec<u8>> {
        // Cut the window into many small chunks and let `parallelism` workers
        // PULL from a shared queue, rather than giving each worker one fixed
        // piece and waiting for all of them.
        //
        // Measured on a user's 157 GB link install: the origin serves some
        // connections at ~6.5 MB/s and throttles others to ~200 kB/s, and the
        // window's duration equalled the slowest piece's duration to within
        // 0.1% across 71 windows. The fast connection finished its 4 MiB in
        // about a second and then sat idle for twenty while the throttled one
        // ground on — so the install ran at 8x the slowest connection instead
        // of the sum of all of them. With a queue, a fast connection simply
        // takes more chunks.
        let chunks = self.chunk_ranges(w_start, w_len);
        // Time the origin leg. Without this there is NO way — from logs,
        // status or anything else — to tell whether a slow link install is
        // slow because the origin is slow or because the console is pulling
        // slowly, and the two want opposite fixes. A user reporting "my
        // browser downloads this at 30 MB/s but the install runs at 1 MB/s"
        // could not be answered without guessing; now the log says which leg
        // is the constraint.
        let fetch_started = std::time::Instant::now();

        let mut buf = vec![0u8; w_len as usize];
        // Disjoint &mut slice per chunk, so chunks land in place with no
        // reassembly and no per-chunk allocation. Queued back-to-front and
        // popped from the back, so they are still issued in file order.
        let mut queue: Vec<(u64, u64, &mut [u8])> = Vec::with_capacity(chunks.len());
        {
            let mut rest = buf.as_mut_slice();
            for (c_start, c_len) in &chunks {
                let (head, tail) = rest.split_at_mut(*c_len as usize);
                queue.push((*c_start, *c_len, head));
                rest = tail;
            }
        }
        queue.reverse();
        let queue = Mutex::new(queue);

        let workers = self
            .active
            .load(Ordering::Relaxed)
            .max(1)
            .min(chunks.len().max(1));
        // "Best" means best seen in THIS window, not ever. As a session-wide
        // high-water mark it never decayed, so one chunk served from the
        // origin's page cache (1.28 GB/s measured) left every later chunk
        // looking >4x slower than "best" for the rest of a multi-hour
        // download -- the disparity test was permanently true and the
        // fetcher rotated on nearly every chunk.
        self.best_conn_kbps.store(0, Ordering::Relaxed);
        let mut stats: Vec<PieceStat> = Vec::with_capacity(workers);
        let errors: Vec<String> = std::thread::scope(|scope| {
            let queue = &queue;
            let handles: Vec<_> = (0..workers)
                .map(|slot| {
                    scope.spawn(move || {
                        // One worker = one connection, taking chunks until the
                        // queue is empty. A throttled connection simply
                        // completes fewer of them.
                        let mut agg = PieceStat::default();
                        let started = std::time::Instant::now();
                        // This worker's own long-lived connection. Held for
                        // the window, then handed back so the next window
                        // reuses it rather than reconnecting.
                        let slot_lock = &self.worker_agents[slot % self.worker_agents.len()];
                        let mut agent = {
                            let g = slot_lock.lock().unwrap_or_else(|e| e.into_inner());
                            g.clone()
                        };
                        let mut rotations = 0u32;
                        loop {
                            let next = {
                                let mut q = queue.lock().unwrap_or_else(|e| e.into_inner());
                                q.pop()
                            };
                            let Some((c_start, c_len, dst)) = next else {
                                break;
                            };
                            let _permit = self.acquire_connection();
                            let stat = self.fetch_piece(&agent, c_start, c_len, dst)?;
                            drop(_permit);
                            let ms = stat.took.as_millis().max(1) as u64;
                            let kbps = stat.bytes / ms; // bytes/ms == kB/s
                            agg.merge(&stat);
                            let best = self
                                .best_conn_kbps
                                .fetch_max(kbps, Ordering::Relaxed)
                                .max(kbps);
                            // Only abandon a connection when a faster slot is
                            // KNOWN to exist on this origin: some hosts serve
                            // one connection quickly and throttle the rest, and
                            // reconnecting escapes the penalty. When a host
                            // throttles every connection alike there is nothing
                            // to escape to, and rotating just buys handshakes.
                            if self.rotate_disparity > 0
                                && kbps < ROTATE_GOOD_KBPS
                                && best >= ROTATE_MIN_BEST_KBPS
                                && kbps.saturating_mul(self.rotate_disparity) < best
                                && rotations < MAX_ROTATIONS_PER_WINDOW
                            {
                                rotations += 1;
                                agent = build_agent(1, self.insecure_tls);
                            }
                        }
                        if rotations > 0 {
                            // Publish the replacement so later windows use the
                            // fresh connection rather than the throttled one.
                            let mut g = slot_lock.lock().unwrap_or_else(|e| e.into_inner());
                            *g = agent.clone();
                        }
                        agg.rotations = rotations;
                        agg.took = started.elapsed();
                        Ok(agg)
                    })
                })
                .collect();
            handles
                .into_iter()
                .filter_map(|h| match h.join() {
                    Ok(Ok(stat)) => {
                        stats.push(stat);
                        None
                    }
                    Ok(Err(e)) => Some(e),
                    Err(_) => Some("a download worker panicked".to_string()),
                })
                .collect()
        });

        if let Some(first) = errors.first() {
            return Err(std::io::Error::other(format!(
                "remote fetch failed at offset {w_start}: {first}"
            )));
        }

        let took = fetch_started.elapsed();
        self.origin_bytes.fetch_add(w_len, Ordering::Relaxed);
        self.origin_nanos
            .fetch_add(took.as_nanos() as u64, Ordering::Relaxed);
        let mbps = if took.as_secs_f64() > 0.0 {
            (w_len as f64) / took.as_secs_f64() / 1_000_000.0
        } else {
            0.0
        };
        // Concurrency evidence. Each piece runs on its own thread, so if they
        // truly overlap the sum of their durations is ~N x the window's own
        // elapsed time. A ratio near 1 means they are serialising — the same
        // slow window, but caused by too few connections rather than too
        // little bandwidth, and fixed differently.
        let piece_ms_total: u64 = stats.iter().map(|p| p.took.as_millis() as u64).sum();
        let overlap = if took.as_millis() > 0 {
            piece_ms_total as f64 / took.as_millis() as f64
        } else {
            0.0
        };
        let slowest = stats.iter().map(|p| p.took.as_millis()).max().unwrap_or(0);
        let fastest = stats.iter().map(|p| p.took.as_millis()).min().unwrap_or(0);
        let ttfb_max = stats
            .iter()
            .filter_map(|p| p.first_ttfb)
            .map(|d| d.as_millis())
            .max()
            .unwrap_or(0);
        // Throughput of a SINGLE connection. If every piece lands near the
        // same figure while the window total stays low, the origin is capping
        // per connection and the answer is more connections; if this is
        // already high, the cap is the line itself and more connections will
        // not help. This is the figure that tells those two apart.
        let per_conn: Vec<u64> = stats
            .iter()
            .map(|p| {
                let ms = p.took.as_millis() as u64;
                p.bytes.checked_div(ms).unwrap_or(0)
            })
            .collect();
        let per_conn_min = per_conn.iter().copied().min().unwrap_or(0);
        let per_conn_max = per_conn.iter().copied().max().unwrap_or(0);
        let attempts: u32 = stats.iter().map(|p| p.attempts).sum();
        let stalls: u32 = stats.iter().map(|p| p.stalls).sum();
        let short_reads: u32 = stats.iter().map(|p| p.short_reads).sum();
        let backoff_ms: u64 = stats.iter().map(|p| p.backoff_ms).sum();
        let rate_limited: u32 = stats.iter().map(|p| p.rate_limited).sum();
        let rotations: u32 = stats.iter().map(|p| p.rotations).sum();
        crate::log_info!(
            "url-install origin fetch: window={} bytes={} conns={} chunks={} took_ms={} rate={:.1} MB/s overlap={:.1}x conn_ms={}..{} per_conn_kBps={}..{} ttfb_max_ms={} attempts={} stalls={} short_reads={} backoff_ms={} rate_limited={} rotations={}",
            w_start / self.window_bytes,
            w_len,
            workers,
            chunks.len(),
            took.as_millis(),
            mbps,
            overlap,
            fastest,
            slowest,
            per_conn_min,
            per_conn_max,
            ttfb_max,
            attempts,
            stalls,
            short_reads,
            backoff_ms,
            rate_limited,
            rotations,
        );
        // A few bytes say nothing about how fast the origin can be.
        if chunks.len() > 1 {
            self.adapt_parallelism(mbps, rate_limited, stalls, chunks.len());
        }
        Ok(buf)
    }

    /// Block until a connection permit is free, then hold it until dropped.
    ///
    /// The cap is read fresh each time rather than captured, so a ramp that
    /// grows mid-install takes effect on the next chunk instead of the next
    /// install.
    fn acquire_connection(&self) -> ConnectionPermit<'_> {
        let mut n = self.in_flight.lock().unwrap_or_else(|e| e.into_inner());
        loop {
            let cap = self.active.load(Ordering::Relaxed).max(1);
            if *n < cap {
                *n += 1;
                return ConnectionPermit { src: self };
            }
            n = self
                .in_flight_freed
                .wait(n)
                .unwrap_or_else(|e| e.into_inner());
        }
    }

    /// Move the connection count toward whatever this origin rewards.
    ///
    /// Grow while throughput is still improving; shrink when it falls or the
    /// host pushes back with 429/503. The dead band in the middle matters:
    /// without it the count oscillates on ordinary jitter, and every change
    /// costs connections their warmed-up state.
    ///
    /// Deliberately slow to react — two connections per window. A window is
    /// seconds long, so this settles within a handful of windows on a long
    /// install while never lurching somewhere it has no evidence for.
    /// `stalls` / `chunks` are the window's no-progress attempts and its piece
    /// count. Throughput alone is not enough to steer the ramp: windows
    /// alternate fast and slow while an origin is overloaded, so comparing
    /// each window with the previous one sees "improvement" after every slow
    /// window and grows again, oscillating instead of settling.
    ///
    /// Stalls say directly that the origin will not serve this many sockets.
    /// Measured on a disk-backed origin: the ramp reached 28 connections, at
    /// which point a 32-piece window logged 34 stalls and 14 SECONDS of
    /// backoff, and throughput collapsed from 110 MB/s to 17. A host that
    /// answers 429 is polite about it; one that simply stops responding, or a
    /// disk that is seeking itself to death, shows up only here.
    fn adapt_parallelism(&self, mbps: f64, rate_limited: u32, stalls: u32, chunks: usize) {
        if self.max_parallelism <= 1 {
            return; // pinned by PS5UPLOAD_URL_THREADS
        }
        let mut prev = self
            .last_window_mbps
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        let cur = self.active.load(Ordering::Relaxed);
        let stall_ratio = if chunks == 0 {
            0.0
        } else {
            f64::from(stalls) / chunks as f64
        };
        let next = if rate_limited > 0 {
            // The host asked us to slow down. Fewer connections is the only
            // answer it will accept.
            cur.saturating_sub(2).max(1)
        } else if stall_ratio >= 0.25 {
            // A quarter of the pieces made no progress: back off hard rather
            // than shaving two sockets off a window that is already timing
            // out, which takes many windows to escape while each one costs
            // seconds of backoff.
            (cur / 2).max(1)
        } else if stalls > 0 {
            // Some stalling: stop growing and give back one socket. Never
            // grow into an origin that is already failing to answer.
            cur.saturating_sub(1).max(1)
        } else if *prev > 0.0 && mbps < *prev * 0.9 {
            cur.saturating_sub(2).max(1)
        } else if *prev == 0.0 || mbps > *prev * 1.1 {
            (cur + 2).min(self.max_parallelism)
        } else {
            cur
        };
        *prev = mbps;
        if next != cur {
            self.active.store(next, Ordering::Relaxed);
            crate::log_info!(
                "url-install connections: {} -> {} ({:.1} MB/s this window, rate_limited={})",
                cur,
                next,
                mbps,
                rate_limited
            );
        }
    }

    /// Split a window into the work-queue's chunks: contiguous
    /// `(start, len)` spans of `chunk_bytes`, with the remainder folded into
    /// the last one so no chunk is pathologically small.
    ///
    /// Chunk size trades two costs against each other. Too large and a
    /// throttled connection holding the final chunk still sets the window's
    /// duration — the very problem the queue exists to fix. Too small and
    /// every chunk pays another time-to-first-byte, which was measured at a
    /// median of 650 ms against a real origin. 1 MiB keeps the worst-case
    /// tail near 5 s on a 200 kB/s connection instead of the 21 s a fixed
    /// 4 MiB piece cost, without multiplying request latency.
    fn chunk_ranges(&self, start: u64, len: u64) -> Vec<(u64, u64)> {
        if len == 0 {
            return Vec::new();
        }
        let chunk = self.chunk_bytes.max(1);
        let mut out = Vec::new();
        let mut off = 0u64;
        while off < len {
            let remaining = len - off;
            // Fold a short final chunk into its predecessor.
            let take = if remaining <= chunk + chunk / 2 {
                remaining
            } else {
                chunk
            };
            out.push((start + off, take));
            off += take;
        }
        out
    }

    /// Fetch exactly `len` bytes at `start` into `dst`, retrying transient
    /// failures. Resumes mid-piece: a connection that dies after 3 of 4 MiB
    /// re-requests only the missing tail, and any forward progress refreshes
    /// the stall budget so a slow, lossy origin still finishes.
    fn fetch_piece(
        &self,
        agent: &ureq::Agent,
        start: u64,
        len: u64,
        dst: &mut [u8],
    ) -> Result<PieceStat, String> {
        let piece_started = std::time::Instant::now();
        let mut stat = PieceStat {
            bytes: len,
            ..PieceStat::default()
        };
        let mut filled = 0u64;
        let mut stalls = 0u32;
        let mut attempts = 0u32;
        let mut last_err = String::from("no attempt was made");
        // The answer just before this one also said the file changed.
        let mut change_seen = false;
        // What the last answer said was wrong with the link, when that was it.
        let mut trouble: Option<LinkTrouble> = None;
        while filled < len {
            if self.stopped() {
                return Err(FETCH_STOPPED.to_string());
            }
            if stalls >= PIECE_STALL_ATTEMPTS {
                if let Some(t) = trouble {
                    // Said in the install's own words when it stalls (`link_trouble`).
                    crate::log_info!(
                        "url-install origin {}: {t} (at offset {})",
                        log_host(&self.url),
                        start + filled
                    );
                    self.set_link_trouble(Some(t));
                    return Err(t.to_string());
                }
                return Err(format!(
                    "gave up after {stalls} attempts with no progress \
                     at {filled} of {len} bytes ({last_err})"
                ));
            }
            if attempts >= PIECE_MAX_ATTEMPTS {
                return Err(format!(
                    "gave up after {attempts} attempts, stuck at {filled} of \
                     {len} bytes ({last_err})"
                ));
            }
            if stalls > 0 {
                let backoff = Duration::from_millis(250 * u64::from(stalls));
                stat.backoff_ms += backoff.as_millis() as u64;
                if !self.sleep_unless_stopped(backoff) {
                    return Err(FETCH_STOPPED.to_string());
                }
            }
            attempts += 1;
            let from = start + filled;
            let to = start + len - 1;
            let answer = self.read_into(agent, from, to, &mut dst[filled as usize..]);
            let was_change_seen = std::mem::replace(
                &mut change_seen,
                matches!(answer, Err(FetchErr::OriginChanged)),
            );
            trouble = match &answer {
                Err(FetchErr::Trouble(t)) => Some(*t),
                _ => None,
            };
            match answer {
                Ok((0, ttfb)) => {
                    stat.record_ttfb(ttfb);
                    stalls += 1;
                    last_err = format!("origin sent no bytes at offset {from}");
                }
                Ok((n, ttfb)) => {
                    stat.record_ttfb(ttfb);
                    filled += n;
                    if self.link_trouble().is_some() {
                        self.set_link_trouble(None);
                    }
                    // Progress: the connection died early but the cursor
                    // moved, so this does not count as a stall.
                    if n < len - (filled - n) {
                        stat.short_reads += 1;
                    }
                    stalls = 0;
                    last_err = format!("origin closed after {filled} of {len} bytes");
                }
                Err(FetchErr::RateLimited {
                    status,
                    retry_after,
                }) => {
                    // Being asked to slow down is not a stall. Retrying it in
                    // 250 ms four times and then failing the install is the
                    // worst possible response: it guarantees we never come
                    // back after the limit clears. Wait what the host asked
                    // for (bounded), count it separately, and keep the piece
                    // alive.
                    let wait = retry_after
                        .unwrap_or(RATE_LIMIT_DEFAULT_WAIT)
                        .min(RATE_LIMIT_MAX_WAIT);
                    stat.rate_limited += 1;
                    stat.backoff_ms += wait.as_millis() as u64;
                    last_err = FetchErr::RateLimited {
                        status,
                        retry_after,
                    }
                    .to_string();
                    if !self.sleep_unless_stopped(wait) {
                        return Err(FETCH_STOPPED.to_string());
                    }
                }
                // Said once more on another connection in case a mirror answered: two such answers
                // in a row settle it (an earlier timeout or short read does not count as one), and
                // asking any longer would only read a package that cannot be used.
                Err(FetchErr::OriginChanged) if was_change_seen => {
                    self.origin_changed.store(true, Ordering::Relaxed);
                    return Err(ORIGIN_CHANGED.to_string());
                }
                Err(e) => {
                    stalls += 1;
                    last_err = e.to_string();
                }
            }
            stat.stalls = stat.stalls.max(stalls);
        }
        // The file's first bytes, kept from the first read of them: what a 200 to a range request
        // is compared with (`judge_whole_answer`). Here rather than per answer, so a start that
        // came in over several short answers counts too.
        let sample = HEAD_SAMPLE.min(self.total_size);
        if start == 0 && len >= sample && self.head_sample.get().is_none() {
            let _ = self.head_sample.set(dst[..sample as usize].to_vec());
        }
        stat.attempts = attempts;
        stat.took = piece_started.elapsed();
        Ok(stat)
    }

    /// One ranged GET. Returns how many bytes actually landed in `dst` (which
    /// may be short if the origin closed early — the caller resumes) and the
    /// time to first byte. TTFB is split out because it separates an origin
    /// that is slow to ANSWER from one that is slow to SEND: the first points
    /// at per-request throttling or cold storage, the second at bandwidth.
    fn read_into(
        &self,
        agent: &ureq::Agent,
        start: u64,
        end: u64,
        dst: &mut [u8],
    ) -> Result<(u64, Duration), FetchErr> {
        let started = std::time::Instant::now();
        let if_range = self
            .validators
            .if_range()
            .filter(|_| !self.validator_off.load(Ordering::Relaxed));
        let mut request = apply_custom_headers(agent.get(&self.url), &self.extra_headers)
            .header("Range", &format!("bytes={start}-{end}"))
            // The file's own bytes: a compressed answer's length and bytes are not the file's,
            // and would read as another file (see `judge_whole_answer`).
            .header("Accept-Encoding", "identity");
        if let Some(v) = if_range {
            request = request.header("If-Range", v);
        }
        let resp = request
            .call()
            .map_err(|e| FetchErr::Other(format!("{e}")))?;
        let ttfb = started.elapsed();
        let header = |name: &str| {
            resp.headers()
                .get(name)
                .and_then(|v| v.to_str().ok())
                .map(str::to_string)
        };
        let status = resp.status().as_u16();
        if status == 429 || status == 503 {
            return Err(FetchErr::RateLimited {
                status,
                retry_after: retry_after_of(&resp),
            });
        }
        // A refusal at the end of the redirects: a signed or temporary link that expired, a
        // file taken down, a host's download limit. Not a change of the file.
        if matches!(status, 401 | 403 | 404 | 410) {
            return Err(FetchErr::Trouble(LinkTrouble::Refused(status)));
        }
        // The whole file instead of the range: `If-Range` did not match, or the server (this node of
        // it) does not do ranges, or something else came in the file's place.
        if status == 200 {
            return self.whole_answer(resp, if_range.is_some(), start, dst, ttfb);
        }
        if status != 206 {
            return Err(FetchErr::Other(format!(
                "expected 206 for a range request, got {status}"
            )));
        }
        // The bytes are only what was asked for if the answer says so: copied blindly, a server (or
        // something in between) answering another range puts the wrong bytes at this offset.
        if let Some((got_start, got_total)) = header("content-range")
            .as_deref()
            .and_then(parse_content_range)
        {
            if let Some(t) = got_total.filter(|t| *t != self.total_size) {
                crate::log_info!(
                    "url-install origin {}: the file looks changed (its size: {t}, not {}) at offset {start}",
                    log_host(&self.url),
                    self.total_size
                );
                return Err(FetchErr::OriginChanged);
            }
            if got_start != start {
                return Err(FetchErr::Other(format!(
                    "asked for bytes from {start}, the server answered from {got_start}"
                )));
            }
        }
        if if_range.is_some() {
            self.validator_honoured.store(true, Ordering::Relaxed);
        }
        if validators_disagree(
            &self.validators,
            header("etag").as_deref(),
            header("last-modified").as_deref(),
        ) && self.validators_consistent.swap(false, Ordering::Relaxed)
        {
            crate::log_info!(
                "url-install origin {}: its answers carry other validators than the first; \
                 only its size and first bytes can tell a change now",
                log_host(&self.url)
            );
        }
        let mut reader = resp.into_body().into_reader();
        let mut filled = 0usize;
        while filled < dst.len() {
            match reader.read(&mut dst[filled..]) {
                Ok(0) => break,
                Ok(n) => filled += n,
                Err(e) if e.kind() == std::io::ErrorKind::Interrupted => continue,
                Err(e) => {
                    if filled == 0 {
                        return Err(FetchErr::Other(format!("{e}")));
                    }
                    // Partial progress is still progress; let the retry loop
                    // ask for the tail instead of discarding what arrived.
                    break;
                }
            }
        }
        // Read once more to observe EOF. ureq only returns a connection to
        // the pool when its body reader reaches the end; stopping the instant
        // `dst` is full leaves the response looking half-read, so every piece
        // got a brand-new TCP+TLS connection and a fresh TCP slow-start. With
        // a Content-Length response this returns 0 immediately.
        if filled == dst.len() {
            let mut scratch = [0u8; 1];
            let _ = reader.read(&mut scratch);
        }
        Ok((filled as u64, ttfb))
    }

    /// A 200 where a range was asked for: the whole file from its first byte, or something in its
    /// place. Judged first (`judge_whole_answer`): another file fails the read as changed, a page
    /// as the link's trouble. The same file, or nothing that says otherwise, near enough to the
    /// start is read through to the part asked for, so a node that ignores `Range` or does not
    /// match its own validator still delivers. Further in, the read fails and is asked again
    /// (without `If-Range` from then on, when that was why).
    fn whole_answer(
        &self,
        resp: ureq::http::Response<ureq::Body>,
        if_range_sent: bool,
        start: u64,
        dst: &mut [u8],
        ttfb: Duration,
    ) -> Result<(u64, Duration), FetchErr> {
        let header = |name: &str| {
            resp.headers()
                .get(name)
                .and_then(|v| v.to_str().ok())
                .map(str::to_string)
        };
        let content_length: Option<u64> =
            header("content-length").and_then(|v| v.trim().parse().ok());
        let content_encoding = header("content-encoding");
        let content_type = header("content-type");
        let etag = header("etag");
        let plain = !encoded(content_encoding.as_deref());
        let known_head = self.head_sample.get().map(Vec::as_slice);
        // The first bytes: to compare with the file's own, and to tell a page from a file.
        let want_head = known_head.map_or(HEAD_SAMPLE.min(self.total_size), |k| k.len() as u64);
        let mut body = resp.into_body().into_reader();
        let mut head = Vec::new();
        if plain && (&mut body).take(want_head).read_to_end(&mut head).is_err() {
            head.clear();
        }
        let verdict = judge_whole_answer(
            &self.validators,
            self.total_size,
            WholeHeaders {
                content_length,
                content_encoding: content_encoding.as_deref(),
                content_type: content_type.as_deref(),
                etag: etag.as_deref(),
            },
            known_head,
            (!head.is_empty()).then_some(head.as_slice()),
            self.validator_honoured.load(Ordering::Relaxed)
                && self.validators_consistent.load(Ordering::Relaxed),
        );
        match verdict {
            WholeAnswer::Changed(evidence) => {
                // What decided it, for a bug report; never the link's path or query.
                crate::log_info!(
                    "url-install origin {}: the file looks changed ({evidence}) at offset {start}",
                    log_host(&self.url)
                );
                return Err(FetchErr::OriginChanged);
            }
            WholeAnswer::WebPage => {
                return Err(FetchErr::Trouble(LinkTrouble::WebPage));
            }
            WholeAnswer::Same | WholeAnswer::Unknown => {}
        }
        // The same file, or nothing says otherwise: this node's validator just cannot be used.
        if if_range_sent && !self.validator_off.swap(true, Ordering::Relaxed) {
            crate::log_info!(
                "url-install origin: it does not honour its own validator ({}); going on without one",
                if verdict == WholeAnswer::Same {
                    "same first bytes"
                } else {
                    "no evidence of a change"
                }
            );
        }
        // The file's own bytes from its first one: read through to the part asked for when it is
        // near. A head cut short means the body ended there.
        let usable = plain
            && content_length.is_none_or(|l| l == self.total_size)
            && head.len() as u64 == want_head
            && start <= WHOLE_SKIP_MAX;
        if !usable {
            return Err(if if_range_sent {
                FetchErr::Other("the origin did not honour its validator".into())
            } else {
                FetchErr::Trouble(LinkTrouble::NoRanges)
            });
        }
        let head_len = head.len() as u64;
        let mut filled = 0usize;
        if start < head_len {
            let n = ((head_len - start) as usize).min(dst.len());
            dst[..n].copy_from_slice(&head[start as usize..start as usize + n]);
            filled = n;
        } else {
            let skip = start - head_len;
            let skipped = io::copy(&mut (&mut body).take(skip), &mut io::sink())
                .map_err(|e| FetchErr::Other(format!("{e}")))?;
            if skipped < skip {
                return Err(FetchErr::Other(format!(
                    "the server's whole-file answer ended at {} of {start} bytes",
                    head_len + skipped
                )));
            }
        }
        while filled < dst.len() {
            match body.read(&mut dst[filled..]) {
                Ok(0) => break,
                Ok(n) => filled += n,
                Err(e) if e.kind() == io::ErrorKind::Interrupted => continue,
                Err(e) if filled == 0 => return Err(FetchErr::Other(format!("{e}"))),
                Err(_) => break,
            }
        }
        // The rest of the file is not read: dropping the body closes its connection.
        Ok((filled as u64, ttfb))
    }
}

/// The host of `url` for a log line, and nothing else of it: not the `user:password@` before
/// it, nor a path or query (a link with no path kept its `?token=…` when the host was cut out
/// of the text by hand).
pub(crate) fn log_host(url: &str) -> String {
    url.parse::<axum::http::Uri>()
        .ok()
        .and_then(|u| u.host().map(str::to_string))
        .unwrap_or_else(|| "(unparsed)".to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_logged_host_never_carries_a_password_or_a_token() {
        for (url, host) in [
            (
                "https://user:hunter2@cdn.example.com/a/game.pkg?sig=SECRET",
                "cdn.example.com",
            ),
            (
                "https://user:hunter2@cdn.example.com?sig=SECRET",
                "cdn.example.com",
            ),
            (
                "http://cdn.example.com:8080?token=SECRET",
                "cdn.example.com",
            ),
            ("http://hunter2@192.168.1.5:8080/x.pkg", "192.168.1.5"),
            ("https://cdn.example.com#SECRET", "cdn.example.com"),
        ] {
            let got = log_host(url);
            assert_eq!(got, host, "{url}");
            assert!(!got.contains("hunter2") && !got.contains("SECRET"), "{got}");
        }
        assert_eq!(log_host("not a url"), "(unparsed)");
        assert_eq!(log_host("https://user:hunter2@/x"), "(unparsed)");
    }

    /// Certificate verification is only skipped when a caller explicitly asks.
    ///
    /// Asserted on the plumbing rather than a live handshake: standing up a
    /// bad-certificate server here would test rustls, not us. What matters is
    /// that the default constructor can never produce an unverified source.
    /// The count must climb while climbing pays, and stop at the ceiling.
    #[test]
    fn the_connection_count_ramps_while_throughput_improves() {
        let s = RemoteSource::new("https://h.example/g.pkg".to_string(), 1);
        let start = s.active.load(Ordering::Relaxed);
        for i in 1..20 {
            // Each window faster than the last.
            s.adapt_parallelism(i as f64, 0, 0, 32);
        }
        let now = s.active.load(Ordering::Relaxed);
        assert!(now > start, "count stayed at {start} while throughput rose");
        assert!(
            now <= MAX_PARALLELISM,
            "count {now} ran past the ceiling {MAX_PARALLELISM}"
        );
    }

    /// A window where many pieces made no progress must cut the connection
    /// count hard, even though the origin never said 429. Measured on a
    /// disk-backed origin: the ramp reached 28 connections, a 32-piece window
    /// then logged 34 stalls and 14 s of backoff, and throughput fell from
    /// 110 MB/s to 17 — while the old rule, which saw only the rate, grew
    /// straight back because the NEXT window looked like an improvement.
    #[test]
    fn heavy_stalling_halves_the_connection_count() {
        let s = RemoteSource::new("https://h.example/g.pkg".to_string(), 1);
        for i in 1..8 {
            s.adapt_parallelism(i as f64, 0, 0, 32);
        }
        let grown = s.active.load(Ordering::Relaxed);
        assert!(grown >= 4, "ramp should have grown, got {grown}");
        // A quarter of the pieces stalled, and the window still looked fast.
        s.adapt_parallelism(1_000.0, 0, 8, 32);
        let after = s.active.load(Ordering::Relaxed);
        assert!(
            after <= grown / 2,
            "heavy stalling must halve the count: {grown} -> {after}"
        );
    }

    /// A little stalling must not GROW the count, whatever the rate says.
    #[test]
    fn any_stalling_stops_the_ramp_growing() {
        let s = RemoteSource::new("https://h.example/g.pkg".to_string(), 1);
        for i in 1..5 {
            s.adapt_parallelism(i as f64, 0, 0, 32);
        }
        let before = s.active.load(Ordering::Relaxed);
        // Looks like a big improvement, but one piece made no progress.
        s.adapt_parallelism(1_000.0, 0, 1, 32);
        assert!(
            s.active.load(Ordering::Relaxed) < before,
            "one stall must stop growth, not accelerate it"
        );
    }

    /// Being asked to slow down must reduce connections, whatever the rate
    /// looked like — a 429 is the one signal that is not about speed.
    #[test]
    fn rate_limiting_shrinks_the_connection_count() {
        let s = RemoteSource::new("https://h.example/g.pkg".to_string(), 1);
        for i in 1..6 {
            s.adapt_parallelism(i as f64, 0, 0, 32);
        }
        let grown = s.active.load(Ordering::Relaxed);
        s.adapt_parallelism(100.0, 3, 0, 32);
        assert!(
            s.active.load(Ordering::Relaxed) < grown,
            "a rate-limited window must back off even when it looked fast"
        );
    }

    /// Ordinary jitter must not move the count: every change costs
    /// connections their warmed-up state.
    #[test]
    fn steady_throughput_leaves_the_connection_count_alone() {
        let s = RemoteSource::new("https://h.example/g.pkg".to_string(), 1);
        s.adapt_parallelism(10.0, 0, 0, 32);
        let settled = s.active.load(Ordering::Relaxed);
        for _ in 0..5 {
            s.adapt_parallelism(10.4, 0, 0, 32); // +4%, inside the dead band
        }
        assert_eq!(
            s.active.load(Ordering::Relaxed),
            settled,
            "the count drifted on noise"
        );
    }

    #[test]
    fn insecure_tls_is_off_unless_asked_for() {
        let a = RemoteSource::new("https://h.example/g.pkg".to_string(), 1);
        assert!(!a.insecure_tls, "default must verify certificates");
        let b = RemoteSource::new_with_options("https://h.example/g.pkg".to_string(), 1, true);
        assert!(b.insecure_tls, "explicit opt-in must be honoured");
    }

    #[test]
    fn total_from_content_range_reads_the_total_and_rejects_unknown_lengths() {
        assert_eq!(total_from_content_range("bytes 0-0/12345"), Some(12345));
        assert_eq!(total_from_content_range("bytes 5-9/10"), Some(10));
        assert_eq!(total_from_content_range("bytes 0-0/*"), None);
        assert_eq!(total_from_content_range("bytes 0-0/0"), None);
        assert_eq!(total_from_content_range("nonsense"), None);
    }

    #[test]
    fn a_name_from_the_url_drops_query_and_fragment() {
        let name = |url| crate::link::name_from_response(None, url);
        assert_eq!(name("https://h.example/a/b/game.pkg?token=x"), "game.pkg");
        assert_eq!(name("https://h.example/game.pkg#f"), "game.pkg");
        assert_eq!(name("https://h.example/"), "");
    }

    fn source(total: u64) -> RemoteSource {
        RemoteSource::new("https://h.example/game.pkg".to_string(), total)
    }

    #[test]
    fn chunk_ranges_are_contiguous_and_cover_the_window_exactly() {
        let s = source(1024 * 1024 * 1024);
        for len in [
            1u64,
            s.chunk_bytes - 1,
            s.chunk_bytes,
            s.chunk_bytes * 3 + 7,
            32 * 1024 * 1024,
        ] {
            let chunks = s.chunk_ranges(4096, len);
            assert!(!chunks.is_empty(), "len {len} produced no chunks");
            assert_eq!(chunks[0].0, 4096, "len {len} must start at the window");
            let summed: u64 = chunks.iter().map(|(_, l)| *l).sum();
            assert_eq!(summed, len, "chunks must sum to the window length");
            for w in chunks.windows(2) {
                assert_eq!(
                    w[0].0 + w[0].1,
                    w[1].0,
                    "chunks must be contiguous for len {len}"
                );
            }
            assert!(
                chunks.iter().all(|(_, l)| *l > 0),
                "no empty chunk for len {len}"
            );
        }
    }

    /// The queue only helps if there are more chunks than connections — with
    /// one chunk per worker we are back to a fixed piece each and the
    /// slowest connection sets the window's duration again.
    #[test]
    fn a_window_yields_many_more_chunks_than_connections() {
        let s = source(1024 * 1024 * 1024);
        let chunks = s.chunk_ranges(0, 32 * 1024 * 1024);
        assert!(
            chunks.len() >= s.parallelism * 4,
            "{} chunks for {} connections leaves little to steal",
            chunks.len(),
            s.parallelism
        );
    }

    /// A short final chunk is folded into its predecessor rather than
    /// costing another round trip for a few KiB.
    #[test]
    fn a_short_tail_does_not_become_its_own_chunk() {
        let s = source(1024 * 1024 * 1024);
        let chunks = s.chunk_ranges(0, s.chunk_bytes * 2 + 4096);
        assert_eq!(chunks.len(), 2);
        assert_eq!(chunks[1].1, s.chunk_bytes + 4096);
    }

    #[test]
    fn read_range_rejects_ranges_outside_the_package() {
        let s = source(100);
        assert!(s.read_range(100, 120).is_err());
        assert!(s.read_range(50, 10).is_err());
        assert!(source(0).read_range(0, 0).is_err());
    }
}

/// End-to-end tests against a real (tiny) HTTP range server on loopback.
///
/// The unit tests above cover the arithmetic, but the property that actually
/// matters — that N parallel workers write their pieces at the right offsets —
/// can only be shown by fetching real bytes and comparing them to the source.
/// A transposition bug here would silently corrupt an install.
#[cfg(test)]
pub(crate) mod origin_tests {
    use super::*;
    use std::io::{BufRead, BufReader, Write};
    use std::net::{TcpListener, TcpStream};
    use std::sync::atomic::{AtomicUsize, Ordering};

    /// One request as the scripted origin below sees it.
    struct Asked {
        start: usize,
        end: usize,
        if_range: Option<String>,
    }

    /// An origin that answers each request (one per connection) with whatever `answer` writes.
    fn spawn_scripted_origin(
        answer: impl Fn(&Asked) -> Vec<u8> + Send + Sync + 'static,
    ) -> std::net::SocketAddr {
        let listener = TcpListener::bind("127.0.0.1:0").expect("bind");
        let addr = listener.local_addr().expect("addr");
        let answer = Arc::new(answer);
        std::thread::spawn(move || {
            for conn in listener.incoming() {
                let Ok(mut stream) = conn else { break };
                let answer = answer.clone();
                std::thread::spawn(move || {
                    let Ok(peer) = stream.try_clone() else { return };
                    let mut reader = BufReader::new(peer);
                    let mut asked = Asked {
                        start: 0,
                        end: 0,
                        if_range: None,
                    };
                    loop {
                        let mut line = String::new();
                        if reader.read_line(&mut line).unwrap_or(0) == 0 {
                            return;
                        }
                        if line == "\r\n" || line == "\n" {
                            break;
                        }
                        let lower = line.to_ascii_lowercase();
                        if let Some(v) = lower.strip_prefix("range: bytes=") {
                            if let Some((a, b)) = v.trim().split_once('-') {
                                asked.start = a.parse().unwrap_or(0);
                                asked.end = b.parse().unwrap_or(0);
                            }
                        }
                        if lower.starts_with("if-range:") {
                            asked.if_range = Some(line["if-range:".len()..].trim().to_string());
                        }
                    }
                    let _ = stream.write_all(&answer(&asked));
                });
            }
        });
        addr
    }

    fn partial(data: &[u8], asked: &Asked, headers: &str) -> Vec<u8> {
        let end = asked.end.min(data.len() - 1);
        let body = &data[asked.start..=end];
        let mut out = format!(
            "HTTP/1.1 206 Partial Content\r\nContent-Range: bytes {}-{end}/{}\r\n\
             Content-Length: {}\r\n{headers}Connection: close\r\n\r\n",
            asked.start,
            data.len(),
            body.len(),
        )
        .into_bytes();
        out.extend_from_slice(body);
        out
    }

    /// What `If-Range` not matching sends: the whole current file. Only its start is ever read.
    fn whole(data: &[u8], headers: &str) -> Vec<u8> {
        let mut out = format!(
            "HTTP/1.1 200 OK\r\nContent-Length: {}\r\n{headers}Connection: close\r\n\r\n",
            data.len()
        )
        .into_bytes();
        out.extend_from_slice(data);
        out
    }

    const TEST_WINDOW: u64 = 64 * 1024;
    const TEST_TOTAL: usize = 4 * TEST_WINDOW as usize;

    fn test_bytes(seed: u8) -> Vec<u8> {
        (0..TEST_TOTAL)
            .map(|i| (i as u8).wrapping_mul(7) ^ seed)
            .collect()
    }

    fn source_of(addr: std::net::SocketAddr, validators: OriginValidators) -> RemoteSource {
        let mut src = RemoteSource::new(format!("http://{addr}/g.pkg"), TEST_TOTAL as u64)
            .with_validators(validators);
        src.window_bytes = TEST_WINDOW;
        src
    }

    fn etag(v: &str) -> OriginValidators {
        OriginValidators {
            etag: Some(v.to_string()),
            last_modified: None,
        }
    }

    #[test]
    fn only_a_validator_if_range_can_use_is_sent() {
        assert_eq!(etag("\"a\"").if_range(), Some("\"a\""));
        // A weak one never matches: sending it would refuse every range.
        assert_eq!(etag("W/\"a\"").if_range(), None);
        let weak_with_date = OriginValidators {
            etag: Some("W/\"a\"".into()),
            last_modified: Some("Tue, 03 Nov 2026 10:00:00 GMT".into()),
        };
        assert_eq!(
            weak_with_date.if_range(),
            Some("Tue, 03 Nov 2026 10:00:00 GMT")
        );
        assert_eq!(OriginValidators::default().if_range(), None);
    }

    #[test]
    fn content_range_is_read_or_not_at_all() {
        assert_eq!(parse_content_range("bytes 5-9/100"), Some((5, Some(100))));
        assert_eq!(parse_content_range("bytes 5-9/*"), Some((5, None)));
        assert_eq!(parse_content_range("bytes */100"), None);
        assert_eq!(parse_content_range("junk"), None);
    }

    /// Hours over many connections: a re-upload half-way must end the read with the reason, not
    /// splice the new file into what the console is writing.
    #[test]
    fn a_file_that_changes_during_a_read_is_refused_not_spliced() {
        let state = Arc::new(Mutex::new((test_bytes(1), "\"one\"".to_string())));
        let served = state.clone();
        let addr = spawn_scripted_origin(move |asked| {
            let (data, tag) = &*served.lock().unwrap();
            if asked.if_range.as_deref().is_some_and(|v| v != tag) {
                return whole(data, "");
            }
            partial(data, asked, &format!("ETag: {tag}\r\n"))
        });
        let src = source_of(addr, etag("\"one\""));
        let first = src.read_range(0, 1023).expect("the revision it started on");
        assert_eq!(first, test_bytes(1)[..1024].to_vec());

        *state.lock().unwrap() = (test_bytes(2), "\"two\"".to_string());
        let err = src
            .read_range(2 * TEST_WINDOW, 2 * TEST_WINDOW + 1023)
            .expect_err("another revision must not be spliced in");
        assert!(err.to_string().contains("changed"), "{err}");
        // Every later read says the same at once.
        let again = src.read_range(0, 15).expect_err("the source is done for");
        assert!(again.to_string().contains("changed"), "{again}");
        assert!(
            src.origin_changed(),
            "an install waiting on it can see that"
        );
    }

    /// Some origins spell a new ETag with every response. Nothing is wrong with the file, so
    /// the link must go on working as it did: the validator is simply dropped.
    #[test]
    fn an_origin_that_never_honours_its_validator_still_works() {
        let data = test_bytes(3);
        let served = data.clone();
        let addr = spawn_scripted_origin(move |asked| {
            if asked.if_range.is_some() {
                return whole(&served, "ETag: \"fresh\"\r\n");
            }
            partial(&served, asked, "ETag: \"fresh\"\r\n")
        });
        let src = source_of(addr, etag("\"stale\""));
        let got = src.read_range(0, TEST_TOTAL as u64 - 1).expect("read");
        assert_eq!(got, data);
        assert!(src.validator_off.load(Ordering::Relaxed));
    }

    /// Mirrors can spell an ETag differently for one file; its length and date say it is the same.
    #[test]
    fn a_mirror_with_its_own_etag_for_the_same_file_is_not_a_change() {
        const DATE: &str = "Tue, 03 Nov 2026 10:00:00 GMT";
        let data = test_bytes(4);
        let served = data.clone();
        let calls = Arc::new(AtomicUsize::new(0));
        let counter = calls.clone();
        let addr = spawn_scripted_origin(move |asked| {
            // The first answer is the mirror the probe saw, the second another one.
            if asked.if_range.is_some() && counter.fetch_add(1, Ordering::SeqCst) == 1 {
                return whole(&served, &format!("Last-Modified: {DATE}\r\n"));
            }
            partial(&served, asked, &format!("Last-Modified: {DATE}\r\n"))
        });
        let src = source_of(
            addr,
            OriginValidators {
                etag: Some("\"a\"".into()),
                last_modified: Some(DATE.into()),
            },
        );
        assert_eq!(src.read_range(0, 1023).unwrap(), data[..1024].to_vec());
        let far = src
            .read_range(2 * TEST_WINDOW, 2 * TEST_WINDOW + 1023)
            .expect("the same file");
        assert_eq!(far, data[2 * TEST_WINDOW as usize..][..1024].to_vec());
        assert!(!src.origin_changed.load(Ordering::Relaxed));
    }

    /// The rule `judge_whole_answer` documents, case by case.
    #[test]
    fn only_strong_evidence_makes_a_200_a_change() {
        let known = OriginValidators {
            etag: Some("\"a\"".into()),
            last_modified: Some("Tue, 03 Nov 2026 10:00:00 GMT".into()),
        };
        let total = 100;
        let h = |len: Option<u64>, enc: Option<&'static str>, etag: Option<&'static str>| {
            WholeHeaders {
                content_length: len,
                content_encoding: enc,
                content_type: Some("application/octet-stream"),
                etag,
            }
        };
        let judge = |w, known_head: Option<&[u8]>, got: Option<&[u8]>, consistent| {
            judge_whole_answer(&known, total, w, known_head, got, consistent)
        };

        // 0. A page or an API error in the file's place is the link's trouble, not a change.
        for ctype in ["text/html; charset=utf-8", "application/json", "text/plain"] {
            let page = WholeHeaders {
                content_type: Some(ctype),
                ..h(Some(2048), None, None)
            };
            assert_eq!(
                judge(page, None, None, true),
                WholeAnswer::WebPage,
                "{ctype}"
            );
            // Of unknown length (chunked) too.
            let chunked = WholeHeaders {
                content_type: Some(ctype),
                ..h(None, None, None)
            };
            assert_eq!(judge(chunked, None, None, true), WholeAnswer::WebPage);
        }
        // By its first bytes when its type says nothing.
        let untyped = WholeHeaders {
            content_type: None,
            ..h(Some(512), None, None)
        };
        let pkg: &[u8] = b"\x7fFIH0123456789";
        assert_eq!(
            judge(
                untyped,
                Some(pkg),
                Some(b"  <!DOCTYPE html><html>quota"),
                false
            ),
            WholeAnswer::WebPage
        );
        // A text type of the file's own size is judged as a file (its bytes decide).
        let same_size_text = WholeHeaders {
            content_type: Some("text/plain"),
            ..h(Some(100), None, None)
        };
        assert_eq!(
            judge(same_size_text, Some(pkg), Some(pkg), false),
            WholeAnswer::Same
        );

        // 1. Another size is another file, whatever else is said.
        assert_eq!(
            judge(h(Some(99), None, None), None, None, false),
            WholeAnswer::Changed("its size")
        );
        // ...but not the length of a compressed body.
        assert_eq!(
            judge(h(Some(40), Some("gzip"), None), None, None, false),
            WholeAnswer::Unknown
        );
        assert_eq!(
            judge(h(Some(99), Some("identity"), None), None, None, false),
            WholeAnswer::Changed("its size")
        );

        // 2. Same size: the first bytes decide, over any validator.
        let a: &[u8] = b"head";
        assert_eq!(
            judge(
                h(Some(100), None, Some("\"b\"")),
                Some(a),
                Some(b"head"),
                true
            ),
            WholeAnswer::Same
        );
        assert_eq!(
            judge(h(Some(100), None, None), Some(a), Some(b"HEAD"), false),
            WholeAnswer::Changed("its first bytes")
        );
        // A body cut short says nothing about the bytes it did not send.
        assert_eq!(
            judge(h(Some(100), None, None), Some(a), Some(b"HE"), false),
            WholeAnswer::Unknown
        );

        // 3. No first bytes: another strong ETag, only from an origin that has been consistent.
        assert_eq!(
            judge(h(Some(100), None, Some("\"b\"")), None, None, true),
            WholeAnswer::Changed("its tag")
        );
        assert_eq!(
            judge(h(Some(100), None, Some("\"b\"")), None, None, false),
            WholeAnswer::Unknown
        );
        // A weak one is never evidence, nor a missing one.
        assert_eq!(
            judge(h(Some(100), None, Some("W/\"b\"")), None, None, true),
            WholeAnswer::Unknown
        );
        assert_eq!(
            judge(h(Some(100), None, None), None, None, true),
            WholeAnswer::Unknown
        );
        assert_eq!(
            judge(h(None, None, None), None, None, true),
            WholeAnswer::Unknown
        );
        // The probe saw no strong ETag: nothing to compare with.
        let dated = OriginValidators {
            etag: None,
            last_modified: known.last_modified.clone(),
        };
        assert_eq!(
            judge_whole_answer(
                &dated,
                total,
                h(Some(100), None, Some("\"b\"")),
                None,
                None,
                true
            ),
            WholeAnswer::Unknown
        );
    }

    #[test]
    fn nodes_with_other_validators_are_told_apart() {
        let known = OriginValidators {
            etag: Some("\"a\"".into()),
            last_modified: Some("Tue, 03 Nov 2026 10:00:00 GMT".into()),
        };
        assert!(!validators_disagree(&known, Some("\"a\""), None));
        assert!(!validators_disagree(&known, None, None));
        // A weak ETag says nothing about the bytes.
        assert!(!validators_disagree(&known, Some("W/\"b\""), None));
        assert!(validators_disagree(&known, Some("\"b\""), None));
        assert!(validators_disagree(
            &known,
            None,
            Some("Wed, 04 Nov 2026 10:00:00 GMT")
        ));
    }

    /// Weak ETags (here a new one on every answer) are never sent as `If-Range` and never read as
    /// a change.
    #[test]
    fn a_weak_etag_is_not_a_change() {
        let data = test_bytes(7);
        let served = data.clone();
        let n = Arc::new(AtomicUsize::new(0));
        let (count, if_ranges) = (n.clone(), Arc::new(AtomicUsize::new(0)));
        let seen = if_ranges.clone();
        let addr = spawn_scripted_origin(move |asked| {
            if asked.if_range.is_some() {
                seen.fetch_add(1, Ordering::SeqCst);
            }
            let i = count.fetch_add(1, Ordering::SeqCst);
            partial(&served, asked, &format!("ETag: W/\"n{i}\"\r\n"))
        });
        let src = source_of(addr, etag("W/\"n0\""));
        let got = src.read_range(0, TEST_TOTAL as u64 - 1).expect("read");
        assert_eq!(got, data);
        assert!(!src.origin_changed());
        assert_eq!(if_ranges.load(Ordering::SeqCst), 0);
    }

    /// Two nodes behind one name: one sends the ETag the probe saw and honours it, the other drops
    /// the ETag (and so answers `If-Range` with the whole file). Same bytes: not a change, whether
    /// or not the file's start was read first.
    #[test]
    fn an_etag_only_some_answers_carry_is_not_a_change() {
        for from_start in [true, false] {
            let data = test_bytes(8);
            let served = data.clone();
            let n = Arc::new(AtomicUsize::new(0));
            let count = n.clone();
            let addr = spawn_scripted_origin(move |asked| {
                if count.fetch_add(1, Ordering::SeqCst).is_multiple_of(2) {
                    return partial(&served, asked, "ETag: \"a\"\r\n");
                }
                if asked.if_range.is_some() {
                    return whole(&served, "");
                }
                partial(&served, asked, "")
            });
            let src = source_of(addr, etag("\"a\""));
            if !from_start {
                let far = src
                    .read_range(2 * TEST_WINDOW, 3 * TEST_WINDOW - 1)
                    .expect("the same file");
                assert_eq!(
                    far,
                    data[2 * TEST_WINDOW as usize..3 * TEST_WINDOW as usize]
                );
            }
            let got = src.read_range(0, TEST_TOTAL as u64 - 1).expect("read");
            assert_eq!(got, data, "from_start={from_start}");
            assert!(!src.origin_changed(), "from_start={from_start}");
        }
    }

    /// Mirrors that keep their own ETag and date for the very same bytes (nginx derives its ETag
    /// from the file's time, which differs between copies): the size is the same, and the first
    /// bytes, read at the start, show it is the same file.
    #[test]
    fn two_nodes_with_their_own_strong_etags_for_the_same_bytes_are_not_a_change() {
        let data = test_bytes(9);
        let served = data.clone();
        let n = Arc::new(AtomicUsize::new(0));
        let count = n.clone();
        let node = |tag: &str, date: &str| format!("ETag: \"{tag}\"\r\nLast-Modified: {date}\r\n");
        let (a, b) = (
            node("a", "Tue, 03 Nov 2026 10:00:00 GMT"),
            node("b", "Wed, 04 Nov 2026 11:00:00 GMT"),
        );
        let addr = spawn_scripted_origin(move |asked| {
            let on_a = count.fetch_add(1, Ordering::SeqCst).is_multiple_of(2);
            let headers = if on_a { &a } else { &b };
            if !on_a && asked.if_range.is_some() {
                return whole(&served, headers);
            }
            partial(&served, asked, headers)
        });
        let src = source_of(
            addr,
            OriginValidators {
                etag: Some("\"a\"".into()),
                last_modified: Some("Tue, 03 Nov 2026 10:00:00 GMT".into()),
            },
        );
        // The start first, as a link install does (it reads the package's header).
        assert_eq!(src.read_range(0, 1023).unwrap(), data[..1024].to_vec());
        let got = src.read_range(0, TEST_TOTAL as u64 - 1).expect("read");
        assert_eq!(got, data);
        assert!(!src.origin_changed());
    }

    /// A real change: the file at the link is replaced with a longer one half-way. Its size says
    /// so on every node, as a 206's total and as a 200's length.
    #[test]
    fn a_file_whose_size_changes_is_a_change() {
        for answer_whole in [false, true] {
            let state = Arc::new(Mutex::new(test_bytes(10)));
            let served = state.clone();
            let addr = spawn_scripted_origin(move |asked| {
                let data = served.lock().unwrap().clone();
                if answer_whole && data.len() != TEST_TOTAL && asked.if_range.is_some() {
                    return whole(&data, "ETag: \"two\"\r\n");
                }
                partial(&data, asked, "")
            });
            let src = source_of(addr, etag("\"one\""));
            assert_eq!(
                src.read_range(0, 15).unwrap(),
                test_bytes(10)[..16].to_vec()
            );
            let mut longer = test_bytes(11);
            longer.extend_from_slice(&[0; 7]);
            *state.lock().unwrap() = longer;
            let err = src
                .read_range(2 * TEST_WINDOW, 2 * TEST_WINDOW + 1023)
                .expect_err("another file");
            assert!(err.to_string().contains("changed"), "{err}");
            assert!(src.origin_changed(), "answer_whole={answer_whole}");
        }
    }

    /// A 206 is only the bytes asked for if it says so.
    #[test]
    fn a_range_from_another_offset_is_not_copied() {
        let data = test_bytes(5);
        let served = data.clone();
        let addr = spawn_scripted_origin(move |asked| {
            let wrong = Asked {
                start: 0,
                end: asked.end - asked.start,
                if_range: None,
            };
            partial(&served, &wrong, "")
        });
        let src = source_of(addr, OriginValidators::default());
        let err = src
            .read_range(2 * TEST_WINDOW, 2 * TEST_WINDOW + 1023)
            .expect_err("the wrong bytes for this offset");
        assert!(err.to_string().contains("answered from 0"), "{err}");
    }

    #[test]
    fn a_total_that_moved_is_another_file() {
        let data = test_bytes(6);
        let addr = spawn_scripted_origin(move |asked| {
            let mut longer = data.clone();
            longer.push(0);
            partial(&longer, asked, "")
        });
        let src = source_of(addr, OriginValidators::default());
        let err = src.read_range(0, 1023).expect_err("the size changed");
        assert!(err.to_string().contains("changed"), "{err}");
    }

    /// Any answer: a status line, headers and a body.
    fn reply(status: &str, headers: &str, body: &[u8]) -> Vec<u8> {
        let mut out = format!(
            "HTTP/1.1 {status}\r\nContent-Length: {}\r\n{headers}Connection: close\r\n\r\n",
            body.len()
        )
        .into_bytes();
        out.extend_from_slice(body);
        out
    }

    /// Nodes behind one name that keep their own date for the same bytes, read before the start
    /// ever was (a resume, or a reader that begins in the middle): one node honours the date the
    /// probe saw, the other answers it with the whole file and its own date. A date alone is no
    /// evidence: the bytes come through and nothing is called changed.
    #[test]
    fn a_date_that_differs_on_another_node_is_not_a_change() {
        const SEEN: &str = "Tue, 03 Nov 2026 10:00:00 GMT";
        const OTHER: &str = "Wed, 04 Nov 2026 11:00:00 GMT";
        let data = test_bytes(12);
        let served = data.clone();
        let n = Arc::new(AtomicUsize::new(0));
        let count = n.clone();
        let addr = spawn_scripted_origin(move |asked| {
            let first = count.fetch_add(1, Ordering::SeqCst) == 0;
            if asked.if_range.is_some() && !first {
                return whole(&served, &format!("Last-Modified: {OTHER}\r\n"));
            }
            partial(&served, asked, &format!("Last-Modified: {SEEN}\r\n"))
        });
        let src = source_of(
            addr,
            OriginValidators {
                etag: None,
                last_modified: Some(SEEN.into()),
            },
        );
        let far = 2 * TEST_WINDOW;
        assert_eq!(
            src.read_range(far, far + 1023).unwrap(),
            data[far as usize..][..1024].to_vec()
        );
        let got = src
            .read_range(TEST_WINDOW, 2 * TEST_WINDOW - 1)
            .expect("the same file from another node");
        assert_eq!(got, data[TEST_WINDOW as usize..2 * TEST_WINDOW as usize]);
        assert!(!src.origin_changed());
        assert_eq!(src.link_trouble(), None);
    }

    /// A server (or one node of it) that answers every range with the whole file, 200: near the
    /// start the part asked for is read out of it, with no validator or with one it ignores.
    #[test]
    fn a_whole_file_answer_to_a_range_is_read_through_near_the_start() {
        for validators in [OriginValidators::default(), etag("\"a\"")] {
            let data = test_bytes(13);
            let served = data.clone();
            let addr = spawn_scripted_origin(move |_| whole(&served, ""));
            let src = source_of(addr, validators.clone());
            let got = src.read_range(0, TEST_TOTAL as u64 - 1).expect("read");
            assert_eq!(got, data, "{validators:?}");
            let mid = src.read_range(100_000, 100_099).expect("mid");
            assert_eq!(mid, data[100_000..100_100].to_vec());
            assert!(!src.origin_changed());
            assert_eq!(src.link_trouble(), None);
        }
    }

    /// Too far in to read through: the read fails as a server that stopped answering ranges, and
    /// the install can say that; the file did not change.
    #[test]
    fn a_whole_file_answer_far_into_the_file_is_no_ranges_not_a_change() {
        let total = WHOLE_SKIP_MAX as usize + 4 * TEST_WINDOW as usize;
        let data: Vec<u8> = (0..total).map(|i| (i as u8).wrapping_mul(3)).collect();
        let served = Arc::new(data);
        let addr = spawn_scripted_origin(move |_| whole(&served, ""));
        let mut src = RemoteSource::new(format!("http://{addr}/g.pkg"), total as u64);
        src.window_bytes = TEST_WINDOW;
        let at = total as u64 - TEST_WINDOW;
        let err = src
            .read_range(at, at + 1023)
            .expect_err("too far to skip to");
        assert!(err.to_string().contains("only whole"), "{err}");
        assert_eq!(src.link_trouble(), Some(LinkTrouble::NoRanges));
        assert!(!src.origin_changed());
    }

    /// A signed link (here behind a redirect, as release and cloud storage links are) that
    /// expires during the install: the refusal is said as an expired link, never as a change.
    #[test]
    fn an_expired_link_is_said_as_such_not_as_a_change() {
        for status in [
            "403 Forbidden",
            "410 Gone",
            "404 Not Found",
            "401 Unauthorized",
        ] {
            let data = test_bytes(14);
            let served = data.clone();
            let n = Arc::new(AtomicUsize::new(0));
            let count = n.clone();
            let origin = spawn_scripted_origin(move |asked| {
                if count.fetch_add(1, Ordering::SeqCst) == 0 {
                    return partial(&served, asked, "ETag: \"s3tag\"\r\n");
                }
                reply(
                    status,
                    "Content-Type: application/xml\r\n",
                    b"<Error><Code>AccessDenied</Code><Message>Request has expired</Message></Error>",
                )
            });
            let (link, _) =
                spawn_redirector(move |_| format!("http://{origin}/bucket/g.pkg?X-Sig=abc"));
            let mut src = RemoteSource::new(format!("http://{link}/dl/g.pkg"), TEST_TOTAL as u64)
                .with_validators(etag("\"s3tag\""));
            src.window_bytes = TEST_WINDOW;
            assert_eq!(src.read_range(0, 15).unwrap(), data[..16].to_vec());
            let err = src
                .read_range(2 * TEST_WINDOW, 2 * TEST_WINDOW + 15)
                .expect_err("the link expired");
            let code: u16 = status[..3].parse().unwrap();
            assert!(
                err.to_string().contains("get a new link"),
                "{status}: {err}"
            );
            assert!(!err.to_string().contains("changed"), "{status}: {err}");
            assert_eq!(src.link_trouble(), Some(LinkTrouble::Refused(code)));
            assert!(src.link_trouble().unwrap().expired());
            assert!(!src.origin_changed(), "{status}");
        }
    }

    /// A download limit or login page in the file's place (200, with or without its type): the
    /// link's trouble, not a change, whether or not the request carried `If-Range`.
    #[test]
    fn a_web_page_in_place_of_the_file_is_not_a_change() {
        for (with_validator, ctype) in [
            (true, "Content-Type: text/html; charset=utf-8\r\n"),
            (true, ""),
            (false, "Content-Type: text/html\r\n"),
            (false, "Content-Type: application/json\r\n"),
        ] {
            let data = test_bytes(15);
            let served = data.clone();
            let n = Arc::new(AtomicUsize::new(0));
            let count = n.clone();
            let page: &[u8] = if ctype.contains("json") {
                b"{\"error\":\"download quota exceeded\"}"
            } else {
                b"<!DOCTYPE html><html><body>Download quota exceeded</body></html>"
            };
            let addr = spawn_scripted_origin(move |asked| {
                if count.fetch_add(1, Ordering::SeqCst) == 0 {
                    return partial(&served, asked, "ETag: \"a\"\r\n");
                }
                reply("200 OK", ctype, page)
            });
            let validators = if with_validator {
                etag("\"a\"")
            } else {
                OriginValidators::default()
            };
            let src = source_of(addr, validators);
            assert_eq!(src.read_range(0, 1023).unwrap(), data[..1024].to_vec());
            let err = src
                .read_range(2 * TEST_WINDOW, 2 * TEST_WINDOW + 15)
                .expect_err("a page is not the file");
            assert!(err.to_string().contains("web page"), "{ctype}: {err}");
            assert_eq!(src.link_trouble(), Some(LinkTrouble::WebPage), "{ctype}");
            assert!(!src.origin_changed(), "{ctype}");
        }
    }

    /// The trouble is what the link is doing now: once a read delivers again it is gone, so a
    /// short refusal does not name an install that went on to stall for another reason.
    #[test]
    fn link_trouble_clears_once_the_link_delivers_again() {
        let data = test_bytes(16);
        let served = data.clone();
        let refuse = Arc::new(std::sync::atomic::AtomicBool::new(true));
        let refusing = refuse.clone();
        let addr = spawn_scripted_origin(move |asked| {
            if refusing.load(Ordering::SeqCst) {
                return reply("403 Forbidden", "", b"");
            }
            partial(&served, asked, "")
        });
        let src = source_of(addr, OriginValidators::default());
        src.read_range(0, 15).expect_err("refused");
        assert_eq!(src.link_trouble(), Some(LinkTrouble::Refused(403)));
        refuse.store(false, Ordering::SeqCst);
        assert_eq!(src.read_range(0, 15).unwrap(), data[..16].to_vec());
        assert_eq!(src.link_trouble(), None);
    }

    /// `Content-Range: bytes a-b/*` (a total the server does not know) is not another size.
    #[test]
    fn an_unknown_total_in_content_range_is_not_a_change() {
        let data = test_bytes(17);
        let served = data.clone();
        let addr = spawn_scripted_origin(move |asked| {
            let end = asked.end.min(served.len() - 1);
            let body = &served[asked.start..=end];
            reply(
                "206 Partial Content",
                &format!("Content-Range: bytes {}-{end}/*\r\n", asked.start),
                body,
            )
        });
        let src = source_of(addr, etag("\"a\""));
        let got = src.read_range(0, TEST_TOTAL as u64 - 1).expect("read");
        assert_eq!(got, data);
        assert!(!src.origin_changed());
    }

    /// The true change that only a strong ETag can show: the same size, the start never read, an
    /// origin that honoured its ETag on every answer, and then answers it with the whole file and
    /// another strong ETag. Still a change.
    #[test]
    fn another_strong_etag_from_a_consistent_origin_is_a_change() {
        let state = Arc::new(Mutex::new((test_bytes(18), "\"one\"".to_string())));
        let served = state.clone();
        let addr = spawn_scripted_origin(move |asked| {
            let (data, tag) = &*served.lock().unwrap();
            if asked.if_range.as_deref().is_some_and(|v| v != tag) {
                return whole(data, &format!("ETag: {tag}\r\n"));
            }
            partial(data, asked, &format!("ETag: {tag}\r\n"))
        });
        let src = source_of(addr, etag("\"one\""));
        let far = 3 * TEST_WINDOW;
        assert_eq!(
            src.read_range(far, far + 15).unwrap(),
            test_bytes(18)[far as usize..][..16].to_vec()
        );
        *state.lock().unwrap() = (test_bytes(19), "\"two\"".to_string());
        let err = src
            .read_range(TEST_WINDOW, TEST_WINDOW + 15)
            .expect_err("another file of the same size");
        assert!(err.to_string().contains("changed"), "{err}");
        assert!(src.origin_changed());
        assert_eq!(src.link_trouble(), None);
    }

    /// The name is what the response says after any redirect, decoded: `Spider-Man%202.pkg` lost
    /// its space and every non-Latin name collapsed.
    #[test]
    fn a_probe_names_the_file_from_the_response() {
        let addr = spawn_scripted_origin(|_| {
            b"HTTP/1.1 206 Partial Content\r\nContent-Range: bytes 0-0/100\r\nContent-Length: 1\r\n\
              Connection: close\r\n\r\nx"
                .to_vec()
        });
        let p = RemoteSource::probe_with_options(
            &format!("http://{addr}/dl/Spider-Man%202.pkg?token=SECRET"),
            false,
        )
        .unwrap();
        assert_eq!(p.filename, "Spider-Man 2.pkg");

        let addr = spawn_scripted_origin(|_| {
            b"HTTP/1.1 206 Partial Content\r\nContent-Range: bytes 0-0/100\r\nContent-Length: 1\r\n\
              Content-Disposition: attachment; filename*=UTF-8''%E3%82%B2%E3%83%BC%E3%83%A0.pkg\r\n\
              Connection: close\r\n\r\nx"
                .to_vec()
        });
        let p =
            RemoteSource::probe_with_options(&format!("http://{addr}/get?id=7"), false).unwrap();
        assert_eq!(p.filename, "ゲーム.pkg");
    }

    /// #872: an origin without byte ranges answers the one-byte probe with the whole file.
    /// What reads at an offset refuses it and says what does work; what reads in order
    /// learns the size from Content-Length.
    #[test]
    fn a_probe_tells_an_origin_without_byte_ranges_from_a_broken_link() {
        let addr = spawn_scripted_origin(|_| {
            b"HTTP/1.1 200 OK\r\nContent-Length: 5\r\nConnection: close\r\n\r\nhello".to_vec()
        });
        let url = format!("http://{addr}/dl/Game.pkg");
        let p = RemoteSource::probe_any(&url, false).unwrap();
        assert!(!p.ranges);
        assert_eq!((p.total_size, p.filename.as_str()), (5, "Game.pkg"));
        let err = RemoteSource::probe_with_options(&url, false).unwrap_err();
        assert_eq!(err, NO_RANGES);

        let (mut body, len) = RemoteSource::open_whole(&url, false).unwrap();
        let mut got = Vec::new();
        body.read_to_end(&mut got).unwrap();
        assert_eq!((got.as_slice(), len), (&b"hello"[..], Some(5)));

        // No size: nothing can tell a complete download from a cut one.
        let addr = spawn_scripted_origin(|_| {
            b"HTTP/1.1 200 OK\r\nConnection: close\r\n\r\nhello".to_vec()
        });
        let err = RemoteSource::probe_any(&format!("http://{addr}/x"), false).unwrap_err();
        assert!(err.contains("does not say how big"), "{err}");

        // An error status is neither.
        let addr = spawn_scripted_origin(|_| {
            b"HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n".to_vec()
        });
        let err = RemoteSource::probe_any(&format!("http://{addr}/x"), false).unwrap_err();
        assert!(err.contains("404"), "{err}");
        assert!(RemoteSource::open_whole(&format!("http://{addr}/x"), false).is_err());

        let addr = spawn_scripted_origin(|_| {
            b"HTTP/1.1 206 Partial Content\r\nContent-Range: bytes 0-0/100\r\nContent-Length: 1\r\n\
              Connection: close\r\n\r\nx"
                .to_vec()
        });
        assert!(
            RemoteSource::probe_any(&format!("http://{addr}/x"), false)
                .unwrap()
                .ranges
        );
    }

    #[test]
    fn a_guarded_fetch_stays_away_from_this_machine_and_link_local() {
        let refused = |s: &str| link_target_refused(s.parse().unwrap());
        for addr in [
            "127.0.0.1:80",
            "127.1.2.3:80",
            "0.0.0.0:80",
            "169.254.169.254:80",
            "224.0.0.1:80",
            "255.255.255.255:80",
            "[::1]:80",
            "[::]:80",
            "[fe80::1]:80",
            "[ff02::1]:80",
            "[::ffff:127.0.0.1]:80",
            "[::ffff:169.254.169.254]:80",
        ] {
            assert!(refused(addr), "{addr}");
        }
        // A NAS on the LAN, a server on the internet: what links are for.
        for addr in [
            "192.168.1.20:80",
            "10.0.0.5:80",
            "172.16.0.9:80",
            "93.184.216.34:443",
            "[2606:2800:220:1:248:1893:25c8:1946]:443",
            "[fd00::1]:80",
        ] {
            assert!(!refused(addr), "{addr}");
        }
    }

    static REFUSED_PORT: std::sync::atomic::AtomicU16 = std::sync::atomic::AtomicU16::new(0);

    fn refused_port(addr: std::net::SocketAddr) -> bool {
        addr.port() == REFUSED_PORT.load(Ordering::SeqCst)
    }

    /// A proxy is set, but the host is in NO_PROXY: ureq connects to it directly.
    #[test]
    fn a_guarded_fetch_refuses_a_host_that_goes_around_the_proxy() {
        let reached = Arc::new(AtomicUsize::new(0));
        let hit = reached.clone();
        let inner = spawn_scripted_origin(move |_| {
            hit.fetch_add(1, Ordering::SeqCst);
            b"HTTP/1.1 200 OK\r\nContent-Length: 0\r\nConnection: close\r\n\r\n".to_vec()
        });
        let agent = |no_proxy: &str| {
            let proxy = ureq::Proxy::builder(ureq::ProxyProtocol::Http)
                .host("192.0.2.1")
                .port(9)
                .no_proxy(no_proxy)
                .build()
                .unwrap();
            ureq::Agent::with_parts(
                ureq::Agent::config_builder()
                    .proxy(Some(proxy))
                    .timeout_global(Some(Duration::from_millis(500)))
                    .build(),
                ureq::unversioned::transport::DefaultConnector::default(),
                GuardedResolver {
                    inner: Default::default(),
                    refused: link_target_refused,
                },
            )
        };
        let err = agent("127.0.0.1")
            .get(format!("http://{inner}/secret"))
            .call()
            .expect_err("this computer is refused");
        assert!(err.to_string().contains("open to the network"), "{err}");
        assert_eq!(reached.load(Ordering::SeqCst), 0, "nothing reached it");
        let uri: ureq::http::Uri = format!("http://{inner}/x").parse().unwrap();
        assert!(!goes_through_proxy(agent("127.0.0.1").config(), &uri));
        assert!(goes_through_proxy(agent("other.lan").config(), &uri));
    }

    /// Checked at connect time, so a redirect to a refused address is stopped as well (and the
    /// link it came from need not look like anything).
    #[test]
    fn a_guarded_fetch_refuses_at_every_hop_of_a_redirect() {
        let reached = Arc::new(AtomicUsize::new(0));
        let hit = reached.clone();
        let inner = spawn_scripted_origin(move |_| {
            hit.fetch_add(1, Ordering::SeqCst);
            b"HTTP/1.1 200 OK\r\nContent-Length: 0\r\nConnection: close\r\n\r\n".to_vec()
        });
        REFUSED_PORT.store(inner.port(), Ordering::SeqCst);
        let outer = spawn_scripted_origin(move |_| {
            format!(
                "HTTP/1.1 302 Found\r\nLocation: http://{inner}/secret\r\nContent-Length: 0\r\n\
                 Connection: close\r\n\r\n"
            )
            .into_bytes()
        });
        let agent = build_agent_guarded(1, false, Some(refused_port));
        // An HTTP proxy from the environment would see the hops instead of this resolver.
        if agent.config().proxy().is_some() {
            return;
        }
        let err = agent
            .get(format!("http://{outer}/get"))
            .call()
            .expect_err("the second hop is refused");
        assert!(err.to_string().contains("open to the network"), "{err}");
        assert_eq!(reached.load(Ordering::SeqCst), 0, "nothing reached it");
        // Unguarded, the same link goes through.
        let open = build_agent_guarded(1, false, None);
        assert_eq!(
            open.get(format!("http://{outer}/get"))
                .call()
                .unwrap()
                .status(),
            200
        );
    }

    #[test]
    fn a_loopback_only_engine_does_not_guard_its_links() {
        // No PS5UPLOAD_ALLOW_IP in a test run: a link to this computer works, as it must for the
        // desktop app and for every test here that serves from loopback.
        assert!(!links_are_guarded());
    }

    /// An origin that answers every request with a redirect to `location(asked path)`, counting
    /// them. One request per connection.
    fn spawn_redirector(
        location: impl Fn(&str) -> String + Send + Sync + 'static,
    ) -> (std::net::SocketAddr, Arc<AtomicUsize>) {
        let listener = TcpListener::bind("127.0.0.1:0").expect("bind");
        let addr = listener.local_addr().expect("addr");
        let hits = Arc::new(AtomicUsize::new(0));
        let counter = hits.clone();
        let location = Arc::new(location);
        std::thread::spawn(move || {
            for conn in listener.incoming() {
                let Ok(mut stream) = conn else { break };
                let (counter, location) = (counter.clone(), location.clone());
                std::thread::spawn(move || {
                    let Ok(peer) = stream.try_clone() else { return };
                    let mut reader = BufReader::new(peer);
                    let mut first = String::new();
                    if reader.read_line(&mut first).unwrap_or(0) == 0 {
                        return;
                    }
                    loop {
                        let mut line = String::new();
                        if reader.read_line(&mut line).unwrap_or(0) == 0 || line.trim().is_empty() {
                            break;
                        }
                    }
                    counter.fetch_add(1, Ordering::SeqCst);
                    let path = first.split_whitespace().nth(1).unwrap_or("/").to_string();
                    let _ = write!(
                        stream,
                        "HTTP/1.1 302 Found\r\nLocation: {}\r\nContent-Length: 0\r\n\
                         Connection: close\r\n\r\n",
                        location(&path)
                    );
                });
            }
        });
        (addr, hits)
    }

    /// What a release download does: the link answers 302 with a signed storage URL of about a
    /// thousand characters, and only that URL serves the bytes. The probe, every range read and
    /// the package header all go through it (the Range header survives the hop). The console is
    /// never shown that URL: it is far over the 127 bytes its installer takes.
    #[test]
    fn a_link_that_redirects_to_a_long_signed_url_is_read_through_the_redirect() {
        let mut data = crate::install::certainly_a_game_tests::ps5_pkg_with_id(
            1,
            0,
            "UP9000-FAKE99261_00-PS5UPLOADPLAY000",
        );
        data.resize(256 * 1024, 0xA5);
        let origin = spawn_origin(data.clone(), 0, false);
        let signed = format!(
            "http://{}/production-release-asset/1131512003/06ba9cd5?sp=r&sig={}&\
             response-content-disposition=attachment%3B%20filename%3DPS5Upload-Play.pkg",
            origin.addr,
            "A".repeat(900)
        );
        assert!(signed.len() > 900);
        let target = signed.clone();
        let (link, hops) = spawn_redirector(move |_| target.clone());
        let url = format!("http://{link}/releases/download/v13.0.21/PS5Upload-Play.pkg");

        let probe = RemoteSource::probe_with_options(&url, false).expect("probe follows the 302");
        assert_eq!(probe.total_size, data.len() as u64);
        assert!(probe.ranges);
        let source = RemoteSource::new_with_options(url, probe.total_size, false);
        let at = 200_000usize;
        assert_eq!(
            source
                .read_range(at as u64, at as u64 + 99)
                .expect("a range read on the final URL"),
            &data[at..at + 100],
            "the Range header must reach the final URL"
        );
        let head = ps5upload_pkg::metadata_from_reader(|off, len| {
            if len == 0 {
                return Some(Vec::new());
            }
            source.read_range(off, off + len - 1).ok()
        })
        .expect("the header reads through the redirect");
        assert_eq!(head.content_id, "UP9000-FAKE99261_00-PS5UPLOADPLAY000");
        assert!(
            hops.load(Ordering::SeqCst) >= 2,
            "every request went through the link"
        );
    }

    /// A link that redirects to itself ends with a clear answer, not a hang.
    #[test]
    fn a_redirect_loop_ends_with_a_clear_error() {
        let me = Arc::new(std::sync::OnceLock::<std::net::SocketAddr>::new());
        let at = me.clone();
        let (link, hops) =
            spawn_redirector(move |path| format!("http://{}{path}x", at.get().expect("set")));
        me.set(link).unwrap();
        let err = RemoteSource::probe_with_options(&format!("http://{link}/a.pkg"), false)
            .expect_err("a loop is refused");
        assert!(err.contains("redirects more than"), "{err}");
        let n = hops.load(Ordering::SeqCst) as u32;
        assert!(n <= LINK_MAX_REDIRECTS + 1, "capped, followed {n}");
    }

    /// Deterministic, position-dependent body: every byte encodes its own
    /// offset, so a misplaced piece is guaranteed to mismatch.
    pub(crate) fn body(size: usize) -> Vec<u8> {
        (0..size).map(|i| (i * 31 + 7) as u8).collect()
    }

    pub(crate) struct Origin {
        pub(crate) addr: std::net::SocketAddr,
        requests: Arc<AtomicUsize>,
        /// The ranges asked for, first and last byte.
        pub(crate) ranges: Arc<Mutex<Vec<(usize, usize)>>>,
        /// Answer the first N range requests with a truncated body to prove
        /// the resume path, then behave normally.
        _shutdown: Arc<AtomicUsize>,
    }

    /// `truncate_first`: how many initial range responses stop halfway,
    /// simulating an origin that drops connections partway through.
    pub(crate) fn spawn_origin(
        data: Vec<u8>,
        truncate_first: usize,
        ignore_ranges: bool,
    ) -> Origin {
        let listener = TcpListener::bind("127.0.0.1:0").expect("bind loopback");
        let addr = listener.local_addr().expect("local addr");
        let requests = Arc::new(AtomicUsize::new(0));
        let shutdown = Arc::new(AtomicUsize::new(0));
        let counter = requests.clone();
        let ranges = Arc::new(Mutex::new(Vec::new()));
        let asked = ranges.clone();
        let data = Arc::new(data);
        std::thread::spawn(move || {
            for conn in listener.incoming() {
                let Ok(stream) = conn else { break };
                let data = data.clone();
                let counter = counter.clone();
                let asked = asked.clone();
                std::thread::spawn(move || {
                    let _ = serve_one(
                        stream,
                        &data,
                        &counter,
                        &asked,
                        truncate_first,
                        ignore_ranges,
                    );
                });
            }
        });
        Origin {
            addr,
            requests,
            ranges,
            _shutdown: shutdown,
        }
    }

    fn serve_one(
        mut stream: TcpStream,
        data: &[u8],
        counter: &AtomicUsize,
        asked: &Mutex<Vec<(usize, usize)>>,
        truncate_first: usize,
        ignore_ranges: bool,
    ) -> std::io::Result<()> {
        let mut reader = BufReader::new(stream.try_clone()?);
        let mut range: Option<(usize, usize)> = None;
        loop {
            let mut line = String::new();
            if reader.read_line(&mut line)? == 0 {
                return Ok(());
            }
            if line == "\r\n" || line == "\n" {
                break;
            }
            if let Some(v) = line.to_ascii_lowercase().strip_prefix("range: bytes=") {
                let v = v.trim();
                if let Some((a, b)) = v.split_once('-') {
                    let start: usize = a.trim().parse().unwrap_or(0);
                    let end: usize = b
                        .trim()
                        .parse()
                        .unwrap_or_else(|_| data.len().saturating_sub(1));
                    range = Some((start, end.min(data.len().saturating_sub(1))));
                }
            }
        }

        let n = counter.fetch_add(1, Ordering::SeqCst);
        if let Some(range) = range {
            asked.lock().unwrap().push(range);
        }
        match range {
            Some((start, end)) if !ignore_ranges => {
                let full = &data[start..=end];
                // Early responses send only half the body and close, which is
                // exactly the mid-piece death `fetch_piece` must resume from.
                let send = if n < truncate_first {
                    &full[..full.len() / 2]
                } else {
                    full
                };
                write!(
                    stream,
                    "HTTP/1.1 206 Partial Content\r\n\
                     Content-Type: application/octet-stream\r\n\
                     Accept-Ranges: bytes\r\n\
                     Content-Range: bytes {start}-{end}/{}\r\n\
                     Content-Length: {}\r\n\
                     Connection: close\r\n\r\n",
                    data.len(),
                    full.len(),
                )?;
                stream.write_all(send)?;
            }
            _ => {
                write!(
                    stream,
                    "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                    data.len()
                )?;
                stream.write_all(data)?;
            }
        }
        stream.flush()
    }

    fn source_for(origin: &Origin, total: u64, window_mb: u64, threads: usize) -> RemoteSource {
        let mut s = RemoteSource::new(format!("http://{}/game.pkg", origin.addr), total);
        s.window_bytes = window_mb * 1024 * 1024;
        s.parallelism = threads;
        s
    }

    /// Poll for a condition rather than sleeping a fixed amount: the readahead
    /// runs on its own thread, and a fixed sleep is the classic flaky-CI bug.
    fn wait_until(deadline: std::time::Duration, mut cond: impl FnMut() -> bool) -> bool {
        let start = std::time::Instant::now();
        while start.elapsed() < deadline {
            if cond() {
                return true;
            }
            std::thread::sleep(std::time::Duration::from_millis(10));
        }
        cond()
    }

    /// Are the pieces of one window ACTUALLY fetched concurrently?
    ///
    /// This is not a style question. A user's link install sat at 1.9 MB/s
    /// while the same URL pulled 40-50 MB/s in a multi-connection downloader
    /// on the same machine and line. Every piece shares one `ureq::Agent`, and
    /// if that Agent serialises them then "8 parallel pieces" is one
    /// connection wearing a disguise — which looks exactly like a slow origin
    /// from the outside and is the difference between 1.9 MB/s and 15.
    ///
    /// The origin here holds every response open for a beat and records the
    /// high-water mark of simultaneously open requests. With N pieces truly in
    /// flight that mark is N; if the Agent serialises, it is 1.
    #[test]
    fn window_pieces_are_fetched_concurrently_not_serialised() {
        let threads = 8usize;
        let window_mb = 8u64;
        let total = window_mb * 1024 * 1024;
        let hold = Duration::from_millis(120);

        let live = Arc::new(AtomicUsize::new(0));
        let peak = Arc::new(AtomicUsize::new(0));
        let data = Arc::new(body(total as usize));
        let listener = std::net::TcpListener::bind("127.0.0.1:0").expect("bind");
        let addr = listener.local_addr().expect("addr");
        {
            let (live, peak, data) = (live.clone(), peak.clone(), data.clone());
            std::thread::spawn(move || {
                for conn in listener.incoming() {
                    let Ok(stream) = conn else { break };
                    let (live, peak, data) = (live.clone(), peak.clone(), data.clone());
                    std::thread::spawn(move || {
                        let n = live.fetch_add(1, Ordering::SeqCst) + 1;
                        peak.fetch_max(n, Ordering::SeqCst);
                        // Hold the request open so genuine overlap is visible.
                        std::thread::sleep(hold);
                        let _ = serve_one(
                            stream,
                            &data,
                            &AtomicUsize::new(0),
                            &Mutex::default(),
                            0,
                            false,
                        );
                        live.fetch_sub(1, Ordering::SeqCst);
                    });
                }
            });
        }

        let mut src = RemoteSource::new(format!("http://{addr}/game.pkg"), total);
        src.window_bytes = window_mb * 1024 * 1024;
        src.parallelism = threads;

        let started = std::time::Instant::now();
        let got = src.read_range(0, total - 1).expect("window fetch");
        let elapsed = started.elapsed();
        assert_eq!(got.len(), total as usize, "short window");

        let seen = peak.load(Ordering::SeqCst);
        assert_eq!(
            seen, threads,
            "expected {threads} concurrent origin requests, saw {seen} — the \
             shared ureq::Agent is serialising the pieces, so the window's \
             throughput is one connection's, not {threads}"
        );
        // Serialised would be threads * hold; concurrent is ~one hold.
        assert!(
            elapsed < hold * (threads as u32) / 2,
            "window took {elapsed:?}; concurrent pieces should finish in about \
             one {hold:?} hold, serialised ones in {threads} of them"
        );
    }

    /// A keep-alive origin: serves any number of sequential ranged GETs on
    /// one socket, exactly as a real HTTP/1.1 server does. The shared
    /// `serve_one` helper answers a single request and hangs up, which would
    /// make a connection-reuse test measure the stub instead of ureq.
    fn spawn_keepalive_origin(data: Vec<u8>, accepted: Arc<AtomicUsize>) -> std::net::SocketAddr {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").expect("bind");
        let addr = listener.local_addr().expect("addr");
        let data = Arc::new(data);
        std::thread::spawn(move || {
            for conn in listener.incoming() {
                let Ok(mut stream) = conn else { break };
                accepted.fetch_add(1, Ordering::SeqCst);
                let data = data.clone();
                std::thread::spawn(move || {
                    let Ok(peer) = stream.try_clone() else { return };
                    let mut reader = BufReader::new(peer);
                    // One iteration per request on this socket.
                    loop {
                        let mut range: Option<(usize, usize)> = None;
                        let mut saw_request = false;
                        loop {
                            let mut line = String::new();
                            match reader.read_line(&mut line) {
                                Ok(0) => return,
                                Ok(_) => {}
                                Err(_) => return,
                            }
                            if line == "\r\n" || line == "\n" {
                                break;
                            }
                            saw_request = true;
                            if let Some(v) = line.to_ascii_lowercase().strip_prefix("range: bytes=")
                            {
                                if let Some((a, b)) = v.trim().split_once('-') {
                                    let st: usize = a.trim().parse().unwrap_or(0);
                                    let en: usize =
                                        b.trim().parse().unwrap_or(data.len().saturating_sub(1));
                                    range = Some((st, en.min(data.len() - 1)));
                                }
                            }
                        }
                        if !saw_request {
                            return;
                        }
                        let (st, en) = range.unwrap_or((0, data.len() - 1));
                        let body = &data[st..=en];
                        let head = format!(
                            "HTTP/1.1 206 Partial Content\r\n\
                             Content-Range: bytes {}-{}/{}\r\n\
                             Content-Length: {}\r\n\
                             Connection: keep-alive\r\n\r\n",
                            st,
                            en,
                            data.len(),
                            body.len(),
                        );
                        if stream.write_all(head.as_bytes()).is_err()
                            || stream.write_all(body).is_err()
                            || stream.flush().is_err()
                        {
                            return;
                        }
                    }
                });
            }
        });
        addr
    }

    /// The origin line must name the HOST and nothing else from the URL.
    ///
    /// Install links carry signed tokens in their path and query; logging the
    /// full URL would put them in every bug report. The host is what tells us
    /// who is limiting us, and is safe to keep.
    #[test]
    fn the_origin_log_keeps_the_host_and_drops_the_secret_part() {
        let total = 1024usize;
        let sockets = Arc::new(AtomicUsize::new(0));
        let addr = spawn_keepalive_origin(body(total), sockets);
        // A path and query of the shape a real signed link has.
        let url = format!("http://{addr}/pkg/game.pkg?token=SECRET123&exp=999");
        let probe = RemoteSource::probe_with_options(&url, false).expect("probe");
        assert_eq!(probe.total_size, total as u64);

        // Derive the host the same way the log does, and check the secret is
        // not part of it.
        let host = log_host(&url);
        assert_eq!(host, addr.ip().to_string());
        assert!(!host.contains("SECRET123"), "token leaked into the host");
        assert!(!host.contains("game.pkg"), "path leaked into the host");
    }

    /// Live throughput check against a REAL origin, for comparing our client
    /// with a download manager on the same link. Ignored by default (needs
    /// network). Point it anywhere with:
    ///
    ///   PS5UPLOAD_TEST_URL=https://host/file cargo test -p ps5upload-engine \
    ///     --lib live_origin_throughput -- --ignored --nocapture
    #[test]
    #[ignore]
    fn live_origin_throughput() {
        let Ok(url) = std::env::var("PS5UPLOAD_TEST_URL") else {
            eprintln!("set PS5UPLOAD_TEST_URL");
            return;
        };
        let probe = RemoteSource::probe_with_options(&url, false).expect("probe");
        let threads: usize = std::env::var("PS5UPLOAD_URL_THREADS")
            .ok()
            .and_then(|v| v.parse().ok())
            .unwrap_or(8);
        let mut src = RemoteSource::new(url, probe.total_size);
        src.parallelism = threads;
        let win = src.window_bytes.min(probe.total_size);
        let started = std::time::Instant::now();
        let got = src.read_range(0, win - 1).expect("window");
        let secs = started.elapsed().as_secs_f64();
        eprintln!(
            "RESULT threads={threads} bytes={} in {secs:.2}s = {:.1} MB/s",
            got.len(),
            got.len() as f64 / secs / 1e6
        );
    }

    /// A 429 must be waited out, not retried to death.
    ///
    /// Hosts that serve large files commonly answer a burst of parallel range
    /// requests with 429. Before this, that arrived as an opaque ureq error,
    /// was counted as a no-progress stall, retried four times inside a second
    /// and then failed the whole install — verified live against a public
    /// host that rate-limited an 8-way ranged burst. The origin here refuses
    /// the first two requests per connection with `Retry-After: 1`, then
    /// serves normally.
    #[test]
    fn a_rate_limited_origin_is_waited_out_not_failed() {
        let total = 2 * 1024 * 1024u64;
        let refusals = Arc::new(AtomicUsize::new(2));
        let data = Arc::new(body(total as usize));
        let listener = std::net::TcpListener::bind("127.0.0.1:0").expect("bind");
        let addr = listener.local_addr().expect("addr");
        {
            let (refusals, data) = (refusals.clone(), data.clone());
            std::thread::spawn(move || {
                for conn in listener.incoming() {
                    let Ok(mut stream) = conn else { break };
                    let (refusals, data) = (refusals.clone(), data.clone());
                    std::thread::spawn(move || {
                        let Ok(peer) = stream.try_clone() else { return };
                        let mut reader = BufReader::new(peer);
                        loop {
                            let mut saw = false;
                            let mut range = (0usize, data.len() - 1);
                            loop {
                                let mut line = String::new();
                                match reader.read_line(&mut line) {
                                    Ok(0) | Err(_) => return,
                                    Ok(_) => {}
                                }
                                if line == "\r\n" || line == "\n" {
                                    break;
                                }
                                saw = true;
                                let lower = line.to_ascii_lowercase();
                                if let Some((a, b)) = lower
                                    .strip_prefix("range: bytes=")
                                    .and_then(|v| v.trim().split_once('-'))
                                {
                                    range = (a.parse().unwrap(), b.parse().unwrap());
                                }
                            }
                            if !saw {
                                return;
                            }
                            #[allow(deprecated)] // pre-1.99 spelling of try_update
                            let refuse = refusals
                                .fetch_update(Ordering::SeqCst, Ordering::SeqCst, |n| {
                                    if n > 0 {
                                        Some(n - 1)
                                    } else {
                                        None
                                    }
                                })
                                .is_ok();
                            let resp = if refuse {
                                "HTTP/1.1 429 Too Many Requests\r\n\
                                 Retry-After: 1\r\nContent-Length: 0\r\n\
                                 Connection: keep-alive\r\n\r\n"
                                    .to_string()
                            } else {
                                format!(
                                    "HTTP/1.1 206 Partial Content\r\n\
                                     Content-Range: bytes {}-{}/{}\r\n\
                                     Content-Length: {}\r\n\
                                     Connection: keep-alive\r\n\r\n",
                                    range.0,
                                    range.1,
                                    data.len(),
                                    range.1 - range.0 + 1
                                )
                            };
                            if stream.write_all(resp.as_bytes()).is_err() {
                                return;
                            }
                            if !refuse && stream.write_all(&data[range.0..=range.1]).is_err() {
                                return;
                            }
                            if stream.flush().is_err() {
                                return;
                            }
                        }
                    });
                }
            });
        }

        let mut src = RemoteSource::new(format!("http://{addr}/game.pkg"), total);
        src.window_bytes = total;
        src.parallelism = 1;
        let got = src
            .read_range(0, total - 1)
            .expect("a 429 must not fail the fetch");
        assert_eq!(got.len(), total as usize);
        assert_eq!(&got[..], &body(total as usize)[..], "wrong bytes");
    }

    /// A cancel ends a fetch that is waiting out a rate limit. The origin here answers every
    /// request 429 with `Retry-After: 30`: without the stop check the read came back after
    /// hours (512 attempts of 30 s a piece), long after the job was cancelled.
    #[test]
    fn a_cancel_ends_a_fetch_that_is_waiting_out_a_rate_limit() {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").expect("bind");
        let addr = listener.local_addr().expect("addr");
        std::thread::spawn(move || {
            for conn in listener.incoming() {
                let Ok(mut stream) = conn else { break };
                std::thread::spawn(move || {
                    let Ok(peer) = stream.try_clone() else { return };
                    let mut reader = BufReader::new(peer);
                    loop {
                        let mut saw = false;
                        loop {
                            let mut line = String::new();
                            match reader.read_line(&mut line) {
                                Ok(0) | Err(_) => return,
                                Ok(_) => {}
                            }
                            if line == "\r\n" || line == "\n" {
                                break;
                            }
                            saw = true;
                        }
                        let resp = "HTTP/1.1 429 Too Many Requests\r\n\
                                    Retry-After: 30\r\nContent-Length: 0\r\n\
                                    Connection: keep-alive\r\n\r\n";
                        if !saw || stream.write_all(resp.as_bytes()).is_err() {
                            return;
                        }
                    }
                });
            }
        });

        let total = 64 * 1024u64;
        let cancelled = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let flag = cancelled.clone();
        let mut src = RemoteSource::new(format!("http://{addr}/game.pkg"), total)
            .with_stop(move || flag.load(Ordering::Relaxed));
        src.window_bytes = total;
        src.parallelism = 1;
        let started = std::time::Instant::now();
        let canceller = std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(300));
            cancelled.store(true, Ordering::Relaxed);
        });
        let err = src
            .read_range(0, total - 1)
            .expect_err("a cancelled fetch must not succeed");
        canceller.join().unwrap();
        assert!(err.to_string().contains(FETCH_STOPPED), "{err}");
        assert!(
            started.elapsed() < Duration::from_secs(10),
            "the fetch outlived its cancel by {:?}",
            started.elapsed()
        );

        // The same for a source stopped by its owner (a link install the user stopped).
        let mut src = RemoteSource::new(format!("http://{addr}/game.pkg"), total);
        src.window_bytes = total;
        src.parallelism = 1;
        let src = Arc::new(src);
        let started = std::time::Instant::now();
        let stopper = {
            let src = src.clone();
            std::thread::spawn(move || {
                std::thread::sleep(Duration::from_millis(300));
                src.stop();
            })
        };
        let err = src
            .read_range(0, total - 1)
            .expect_err("a stopped fetch must not succeed");
        stopper.join().unwrap();
        assert!(err.to_string().contains(FETCH_STOPPED), "{err}");
        assert!(started.elapsed() < Duration::from_secs(10));
    }

    /// An origin that throttles EVERY connection alike must not be fought
    /// with reconnections.
    ///
    /// Measured in the field on 5.31.4: a host serving all eight connections
    /// at 460-621 kB/s tripped the old absolute 600 kB/s trigger on nearly
    /// every chunk — 20 rotations per window against a cap of 24, on 29 of 48
    /// windows — and pushed time-to-first-byte from 652 ms to 1602 ms while
    /// finding no faster slot, because none existed. Rotation must key off a
    /// faster connection having actually been SEEN, not off a fixed number.
    #[test]
    fn a_uniformly_slow_origin_is_not_fought_with_reconnections() {
        let total = 8 * 1024 * 1024u64;
        let data = Arc::new(body(total as usize));
        let listener = std::net::TcpListener::bind("127.0.0.1:0").expect("bind");
        let addr = listener.local_addr().expect("addr");
        let sockets = Arc::new(AtomicUsize::new(0));
        {
            let (data, sockets) = (data.clone(), sockets.clone());
            std::thread::spawn(move || {
                for conn in listener.incoming() {
                    let Ok(mut stream) = conn else { break };
                    sockets.fetch_add(1, Ordering::SeqCst);
                    let data = data.clone();
                    std::thread::spawn(move || {
                        let Ok(peer) = stream.try_clone() else { return };
                        let mut reader = BufReader::new(peer);
                        loop {
                            let mut range = None;
                            let mut saw = false;
                            loop {
                                let mut line = String::new();
                                match reader.read_line(&mut line) {
                                    Ok(0) | Err(_) => return,
                                    Ok(_) => {}
                                }
                                if line == "\r\n" || line == "\n" {
                                    break;
                                }
                                saw = true;
                                if let Some(v) =
                                    line.to_ascii_lowercase().strip_prefix("range: bytes=")
                                {
                                    if let Some((a, b)) = v.trim().split_once('-') {
                                        let st: usize = a.trim().parse().unwrap_or(0);
                                        let en: usize = b.trim().parse().unwrap_or(data.len() - 1);
                                        range = Some((st, en.min(data.len() - 1)));
                                    }
                                }
                            }
                            if !saw {
                                return;
                            }
                            // EVERY connection equally slow — no favourites.
                            std::thread::sleep(Duration::from_millis(120));
                            let (st, en) = range.unwrap_or((0, data.len() - 1));
                            let body_ = &data[st..=en];
                            let head = format!(
                                "HTTP/1.1 206 Partial Content\r\n\
                                 Content-Range: bytes {}-{}/{}\r\n\
                                 Content-Length: {}\r\nConnection: keep-alive\r\n\r\n",
                                st,
                                en,
                                data.len(),
                                body_.len()
                            );
                            if stream.write_all(head.as_bytes()).is_err()
                                || stream.write_all(body_).is_err()
                                || stream.flush().is_err()
                            {
                                return;
                            }
                        }
                    });
                }
            });
        }

        let mut src = RemoteSource::new(format!("http://{addr}/game.pkg"), total);
        src.window_bytes = total;
        src.parallelism = 4;
        // Pin the count: this test counts SOCKETS to prove rotation stays
        // quiet, and a ramping connection count would open sockets of its own
        // and confound that.
        src.max_parallelism = 4;
        src.active = AtomicUsize::new(4);
        src.worker_agents = (0..4).map(|_| Mutex::new(build_agent(1, false))).collect();
        let got = src.read_range(0, total - 1).expect("window");
        assert_eq!(got.len(), total as usize);

        // With no disparity to chase, the four workers must keep their four
        // connections rather than burning handshakes on identical ones.
        let n = sockets.load(Ordering::SeqCst);
        assert_eq!(
            n, 4,
            "origin saw {n} sockets for 4 workers: rotation fired against an \
             origin that throttles every connection alike, which only costs \
             handshakes"
        );
    }

    /// A connection the origin has throttled must be discarded, not kept.
    ///
    /// This is what separates a download manager from a pooled HTTP client.
    /// Some hosts serve a connection at full speed until it has carried a
    /// quota, then throttle THAT socket for good; keeping it — which pooling
    /// does, and which our own connection-reuse fix made us do — locks in the
    /// penalty for the rest of the install. This origin gives each socket one
    /// fast chunk and crawls thereafter, so the only way to stay fast is to
    /// reconnect.
    #[test]
    fn a_throttled_connection_is_dropped_and_reopened() {
        let total = 8 * 1024 * 1024u64;
        let data = Arc::new(body(total as usize));
        let listener = std::net::TcpListener::bind("127.0.0.1:0").expect("bind");
        let addr = listener.local_addr().expect("addr");
        let sockets = Arc::new(AtomicUsize::new(0));
        {
            let (data, sockets) = (data.clone(), sockets.clone());
            std::thread::spawn(move || {
                for conn in listener.incoming() {
                    let Ok(mut stream) = conn else { break };
                    sockets.fetch_add(1, Ordering::SeqCst);
                    let data = data.clone();
                    std::thread::spawn(move || {
                        let Ok(peer) = stream.try_clone() else { return };
                        let mut reader = BufReader::new(peer);
                        let mut served = 0u32;
                        loop {
                            let mut range = None;
                            let mut saw = false;
                            loop {
                                let mut line = String::new();
                                match reader.read_line(&mut line) {
                                    Ok(0) | Err(_) => return,
                                    Ok(_) => {}
                                }
                                if line == "\r\n" || line == "\n" {
                                    break;
                                }
                                saw = true;
                                if let Some(v) =
                                    line.to_ascii_lowercase().strip_prefix("range: bytes=")
                                {
                                    if let Some((a, b)) = v.trim().split_once('-') {
                                        let st: usize = a.trim().parse().unwrap_or(0);
                                        let en: usize = b.trim().parse().unwrap_or(data.len() - 1);
                                        range = Some((st, en.min(data.len() - 1)));
                                    }
                                }
                            }
                            if !saw {
                                return;
                            }
                            // Per-SOCKET quota: fast once, throttled after.
                            if served > 0 {
                                std::thread::sleep(Duration::from_millis(400));
                            }
                            served += 1;
                            let (st, en) = range.unwrap_or((0, data.len() - 1));
                            let body_ = &data[st..=en];
                            let head = format!(
                                "HTTP/1.1 206 Partial Content\r\n\
                                 Content-Range: bytes {}-{}/{}\r\n\
                                 Content-Length: {}\r\nConnection: keep-alive\r\n\r\n",
                                st,
                                en,
                                data.len(),
                                body_.len()
                            );
                            if stream.write_all(head.as_bytes()).is_err()
                                || stream.write_all(body_).is_err()
                                || stream.flush().is_err()
                            {
                                return;
                            }
                        }
                    });
                }
            });
        }

        let mut src = RemoteSource::new(format!("http://{addr}/game.pkg"), total);
        src.window_bytes = total;
        src.parallelism = 2;
        src.worker_agents = (0..2).map(|_| Mutex::new(build_agent(1, false))).collect();
        // The disparity rule needs a fast connection to compare against, which
        // this origin provides: the first socket is immediate and the rest are
        // throttled, so `best_conn_kbps` climbs high and the slow ones fall
        // below best/disparity.
        src.rotate_disparity = ROTATE_DISPARITY;
        let got = src.read_range(0, total - 1).expect("window");
        assert_eq!(got.len(), total as usize);
        assert_eq!(&got[..], &body(total as usize)[..], "wrong bytes");

        // 8 chunks over 2 workers. Keeping one socket each would mean the
        // origin sees exactly 2; rotating away from a throttled socket means
        // it sees more.
        let n = sockets.load(Ordering::SeqCst);
        assert!(
            n > 2,
            "origin saw only {n} sockets for 2 workers: a throttled \
             connection was kept instead of being reopened"
        );
    }

    /// A throttled connection must not set the pace for the whole window.
    ///
    /// This reproduces what a user's origin actually did: it serves the first
    /// connection at full speed and every other one at a crawl. With a fixed
    /// piece per connection the window took as long as the slowest piece —
    /// measured at 0.1% median error across 71 real windows, with the fast
    /// connection idle for twenty seconds of each. With a shared queue the
    /// fast connection keeps taking chunks, so the window finishes in roughly
    /// the time that one fast connection needs for the whole thing.
    #[test]
    fn a_throttled_connection_does_not_set_the_window_pace() {
        // 32 MiB = 32 chunks for 8 connections, so there is real work to
        // steal. With one chunk per connection the queue cannot help and the
        // test would prove nothing.
        let total = 32 * 1024 * 1024u64;
        // Per-connection BANDWIDTH: the first socket is fast, the rest crawl.
        // Throttling per byte, not per request, is what a real origin does —
        // a per-request delay would penalise the queue's smaller chunks and
        // flatter the old fixed-piece split.
        let seen = Arc::new(AtomicUsize::new(0));
        let data = Arc::new(body(total as usize));
        let listener = std::net::TcpListener::bind("127.0.0.1:0").expect("bind");
        let addr = listener.local_addr().expect("addr");
        {
            let (seen, data) = (seen.clone(), data.clone());
            std::thread::spawn(move || {
                for conn in listener.incoming() {
                    let Ok(mut stream) = conn else { break };
                    let n = seen.fetch_add(1, Ordering::SeqCst);
                    let slow = n > 0;
                    let data = data.clone();
                    std::thread::spawn(move || {
                        let Ok(peer) = stream.try_clone() else { return };
                        let mut reader = BufReader::new(peer);
                        loop {
                            let mut range = None;
                            let mut saw = false;
                            loop {
                                let mut line = String::new();
                                match reader.read_line(&mut line) {
                                    Ok(0) | Err(_) => return,
                                    Ok(_) => {}
                                }
                                if line == "\r\n" || line == "\n" {
                                    break;
                                }
                                saw = true;
                                if let Some(v) =
                                    line.to_ascii_lowercase().strip_prefix("range: bytes=")
                                {
                                    if let Some((a, b)) = v.trim().split_once('-') {
                                        let st: usize = a.trim().parse().unwrap_or(0);
                                        let en: usize = b.trim().parse().unwrap_or(data.len() - 1);
                                        range = Some((st, en.min(data.len() - 1)));
                                    }
                                }
                            }
                            if !saw {
                                return;
                            }
                            // The throttle: a slow connection takes 1 s per
                            // chunk, a fast one is immediate.
                            let (st, en) = range.unwrap_or((0, data.len() - 1));
                            if slow {
                                let mib = ((en - st + 1) as u64).div_ceil(1024 * 1024);
                                std::thread::sleep(Duration::from_millis(1000 * mib));
                            }
                            let body_ = &data[st..=en];
                            let head = format!(
                                "HTTP/1.1 206 Partial Content\r\n\
                                 Content-Range: bytes {}-{}/{}\r\n\
                                 Content-Length: {}\r\nConnection: keep-alive\r\n\r\n",
                                st,
                                en,
                                data.len(),
                                body_.len()
                            );
                            if stream.write_all(head.as_bytes()).is_err()
                                || stream.write_all(body_).is_err()
                                || stream.flush().is_err()
                            {
                                return;
                            }
                        }
                    });
                }
            });
        }

        let mut src = RemoteSource::new(format!("http://{addr}/game.pkg"), total);
        src.window_bytes = total;
        src.parallelism = 8;
        let started = std::time::Instant::now();
        let got = src.read_range(0, total - 1).expect("window");
        let elapsed = started.elapsed();
        assert_eq!(got.len(), total as usize);
        assert_eq!(&got[..], &body(total as usize)[..], "wrong bytes");

        // The old fixed split gave each of the 8 connections a 4 MiB piece,
        // so a throttled one took 4 x 1 s = 4 s and set the window's
        // duration. The queue lets the fast connection absorb the chunks the
        // slow ones never get to (about 1-2 s: a slow one finishes the chunk
        // it took). The bound leaves a busy CI runner seconds, not
        // milliseconds: at 300 ms a chunk it failed by 27 ms there.
        let fixed_piece_bound = Duration::from_millis(3000);
        assert!(
            elapsed < fixed_piece_bound,
            "window took {elapsed:?}, no better than the fixed-piece split \
             ({fixed_piece_bound:?}): the fast connection is still idling \
             while a throttled one finishes"
        );
    }

    /// Deeper readahead must not multiply CONCURRENT requests.
    ///
    /// Readahead fetches each window on its own thread. Without a global cap a
    /// horizon of several windows at N connections each would hammer the
    /// origin with N x windows requests at once, and the ramp would compound
    /// it. The permit pool holds requests in flight at `active` however many
    /// windows are being fetched — which is what makes a deeper horizon safe.
    ///
    /// Asserts on PEAK CONCURRENCY, not on sockets opened. Each worker clones
    /// an agent, so cumulative socket count is not what the pool bounds, and
    /// asserting on it produced a test that passed alone and failed in a full
    /// run.
    #[test]
    fn readahead_does_not_multiply_concurrent_requests() {
        let total = 16 * 1024 * 1024u64;
        let cap = 3usize;
        let live = Arc::new(AtomicUsize::new(0));
        let peak = Arc::new(AtomicUsize::new(0));
        let data = Arc::new(body(total as usize));
        let listener = std::net::TcpListener::bind("127.0.0.1:0").expect("bind");
        let addr = listener.local_addr().expect("addr");
        {
            let (live, peak, data) = (live.clone(), peak.clone(), data.clone());
            std::thread::spawn(move || {
                for conn in listener.incoming() {
                    let Ok(mut stream) = conn else { break };
                    let (live, peak, data) = (live.clone(), peak.clone(), data.clone());
                    std::thread::spawn(move || {
                        let Ok(peer) = stream.try_clone() else { return };
                        let mut reader = BufReader::new(peer);
                        loop {
                            let mut range = None;
                            let mut saw = false;
                            loop {
                                let mut line = String::new();
                                match reader.read_line(&mut line) {
                                    Ok(0) | Err(_) => return,
                                    Ok(_) => {}
                                }
                                if line == "\r\n" || line == "\n" {
                                    break;
                                }
                                saw = true;
                                if let Some(v) =
                                    line.to_ascii_lowercase().strip_prefix("range: bytes=")
                                {
                                    if let Some((a, b)) = v.trim().split_once('-') {
                                        let st: usize = a.trim().parse().unwrap_or(0);
                                        let en: usize = b.trim().parse().unwrap_or(data.len() - 1);
                                        range = Some((st, en.min(data.len() - 1)));
                                    }
                                }
                            }
                            if !saw {
                                return;
                            }
                            let n = live.fetch_add(1, Ordering::SeqCst) + 1;
                            peak.fetch_max(n, Ordering::SeqCst);
                            // Hold it open long enough for genuine overlap to
                            // register before replying.
                            std::thread::sleep(Duration::from_millis(60));
                            let (st, en) = range.unwrap_or((0, data.len() - 1));
                            let body_ = &data[st..=en];
                            let head = format!(
                                "HTTP/1.1 206 Partial Content\r\n\
                                 Content-Range: bytes {}-{}/{}\r\n\
                                 Content-Length: {}\r\nConnection: keep-alive\r\n\r\n",
                                st,
                                en,
                                data.len(),
                                body_.len()
                            );
                            let ok = stream.write_all(head.as_bytes()).is_ok()
                                && stream.write_all(body_).is_ok()
                                && stream.flush().is_ok();
                            live.fetch_sub(1, Ordering::SeqCst);
                            if !ok {
                                return;
                            }
                        }
                    });
                }
            });
        }

        let mut src = RemoteSource::new(format!("http://{addr}/game.pkg"), total);
        src.window_bytes = 4 * 1024 * 1024;
        src.parallelism = cap;
        // Pin, so this measures the permit pool and not the ramp.
        src.max_parallelism = cap;
        src.active = AtomicUsize::new(cap);
        src.readahead = 3;
        src.max_windows = 1;
        src.worker_agents = (0..cap)
            .map(|_| Mutex::new(build_agent(1, false)))
            .collect();

        for w in 0..4u64 {
            let start = w * src.window_bytes;
            src.read_range(start, start + src.window_bytes - 1)
                .expect("window");
        }

        let seen = peak.load(Ordering::SeqCst);
        assert!(seen > 0, "origin was never asked for anything");
        assert!(
            seen <= cap,
            "origin saw {seen} concurrent requests against a cap of {cap}: \
             readahead is fetching outside the permit pool"
        );
    }

    /// Connections must survive from one window to the next.
    ///
    /// ureq pools only 3 idle connections per host by default while a window
    /// fetch opens `parallelism` of them, so five of every eight were being
    /// closed and rebuilt each window — a TCP and TLS handshake plus a fresh
    /// TCP slow-start to move 4 MiB, over and over. This counts the distinct
    /// sockets the origin accepts across several sequential windows: with the
    /// pool sized to the parallelism it stays at `parallelism`, and without
    /// it climbs with every window.
    #[test]
    fn connections_are_reused_across_windows() {
        let threads = 4usize;
        // 4 MiB window with a 1 MiB minimum piece = 4 pieces, so each window
        // really does open `threads` connections at once.
        let window_mb = 4u64;
        let windows = 4u64;
        let total = window_mb * 1024 * 1024 * windows;

        let accepted = Arc::new(AtomicUsize::new(0));
        let addr = spawn_keepalive_origin(body(total as usize), accepted.clone());

        let mut src = RemoteSource::new(format!("http://{addr}/game.pkg"), total);
        src.window_bytes = window_mb * 1024 * 1024;
        src.parallelism = threads;
        // Pin the count for the same reason: this asserts on socket count.
        src.max_parallelism = threads;
        src.active = AtomicUsize::new(threads);
        // Defeat the window cache so every window is a real origin fetch.
        src.max_windows = 1;

        for w in 0..windows {
            let start = w * src.window_bytes;
            let end = start + src.window_bytes - 1;
            src.read_range(start, end).expect("window fetch");
        }

        let sockets = accepted.load(Ordering::SeqCst);
        assert!(
            sockets <= threads,
            "origin accepted {sockets} sockets for {windows} windows of \
             {threads} pieces; with the pool sized to the parallelism the \
             same {threads} connections should have served them all"
        );
    }

    #[test]
    fn a_read_faults_in_the_next_window_in_the_background() {
        // Three windows of 1 MiB. Reading inside window 0 must pull window 1
        // without anyone asking for it — that overlap is the whole point: it is
        // what stops the origin running only as fast as the console consumes.
        let total = 3 * 1024 * 1024usize;
        let data = body(total);
        let origin = spawn_origin(data, 0, false);
        let s = Arc::new(source_for(&origin, total as u64, 1, 2));

        let first = s.read_range(0, 1023).expect("first read");
        assert_eq!(first, &s.read_range(0, 1023).expect("cached reread")[..]);
        assert!(s.cache_get(1).is_none(), "window 1 must not be cached yet");

        RemoteSource::prefetch_after(&s, 1023);
        assert!(
            wait_until(std::time::Duration::from_secs(10), || s
                .cache_get(1)
                .is_some()),
            "readahead never cached window 1"
        );

        // And it cached the RIGHT bytes, not merely something.
        let w1 = s
            .read_range(1024 * 1024, 1024 * 1024 + 511)
            .expect("window 1");
        assert_eq!(w1, &body(total)[1024 * 1024..1024 * 1024 + 512]);
    }

    #[test]
    fn readahead_past_the_last_window_is_a_no_op() {
        let total = 2048usize;
        let origin = spawn_origin(body(total), 0, false);
        let s = Arc::new(source_for(&origin, total as u64, 1, 2));
        // One 1 MiB window covers the whole package, so there is no next window.
        RemoteSource::prefetch_after(&s, total as u64 - 1);
        assert!(
            !wait_until(std::time::Duration::from_millis(300), || s
                .cache_get(1)
                .is_some()),
            "nothing may be fetched past the end of the package"
        );
    }

    #[test]
    fn overlapping_readaheads_fetch_the_window_once() {
        // Several console requests landing inside one window must not each
        // spawn a fetch for the same next window.
        let total = 4 * 1024 * 1024usize;
        let origin = spawn_origin(body(total), 0, false);
        let mut src = source_for(&origin, total as u64, 1, 1);
        // One window of horizon: this test is about DE-DUPLICATION of the same
        // window, and a deeper horizon legitimately fetches several different
        // ones, which would be counted here as duplicates. The horizon itself
        // is covered by `readahead_does_not_multiply_connections`.
        src.readahead = 1;
        let s = Arc::new(src);

        s.read_range(0, 1023).expect("first read");
        let before = origin.requests.load(Ordering::SeqCst);

        for off in [0u64, 100, 4096, 65_536] {
            RemoteSource::prefetch_after(&s, off);
        }
        assert!(
            wait_until(std::time::Duration::from_secs(10), || s
                .cache_get(1)
                .is_some()),
            "readahead never cached window 1"
        );
        // Give any late-starting duplicate a chance to appear before counting,
        // so the assertion below fails loudly rather than racing past one.
        std::thread::sleep(std::time::Duration::from_millis(300));

        let after = origin.requests.load(Ordering::SeqCst);
        // parallelism is 1, so one window costs exactly one origin request.
        assert_eq!(
            after - before,
            1,
            "four overlapping readaheads fetched window 1 more than once"
        );
    }

    #[test]
    fn probe_reports_the_total_size_from_content_range() {
        let data = body(5000);
        let origin = spawn_origin(data, 0, false);
        let probe =
            RemoteSource::probe_with_options(&format!("http://{}/game.pkg", origin.addr), false)
                .expect("probe ok");
        assert_eq!(probe.total_size, 5000);
        assert_eq!(probe.filename, "game.pkg");
    }

    #[test]
    fn probe_rejects_an_origin_that_ignores_ranges() {
        let origin = spawn_origin(body(5000), 0, true);
        let err =
            RemoteSource::probe_with_options(&format!("http://{}/game.pkg", origin.addr), false)
                .expect_err("a 200 origin must be rejected");
        // It says what does work for such an origin (#872), not only that this does not.
        assert_eq!(err, NO_RANGES);
    }

    #[test]
    fn parallel_pieces_reassemble_to_exactly_the_source_bytes() {
        // 8 MiB across 4 workers with a 2 MiB window: several windows, each
        // split into pieces, so both axes of the reassembly are exercised.
        let total = 8 * 1024 * 1024usize;
        let data = body(total);
        let origin = spawn_origin(data.clone(), 0, false);
        let mut s = source_for(&origin, total as u64, 2, 4);
        s.window_bytes = 2 * 1024 * 1024;

        // Whole file in one call.
        let all = s.read_range(0, total as u64 - 1).expect("read all");
        assert_eq!(all.len(), total);
        assert_eq!(all, data, "reassembled bytes differ from the source");
    }

    #[test]
    fn unaligned_reads_across_window_boundaries_return_the_right_slice() {
        let total = 6 * 1024 * 1024usize;
        let data = body(total);
        let origin = spawn_origin(data.clone(), 0, false);
        let s = source_for(&origin, total as u64, 2, 4);

        for (start, len) in [
            (0u64, 1u64),
            (1, 3),
            (2 * 1024 * 1024 - 5, 10), // straddles a window edge
            (2 * 1024 * 1024, 4096),   // exactly on a window edge
            (1_500_000, 3_000_000),    // spans three windows
            (total as u64 - 1, 1),     // final byte
        ] {
            let end = start + len - 1;
            let got = s.read_range(start, end).unwrap_or_else(|e| {
                panic!("read {start}..={end} failed: {e}");
            });
            assert_eq!(
                got,
                &data[start as usize..=end as usize],
                "wrong bytes for {start}..={end}"
            );
        }
    }

    #[test]
    fn a_window_is_fetched_once_and_then_served_from_cache() {
        let total = 2 * 1024 * 1024usize;
        let data = body(total);
        let origin = spawn_origin(data.clone(), 0, false);
        let s = source_for(&origin, total as u64, 2, 1);

        let first = s.read_range(0, 1023).expect("first read");
        let after_first = origin.requests.load(Ordering::SeqCst);
        assert!(after_first >= 1, "the first read must hit the origin");

        // Four more reads inside the same window must cost no origin traffic.
        for start in [2048u64, 4096, 8192, 100_000] {
            let got = s.read_range(start, start + 511).expect("cached read");
            assert_eq!(got, &data[start as usize..start as usize + 512]);
        }
        assert_eq!(
            origin.requests.load(Ordering::SeqCst),
            after_first,
            "cached reads must not re-fetch the window"
        );
        assert_eq!(first, &data[..1024]);
    }

    #[test]
    fn a_connection_that_dies_mid_piece_is_resumed_not_failed() {
        let total = 4 * 1024 * 1024usize;
        let data = body(total);
        // Every one of the first 8 range responses is truncated to half.
        let origin = spawn_origin(data.clone(), 8, false);
        let s = source_for(&origin, total as u64, 2, 2);

        let got = s
            .read_range(0, total as u64 - 1)
            .expect("truncated responses must be resumed, not fatal");
        assert_eq!(got, data, "resumed bytes must match the source exactly");
    }
}
