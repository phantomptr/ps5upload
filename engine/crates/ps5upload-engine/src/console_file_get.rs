//! `GET /api/ps5/fs/get?addr=&path=`: one console file as an HTTP download, so the web UI can save
//! a file from the PS5 to the device the browser runs on (the desktop app saves through its own
//! shell instead).
//!
//! Read-only: the bytes come from the helper's `fs.stat` / `fs.read` management calls, the same
//! reads the converter's `ps5://` source makes ([`crate::console_read`]); nothing on the console
//! changes. The answer names the file in `Content-Disposition` and takes a `Range` (a browser that
//! lost the connection continues a large file where it stopped). `ETag` marks the file as it was, so
//! `If-Range` gets the whole file when it was replaced in between, never an old beginning with a
//! new end; the same is checked inside one answer before its last piece goes out. Folders are
//! refused: the browser copies a folder with "Copy to the server…".
//!
//! `inline=1` is for a page that shows a screenshot or plays a clip in place (the phone apps and
//! the web UI): a file of the console's Capture Gallery then goes out under its own media type
//! instead of as a download. Any other file stays a download.

use std::io::{self, Read, Seek, SeekFrom};
use std::sync::Arc;
use std::time::Duration;

use axum::body::{Body, Bytes};
use axum::extract::{Query, State};
use axum::http::{header, HeaderMap, HeaderValue, StatusCode};
use axum::response::{IntoResponse, Response};
use ps5upload_core::fs_ops;
use serde::Deserialize;

use crate::console_read::{ConsoleReader, Fetch};
use crate::{console_addr_or_default, json_err, AppState};

/// How long the first look at the file may take before a dead console is reported.
const STAT_TIMEOUT: Duration = Duration::from_secs(15);
/// One piece of the body.
const PIECE: usize = 1024 * 1024;

#[derive(Deserialize)]
pub(crate) struct GetQuery {
    #[serde(alias = "console", alias = "host")]
    addr: Option<String>,
    /// The file on the console, an absolute path.
    path: String,
    /// `1`: a screenshot or clip of the Capture Gallery under its own media type, to show in a
    /// page. Changes nothing for any other file.
    #[serde(default)]
    inline: u8,
}

/// A path the helper would refuse, or one that climbs out with `..`: refused with a 400.
pub(crate) fn bad_path(path: &str) -> bool {
    !path.starts_with('/')
        || path.len() >= 1024
        || path.contains('\0')
        || path.split('/').any(|seg| seg == "..")
}

/// The file's own name, the last part of its path.
fn leaf(path: &str) -> &str {
    path.trim_end_matches('/')
        .rsplit('/')
        .next()
        .filter(|n| !n.is_empty())
        .unwrap_or("download")
}

/// The media type of a screenshot or clip in the console's Capture Gallery; None for any other
/// file, which a browser must never open as a page of the engine's own.
pub(crate) fn capture_type(path: &str) -> Option<&'static str> {
    if !path.starts_with("/user/av_contents/") {
        return None;
    }
    let (_, ext) = leaf(path).rsplit_once('.')?;
    Some(match ext.to_ascii_lowercase().as_str() {
        "jpg" | "jpeg" => "image/jpeg",
        "png" => "image/png",
        "jxr" => "image/jxr",
        "webm" => "video/webm",
        "mp4" => "video/mp4",
        _ => return None,
    })
}

/// `attachment` with the name twice: plain ASCII for old browsers (anything else becomes `_`),
/// and the exact name as UTF-8 (RFC 6266 / RFC 5987).
fn content_disposition(name: &str) -> String {
    let plain: String = name
        .chars()
        .map(|c| {
            if c.is_ascii_graphic() && c != '"' && c != '\\' && c != '%' || c == ' ' {
                c
            } else {
                '_'
            }
        })
        .collect();
    let mut exact = String::new();
    for b in name.bytes() {
        if b.is_ascii_alphanumeric() || b"!#$&+-.^_`|~".contains(&b) {
            exact.push(b as char);
        } else {
            exact.push_str(&format!("%{b:02X}"));
        }
    }
    format!("attachment; filename=\"{plain}\"; filename*=UTF-8''{exact}")
}

