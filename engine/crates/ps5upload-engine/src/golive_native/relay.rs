//! Stream keys stay out of ffmpeg's command line. Any user of a computer can read another
//! process's arguments (`ps`, /proc), and a site's publish address ends in its stream key: so
//! ffmpeg is never given one. It writes each site's FLV to a socket of the engine's instead,
//! and the engine publishes that with its own RTMP(S) connection (rtmp.rs, what the phone apps
//! stream with): the same video and the AAC ffmpeg made, tag for tag.
//!
//! One relay per site and per ffmpeg process:
//!
//! * The socket is a Unix socket in a folder only this user can enter (macOS, Linux, Docker),
//!   when the temp folder's path is plain. Otherwise (Windows, or an ffmpeg of the user's own
//!   that turned out to have no `unix` protocol) it is a TCP port on 127.0.0.1 that takes one
//!   connection from this computer and then closes.
//! * The site is connected to right away; ffmpeg's FLV waits in the socket until it is
//!   publishing.
//! * If the site fails, the relay notes why (`failure`) and closes the socket: ffmpeg sees a
//!   failed output, which is what the run's restart and leave-out rules already go by.
//! * When ffmpeg closes its end, the relay unpublishes, so the site ends the broadcast cleanly.
//!
//! SRT (Custom srt:// addresses) is not relayed: the engine has no SRT of its own, so ffmpeg
//! still gets that address as it is.

use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};

use tokio::io::{AsyncRead, AsyncReadExt};
use tokio::sync::mpsc;

use super::{flv, sink, SinkCfg, Tag};
use crate::golive_ffmpeg::Failure;

/// Tags read from ffmpeg and not yet sent: a short queue, so a slow site holds ffmpeg back
/// (its progress then stops, which the run's stall check sees) instead of filling memory.
const QUEUE: usize = 64;
/// The longest tag body taken (FLV's own limit is 16 MiB; a 4K keyframe is under 2).
const MAX_TAG: usize = 16 * 1024 * 1024;
/// A Unix socket's path has to fit `sun_path` (104 bytes on macOS, 108 on Linux).
const MAX_SOCKET_PATH: usize = 90;

enum Listener {
    #[cfg(unix)]
    Unix(tokio::net::UnixListener),
    Tcp(tokio::net::TcpListener),
}

impl Listener {
    /// ffmpeg's connection: the first one, from this computer.
    async fn accept(self) -> std::io::Result<Box<dyn AsyncRead + Unpin + Send>> {
        match self {
            #[cfg(unix)]
            Listener::Unix(l) => Ok(Box::new(l.accept().await?.0)),
            Listener::Tcp(l) => loop {
                let (c, peer) = l.accept().await?;
                if peer.ip().is_loopback() {
                    return Ok(Box::new(c));
                }
            },
        }
    }
}

/// Where a run's relays listen: the private folder of their sockets, removed with it.
pub(crate) struct Place {
    dir: Option<PathBuf>,
}

impl Place {
    /// `unix`: this ffmpeg can write to a Unix socket (`unix_sockets`).
    pub(crate) fn new(unix: bool) -> Place {
        Place {
            dir: if unix { private_dir() } else { None },
        }
    }

    /// A listener for output `n`, and the address ffmpeg writes to.
    fn listen(&self, n: usize) -> std::io::Result<(Listener, String)> {
        #[cfg(unix)]
        if let Some(dir) = &self.dir {
            let path = dir.join(format!("{n}.sock"));
            if let Some(p) = path.to_str().filter(|p| plain_path(p)) {
                let _ = std::fs::remove_file(&path);
                let l = tokio::net::UnixListener::bind(&path)?;
                return Ok((Listener::Unix(l), format!("unix:{p}")));
            }
        }
        let _ = n;
        let l = std::net::TcpListener::bind((std::net::Ipv4Addr::LOCALHOST, 0))?;
        l.set_nonblocking(true)?;
        let port = l.local_addr()?.port();
        Ok((
            Listener::Tcp(tokio::net::TcpListener::from_std(l)?),
            format!("tcp://127.0.0.1:{port}"),
        ))
    }

