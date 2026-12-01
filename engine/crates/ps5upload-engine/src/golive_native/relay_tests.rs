//! The relay between ffmpeg and a site, with a pretend ffmpeg (this test writing FLV to the
//! relay's socket) and the in-process RTMP server. Nothing leaves this computer.

use std::time::Duration;

use tokio::io::AsyncWriteExt;

use super::super::test_server::{self, Opts};
use super::*;

/// A made-up stream name standing in for a key (never a real one).
const NAME: &str = "test-relay-name-0001";

fn tag(kind: u8, ts: u32, body: &[u8]) -> Vec<u8> {
    let mut v = vec![kind];
    v.extend_from_slice(&(body.len() as u32).to_be_bytes()[1..]);
    v.extend_from_slice(&ts.to_be_bytes()[1..]);
    v.push((ts >> 24) as u8);
    v.extend_from_slice(&[0, 0, 0]);
    v.extend_from_slice(body);
    v.extend_from_slice(&(11 + body.len() as u32).to_be_bytes());
    v
}

const VIDEO_CFG: &[u8] = &[0x17, 0, 0, 0, 0, 1, 0x64, 0, 0x1f];
const AUDIO_CFG: &[u8] = &[0xaf, 0, 0x11, 0x90];
const KEYFRAME: &[u8] = &[0x17, 1, 0, 0, 0, 0, 0, 0, 2, 0x65, 0x88];
const AUDIO: &[u8] = &[0xaf, 1, 0x21, 0x10];
const INTER: &[u8] = &[0x27, 1, 0, 0, 0, 0, 0, 0, 2, 0x41, 0x9a];

/// What ffmpeg's flv muxer writes: the header, its own onMetaData, the configurations, media.
fn flv_stream() -> Vec<u8> {
    let mut v = b"FLV\x01\x05\x00\x00\x00\x09\x00\x00\x00\x00".to_vec();
    v.extend(tag(
        flv::TAG_DATA,
        0,
        b"\x02\x00\x0aonMetaData\x08\x00\x00\x00\x00\x00\x00\x09",
    ));
    v.extend(tag(flv::TAG_VIDEO, 0, VIDEO_CFG));
    v.extend(tag(flv::TAG_AUDIO, 0, AUDIO_CFG));
    v.extend(tag(flv::TAG_VIDEO, 0, KEYFRAME));
    v.extend(tag(flv::TAG_AUDIO, 21, AUDIO));
    v.extend(tag(flv::TAG_VIDEO, 33, INTER));
    // Past 2^24 ms: the extended byte.
    v.extend(tag(flv::TAG_VIDEO, 0x0100_0010, INTER));
    v
}

fn cfg(port: u16) -> SinkCfg {
    SinkCfg {
        url: format!("rtmp://127.0.0.1:{port}/live/{NAME}?token=abc"),
        meta: Arc::new(flv::metadata(&flv::MetaInfo {
            width: 1920,
            height: 1080,
            fps: 60,
            video_kbps: 10_000,
            hevc: false,
            audio_kbps: 160,
            channels: 2,
        })),
        connect_limit: Duration::from_secs(5),
        write_limit: Duration::from_secs(5),
    }
}

type Writer = Box<dyn tokio::io::AsyncWrite + Unpin + Send>;

/// Connects the way ffmpeg does to `url` (`unix:<path>` or `tcp://127.0.0.1:<port>`).
async fn try_connect(url: &str) -> std::io::Result<Writer> {
    #[cfg(unix)]
    if let Some(p) = url.strip_prefix("unix:") {
        return Ok(Box::new(tokio::net::UnixStream::connect(p).await?));
    }
    let addr = url.strip_prefix("tcp://").expect("a tcp:// address");
    Ok(Box::new(tokio::net::TcpStream::connect(addr).await?))
}

async fn connect(url: &str) -> Writer {
    try_connect(url).await.unwrap()
}