/// What marks a file as it is now (`ETag`). None when the console gives no time for it: a size alone
/// can't tell a replaced file.
fn file_mark(size: u64, mtime: u64) -> Option<String> {
    (mtime > 0).then(|| format!("\"{size:x}-{mtime:x}\""))
}

/// The `Range` to answer: none (the whole file) when `If-Range` names another state of the file.
fn range_asked<'a>(headers: &'a HeaderMap, mark: Option<&str>) -> Option<&'a str> {
    let text = |h: header::HeaderName| headers.get(h).and_then(|v| v.to_str().ok());
    if headers.contains_key(header::IF_RANGE)
        && (mark.is_none() || text(header::IF_RANGE).map(str::trim) != mark)
    {
        return None;
    }
    text(header::RANGE)
}

/// How much of an answer's beginning is read again when the file grew.
const HEAD: usize = 64 * 1024;

/// Holds back the end of an answer until the file is known to be the one it started with: a file
/// replaced on the way would else arrive as an old beginning with a new end, without any error.
/// `check` gets the first bytes that went out.
struct SameFile<R, C> {
    src: R,
    left: u64,
    head: Vec<u8>,
    check: C,
}

impl<R: Read, C: FnMut(&[u8]) -> io::Result<()>> Read for SameFile<R, C> {
    fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        let n = self.src.read(buf)?;
        let more = n.min(HEAD - self.head.len());
        self.head.extend_from_slice(&buf[..more]);
        self.left = self.left.saturating_sub(n as u64);
        if n > 0 && self.left == 0 {
            (self.check)(&self.head)?;
        }
        Ok(n)
    }
}

/// How a file looks now, beside what it was when the answer began.
#[derive(Debug, PartialEq, Eq)]
enum Now {
    Same,
    /// Only longer: a log that is being written, or another file. Its beginning tells.
    Grew,
    Changed,
}

fn compare(was: (u64, u64), now: (u64, u64)) -> Now {
    if now == was {
        Now::Same
    } else if now.0 > was.0 {
        Now::Grew
    } else {
        Now::Changed
    }
}

/// Looks up to three times whether this is still the file it `was` (size, time). `head` is what
/// went out first, from `start` on.
fn still_the_same(
    addr: &str,
    path: &str,
    was: (u64, u64),
    start: u64,
    head: &[u8],
) -> io::Result<()> {
    let changed = || Err(io::Error::other("the file changed on the console"));
    let mut last = String::new();
    for n in 0..3 {
        if n > 0 {
            std::thread::sleep(Duration::from_secs(1));
        }
        let st = match fs_ops::fs_stat_with_timeout(addr, path, STAT_TIMEOUT) {
            Ok(st) => st,
            Err(e) => {
                last = format!("{e:#}");
                continue;
            }
        };
        match compare(was, (st.size, st.mtime)) {
            Now::Same => return Ok(()),
            Now::Changed => return changed(),
            Now::Grew => match fs_ops::fs_read(addr, path, start, head.len() as u64) {
                Ok(b) if b == head => return Ok(()),
                Ok(_) => return changed(),
                Err(e) => last = format!("{e:#}"),
            },
        }
    }
    Err(io::Error::other(last))
}

/// What a `Range` header asks of a file of `size` bytes.
#[derive(Debug, PartialEq, Eq)]
enum Wanted {
    /// The whole file (no header, or one this does not handle, such as several ranges).
    All,
    /// Bytes `start..=end`.
    Part(u64, u64),
    /// Nothing the file has: 416.
    Unsatisfiable,
}