    /// Starts the relay for output `n` to `cfg.url` (the site, key and all). `site` is its name
    /// for the log.
    pub(super) fn relay(
        &self,
        n: usize,
        site: &'static str,
        cfg: SinkCfg,
    ) -> std::io::Result<Relay> {
        let (listener, url) = self.listen(n)?;
        let shared = Arc::new(Shared::default());
        let task = tokio::spawn(run(listener, cfg, site, shared.clone()));
        Ok(Relay { url, shared, task })
    }
}

impl Drop for Place {
    fn drop(&mut self) {
        if let Some(d) = self.dir.take() {
            let _ = std::fs::remove_dir_all(d);
        }
    }
}

/// A path ffmpeg's tee muxer reads as it is (no `|`, `[`, `]`, `\`, `'`, `:` or spaces to
/// escape) and that fits a socket address.
fn plain_path(p: &str) -> bool {
    p.len() <= MAX_SOCKET_PATH
        && p.bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'/' | b'.' | b'_' | b'-'))
}

/// A new folder under the temp folder that only this user can enter.
#[cfg(unix)]
fn private_dir() -> Option<PathBuf> {
    use std::os::unix::fs::DirBuilderExt;
    let mut rnd = [0u8; 8];
    getrandom::fill(&mut rnd).ok()?;
    let name: String = rnd.iter().map(|b| format!("{b:02x}")).collect();
    let dir = std::env::temp_dir().join(format!("ps5upload-live-{name}"));
    // Not `create_dir_all`: a folder someone else made under this name is not private.
    std::fs::DirBuilder::new().mode(0o700).create(&dir).ok()?;
    Some(dir)
}

#[cfg(not(unix))]
fn private_dir() -> Option<PathBuf> {
    None
}

#[derive(Default)]
struct Shared {
    /// ffmpeg has connected.
    accepted: AtomicBool,
    /// The site has its first keyframe.
    live: AtomicBool,
    failure: Mutex<Option<Failure>>,
}

/// One site's relay. Dropping it closes both ends.
pub(crate) struct Relay {
    /// What ffmpeg writes this output to: nothing of the site's in it.
    pub url: String,
    shared: Arc<Shared>,
    task: tokio::task::JoinHandle<()>,
}

impl Relay {
    /// Why the site stopped taking the stream, once it has.
    pub(crate) fn failure(&self) -> Option<Failure> {
        self.shared.failure.lock().ok().and_then(|g| *g)
    }

    /// ffmpeg is writing and the site is not live yet: what ffmpeg reports as sent is still
    /// waiting in the socket.
    pub(crate) fn connecting(&self) -> bool {
        self.shared.accepted.load(Ordering::Relaxed) && !self.shared.live.load(Ordering::Relaxed)
    }

    /// Waits for the relay to finish (ffmpeg has gone: it unpublishes), at most `limit`.
    pub(crate) async fn finish(mut self, limit: std::time::Duration) {
        // ffmpeg never connected (it could not start): nothing was published to end.
        if !self.shared.accepted.load(Ordering::Relaxed) {
            return;
        }
        let _ = tokio::time::timeout(limit, &mut self.task).await;
    }
}

impl Drop for Relay {
    fn drop(&mut self) {
        self.task.abort();
    }
}

async fn run(listener: Listener, cfg: SinkCfg, site: &'static str, shared: Arc<Shared>) {
    let (tx, rx) = mpsc::channel::<Arc<Tag>>(QUEUE);
    // Ends with this task, however it ends: the socket must not outlive the relay.
    let reader = AbortOnDrop(tokio::spawn(read_flv(listener, tx, shared.clone())));
    let live = shared.clone();
    let end = sink(cfg, rx, move || live.live.store(true, Ordering::Relaxed)).await;
    if !end.stopped {
        // The reason first, then the socket: ffmpeg's failed write finds it there.
        if let Ok(mut g) = shared.failure.lock() {
            *g = Some(end.failure);
        }
        crate::log_at!(
            Info,
            "golive",
            "golive: {site} ended after {:.0} s: {}",
            end.ran.as_secs_f64(),
            end.detail
        );
    }
    drop(reader);
}