async fn carries_the_stream(unix: bool) {
    let srv = test_server::start(Opts::default(), None).await;
    let place = Place::new(unix);
    let relay = place.relay(0, "Test", cfg(srv.port)).unwrap();
    // Nothing of the site's is in what ffmpeg is given.
    assert!(!relay.url.contains(NAME), "{}", relay.url);
    assert!(!relay.url.contains("token"), "{}", relay.url);
    assert!(!relay.url.contains(&srv.port.to_string()), "{}", relay.url);
    assert_eq!(relay.url.starts_with("unix:"), unix && cfg!(unix));
    assert!(!relay.connecting());

    let mut ffmpeg = connect(&relay.url).await;
    ffmpeg.write_all(&flv_stream()).await.unwrap();
    assert!(
        srv.wait(Duration::from_secs(5), |g| g
            .first()
            .is_some_and(|g| g.media.len() >= 7))
            .await,
        "{:?}",
        srv.got()
    );
    assert!(!relay.connecting(), "live once the keyframe went");
    assert_eq!(relay.failure(), None);
    // ffmpeg ends: the relay unpublishes.
    drop(ffmpeg);
    relay.finish(Duration::from_secs(5)).await;
    // The server reads the unpublish a moment after the relay has sent it.
    assert!(
        srv.wait(Duration::from_secs(5), |g| g[0].unpublished).await,
        "ffmpeg ending did not unpublish"
    );
    let g = &srv.got()[0];
    assert_eq!(g.app, "live");
    assert_eq!(g.stream, format!("{NAME}?token=abc"));
    // The engine's onMetaData first (ffmpeg's own is dropped), then ffmpeg's tags as they were.
    let media: Vec<(u8, u32, &[u8])> = g
        .media
        .iter()
        .map(|m| (m.typ, m.ts, m.body.as_slice()))
        .collect();
    assert_eq!(media[0].0, flv::TAG_DATA);
    assert_eq!(
        &media[1..],
        &[
            (flv::TAG_VIDEO, 0, VIDEO_CFG),
            (flv::TAG_AUDIO, 0, AUDIO_CFG),
            (flv::TAG_VIDEO, 0, KEYFRAME),
            (flv::TAG_AUDIO, 21, AUDIO),
            (flv::TAG_VIDEO, 33, INTER),
            (flv::TAG_VIDEO, 0x0100_0010, INTER),
        ]
    );
    assert_eq!(g.media.len(), 7);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn carries_ffmpegs_flv_to_the_site_over_a_private_socket() {
    carries_the_stream(true).await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn carries_ffmpegs_flv_to_the_site_over_a_loopback_port() {
    carries_the_stream(false).await;
}

/// The socket's folder is this user's only, and goes with the run.
#[cfg(unix)]
#[tokio::test]
async fn the_sockets_folder_is_private_and_removed() {
    use std::os::unix::fs::PermissionsExt;
    let srv = test_server::start(Opts::default(), None).await;
    let place = Place::new(true);
    let relay = place.relay(3, "Test", cfg(srv.port)).unwrap();
    let path = std::path::PathBuf::from(relay.url.strip_prefix("unix:").unwrap());
    let dir = path.parent().unwrap().to_path_buf();
    assert_eq!(
        std::fs::metadata(&dir).unwrap().permissions().mode() & 0o777,
        0o700
    );
    assert!(path.exists());
    drop(relay);
    drop(place);
    assert!(!dir.exists(), "{} left behind", dir.display());
}

/// How ffmpeg's output to a relay ended: its connect was refused, or a write failed.
/// `None`: it stayed open for `limit`.
async fn output_fails(url: &str, limit: Duration) -> Option<&'static str> {
    let mut ffmpeg = match try_connect(url).await {
        Ok(c) => c,
        // The relay closed the socket before ffmpeg got to it (refused), or while the connection
        // still waited to be taken (reset, seen on Linux): for ffmpeg either is an output it could
        // not open, which fails it the same way.
        Err(e)
            if matches!(
                e.kind(),
                std::io::ErrorKind::ConnectionRefused | std::io::ErrorKind::ConnectionReset
            ) =>
        {
            return Some("refused");
        }
        Err(e) => panic!("connecting to {url}: {e} ({:?})", e.kind()),
    };
    let chunk = flv_stream();
    let end = tokio::time::Instant::now() + limit;
    while tokio::time::Instant::now() < end {
        if ffmpeg.write_all(&chunk).await.is_err() {
            return Some("write failed");
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    None
}

/// A site that refuses the stream: the relay says why and closes ffmpeg's socket, so ffmpeg
/// sees that output fail. The site can refuse before ffmpeg has connected (the relay dials it at
/// once, and ffmpeg is a process still starting): then ffmpeg's connect is refused, and the
/// reason is already there.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_refusing_site_closes_ffmpegs_socket_with_the_reason() {
    for unix in [true, false] {
        let srv = test_server::start(
            Opts {
                reject_publish: true,
                ..Opts::default()
            },
            None,
        )
        .await;
        let place = Place::new(unix);
        let relay = place.relay(0, "Test", cfg(srv.port)).unwrap();
        let how = output_fails(&relay.url, Duration::from_secs(10)).await;
        assert!(how.is_some(), "ffmpeg's socket stayed open ({})", relay.url);
        // The reason is set before the socket closes, so a failed output always finds it.
        assert_eq!(relay.failure(), Some(Failure::Rejected), "{how:?}");
        assert!(srv.got().iter().all(|g| g.media.is_empty()));
    }
}

/// ffmpeg late: the site has already refused when ffmpeg connects. Its output fails all the
/// same (CI hit this order by chance, and a slow ffmpeg start can too).
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn an_ffmpeg_that_comes_after_the_refusal_fails_its_output_too() {
    for unix in [true, false] {
        let srv = test_server::start(
            Opts {
                reject_publish: true,
                ..Opts::default()
            },
            None,
        )
        .await;
        let place = Place::new(unix);
        let relay = place.relay(0, "Test", cfg(srv.port)).unwrap();
        let end = tokio::time::Instant::now() + Duration::from_secs(5);
        while relay.failure().is_none() && tokio::time::Instant::now() < end {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        assert_eq!(relay.failure(), Some(Failure::Rejected));
        let how = output_fails(&relay.url, Duration::from_secs(10)).await;
        assert!(how.is_some(), "ffmpeg's socket stayed open ({})", relay.url);
        assert!(srv.got().iter().all(|g| g.media.is_empty()));
    }
}

/// Bytes that are not FLV (something else on this computer found the port): nothing goes out.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn what_is_not_flv_is_not_sent_on() {
    let srv = test_server::start(Opts::default(), None).await;
    let place = Place::new(false);
    let relay = place.relay(0, "Test", cfg(srv.port)).unwrap();
    let mut other = connect(&relay.url).await;
    let _ = other.write_all(&[0x47; 4096]).await;
    tokio::time::sleep(Duration::from_millis(300)).await;
    assert!(
        srv.got().iter().all(|g| g.media.len() <= 1),
        "{:?}",
        srv.got()
    );
    // The port took its one connection and is gone.
    let addr = relay.url.strip_prefix("tcp://").unwrap();
    assert!(tokio::net::TcpStream::connect(addr).await.is_err());
}

#[test]
fn keyframes_are_told_from_configurations() {
    assert!(is_keyframe(KEYFRAME));
    assert!(!is_keyframe(VIDEO_CFG));
    assert!(!is_keyframe(INTER));
    // Enhanced RTMP (HEVC): frame type 1 with coded frames, not the sequence start.
    assert!(is_keyframe(&[0x80 | 0x10 | 3, b'h', b'v', b'c', b'1', 0]));
    assert!(is_keyframe(&[0x80 | 0x10 | 1, b'h', b'v', b'c', b'1', 0]));
    assert!(!is_keyframe(&[0x80 | 0x10, b'h', b'v', b'c', b'1', 0]));
    assert!(!is_keyframe(&[0x80 | 0x20 | 3, b'h', b'v', b'c', b'1', 0]));
    assert!(!is_keyframe(&[]));
}

#[test]
fn an_ffmpeg_without_unix_sockets_gets_loopback_ports_from_then_on() {
    let ff = crate::ffmpeg_tool::FfmpegCmd {
        program: PathBuf::from("/nowhere/an-ffmpeg-of-the-users-own"),
        lib_dir: None,
    };
    assert_eq!(unix_sockets(&ff), cfg!(unix));
    assert!(protocol_missing(
        "[out#0/flv @ 0x1] [error] Error opening output unix:/tmp/x/0.sock: Protocol not found"
    ));
    assert!(!protocol_missing(
        "[tee @ 0x1] Slave muxer #1 failed: Broken pipe"
    ));
    no_unix_sockets(&ff);
    no_unix_sockets(&ff);
    assert!(!unix_sockets(&ff));
}

#[test]
fn only_plain_short_paths_become_socket_addresses() {
    assert!(plain_path("/tmp/ps5upload-live-0011223344556677/0.sock"));
    assert!(!plain_path("/tmp/with space/0.sock"));
    assert!(!plain_path("/tmp/a|b/0.sock"));
    assert!(!plain_path("/tmp/it's/0.sock"));
    assert!(!plain_path(&format!("/tmp/{}/0.sock", "x".repeat(100))));
}