fn wanted(range: Option<&str>, size: u64) -> Wanted {
    let Some(spec) = range.and_then(|r| r.trim().strip_prefix("bytes=")) else {
        return Wanted::All;
    };
    if spec.contains(',') {
        return Wanted::All;
    }
    let Some((a, b)) = spec.split_once('-') else {
        return Wanted::All;
    };
    let (a, b) = (a.trim(), b.trim());
    if a.is_empty() {
        // The last `n` bytes.
        return match b.parse::<u64>() {
            Ok(0) => Wanted::Unsatisfiable,
            Ok(_) if size == 0 => Wanted::Unsatisfiable,
            Ok(n) => Wanted::Part(size.saturating_sub(n), size - 1),
            Err(_) => Wanted::All,
        };
    }
    let Ok(start) = a.parse::<u64>() else {
        return Wanted::All;
    };
    if start >= size {
        return Wanted::Unsatisfiable;
    }
    let end = match b {
        "" => size - 1,
        b => match b.parse::<u64>() {
            Ok(e) if e >= start => e.min(size - 1),
            _ => return Wanted::All,
        },
    };
    Wanted::Part(start, end)
}

/// Sends `len` bytes of `src` as body pieces until they are all sent, the reader fails (the
/// browser then sees a cut-off download, not a whole-looking wrong file), or the browser went.
fn pump(mut src: impl Read, mut len: u64, tx: tokio::sync::mpsc::Sender<io::Result<Bytes>>) {
    while len > 0 {
        let mut buf = vec![0u8; PIECE.min(len as usize)];
        match src.read(&mut buf) {
            Ok(0) => {
                let _ = tx.blocking_send(Err(io::Error::new(
                    io::ErrorKind::UnexpectedEof,
                    "the file ended early",
                )));
                return;
            }
            Ok(n) => {
                buf.truncate(n);
                len -= n as u64;
                if tx.blocking_send(Ok(Bytes::from(buf))).is_err() {
                    return;
                }
            }
            Err(e) => {
                crate::log_warn!("console file download: read failed: {e}");
                let _ = tx.blocking_send(Err(e));
                return;
            }
        }
    }
}