struct AbortOnDrop(tokio::task::JoinHandle<()>);

impl Drop for AbortOnDrop {
    fn drop(&mut self) {
        self.0.abort();
    }
}

/// ffmpeg's FLV, tag by tag, into `tx` until it ends or nobody takes it.
async fn read_flv(listener: Listener, tx: mpsc::Sender<Arc<Tag>>, shared: Arc<Shared>) {
    let Ok(mut c) = listener.accept().await else {
        return;
    };
    shared.accepted.store(true, Ordering::Relaxed);
    // "FLV", version, flags, the header's length (9), then the first "previous tag size".
    let mut head = [0u8; 9];
    if c.read_exact(&mut head).await.is_err() || &head[..3] != b"FLV" {
        return;
    }
    let skip = (u32::from_be_bytes([head[5], head[6], head[7], head[8]]) as usize)
        .saturating_sub(9)
        .saturating_add(4);
    if skip > 4096 || c.read_exact(&mut vec![0u8; skip]).await.is_err() {
        return;
    }
    loop {
        let mut h = [0u8; 11];
        if c.read_exact(&mut h).await.is_err() {
            return;
        }
        let kind = h[0] & 0x1f;
        let size = u32::from_be_bytes([0, h[1], h[2], h[3]]) as usize;
        let ts = u32::from_be_bytes([h[7], h[4], h[5], h[6]]);
        if size > MAX_TAG {
            return;
        }
        // The body and the "previous tag size" after it.
        let mut body = vec![0u8; size + 4];
        if c.read_exact(&mut body).await.is_err() {
            return;
        }
        body.truncate(size);
        // onMetaData is the engine's own (sent at the publish); anything else unknown is left.
        if (kind != flv::TAG_AUDIO && kind != flv::TAG_VIDEO) || body.is_empty() {
            continue;
        }
        let key = kind == flv::TAG_VIDEO && is_keyframe(&body);
        let tag = Arc::new(Tag {
            kind,
            ts,
            key,
            body,
        });
        if tx.send(tag).await.is_err() {
            return;
        }
    }
}

/// A video tag that is a keyframe's picture (not the decoder configuration before it): the
/// classic tag (frame type 1, AVC packet type 1) or the enhanced one (HEVC: frame type 1,
/// coded frames).
pub(crate) fn is_keyframe(body: &[u8]) -> bool {
    let b0 = body.first().copied().unwrap_or(0);
    if b0 & 0x80 != 0 {
        (b0 >> 4) & 0x7 == 1 && matches!(b0 & 0x0f, 1 | 3)
    } else {
        b0 >> 4 == 1 && body.get(1) == Some(&1)
    }
}

/// The ffmpegs found to have no `unix` protocol (`no_unix_sockets`).
static NO_UNIX: Mutex<Vec<PathBuf>> = Mutex::new(Vec::new());

/// Whether the ffmpeg at `program` is given Unix sockets: on macOS and Linux, until it has said
/// it can't write to one. The builds the engine downloads all can; `PS5UPLOAD_FFMPEG` may name
/// one that can't.
pub(crate) fn unix_sockets(ff: &crate::ffmpeg_tool::FfmpegCmd) -> bool {
    cfg!(unix) && !NO_UNIX.lock().is_ok_and(|g| g.contains(&ff.program))
}

/// This ffmpeg said "Protocol not found" for a Unix socket: loopback ports from now on.
pub(crate) fn no_unix_sockets(ff: &crate::ffmpeg_tool::FfmpegCmd) {
    if let Ok(mut g) = NO_UNIX.lock() {
        if !g.contains(&ff.program) {
            g.push(ff.program.clone());
        }
    }
}

/// ffmpeg's word that it has no protocol for an output's address.
pub(crate) fn protocol_missing(line: &str) -> bool {
    line.contains("Protocol not found")
}

#[cfg(test)]
#[path = "relay_tests.rs"]
mod tests;