/// `GET /api/ps5/fs/get?addr=&path=`: one console file as a download. The answer names the file
/// (`Content-Disposition`), marks it (`ETag`) and takes a `Range`, with `If-Range` for the file as
/// it was. `inline=1` answers a screenshot or clip of the Capture Gallery under its own media type,
/// to show in a page. Read-only; a folder is refused.
pub(crate) async fn handler(
    State(state): State<AppState>,
    Query(q): Query<GetQuery>,
    headers: HeaderMap,
) -> Response {
    if bad_path(&q.path) {
        return json_err(StatusCode::BAD_REQUEST, "bad_path").into_response();
    }
    let addr = console_addr_or_default(q.addr, &state.default_ps5_addr);
    let path = q.path;
    let shown = (q.inline == 1).then(|| capture_type(&path)).flatten();
    let stat = {
        let (addr, path) = (addr.clone(), path.clone());
        tokio::task::spawn_blocking(move || {
            fs_ops::fs_stat_with_timeout(&addr, &path, STAT_TIMEOUT)
        })
        .await
        .map_err(anyhow::Error::from)
        .and_then(|r| r)
    };
    let st = match stat {
        Ok(st) => st,
        Err(e) => {
            let text = format!("{e:#}");
            let status = if fs_ops::is_not_found(&text) {
                StatusCode::NOT_FOUND
            } else {
                StatusCode::BAD_GATEWAY
            };
            return json_err(status, text).into_response();
        }
    };
    if st.kind == "dir" {
        return json_err(StatusCode::BAD_REQUEST, "is_folder").into_response();
    }
    let size = st.size;
    let mtime = st.mtime;
    let mark = file_mark(size, mtime);
    let range = range_asked(&headers, mark.as_deref());
    let (status, start, len) = match wanted(range, size) {
        Wanted::All => (StatusCode::OK, 0, size),
        Wanted::Part(a, b) => (StatusCode::PARTIAL_CONTENT, a, b - a + 1),
        Wanted::Unsatisfiable => {
            let mut h = HeaderMap::new();
            if let Ok(v) = HeaderValue::from_str(&format!("bytes */{size}")) {
                h.insert(header::CONTENT_RANGE, v);
            }
            return (StatusCode::RANGE_NOT_SATISFIABLE, h).into_response();
        }
    };

    let mut h = HeaderMap::new();
    h.insert(
        header::CONTENT_TYPE,
        HeaderValue::from_static(shown.unwrap_or("application/octet-stream")),
    );
    h.insert(header::ACCEPT_RANGES, HeaderValue::from_static("bytes"));
    h.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    h.insert(
        header::X_CONTENT_TYPE_OPTIONS,
        HeaderValue::from_static("nosniff"),
    );
    h.insert(header::CONTENT_LENGTH, HeaderValue::from(len));
    if let Some(v) = mark.and_then(|m| HeaderValue::from_str(&m).ok()) {
        h.insert(header::ETAG, v);
    }
    if shown.is_none() {
        if let Ok(v) = HeaderValue::from_str(&content_disposition(leaf(&path))) {
            h.insert(header::CONTENT_DISPOSITION, v);
        }
    }
    if status == StatusCode::PARTIAL_CONTENT {
        if let Ok(v) = HeaderValue::from_str(&format!("bytes {start}-{}/{size}", start + len - 1)) {
            h.insert(header::CONTENT_RANGE, v);
        }
    }
    crate::log_info!("console file download: {addr} {path} ({len} of {size} bytes from {start})");

    let (tx, rx) = tokio::sync::mpsc::channel::<io::Result<Bytes>>(4);
    if len > 0 {
        let fetch: Fetch = {
            let (addr, path) = (addr.clone(), path.clone());
            Arc::new(move |off, n| {
                fs_ops::fs_read(&addr, &path, off, n)
                    .map_err(|e| io::Error::other(format!("{e:#}")))
            })
        };
        tokio::task::spawn_blocking(move || {
            let mut reader = ConsoleReader::new(size, fetch);
            if let Err(e) = reader.seek(SeekFrom::Start(start)) {
                let _ = tx.blocking_send(Err(e));
                return;
            }
            let src = SameFile {
                src: reader,
                left: len,
                head: Vec::new(),
                check: |head: &[u8]| still_the_same(&addr, &path, (size, mtime), start, head),
            };
            pump(src, len, tx);
        });
    }
    (
        status,
        h,
        Body::from_stream(tokio_stream::wrappers::ReceiverStream::new(rx)),
    )
        .into_response()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn refuses_relative_climbing_and_odd_paths() {
        assert!(bad_path("data/x"));
        assert!(bad_path("/data/../etc/x"));
        assert!(bad_path("/data/a\0b"));
        assert!(bad_path(&format!("/{}", "a".repeat(1100))));
        assert!(!bad_path("/data/games/My Game..v2/eboot.bin"));
        assert!(!bad_path("/mnt/usb0/a.pkg"));
    }

    #[test]
    fn only_captures_have_a_type_a_page_can_show() {
        let dir = "/user/av_contents";
        for (path, want) in [
            ("photo/NPXS40087/a.jxr", Some("image/jxr")),
            ("photo/a.JPG", Some("image/jpeg")),
            ("photo/a.png", Some("image/png")),
            ("video/x/clip.webm", Some("video/webm")),
            ("video/x/clip.mp4", Some("video/mp4")),
            ("photo/a.html", None),
            ("photo/a.svg", None),
            ("photo/noext", None),
        ] {
            assert_eq!(capture_type(&format!("{dir}/{path}")), want, "{path}");
        }
        assert_eq!(capture_type("/data/pictures/a.jpg"), None);
        assert_eq!(capture_type("/user/av_contents_x/a.jpg"), None);
    }

    #[test]
    fn names_the_file_by_its_last_part() {
        assert_eq!(leaf("/data/a/b.pkg"), "b.pkg");
        assert_eq!(leaf("/data/a/"), "a");
        assert_eq!(leaf("/"), "download");
    }

    #[test]
    fn content_disposition_keeps_the_exact_name_and_a_safe_plain_one() {
        assert_eq!(
            content_disposition("Game v1.pkg"),
            "attachment; filename=\"Game v1.pkg\"; filename*=UTF-8''Game%20v1.pkg"
        );
        let d = content_disposition("ゲーム\"x\".pkg");
        assert!(d.starts_with("attachment; filename=\"____x_.pkg\""), "{d}");
        assert!(
            d.ends_with("filename*=UTF-8''%E3%82%B2%E3%83%BC%E3%83%A0%22x%22.pkg"),
            "{d}"
        );
        // A header value: no control characters get through.
        assert!(HeaderValue::from_str(&content_disposition("a\r\nb")).is_ok());
    }

    #[test]
    fn range_header_is_read_like_a_browser_sends_it() {
        assert_eq!(wanted(None, 100), Wanted::All);
        assert_eq!(wanted(Some("bytes=10-"), 100), Wanted::Part(10, 99));
        assert_eq!(wanted(Some("bytes=10-19"), 100), Wanted::Part(10, 19));
        assert_eq!(wanted(Some("bytes=10-500"), 100), Wanted::Part(10, 99));
        assert_eq!(wanted(Some("bytes=-30"), 100), Wanted::Part(70, 99));
        assert_eq!(wanted(Some("bytes=-300"), 100), Wanted::Part(0, 99));
        assert_eq!(wanted(Some("bytes=100-"), 100), Wanted::Unsatisfiable);
        assert_eq!(wanted(Some("bytes=0-"), 0), Wanted::Unsatisfiable);
        assert_eq!(wanted(Some("bytes=0-1,5-6"), 100), Wanted::All);
        assert_eq!(wanted(Some("bytes=20-10"), 100), Wanted::All);
        assert_eq!(wanted(Some("items=0-1"), 100), Wanted::All);
    }

    #[test]
    fn a_resumed_download_never_mixes_two_files() {
        let mark = file_mark(100, 0x6b30_0000).unwrap();
        assert_eq!(mark, "\"64-6b300000\"");
        assert_ne!(Some(&mark), file_mark(100, 0x6b30_0001).as_ref());
        assert_ne!(Some(&mark), file_mark(101, 0x6b30_0000).as_ref());
        assert_eq!(file_mark(100, 0), None);

        let mut h = HeaderMap::new();
        h.insert(header::RANGE, HeaderValue::from_static("bytes=10-"));
        assert_eq!(range_asked(&h, Some(&mark)), Some("bytes=10-"));
        h.insert(header::IF_RANGE, HeaderValue::from_str(&mark).unwrap());
        assert_eq!(range_asked(&h, Some(&mark)), Some("bytes=10-"));
        // Replaced since, or the console no longer says when it was written: all of it.
        assert_eq!(range_asked(&h, Some("\"64-6b300001\"")), None);
        assert_eq!(range_asked(&h, None), None);
        h.insert(
            header::IF_RANGE,
            HeaderValue::from_static("Sat, 26 Dec 2026 10:00:00 GMT"),
        );
        assert_eq!(range_asked(&h, Some(&mark)), None);
    }

    /// Sends 3 MiB through `SameFile`; what arrived, whether it failed, and what the check got.
    fn sent(same: bool) -> (usize, bool, Vec<Vec<u8>>) {
        let data: Vec<u8> = (0..PIECE * 3).map(|i| (i % 251) as u8).collect();
        let len = data.len() as u64;
        let mut heads = Vec::new();
        let (tx, rx) = tokio::sync::mpsc::channel(64);
        let src = SameFile {
            src: io::Cursor::new(data),
            left: len,
            head: Vec::new(),
            check: |head: &[u8]| {
                heads.push(head.to_vec());
                if same {
                    Ok(())
                } else {
                    Err(io::Error::other("changed"))
                }
            },
        };
        pump(src, len, tx);
        let (got, failed) = collect(rx);
        (got.len(), failed, heads)
    }

    #[test]
    fn the_end_waits_until_the_file_is_known_to_be_the_same() {
        let head: Vec<u8> = (0..HEAD).map(|i| (i % 251) as u8).collect();
        assert_eq!(sent(true), (PIECE * 3, false, vec![head.clone()]));
        // The last piece never goes out, so the browser sees a broken download.
        assert_eq!(sent(false), (PIECE * 2, true, vec![head]));
    }

    #[test]
    fn a_file_replaced_on_the_way_is_told_from_a_log_that_grows() {
        let was = (100, 7);
        assert_eq!(compare(was, (100, 7)), Now::Same);
        assert_eq!(compare(was, (100, 8)), Now::Changed);
        assert_eq!(compare(was, (99, 8)), Now::Changed);
        assert_eq!(compare(was, (101, 8)), Now::Grew);
        assert_eq!(compare(was, (101, 7)), Now::Grew);
    }

    fn collect(mut rx: tokio::sync::mpsc::Receiver<io::Result<Bytes>>) -> (Vec<u8>, bool) {
        let mut out = Vec::new();
        let mut failed = false;
        while let Some(piece) = rx.blocking_recv() {
            match piece {
                Ok(b) => out.extend_from_slice(&b),
                Err(_) => failed = true,
            }
        }
        (out, failed)
    }

    #[test]
    fn pump_sends_exactly_the_bytes_asked_for() {
        let data: Vec<u8> = (0..(PIECE * 2 + 77)).map(|i| (i % 251) as u8).collect();
        let (tx, rx) = tokio::sync::mpsc::channel(64);
        let src = io::Cursor::new(data.clone());
        let want = data.len() as u64 - 5;
        let h = std::thread::spawn(move || pump(src, want, tx));
        let (got, failed) = collect(rx);
        h.join().unwrap();
        assert!(!failed);
        assert_eq!(got, data[..data.len() - 5]);
    }

    #[test]
    fn pump_reports_a_file_that_ends_early() {
        let (tx, rx) = tokio::sync::mpsc::channel(64);
        let h = std::thread::spawn(move || pump(io::Cursor::new(vec![1u8; 10]), 20, tx));
        let (got, failed) = collect(rx);
        h.join().unwrap();
        assert_eq!(got.len(), 10);
        assert!(failed);
    }

    #[test]
    fn pump_stops_when_the_browser_goes() {
        let (tx, rx) = tokio::sync::mpsc::channel(1);
        drop(rx);
        // Would loop over 1 GiB of zeros if it did not stop at the first refused send.
        pump(io::repeat(0), 1 << 30, tx);
    }

    #[test]
    fn a_seeked_console_reader_streams_from_there() {
        let data: Vec<u8> = (0..5000u32).map(|i| (i % 253) as u8).collect();
        let bytes = data.clone();
        let fetch: Fetch = Arc::new(move |off, len| {
            let a = (off as usize).min(bytes.len());
            let b = (a + len as usize).min(bytes.len());
            Ok(bytes[a..b].to_vec())
        });
        let mut r = ConsoleReader::new(data.len() as u64, fetch);
        r.seek(SeekFrom::Start(1000)).unwrap();
        let (tx, rx) = tokio::sync::mpsc::channel(64);
        let h = std::thread::spawn(move || pump(r, 500, tx));
        let (got, failed) = collect(rx);
        h.join().unwrap();
        assert!(!failed);
        assert_eq!(got, data[1000..1500]);
    }
}
