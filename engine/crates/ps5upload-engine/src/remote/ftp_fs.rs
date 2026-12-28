//! FTP and FTPS (explicit TLS) servers through [`RemoteFs`], on `suppaftp`.
//!
//! One control session serves listing; an opened file keeps a few sessions of its own, since
//! FTP reads one transfer at a time per session and a streamed install asks for several ranges
//! at once. A positioned read is `REST <offset>` + `RETR`, left open where it stopped so a read
//! that goes on from there needs no new transfer. A session whose transfer is parked elsewhere
//! is taken back with `ABOR` once every session is in use, and reused only when the server then
//! answers a `NOOP` in step; a server that does not is signed in to again, as it always was.
//!
//! FTPS certificates are trusted on first use, like SFTP host keys: most home NAS boxes use a
//! self-signed certificate, which no certificate authority would vouch for.

use std::sync::{Arc, Mutex as StdMutex};
use std::time::UNIX_EPOCH;

use suppaftp::list::ListParser;
use suppaftp::tokio::AsyncRustlsFtpStream as Ftp;
use suppaftp::types::FileType;
use suppaftp::FtpError;
use tokio::io::AsyncReadExt;
use tokio::sync::Mutex;

use super::host_key;
use super::store::{Connection, Secret};
use super::{Entry, Page, RemoteError, RemoteFile, RemoteFs};

/// Most sessions one open file keeps for concurrent reads.
const READ_SESSIONS: usize = 4;
/// Longest wait for any one server step (connect, sign-in, a listing, a read). A server that
/// goes quiet must fail the job, not freeze it.
const STEP: std::time::Duration = std::time::Duration::from_secs(30);
/// An unused control session is asked whether it is still there after this long.
#[cfg(not(test))]
const CONTROL_IDLE: std::time::Duration = std::time::Duration::from_secs(45);
#[cfg(test)]
const CONTROL_IDLE: std::time::Duration = std::time::Duration::from_millis(300);
/// Longest wait for a server to answer `ABOR` and the `NOOP` after it.
const RECLAIM: std::time::Duration = std::time::Duration::from_secs(10);
/// How long a read waits for one of the connection's sessions when the server takes no more of them
/// and none of those gets a byte. While one does, it is waited for: with two connections, the files
/// behind a big one were given up after a minute.
#[cfg(not(test))]
const SESSION_WAIT: std::time::Duration = std::time::Duration::from_secs(60);
#[cfg(test)]
const SESSION_WAIT: std::time::Duration = std::time::Duration::from_secs(6);
/// A server counts a connection for a moment after we have closed it: a refusal is asked about again
/// for this long before it is believed.
const ROOM_WAIT: std::time::Duration = std::time::Duration::from_secs(5);
/// The pause between two of those questions.
const ROOM_ASK: std::time::Duration = std::time::Duration::from_millis(200);
/// Longest wait for the control session while another command of this connection has it.
/// Every command on it is bounded by [`STEP`], so a wait past this means it is stuck.
const CONTROL_WAIT: std::time::Duration = std::time::Duration::from_secs(60);
/// Longest wait for a server to confirm a file once all of it was sent.
const PUT_COMMIT: std::time::Duration = std::time::Duration::from_secs(5 * 60);
/// How long a session that is closed to make room waits for the server's goodbye.
const GOODBYE: std::time::Duration = std::time::Duration::from_secs(2);
/// How long a folder's listing stands in for a new one while files are put into it ([`Seen`]).
const SEEN_FOR: std::time::Duration = std::time::Duration::from_secs(30);
/// Most folders remembered that way at once.
const SEEN_FOLDERS: usize = 8;

/// `fut`, or an error once the server has been silent for [`STEP`].
async fn timed<T>(
    host: &str,
    what: &str,
    fut: impl std::future::Future<Output = Result<T, RemoteError>>,
) -> Result<T, RemoteError> {
    tokio::time::timeout(STEP, fut).await.unwrap_or_else(|_| {
        Err(RemoteError::Io(format!(
            "{host}: no answer to {what} after 30 s"
        )))
    })
}

/// A listing line the library refused, read for its name, kind and size alone. None when it isn't
/// a line of a listing at all.
fn plain_listing_line(line: &str, mlsd: bool) -> Option<Entry> {
    if mlsd {
        let (facts, name) = line.split_once(' ')?;
        let fact = |key: &str| {
            facts.split(';').find_map(|f| {
                let (k, v) = f.split_once('=')?;
                k.eq_ignore_ascii_case(key).then_some(v)
            })
        };
        let kind = fact("type")?.to_ascii_lowercase();
        if kind == "cdir" || kind == "pdir" || name.is_empty() {
            return None;
        }
        let is_dir = kind == "dir";
        return Some(Entry {
            name: name.to_string(),
            is_dir,
            size: if is_dir {
                0
            } else {
                fact("size").and_then(|v| v.parse().ok()).unwrap_or(0)
            },
            mtime: None,
        });
    }
    if let Some(e) = plain_dos_line(line) {
        return Some(e);
    }
    // `ls -l`: mode, links, owner, [group], size, three parts of a date, then the name, which may
    // hold any spaces. Split by hand, so the name comes out as it is.
    let mut rest = line.trim_start();
    // Seven fields are there with or without a group; what follows is the time and the name,
    // or with no group the name already. (Eight were asked for whatever the line: a name with
    // no space in it on a server with no group column has no eighth, and the file was not
    // listed; and its name was then looked for by its first word, found in an earlier field.)
    let mut fields: Vec<&str> = Vec::with_capacity(7);
    while fields.len() < 7 {
        let end = rest.find(char::is_whitespace)?;
        fields.push(&rest[..end]);
        rest = rest[end..].trim_start();
    }
    let mode = fields[0];
    if mode.len() < 10 || !matches!(mode.as_bytes()[0], b'-' | b'd' | b'l') {
        return None;
    }
    let numeric = |s: &str| !s.is_empty() && s.bytes().all(|b| b.is_ascii_digit());
    let (size, name) = if numeric(fields[4]) {
        let end = rest.find(char::is_whitespace)?;
        (fields[4], rest[end..].trim_start())
    } else if numeric(fields[3]) {
        // No group column: the date ends a field sooner, and the name follows it.
        (fields[3], rest)
    } else {
        return None;
    };
    let name = name.split(" -> ").next().unwrap_or(name).trim_end();
    if name.is_empty() {
        return None;
    }
    let is_dir = mode.starts_with('d');
    Some(Entry {
        name: name.to_string(),
        is_dir,
        size: if is_dir { 0 } else { size.parse().unwrap_or(0) },
        mtime: None,
    })
}

/// A Windows (IIS) `DIR` line the library refuses: it reads only `MM-DD-YY  HH:MMAM`, and IIS set
/// to four-digit years or a 24-hour clock writes `11-06-2026  14:00`. Date, time, an optional
/// AM/PM, then `<DIR>` or the size (commas allowed), then the name, spaces and all.
fn plain_dos_line(line: &str) -> Option<Entry> {
    fn token(s: &str) -> Option<(&str, &str)> {
        let s = s.trim_start();
        let end = s.find(char::is_whitespace)?;
        Some((&s[..end], &s[end..]))
    }
    let (date, rest) = token(line)?;
    let parts: Vec<&str> = date.split(['-', '/', '.']).collect();
    let digits = |s: &str| !s.is_empty() && s.bytes().all(|b| b.is_ascii_digit());
    if parts.len() != 3 || !parts.iter().all(|p| digits(p) && p.len() <= 4) {
        return None;
    }
    let (time, mut rest) = token(rest)?;
    let time_core = time.trim_end_matches(|c: char| c.is_ascii_alphabetic());
    let (h, m) = time_core.split_once(':')?;
    if !digits(h) || !digits(m) {
        return None;
    }
    if let Some((ampm, after)) = token(rest) {
        if ampm.eq_ignore_ascii_case("AM") || ampm.eq_ignore_ascii_case("PM") {
            rest = after;
        }
    }
    let (size, rest) = token(rest)?;
    let name = rest.trim_start().trim_end_matches(['\r', '\n']);
    if name.is_empty() {
        return None;
    }
    let is_dir = size.eq_ignore_ascii_case("<DIR>");
    let bytes: String = size.chars().filter(|c| *c != ',' && *c != '.').collect();
    if !is_dir && !digits(&bytes) {
        return None;
    }
    Some(Entry {
        name: name.to_string(),
        is_dir,
        size: if is_dir {
            0
        } else {
            bytes.parse().unwrap_or(0)
        },
        mtime: None,
    })
}

/// The most links of one folder whose real size is asked for (one command each).
const MAX_LINKS_SIZED: usize = 64;

/// The names in a listing that are symbolic links. A link's listed size is the link's own (the
/// length of the path it holds), not its file's: an upload planned with it sent that many bytes
/// of the file and ended as done.
fn listed_links(lines: &[String], mlsd: bool) -> Vec<String> {
    let is_link = |line: &str| {
        if mlsd {
            let facts = line.split_once(' ').map_or(line, |(facts, _)| facts);
            facts.split(';').any(|f| {
                let f = f.to_ascii_lowercase();
                f.starts_with("type=") && (f.contains("symlink") || f.contains("slink"))
            })
        } else {
            let mode = line.split_whitespace().next().unwrap_or("");
            mode.len() >= 10 && mode.starts_with('l')
        }
    };
    lines
        .iter()
        .filter(|l| is_link(l))
        // The name as the listing's entry has it.
        .filter_map(|l| parse_listing(std::slice::from_ref(l), mlsd).pop())
        .map(|e| e.name)
        .collect()
}

/// Turn a directory listing into entries: MLSD lines when the server speaks it, else the
/// Unix `ls -l` or Windows `DIR` lines `LIST` returns. `.` and `..` are dropped.
pub fn parse_listing(lines: &[String], mlsd: bool) -> Vec<Entry> {
    let mut unread = 0usize;
    let mut out: Vec<Entry> = lines
        .iter()
        .filter_map(|l| {
            let parsed = if mlsd {
                ListParser::parse_mlsd(l).ok()
            } else {
                ListParser::parse_posix(l)
                    .or_else(|_| ListParser::parse_dos(l))
                    .ok()
            };
            let Some(f) = parsed else {
                // The library wants a date it can read (an English month, a real day), and a line
                // it refuses was a file that just wasn't there: name and size are all we need.
                let e = plain_listing_line(l, mlsd);
                if e.is_none() && !l.trim().is_empty() && !l.starts_with("total ") {
                    unread += 1;
                }
                return e.filter(|e| e.name != "." && e.name != "..");
            };
            let name = f.name().to_string();
            if name.is_empty() || name == "." || name == ".." {
                return None;
            }
            let is_dir = f.is_directory();
            Some(Entry {
                name,
                is_dir,
                size: if is_dir { 0 } else { f.size() as u64 },
                mtime: f
                    .modified()
                    .duration_since(UNIX_EPOCH)
                    .ok()
                    .map(|d| d.as_secs() as i64)
                    .filter(|t| *t > 0),
            })
        })
        .collect();
    if unread > 0 {
        crate::log_warn!(
            "remote ftp: {unread} listing lines could not be read, so those files don't show"
        );
    }
    out.sort_by_key(|e| e.name.to_lowercase());
    out
}

#[derive(Clone)]
struct Target {
    conn: Connection,
    secret: Secret,
    tls: bool,
}

fn addr_of(conn: &Connection) -> String {
    let h = conn
        .host
        .trim()
        .trim_start_matches("ftp://")
        .trim_start_matches("ftps://");
    let h = h.split('/').next().unwrap_or(h);
    host_port(h, conn.port)
}

/// `host:port` for a dialer: a bare IPv6 address gets its brackets, an already
/// bracketed one keeps them (and loses any port typed after them), anything
/// else loses a typed port in favour of the saved one.
pub(crate) fn host_port(h: &str, port: u16) -> String {
    if h.starts_with('[') {
        let end = h.find(']').map(|i| i + 1).unwrap_or(h.len());
        format!("{}:{port}", &h[..end])
    } else if h.matches(':').count() > 1 {
        format!("[{h}]:{port}")
    } else {
        format!("{}:{port}", h.split(':').next().unwrap_or(h))
    }
}

/// The server takes no more connections from here (Pure-FTPd ships with 8 per address, some routers
/// take 2 or 3): 421 as its greeting, or a refused login that names a maximum.
fn too_many(e: &RemoteError) -> bool {
    let (RemoteError::Unreachable(m) | RemoteError::Io(m) | RemoteError::Auth(m)) = e else {
        return false;
    };
    let m = m.to_ascii_lowercase();
    // Shut out for wrong passwords, with the same number or words: asking again keeps it so.
    let shut_out = [
        "banned",
        "failed login",
        "login failures",
        "failed attempts",
    ];
    if shut_out.iter().any(|w| m.contains(w)) || m.contains("authentication failures") {
        return false;
    }
    m.contains("[421]") || m.contains("too many") || m.contains("maximum number of")
}

/// Whether a server's last words on a listing it calls done say that it could not read the folder.
/// vsftpd lists a folder that may be entered but not read as an empty one, with "226 Transfer done
/// (but failed to open directory).": an upload left that folder out and ended as done.
fn says_unreadable(words: &str) -> bool {
    let w = words.to_ascii_lowercase();
    [
        "failed to open",
        "could not open",
        "couldn't open",
        "cannot open",
        "can't open",
        "unable to open",
        "permission denied",
        "access denied",
        "not permitted",
    ]
    .iter()
    .any(|k| w.contains(k))
}

fn map_err(host: &str, e: FtpError) -> RemoteError {
    match &e {
        FtpError::ConnectionError(_) => RemoteError::Unreachable(format!("{host}: {e}")),
        FtpError::UnexpectedResponse(r) => {
            let code = r.status.code();
            let body = String::from_utf8_lossy(&r.body).trim().to_string();
            match code {
                530 | 331 | 332 => RemoteError::Auth(body),
                550 => RemoteError::NotFound(body),
                421 | 425 | 426 => RemoteError::Io(body),
                _ => RemoteError::Io(body),
            }
        }
        _ => RemoteError::Io(e.to_string()),
    }
}

/// A certificate verifier that accepts exactly the fingerprint the user accepted, and records
/// the one it was shown so an unknown or changed certificate can be offered for acceptance.
#[derive(Debug)]
struct Tofu {
    accepted: Option<String>,
    seen: Arc<StdMutex<Option<String>>>,
    provider: Arc<rustls::crypto::CryptoProvider>,
}

impl rustls::client::danger::ServerCertVerifier for Tofu {
    fn verify_server_cert(
        &self,
        end_entity: &rustls::pki_types::CertificateDer<'_>,
        _intermediates: &[rustls::pki_types::CertificateDer<'_>],
        _server_name: &rustls::pki_types::ServerName<'_>,
        _ocsp: &[u8],
        _now: rustls::pki_types::UnixTime,
    ) -> Result<rustls::client::danger::ServerCertVerified, rustls::Error> {
        let fp = host_key::fingerprint(end_entity.as_ref());
        *self.seen.lock().unwrap_or_else(|e| e.into_inner()) = Some(fp.clone());
        if self.accepted.as_deref() == Some(fp.as_str()) {
            Ok(rustls::client::danger::ServerCertVerified::assertion())
        } else {
            Err(rustls::Error::General(
                "server certificate not accepted".into(),
            ))
        }
    }

    fn verify_tls12_signature(
        &self,
        message: &[u8],
        cert: &rustls::pki_types::CertificateDer<'_>,
        dss: &rustls::DigitallySignedStruct,
    ) -> Result<rustls::client::danger::HandshakeSignatureValid, rustls::Error> {
        rustls::crypto::verify_tls12_signature(
            message,
            cert,
            dss,
            &self.provider.signature_verification_algorithms,
        )
    }

    fn verify_tls13_signature(
        &self,
        message: &[u8],
        cert: &rustls::pki_types::CertificateDer<'_>,
        dss: &rustls::DigitallySignedStruct,
    ) -> Result<rustls::client::danger::HandshakeSignatureValid, rustls::Error> {
        rustls::crypto::verify_tls13_signature(
            message,
            cert,
            dss,
            &self.provider.signature_verification_algorithms,
        )
    }

    fn supported_verify_schemes(&self) -> Vec<rustls::SignatureScheme> {
        self.provider
            .signature_verification_algorithms
            .supported_schemes()
    }
}

/// The fingerprint of the certificate a TLS server at `addr` (`host:port`) shows. The handshake
/// stops there, before anything is sent.
pub(super) async fn certificate_fingerprint(addr: &str) -> Result<String, RemoteError> {
    let seen = Arc::new(StdMutex::new(None));
    let provider = Arc::new(crate::tls_provider::ring());
    let config = rustls::ClientConfig::builder_with_provider(Arc::clone(&provider))
        .with_safe_default_protocol_versions()
        .map_err(|e| RemoteError::Io(e.to_string()))?
        .dangerous()
        .with_custom_certificate_verifier(Arc::new(Tofu {
            accepted: None,
            seen: Arc::clone(&seen),
            provider,
        }))
        .with_no_client_auth();
    let host = addr.rsplit_once(':').map_or(addr, |(h, _)| h);
    let host = host
        .trim_start_matches('[')
        .trim_end_matches(']')
        .to_string();
    let name = rustls::pki_types::ServerName::try_from(host)
        .map_err(|e| RemoteError::Io(format!("{addr}: {e}")))?;
    let attempt = async {
        let tcp = tokio::net::TcpStream::connect(addr)
            .await
            .map_err(|e| RemoteError::Unreachable(format!("{addr}: {e}")))?;
        // It fails at the verifier, on purpose: all this wants is what it was shown.
        let _ = tokio_rustls::TlsConnector::from(Arc::new(config))
            .connect(name, tcp)
            .await;
        Ok(())
    };
    tokio::time::timeout(STEP, attempt)
        .await
        .map_err(|_| RemoteError::Io(format!("{addr}: no answer to TLS after 30 s")))??;
    let shown = seen.lock().unwrap_or_else(|e| e.into_inner()).clone();
    shown.ok_or_else(|| RemoteError::Io(format!("{addr}: the server showed no certificate")))
}

/// The port implicit FTPS listens on: TLS from the first byte, where other ports start in the
/// clear and ask for it.
const IMPLICIT_FTPS_PORT: u16 = 990;

/// The names a folder held when it was last listed. Putting one file in place asks twice whether its
/// name is free, and each time the whole folder was listed: 10 of the 21 round trips of a small file,
/// slower with every file already there, and 40 ms each on a server that sends its "done" only once
/// its "here it comes" was acknowledged (Nagle's algorithm against a delayed acknowledgement).
///
/// It is never believed alone, only together with the server's own answer about that very name a
/// moment ago ([`FtpFs::surely_free`], [`RemoteFs::stat_target`]). Where the two differ, or the
/// server gives no such answer, the folder is listed again.
#[derive(Default)]
struct Seen(StdMutex<Vec<SeenFolder>>);

struct SeenFolder {
    path: String,
    at: std::time::Instant,
    /// Each name in small letters, with the names that read so, and whether each is a folder.
    names: std::collections::HashMap<String, Vec<(String, bool)>>,
}

impl Seen {
    fn lock(&self) -> std::sync::MutexGuard<'_, Vec<SeenFolder>> {
        self.0.lock().unwrap_or_else(|e| e.into_inner())
    }

    fn keep(&self, folder: &str, entries: &[Entry]) {
        let mut names = std::collections::HashMap::<_, Vec<_>>::new();
        for e in entries {
            let same = names.entry(e.name.to_lowercase()).or_default();
            same.push((e.name.clone(), e.is_dir));
        }
        let mut all = self.lock();
        all.retain(|f| f.path != folder);
        if all.len() >= SEEN_FOLDERS {
            all.remove(0);
        }
        all.push(SeenFolder {
            path: folder.to_string(),
            at: std::time::Instant::now(),
            names,
        });
    }

    /// Whether a listing that is still good has no `path`, in any capital letters.
    fn without(&self, path: &str) -> bool {
        let (folder, name) = split_parent(path);
        self.lock().iter().any(|f| {
            f.path == folder
                && f.at.elapsed() < SEEN_FOR
                && !f.names.contains_key(&name.to_lowercase())
        })
    }

    /// Whether `path` is known to be a file.
    fn has_file(&self, path: &str) -> bool {
        let (folder, name) = split_parent(path);
        self.lock().iter().any(|f| {
            f.path == folder
                && f.at.elapsed() < SEEN_FOR
                && f.names
                    .get(&name.to_lowercase())
                    .is_some_and(|same| same.iter().any(|(n, dir)| n == name && !dir))
        })
    }

    /// We are putting the file `path` there.
    fn add(&self, path: &str) {
        self.remove(path);
        let (folder, name) = split_parent(path);
        if let Some(f) = self.lock().iter_mut().find(|f| f.path == folder) {
            let same = f.names.entry(name.to_lowercase()).or_default();
            same.push((name.to_string(), false));
        }
    }

    /// We took `path` away.
    fn remove(&self, path: &str) {
        let (folder, name) = split_parent(path);
        if let Some(f) = self.lock().iter_mut().find(|f| f.path == folder) {
            let small = name.to_lowercase();
            if let Some(same) = f.names.get_mut(&small) {
                same.retain(|(n, _)| n != name);
                if same.is_empty() {
                    f.names.remove(&small);
                }
            }
        }
    }

    /// Folders came, went or moved, or nobody knows what happened.
    fn forget(&self) {
        self.lock().clear();
    }
}

/// Whether a server's SIZE tells a file that is there from one that is not. Some answer it with
/// the same refusal for both.
#[derive(Default)]
struct SizeTells(std::sync::atomic::AtomicU8);

impl SizeTells {
    fn set(&self, yes: bool) {
        self.0
            .store(1 + u8::from(yes), std::sync::atomic::Ordering::SeqCst);
    }

    fn get(&self) -> Option<bool> {
        match self.0.load(std::sync::atomic::Ordering::SeqCst) {
            0 => None,
            n => Some(n == 2),
        }
    }
}

/// Has the acknowledgement of what `ftp` was last told sent now. The end of an upload says nothing
/// more to the server, so it was put off for 40 ms, and a server that holds its next answer until then
/// took that long over every file. Linux and Android only: no other system has a way to ask.
async fn acknowledge(ftp: &Ftp) {
    #[cfg(any(target_os = "linux", target_os = "android"))]
    let _ = ftp.get_ref().await.set_quickack(true);
    #[cfg(not(any(target_os = "linux", target_os = "android")))]
    let _ = ftp;
}

/// A signed-in session, with what a data connection made by hand needs on FTPS ([`closing_words`]):
/// the control connection's own TLS settings, which hold the session a server wants resumed.
struct SignedIn {
    ftp: Ftp,
    tls: Option<(
        tokio_rustls::TlsConnector,
        rustls::pki_types::ServerName<'static>,
    )>,
}

impl std::ops::Deref for SignedIn {
    type Target = Ftp;
    fn deref(&self) -> &Ftp {
        &self.ftp
    }
}

impl std::ops::DerefMut for SignedIn {
    fn deref_mut(&mut self) -> &mut Ftp {
        &mut self.ftp
    }
}

async fn sign_in(t: &Target) -> Result<SignedIn, RemoteError> {
    let addr = addr_of(&t.conn);
    let seen: Arc<StdMutex<Option<String>>> = Arc::new(StdMutex::new(None));
    let connector = |seen: &Arc<StdMutex<Option<String>>>| -> Result<_, RemoteError> {
        let provider = Arc::new(crate::tls_provider::ring());
        // TLS 1.2: vsftpd (behind many NAS FTP servers) requires each data connection to resume
        // the control connection's TLS session, and that check fails under TLS 1.3 — curl
        // cannot list such a server either. Resumption under 1.2 satisfies it.
        let config = rustls::ClientConfig::builder_with_provider(Arc::clone(&provider))
            .with_protocol_versions(&[&rustls::version::TLS12])
            .map_err(|e| RemoteError::Io(e.to_string()))?
            .dangerous()
            .with_custom_certificate_verifier(Arc::new(Tofu {
                accepted: t.conn.host_key.clone(),
                seen: Arc::clone(seen),
                provider,
            }))
            .with_no_client_auth();
        Ok(tokio_rustls::TlsConnector::from(Arc::new(config)))
    };
    let domain = addr.rsplit_once(':').map(|(h, _)| h).unwrap_or(&addr);
    let domain = domain
        .trim_start_matches('[')
        .trim_end_matches(']')
        .to_string();
    // What a failed handshake means: a certificate to accept, or just a failure.
    let tls_failed = |e: FtpError| {
        let shown = seen.lock().unwrap_or_else(|e| e.into_inner()).clone();
        match shown {
            Some(fp) => host_key::check_host_key(t.conn.host_key.as_deref(), &fp)
                .err()
                .unwrap_or_else(|| RemoteError::Io(e.to_string())),
            None => RemoteError::Io(format!("TLS: {e}")),
        }
    };
    let implicit = t.tls && t.conn.port == IMPLICIT_FTPS_PORT;
    let tls = if t.tls {
        let name = rustls::pki_types::ServerName::try_from(domain.clone())
            .map_err(|e| RemoteError::Io(format!("{addr}: {e}")))?;
        Some((connector(&seen)?, name))
    } else {
        None
    };
    let secure = || {
        let tls = tls.as_ref().map(|(c, _)| c.clone());
        tls.map(suppaftp::tokio::AsyncRustlsConnector::from)
            .ok_or_else(|| RemoteError::Io(format!("{addr}: no TLS")))
    };
    let ftp = if implicit {
        let connecting = Ftp::connect_secure_implicit(addr.as_str(), secure()?, &domain);
        tokio::time::timeout(STEP, connecting)
            .await
            .map_err(|_| RemoteError::Unreachable(format!("{addr}: no answer after 30 s")))?
            .map_err(tls_failed)?
    } else {
        timed(&addr, "connecting", async {
            Ftp::connect(addr.as_str())
                .await
                .map_err(|e| RemoteError::Unreachable(format!("{addr}: {e}")))
        })
        .await?
    };
    // The end of what is sent never waits for the server to acknowledge the part before it.
    let _ = ftp.get_ref().await.set_nodelay(true);
    let mut ftp = ftp.passive_stream_builder(|at| {
        Box::pin(async move {
            let data = tokio::net::TcpStream::connect(at)
                .await
                .map_err(FtpError::ConnectionError)?;
            let _ = data.set_nodelay(true);
            Ok(data)
        })
    });
    // A NAS behind a router often names its private address for passive data; use the one
    // we connected to instead.
    ftp.set_passive_nat_workaround(true);
    // Names go both ways as the server's bytes: one that is not UTF-8 (Latin-1 from an older
    // system) read as lossy UTF-8 could not be asked for again, so the file failed to open.
    ftp.set_encoding(super::name_bytes::Lossless).await;
    if implicit {
        // The library secures only the control connection here; the data connections want this.
        for command in ["PBSZ 0", "PROT P"] {
            timed(&addr, "securing data", async {
                ftp.custom_command(command, &[suppaftp::Status::CommandOk])
                    .await
                    .map_err(|e| map_err(&addr, e))
            })
            .await?;
        }
    }
    if t.tls && !implicit {
        let secured = tokio::time::timeout(STEP, ftp.into_secure(secure()?, &domain))
            .await
            .map_err(|_| RemoteError::Io(format!("{addr}: no answer to TLS after 30 s")))?;
        ftp = secured.map_err(tls_failed)?;
    }
    let (user, pass) = if t.conn.user.is_empty() {
        ("anonymous".to_string(), "anonymous@".to_string())
    } else {
        let pass = match &t.secret {
            Secret::Password { password } => password.clone(),
            _ => String::new(),
        };
        (t.conn.user.clone(), pass)
    };
    timed(&addr, "sign-in", async {
        ftp.login(user.as_str(), pass.as_str())
            .await
            .map_err(|e| match map_err(&addr, e) {
                RemoteError::Io(m) => RemoteError::Auth(m),
                other => other,
            })?;
        ftp.transfer_type(FileType::Binary)
            .await
            .map_err(|e| map_err(&addr, e))
    })
    .await?;
    Ok(SignedIn { ftp, tls })
}

/// The port of a `227` answer, `Entering Passive Mode (h1,h2,h3,h4,p1,p2)`, or of a `229`,
/// `Entering Extended Passive Mode (|||port|)`.
fn passive_port(answer: &str) -> Option<u16> {
    let inside = answer.rsplit_once('(')?.1.split(')').next()?;
    if let Some(rest) = inside.strip_prefix("|||") {
        return rest.trim_end_matches('|').parse().ok();
    }
    let n: Vec<u8> = inside
        .split(',')
        .map(|v| v.trim().parse().ok())
        .collect::<Option<_>>()?;
    (n.len() == 6).then(|| u16::from(n[4]) << 8 | u16::from(n[5]))
}

/// Runs the listing `command` once more and gives the server's last words on it, which the library
/// does not keep. `None` when the server would not start it. After an error the session may be out of
/// step with the server: sign in again.
async fn closing_words(s: &mut SignedIn, command: &str) -> Result<Option<String>, FtpError> {
    use suppaftp::Status;
    let text = |r: suppaftp::types::Response| String::from_utf8_lossy(&r.body).trim().to_string();
    let peer = s
        .get_ref()
        .await
        .peer_addr()
        .map_err(FtpError::ConnectionError)?;
    let ip = peer.ip().to_canonical();
    let (ask, code) = if ip.is_ipv4() {
        ("PASV", Status::PassiveMode)
    } else {
        ("EPSV", Status::ExtendedPassiveMode)
    };
    let answer = match s.custom_command(ask, &[code]).await {
        Ok(r) => text(r),
        Err(FtpError::UnexpectedResponse(_)) => return Ok(None),
        Err(e) => return Err(e),
    };
    // The server's own address and not the one it names, as for every other transfer.
    let Some(port) = passive_port(&answer) else {
        return Ok(None);
    };
    let Ok(tcp) = tokio::net::TcpStream::connect((ip, port)).await else {
        return Ok(None);
    };
    let started = s
        .custom_command(
            command,
            &[
                Status::AboutToSend,
                Status::AlreadyOpen,
                Status::ClosingDataConnection,
                Status::RequestedFileActionOk,
            ],
        )
        .await;
    let started = match started {
        Ok(r) => r,
        Err(FtpError::UnexpectedResponse(_)) => return Ok(None),
        Err(e) => return Err(e),
    };
    let done = [Status::ClosingDataConnection, Status::RequestedFileActionOk];
    if done.contains(&started.status) {
        return Ok(Some(text(started)));
    }
    let mut sink = tokio::io::sink();
    match &s.tls {
        Some((connector, name)) => {
            let mut data = connector
                .connect(name.clone(), tcp)
                .await
                .map_err(FtpError::ConnectionError)?;
            // Some servers close without TLS's own goodbye: what they say on the control
            // connection is all that matters here.
            let _ = tokio::io::copy(&mut data, &mut sink).await;
            let _ = tokio::io::AsyncWriteExt::shutdown(&mut data).await;
        }
        None => {
            let mut data = tcp;
            let _ = tokio::io::copy(&mut data, &mut sink).await;
        }
    }
    match s.read_response_in(&done).await {
        Ok(r) => Ok(Some(text(r))),
        Err(FtpError::UnexpectedResponse(r)) => Ok(Some(text(r))),
        Err(e) => Err(e),
    }
}

pub struct FtpFs {
    /// (sign-ins, listings) so far — tests read them to catch per-file round trips.
    counts: Arc<(
        std::sync::atomic::AtomicUsize,
        std::sync::atomic::AtomicUsize,
    )>,
    target: Target,
    host: String,
    /// What paths are under: the folder the server signs in to, so "/" is the user's own folder
    /// even on a server that does not confine them to it; or "" for a connection from the
    /// server's `/` (`Connection::from_root`).
    home: String,
    /// The folder the server signs in to.
    login: String,
    readers: Readers,
    /// This server's `ABOR` did not leave a session usable (see [`FtpFile::session_at`]).
    no_abort: Arc<std::sync::atomic::AtomicBool>,
    /// The read sessions signed in now ([`Live`]).
    live: Arc<std::sync::atomic::AtomicUsize>,
    /// How many of them this server takes ([`Turns`]).
    turns: Arc<Turns>,
    /// The server lists with MLSD (from FEAT). Asked once: on FTPS a command the server rejects
    /// leaves the data connection's TLS handshake waiting forever, so trying MLSD and falling
    /// back is not an option there.
    mlsd: bool,
    /// The control session, for one short command at a time. An upload never holds it: it
    /// writes over a session of its own (FTP has one transfer per session), so another job on
    /// the same server is not left waiting for the whole file.
    session: Mutex<SignedIn>,
    /// When the control session was last used ([`FtpFs::awake`]).
    used: std::sync::Mutex<std::time::Instant>,
    /// The control session was closed to make room ([`RemoteFs::let_go`]): who still holds this
    /// signs in again for the next command.
    closed: std::sync::atomic::AtomicBool,
    /// Another session took this one's place: its read sessions are closed when a read ends.
    replaced: Arc<std::sync::atomic::AtomicBool>,
    pages: super::Pages,
    seen: Seen,
    size_tells: SizeTells,
}

/// A file being written over STOR on a session of its own. A failed or given-up write closes
/// that session with the data connection; a finished one goes back to the read sessions.
struct FtpWriter {
    session: Session,
    readers: Readers,
    stream: suppaftp::tokio::TransferStream<suppaftp::tokio::AsyncRustlsStream>,
    host: String,
    path: String,
}

#[async_trait::async_trait]
impl super::RemoteWriter for FtpWriter {
    async fn write(&mut self, data: &[u8]) -> Result<(), RemoteError> {
        super::write_all_to(&mut self.stream, data, &self.path)
            .await
            .map_err(|e| RemoteError::Io(format!("{}: {e}", self.host)))
    }

    async fn finish(self: Box<Self>) -> Result<(), RemoteError> {
        let Self {
            session,
            readers,
            stream,
            host,
            path,
        } = *self;
        // The server answers once the file is on its disk, which a slow NAS takes a while over.
        tokio::time::timeout(PUT_COMMIT, stream.finish())
            .await
            .map_err(|_| RemoteError::Io(format!("{host}: no answer after writing {path}")))?
            .map_err(|e| map_err(&host, e))?;
        // Confirmed: the session is free again, and the next file of a folder upload reuses it.
        let mut idle = readers.lock().await;
        if idle.len() < READ_SESSIONS {
            idle.push(session);
        }
        Ok(())
    }

    async fn abort(self: Box<Self>) {}
}

/// `path` ("/games/x") under `home` ("/ftp/t") on the server.
pub(crate) fn under(home: &str, path: &str) -> String {
    let home = home.trim_end_matches('/');
    let rest = path.trim_start_matches('/');
    match (home.is_empty(), rest.is_empty()) {
        (true, true) => "/".into(),
        (true, false) => format!("/{rest}"),
        (false, true) => home.to_string(),
        (false, false) => format!("{home}/{rest}"),
    }
}

impl FtpFs {
    #[cfg(test)]
    pub fn counters(&self) -> (usize, usize) {
        use std::sync::atomic::Ordering::SeqCst;
        (self.counts.0.load(SeqCst), self.counts.1.load(SeqCst))
    }

    pub async fn connect(
        conn: &Connection,
        secret: &Secret,
        tls: bool,
    ) -> Result<Self, RemoteError> {
        let target = Target {
            conn: conn.clone(),
            secret: secret.clone(),
            tls,
        };
        // The server may not have seen yet that the session this one replaces is closed.
        let since = std::time::Instant::now();
        let mut session = loop {
            match sign_in(&target).await {
                Err(e) if too_many(&e) && since.elapsed() < ROOM_WAIT => {
                    tokio::time::sleep(ROOM_ASK).await;
                }
                other => break other?,
            }
        };
        let host = addr_of(conn);
        // Both answers are waited for no longer than any other step: a server that takes the
        // sign-in and then says nothing held "Test connection" open for good.
        let login = tokio::time::timeout(STEP, session.pwd())
            .await
            .ok()
            .and_then(Result::ok)
            .unwrap_or_else(|| "/".into());
        let home = if conn.from_root {
            String::new()
        } else {
            login.clone()
        };
        let mlsd = tokio::time::timeout(STEP, session.feat())
            .await
            .ok()
            .and_then(Result::ok)
            .map(|f| {
                f.keys()
                    .any(|k| k.eq_ignore_ascii_case("MLSD") || k.eq_ignore_ascii_case("MLST"))
            })
            .unwrap_or(false);
        crate::log_info!("remote ftp: signed in to {host} tls={tls}");
        Ok(Self {
            counts: Arc::new((1.into(), 0.into())),
            target,
            host,
            home,
            login,
            readers: Arc::new(Mutex::new(Vec::new())),
            no_abort: Arc::default(),
            live: Arc::default(),
            turns: Arc::default(),
            mlsd,
            session: Mutex::new(session),
            used: std::sync::Mutex::new(std::time::Instant::now()),
            closed: Default::default(),
            replaced: Default::default(),
            pages: Default::default(),
            seen: Default::default(),
            size_tells: Default::default(),
        })
    }

    /// The control session, waited for no longer than [`CONTROL_WAIT`]: a job never sits at
    /// "running" behind another one's stuck command.
    async fn control(
        &self,
        what: &str,
    ) -> Result<tokio::sync::MutexGuard<'_, SignedIn>, RemoteError> {
        let mut s = tokio::time::timeout(CONTROL_WAIT, self.session.lock())
            .await
            .map_err(|_| {
                RemoteError::Io(format!(
                    "{}: the connection stayed busy with another task for {} s ({what})",
                    self.host,
                    CONTROL_WAIT.as_secs()
                ))
            })?;
        self.awake(&mut s).await?;
        Ok(s)
    }

    /// Signs in again when the control session was unused for a while and the server has closed it
    /// meanwhile, as most do after some minutes: it sits idle while a big file goes over a session
    /// of its own, and the rename that puts the file in place then failed.
    async fn awake(&self, s: &mut SignedIn) -> Result<(), RemoteError> {
        let idle = {
            let mut used = self.used.lock().unwrap_or_else(|e| e.into_inner());
            std::mem::replace(&mut *used, std::time::Instant::now()).elapsed()
        };
        let closed = self.closed.load(std::sync::atomic::Ordering::SeqCst);
        if !closed
            && (idle < CONTROL_IDLE
                || matches!(tokio::time::timeout(STEP, s.noop()).await, Ok(Ok(()))))
        {
            return Ok(());
        }
        *s = self.sign_in_again().await?;
        self.seen.forget();
        self.closed
            .store(false, std::sync::atomic::Ordering::SeqCst);
        self.replaced
            .store(false, std::sync::atomic::Ordering::SeqCst);
        Ok(())
    }

    /// Signs in once more. When the server takes no more connections, one that only waits for the
    /// next read is closed to make room, and the server gets a moment to see that it is gone.
    async fn sign_in_again(&self) -> Result<SignedIn, RemoteError> {
        let since = std::time::Instant::now();
        let mut closed: Option<std::time::Instant> = None;
        loop {
            self.counts
                .0
                .fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            let refused = match sign_in(&self.target).await {
                Err(e) if too_many(&e) => e,
                other => return other,
            };
            if since.elapsed() >= ROOM_WAIT {
                return Err(refused);
            }
            // One at a time: the next only when closing the last one did not help within a second.
            if closed.is_none_or(|at| at.elapsed() >= std::time::Duration::from_secs(1)) {
                let mut idle = self.readers.lock().await;
                if !idle.is_empty() {
                    drop(idle.remove(0));
                    closed = Some(std::time::Instant::now());
                }
            }
            tokio::time::sleep(ROOM_ASK).await;
        }
    }

    /// SIZE, then MDTM, on one exact path.
    async fn probe(&self, path: &str) -> Probe {
        let full = under(&self.home, path);
        let Ok(mut s) = self.control("a file check").await else {
            return Probe::Unknown;
        };
        let size = tokio::time::timeout(STEP, s.size(full.as_str())).await;
        let size_absent = match size {
            Ok(Ok(n)) => {
                self.size_tells.set(true);
                return Probe::Present(Some(n as u64));
            }
            Ok(Err(FtpError::UnexpectedResponse(r))) => r.status.code() == 550,
            _ => false,
        };
        match tokio::time::timeout(STEP, s.mdtm(full.as_str())).await {
            Ok(Ok(_)) => Probe::Present(None),
            Ok(Err(FtpError::UnexpectedResponse(r))) if r.status.code() == 550 => Probe::Absent,
            _ if size_absent => Probe::Absent,
            _ => Probe::Unknown,
        }
    }

    async fn entries(&self, path: &str) -> Result<Vec<Entry>, RemoteError> {
        let dir = under(&self.home, path);
        let dir = dir.as_str();
        self.counts
            .1
            .fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        // The control session is busy (another job's command): a listing meanwhile (the user
        // browsing the server) goes over a read session rather than wait for it.
        let Ok(mut s) = self.session.try_lock() else {
            let mut side = self.side_session().await?;
            let listed = self.list_on(&mut side.ftp, dir).await;
            if listed.is_ok() {
                let mut idle = self.readers.lock().await;
                if idle.len() < READ_SESSIONS {
                    idle.push(side);
                }
            }
            return listed;
        };
        self.awake(&mut s).await?;
        self.list_on(&mut s, dir).await
    }

    /// [`Self::entries`], or none for a folder the server cannot read: one that only takes files in
    /// still does, and what is asked about a single name goes on to ask for that name.
    async fn entries_if_readable(&self, path: &str) -> Result<Vec<Entry>, RemoteError> {
        match self.entries(path).await {
            Err(RemoteError::Unsupported(_)) => Ok(Vec::new()),
            other => other,
        }
    }

    /// [`Self::entries_if_readable`], remembered for the files that go into the folder next.
    async fn entries_seen(&self, folder: &str) -> Result<Vec<Entry>, RemoteError> {
        let listed = self.entries_if_readable(folder).await;
        if let Ok(entries) = &listed {
            self.seen.keep(folder, entries);
        }
        listed
    }

    /// Whether nothing is at `path`, told without a new listing: the folder's last one does not have
    /// the name in any capital letters, and the server says right now that no such file is there. A
    /// server that takes `A` and `a` for one name answers for either, so a file somebody else
    /// put there meanwhile is seen. `false` when that is not certain: list the folder.
    async fn surely_free(&self, path: &str) -> bool {
        self.size_tells.get() == Some(true)
            && self.seen.without(path)
            && self.probe(path).await == Probe::Absent
    }

    /// Whether the server path `full` is a folder, asked by entering it. CWD names one exact
    /// folder: no server reads its argument as a pattern, so a folder that is not there cannot
    /// answer as an empty one (which LIST of its path can, on a server that globs). `None` when
    /// the answer says neither (no answer, or one other than success and 550).
    async fn folder_there(&self, full: &str) -> Option<bool> {
        let mut s = self.control("a folder check").await.ok()?;
        cwd_says(&mut s, full).await
    }

    /// A read session with no transfer open, or a new sign-in.
    async fn side_session(&self) -> Result<Session, RemoteError> {
        {
            let mut idle = self.readers.lock().await;
            if let Some(i) = idle.iter().position(|s| s.open.is_none()) {
                return Ok(idle.swap_remove(i));
            }
        }
        // Counted before the sign-in: reads that start together see each other's.
        let live = Live::new(&self.live);
        Ok(Session {
            ftp: self.sign_in_again().await?,
            open: None,
            _live: live,
        })
    }

    /// The listing of `dir` (a server path) over the session `s`.
    async fn list_on(&self, s: &mut SignedIn, dir: &str) -> Result<Vec<Entry>, RemoteError> {
        let host = self.host.as_str();
        let mlsd = self.mlsd;
        let (entries, again) = timed(host, "a folder listing", async {
            // Into the folder, then list it with no argument (as common FTP clients do): many servers
            // (Pure-FTPd, a Keenetic router's) read a LIST/MLSD argument as a pattern, so a
            // folder named "[PS5] Hellblade [RUS text, …]" listed by its path matched nothing
            // and showed empty (Discord: its .ffpfsc showed over SMB, not FTP). Every
            // other command here names an absolute path, so the working folder is free to move.
            //
            // A folder the server won't enter is listed by its path, for a server that takes
            // CWD badly. But a server that globs answers a missing path with an empty listing
            // and success: from that alone a folder that is not there read as there and empty
            // (and a failed MKD as made). So once CWD has said 550, only a listing with
            // something in it shows the folder is there, and a path that is a pattern (`*`,
            // `?`, `[`) is not listed at all: it could match some other name.
            let here = cwd_says(s, dir).await;
            let not_there = || RemoteError::NotFound(format!("{dir} not found"));
            if here == Some(false) && dir.contains(['*', '?', '[']) {
                return Err(not_there());
            }
            let arg = if here == Some(true) { None } else { Some(dir) };
            let listed = if mlsd {
                s.mlsd(arg).await
            } else {
                s.list(arg).await
            };
            match listed {
                Ok(lines) => {
                    let mut entries = parse_listing(&lines, mlsd);
                    if here == Some(false) && entries.is_empty() {
                        return Err(not_there());
                    }
                    // A link to a file is listed with the file's size, which SIZE gives (it
                    // follows the link). A link to a folder, or a server without SIZE, stays
                    // as listed.
                    let links = listed_links(&lines, mlsd);
                    let again = lines.is_empty().then(|| {
                        let command = if mlsd { "MLSD" } else { "LIST" };
                        arg.map_or(command.to_string(), |a| format!("{command} {a}"))
                    });
                    for name in links.iter().take(MAX_LINKS_SIZED) {
                        let full = format!("{}/{name}", dir.trim_end_matches('/'));
                        let Ok(size) = s.size(full.as_str()).await else {
                            continue;
                        };
                        let link = entries.iter_mut().find(|e| !e.is_dir && &e.name == name);
                        if let Some(e) = link {
                            e.size = size as u64;
                        }
                    }
                    Ok((entries, again))
                }
                Err(FtpError::UnexpectedResponse(r)) if r.status.code() == 550 => {
                    Err(RemoteError::NotFound(format!("{dir} not found")))
                }
                Err(e) => Err(map_err(host, e)),
            }
        })
        .await?;
        // An empty list can also be a folder this user may enter and not read. Some servers call that
        // done all the same and say so only in their last words (vsftpd): the folder's files were
        // then missing from a copy that ended as complete.
        if let Some(command) = again {
            match tokio::time::timeout(STEP, closing_words(s, &command)).await {
                Ok(Ok(words)) => {
                    if let Some(w) = words.filter(|w| says_unreadable(w)) {
                        return Err(RemoteError::Unsupported(format!(
                            "{host}: FTP permission denied: the server cannot read the folder {dir} ({w})"
                        )));
                    }
                }
                // Out of step, perhaps: the next command gets a session that is not.
                _ => *s = self.sign_in_again().await?,
            }
        }
        Ok(entries)
    }
}

/// What CWD into the server path `full` says over `s`: `Some(true)` it is a folder,
/// `Some(false)` the server answered 550 (no such folder, or not one), `None` anything else.
async fn cwd_says(s: &mut Ftp, full: &str) -> Option<bool> {
    match tokio::time::timeout(STEP, s.cwd(full)).await {
        Ok(Ok(())) => Some(true),
        Ok(Err(FtpError::UnexpectedResponse(r))) if r.status.code() == 550 => Some(false),
        _ => None,
    }
}

/// What SIZE and MDTM say about one exact path.
#[derive(Debug, Clone, Copy, PartialEq)]
pub(crate) enum Probe {
    /// A file is there (with its size when SIZE gave one).
    Present(Option<u64>),
    /// Both answered "no such file" (550).
    Absent,
    /// The server answers neither command: only the listing can tell.
    Unknown,
}

/// (parent folder, name) of a server path without a trailing `/`.
fn split_parent(p: &str) -> (&str, &str) {
    let (parent, name) = p.rsplit_once('/').unwrap_or(("", p));
    (if parent.is_empty() { "/" } else { parent }, name)
}

/// Whether a rename may go to `to` (`name` in a folder whose listing is `listing`): only when
/// the folder could be listed (a folder that cannot be is no proof the name is free), no entry
/// in it has the name in any case (a case-insensitive server would replace it), and the exact
/// path probes as absent (a listing can hide dot-files).
pub(crate) fn target_free(
    to: &str,
    name: &str,
    listing: Result<Vec<Entry>, RemoteError>,
    probe: Probe,
) -> Result<(), RemoteError> {
    let entries = match listing {
        Ok(v) => v,
        Err(RemoteError::NotFound(m)) => {
            return Err(RemoteError::NotFound(format!(
                "no folder for {to}, so it cannot be checked ({m})"
            )))
        }
        Err(e) => return Err(e),
    };
    if let Some(e) = entries
        .iter()
        .find(|e| e.name == name || e.name.to_lowercase() == name.to_lowercase())
    {
        return Err(RemoteError::Exists(format!(
            "{to} is taken (by {})",
            e.name
        )));
    }
    match probe {
        Probe::Present(_) => Err(RemoteError::Exists(format!("{to} already exists"))),
        Probe::Absent | Probe::Unknown => Ok(()),
    }
}

/// A transfer left open mid-file: the stream, the file it reads, and how far it has got.
type OpenTransfer = (
    suppaftp::tokio::TransferStream<suppaftp::tokio::AsyncRustlsStream>,
    String,
    u64,
);

/// A signed-in session for reads, perhaps partway through reading a file.
struct Session {
    ftp: SignedIn,
    open: Option<OpenTransfer>,
    _live: Live,
}

/// Counts a read session of a connection for as long as it lives, in use or idle.
struct Live(Arc<std::sync::atomic::AtomicUsize>);

impl Live {
    fn new(count: &Arc<std::sync::atomic::AtomicUsize>) -> Self {
        count.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        Self(Arc::clone(count))
    }
}

impl Drop for Live {
    fn drop(&mut self) {
        self.0.fetch_sub(1, std::sync::atomic::Ordering::SeqCst);
    }
}

/// How many reads of one connection go on at once: [`READ_SESSIONS`], and fewer once the server has
/// refused a session ([`too_many`]). Files read side by side each signed in when no session was
/// idle, up to 18 at once.
struct Turns {
    reads: tokio::sync::Semaphore,
    sessions: std::sync::atomic::AtomicUsize,
    /// Counts up whenever a read gets bytes: a read that waits for a session sees the others work.
    moved: std::sync::atomic::AtomicU64,
}

impl Default for Turns {
    fn default() -> Self {
        Self {
            reads: tokio::sync::Semaphore::new(READ_SESSIONS),
            sessions: READ_SESSIONS.into(),
            moved: 0.into(),
        }
    }
}

/// The read sessions of one connection, shared by every file opened on it: a packed folder
/// upload opens thousands of small files, and one sign-in each would be slow and trip a NAS's
/// per-address connection limit.
type Readers = Arc<Mutex<Vec<Session>>>;

struct FtpFile {
    counts: Arc<(
        std::sync::atomic::AtomicUsize,
        std::sync::atomic::AtomicUsize,
    )>,
    target: Target,
    host: String,
    path: String,
    size: u64,
    idle: Readers,
    /// Set once this server did not answer `ABOR` in a way that left the session usable: from
    /// then on a parked session is closed and signed in to again, without asking.
    no_abort: Arc<std::sync::atomic::AtomicBool>,
    /// The connection's read sessions signed in now.
    live: Arc<std::sync::atomic::AtomicUsize>,
    turns: Arc<Turns>,
    /// See [`FtpFs::replaced`].
    replaced: Arc<std::sync::atomic::AtomicBool>,
}

/// Ends the transfer `s` has parked and gives the session back ready for the next command, or
/// `None` when the server's answers leave any doubt (the session is then closed by the drop).
///
/// Servers answer `ABOR` in several ways (`426` then `226`, one `226`, a `225`, a second `226`
/// after the transfer's own). Rather than trust any of them, the session is reused only when a
/// `NOOP` sent afterwards is answered with its own `200`: a reply still on its way from the
/// abort arrives there instead and fails it.
async fn take_back(mut s: Session) -> Option<Session> {
    let (stream, _, _) = s.open.take()?;
    let in_step = tokio::time::timeout(RECLAIM, async {
        s.ftp.abort(stream).await.ok()?;
        s.ftp.noop().await.ok()
    })
    .await;
    matches!(in_step, Ok(Some(()))).then_some(s)
}

impl FtpFile {
    /// A session to read at `offset`: one whose open transfer is exactly there (reading front
    /// to back keeps one transfer going), else an idle one, else a new sign-in while there are
    /// fewer than [`Turns::sessions`] signed in. With that many signed in and none where this
    /// read starts (a streamed install reads its ranges out of order, several at once), the
    /// oldest idle one is taken back with `ABOR`
    /// ([`take_back`]) instead of being closed and signed in to again: that was a sign-in for
    /// almost every range, each a TCP connection, a TLS handshake on FTPS and a login, which
    /// some servers answer slowly and some count against a limit.
    ///
    /// `None` without `ask`, when the server has said that it takes no more than those in use now.
    async fn session_at(&self, offset: u64, ask: bool) -> Result<Option<Session>, RemoteError> {
        use std::sync::atomic::Ordering::Relaxed;
        let parked = {
            let mut idle = self.idle.lock().await;
            if let Some(i) = idle.iter().position(|s| {
                s.open
                    .as_ref()
                    .is_some_and(|(_, p, at)| *p == self.path && *at == offset)
            }) {
                return Ok(Some(idle.swap_remove(i)));
            }
            if let Some(i) = idle.iter().position(|s| s.open.is_none()) {
                return Ok(Some(idle.swap_remove(i)));
            }
            // As many sessions as a file keeps are signed in (reading or idle): the oldest
            // idle one, parked elsewhere, is taken back rather than one more signed in to.
            let most = self
                .turns
                .sessions
                .load(std::sync::atomic::Ordering::SeqCst);
            let full = self.live.load(std::sync::atomic::Ordering::SeqCst) >= most;
            if full && idle.is_empty() && most < READ_SESSIONS && !ask {
                return Ok(None);
            }
            (full && !idle.is_empty()).then(|| idle.remove(0))
        };
        if let Some(parked) = parked {
            if !self.no_abort.load(Relaxed) {
                match take_back(parked).await {
                    Some(s) => return Ok(Some(s)),
                    None => {
                        crate::log_at!(
                            Info,
                            "remote",
                            "{}: the server did not answer ABOR in step; signing in again for each read out of order",
                            self.host
                        );
                        self.no_abort.store(true, Relaxed);
                    }
                }
            }
        }
        self.counts
            .0
            .fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        // Counted before the sign-in: reads that start together see each other's.
        let live = Live::new(&self.live);
        Ok(Some(Session {
            ftp: sign_in(&self.target).await?,
            open: None,
            _live: live,
        }))
    }

    /// [`FtpFile::session_at`], for a server that takes fewer sessions than a file keeps: from the
    /// first refusal on, the connection makes do with those it has, and this read waits for one.
    async fn session(&self, offset: u64) -> Result<Session, RemoteError> {
        use std::sync::atomic::Ordering::SeqCst;
        let mut since = std::time::Instant::now();
        let mut moved = self.turns.moved.load(SeqCst);
        // When the server was last asked for one more session, and what it said.
        let mut asked: Option<(std::time::Instant, RemoteError)> = None;
        loop {
            let ask = asked
                .as_ref()
                .is_none_or(|(at, _)| at.elapsed() >= ROOM_WAIT);
            match self.session_at(offset, ask).await {
                Ok(Some(s)) => return Ok(s),
                Ok(None) => {}
                Err(e) if too_many(&e) => {
                    asked = Some((std::time::Instant::now(), e));
                    let live = self.live.load(SeqCst).max(1);
                    if live < self.turns.sessions.fetch_min(live, SeqCst) {
                        crate::log_info!(
                            "remote ftp: {} takes no more connections; reading with {live} at once",
                            self.host
                        );
                    }
                }
                Err(e) => return Err(e),
            }
            let live = self.live.load(SeqCst);
            let now = self.turns.moved.load(SeqCst);
            if now != std::mem::replace(&mut moved, now) {
                since = std::time::Instant::now();
            }
            // None of ours is there to wait for: the server is full of somebody else's, or has not
            // seen yet that ours is closed.
            let wait = if live == 0 { ROOM_WAIT } else { SESSION_WAIT };
            if since.elapsed() >= wait {
                if let Some((_, refused)) = asked {
                    return Err(refused);
                }
            }
            tokio::time::sleep(ROOM_ASK).await;
        }
    }
}

#[async_trait::async_trait]
impl RemoteFile for FtpFile {
    fn size(&self) -> u64 {
        self.size
    }

    async fn read_at(&self, offset: u64, len: u64) -> Result<Vec<u8>, RemoteError> {
        self.read_counted(offset, len, &Default::default()).await
    }

    async fn read_counted(
        &self,
        offset: u64,
        len: u64,
        arrived: &std::sync::atomic::AtomicU64,
    ) -> Result<Vec<u8>, RemoteError> {
        if offset >= self.size || len == 0 {
            return Ok(Vec::new());
        }
        let len = len.min(self.size - offset);
        let _turn = self
            .turns
            .reads
            .acquire()
            .await
            .map_err(|_| RemoteError::Io(format!("{}: closed", self.host)))?;
        let mut s = self.session(offset).await?;
        let mut stream = match s.open.take() {
            Some((stream, _, _)) => stream,
            None => {
                let (ftp, path, host) = (&mut s.ftp, self.path.as_str(), self.host.as_str());
                // On a 32-bit build (Android armv7) `as usize` cut an offset past 4 GiB short: the
                // read then came from the wrong place in the file with no error.
                let at = usize::try_from(offset).map_err(|_| {
                    RemoteError::Unsupported(format!(
                        "This device can't read an FTP file past 4 GiB (offset {offset})"
                    ))
                })?;
                timed(host, "a read", async move {
                    ftp.resume_transfer(at)
                        .await
                        .map_err(|e| map_err(host, e))?;
                    let stream = ftp
                        .retr_as_stream(path)
                        .await
                        .map_err(|e| map_err(host, e))?;
                    // Or the server's "done" waits for this one's acknowledgement.
                    acknowledge(ftp).await;
                    Ok(stream)
                })
                .await?
            }
        };
        let mut out = vec![0u8; len as usize];
        let mut got = 0usize;
        while got < out.len() {
            let n = tokio::time::timeout(STEP, stream.read(&mut out[got..]))
                .await
                .map_err(|_| RemoteError::Io(format!("{}: the read stalled for 30 s", self.host)))?
                .map_err(|e| RemoteError::Io(format!("{}: {e}", self.host)))?;
            if n == 0 {
                break;
            }
            got += n;
            arrived.fetch_add(n as u64, std::sync::atomic::Ordering::Relaxed);
            self.turns
                .moved
                .fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        }
        out.truncate(got);
        let at = offset + got as u64;
        if at >= self.size {
            // The whole rest of the file came through: the transfer ends cleanly. The bytes are
            // all here, so a server that never says so (its control connection went quiet
            // during a long file and a router dropped it) costs this session, not the read:
            // waited for without a limit, the copy sat at 100% and could not be stopped.
            if !matches!(tokio::time::timeout(STEP, stream.finish()).await, Ok(Ok(_))) {
                return Ok(out);
            }
        } else if (got as u64) < len {
            // The data connection ended before the file did (dropped by the server or a router):
            // it has nothing more to give, so the next read starts a fresh transfer from `at`.
            return Ok(out);
        } else {
            s.open = Some((stream, self.path.clone(), at));
        }
        let mut idle = self.idle.lock().await;
        if idle.len() < READ_SESSIONS && !self.replaced.load(std::sync::atomic::Ordering::SeqCst) {
            idle.push(s);
        }
        Ok(out)
    }
}

#[async_trait::async_trait]
impl RemoteFs for FtpFs {
    fn login_dir(&self) -> Option<String> {
        Some(self.login.clone())
    }

    async fn works(&self) -> bool {
        if self.closed.load(std::sync::atomic::Ordering::SeqCst) {
            return false;
        }
        let answer = tokio::time::timeout(RECLAIM, async {
            self.session.lock().await.noop().await.is_ok()
        })
        .await;
        answer.unwrap_or(false)
    }

    async fn let_go(&self) {
        self.replaced
            .store(true, std::sync::atomic::Ordering::SeqCst);
        self.readers.lock().await.clear();
        // Busy with somebody's command: in use, and theirs to end.
        if let Ok(mut s) = self.session.try_lock() {
            let was = self.closed.swap(true, std::sync::atomic::Ordering::SeqCst);
            if !was {
                let _ = tokio::time::timeout(GOODBYE, s.quit()).await;
            }
        }
    }

    async fn list(&self, path: &str, cursor: Option<String>) -> Result<Page, RemoteError> {
        self.pages.page(path, cursor, || self.entries(path)).await
    }

    async fn stat(&self, path: &str) -> Result<Entry, RemoteError> {
        let trimmed = path.trim_end_matches('/');
        if trimmed.is_empty() {
            return Ok(Entry {
                name: String::new(),
                is_dir: true,
                size: 0,
                mtime: None,
            });
        }
        let (parent, name) = split_parent(trimmed);
        if let Some(e) = self
            .entries_seen(parent)
            .await?
            .into_iter()
            .find(|e| e.name == name)
        {
            return Ok(e);
        }
        // Not in the listing is not proof of absence: LIST hides dot-files on many servers.
        match self.probe(trimmed).await {
            Probe::Present(size) => Ok(Entry {
                name: name.to_string(),
                is_dir: false,
                size: size.unwrap_or(0),
                mtime: None,
            }),
            _ => Err(RemoteError::NotFound(format!("{path} not found"))),
        }
    }

    /// Not asked with CWD, which would see that folder too: Pure-FTPd answers each CWD into a folder
    /// that is not there later than the last, a second a file after some dozens.
    async fn stat_target(&self, path: &str) -> Result<Entry, RemoteError> {
        let at = path.trim_end_matches('/');
        if self.surely_free(at).await {
            return Err(RemoteError::NotFound(format!("{path} not found")));
        }
        // Listed as a file, and still one the server gives a size for.
        if self.seen.has_file(at) {
            if let Probe::Present(Some(size)) = self.probe(at).await {
                return Ok(Entry {
                    name: split_parent(at).1.to_string(),
                    is_dir: false,
                    size,
                    mtime: None,
                });
            }
        }
        self.stat(path).await
    }

    /// SIZE answers in one command, where [`Self::stat`] lists the folder: a move asks this about
    /// every file it copied.
    async fn file_size(&self, path: &str) -> Result<Option<u64>, RemoteError> {
        if let Probe::Present(Some(n)) = self.probe(path.trim_end_matches('/')).await {
            return Ok(Some(n));
        }
        let e = self.stat(path).await?;
        Ok((!e.is_dir).then_some(e.size))
    }

    async fn open(&self, path: &str) -> Result<Arc<dyn RemoteFile>, RemoteError> {
        // SIZE answers in one command; listing the parent folder for every file opened is
        // what made a packed upload of thousands of small files crawl. A server without SIZE
        // (or a folder, which SIZE refuses) falls back to the listing.
        let full = under(&self.home, path);
        let sized = {
            let mut s = self.control("a file size").await?;
            let host = self.host.as_str();
            timed(host, "a file size", async {
                s.size(full.as_str()).await.map_err(|e| map_err(host, e))
            })
            .await
        };
        let size = match sized {
            Ok(n) => n as u64,
            Err(_) => {
                let e = self.stat(path).await?;
                if e.is_dir {
                    return Err(RemoteError::NotFound(format!("{path} is a folder")));
                }
                e.size
            }
        };
        Ok(Arc::new(FtpFile {
            counts: Arc::clone(&self.counts),
            target: self.target.clone(),
            host: self.host.clone(),
            path: under(&self.home, path),
            size,
            idle: Arc::clone(&self.readers),
            no_abort: Arc::clone(&self.no_abort),
            live: Arc::clone(&self.live),
            turns: Arc::clone(&self.turns),
            replaced: Arc::clone(&self.replaced),
        }))
    }

    async fn walk_until(
        &self,
        path: &str,
        limit: usize,
        cancel: &std::sync::atomic::AtomicBool,
    ) -> Result<Vec<(String, Entry)>, RemoteError> {
        let mut out = Vec::new();
        let mut stack = vec![String::new()];
        while let Some(rel) = stack.pop() {
            if cancel.load(std::sync::atomic::Ordering::Relaxed) {
                return Err(super::walk_cancelled());
            }
            let dir = if rel.is_empty() {
                path.to_string()
            } else {
                format!("{}/{rel}", path.trim_end_matches('/'))
            };
            for e in self.entries(&dir).await? {
                let child = if rel.is_empty() {
                    e.name.clone()
                } else {
                    format!("{rel}/{}", e.name)
                };
                if e.is_dir {
                    stack.push(child);
                } else {
                    out.push((child, e));
                    if out.len() >= limit {
                        return Ok(out);
                    }
                }
            }
        }
        out.sort_by(|a, b| a.0.cmp(&b.0));
        Ok(out)
    }

    async fn create_dir(&self, path: &str) -> Result<(), RemoteError> {
        let full = under(&self.home, path);
        let made = {
            let mut s = self.control("making a folder").await?;
            let host = self.host.as_str();
            timed(host, "making a folder", async {
                s.mkdir(full.as_str()).await.map_err(|e| map_err(host, e))
            })
            .await
        };
        self.seen.forget();
        // Whether the folder is there is asked by entering it, never by listing it: a server
        // that reads a LIST argument as a pattern lists a folder that is not there as empty,
        // which made a failed MKD read as success.
        match made {
            // Made, the server says: there, as far as anyone can tell, unless entering it says
            // it is not.
            Ok(()) => match self.folder_there(&full).await {
                Some(false) => Err(RemoteError::Io(format!(
                    "the server said it made the folder {path}, but it is not there"
                ))),
                _ => Ok(()),
            },
            // MKD answers 550 (or 521) for a name already taken; whether that is a folder
            // (fine) or a file (not) only a look can tell.
            Err(e @ (RemoteError::NotFound(_) | RemoteError::Io(_))) => {
                match self.folder_there(&full).await {
                    Some(true) => Ok(()),
                    // Not a folder: a file by that name, or nothing (the MKD failed).
                    Some(false) => match self.stat(path).await {
                        Ok(st) if !st.is_dir => {
                            Err(RemoteError::Exists(format!("{path} is a file")))
                        }
                        _ => Err(e),
                    },
                    // A server that answers CWD neither way: the parent's listing, which shows
                    // a folder only when it really holds one (a missing one is not in it).
                    None => match self.stat(path).await {
                        Ok(st) if st.is_dir => Ok(()),
                        Ok(_) => Err(RemoteError::Exists(format!("{path} is a file"))),
                        Err(_) => Err(e),
                    },
                }
            }
            Err(e) => Err(e),
        }
    }

    /// RNFR/RNTO replaces an existing target on many servers (vsftpd and ProFTPD among them),
    /// so the target is looked up first and a taken name refused. Something that appears at
    /// `to` between that look and the RNTO (a few milliseconds) would still be replaced: FTP
    /// has no rename that refuses on its own.
    async fn rename(&self, from: &str, to: &str) -> Result<(), RemoteError> {
        let trimmed = to.trim_end_matches('/');
        let (parent, name) = split_parent(trimmed);
        let (src, dst) = (under(&self.home, from), under(&self.home, to));
        if !self.surely_free(trimmed).await {
            let listing = self.entries_seen(parent).await;
            let probe = if listing.is_ok() {
                self.probe(trimmed).await
            } else {
                Probe::Unknown
            };
            target_free(to, name, listing, probe)?;
        }
        let file = self.seen.has_file(from);
        let mut s = self.control("a rename").await?;
        // Asked once, about a file that is certainly there: does SIZE tell?
        if file && self.size_tells.get().is_none() {
            match tokio::time::timeout(STEP, s.size(src.as_str())).await {
                Ok(Ok(_)) => self.size_tells.set(true),
                Ok(Err(FtpError::UnexpectedResponse(_))) => self.size_tells.set(false),
                // The rename finds out what is wrong with the connection.
                _ => {}
            }
        }
        let host = self.host.as_str();
        let renamed = timed(host, "a rename", async {
            s.rename(src.as_str(), dst.as_str())
                .await
                .map_err(|e| map_err(host, e))
        })
        .await;
        if renamed.is_ok() && file {
            self.seen.remove(from);
            self.seen.add(trimmed);
        } else {
            self.seen.forget();
        }
        renamed
    }

    /// STOR in binary mode: no limit on the whole file (a game file takes minutes), only on a
    /// server that stops taking bytes. The writer has a session of its own for the whole file
    /// (FTP has one transfer per session), so the control session stays free for other jobs on
    /// this server. A failed or cancelled write closes that session.
    /// Always from the start (STOR): REST before STOR is not one every server keeps to.
    async fn create_writer<'a>(
        &'a self,
        path: &str,
        _size: u64,
        from: u64,
    ) -> Result<Box<dyn super::RemoteWriter + 'a>, RemoteError> {
        if from != 0 {
            return Err(RemoteError::Unsupported(format!(
                "FTP writes {path} from the start"
            )));
        }
        let full = under(&self.home, path);
        self.seen.add(path);
        // Binary since it signed in, and nothing asks for another type.
        let mut session = self.side_session().await?;
        let host = self.host.as_str();
        let s = &mut session.ftp;
        let stream = timed(host, "starting an upload", async {
            s.put_with_stream(full.as_str())
                .await
                .map_err(|e| map_err(host, e))
        })
        .await?;
        acknowledge(&session.ftp).await;
        Ok(Box::new(FtpWriter {
            session,
            readers: Arc::clone(&self.readers),
            stream,
            host: self.host.clone(),
            path: path.to_string(),
        }))
    }

    async fn remove_file(&self, path: &str) -> Result<(), RemoteError> {
        let full = under(&self.home, path);
        let mut s = self.control("removing a file").await?;
        let host = self.host.as_str();
        timed(host, "removing a file", async {
            s.rm(full.as_str()).await.map_err(|e| map_err(host, e))
        })
        .await?;
        self.seen.remove(path);
        Ok(())
    }

    async fn remove_dir(&self, path: &str) -> Result<(), RemoteError> {
        if path.trim_matches('/').is_empty() {
            return Err(RemoteError::BadPath(
                "the login folder cannot be removed".into(),
            ));
        }
        let full = under(&self.home, path);
        self.seen.forget();
        let mut s = self.control("removing a folder").await?;
        let host = self.host.as_str();
        timed(host, "removing a folder", async {
            s.rmdir(full.as_str()).await.map_err(|e| map_err(host, e))
        })
        .await
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn lines(v: &[&str]) -> Vec<String> {
        v.iter().map(|s| s.to_string()).collect()
    }

    #[test]
    fn a_line_the_library_refuses_still_shows_its_file() {
        // Russian months, a day that doesn't exist this year, no group column: name and size are
        // all a listing needs. (#Discord: a .ffpfsc seen over SMB and not over FTP.)
        let got = parse_listing(
            &lines(&[
                "-rw-r--r-- 1 root root 53687091200 ноя 6 12:00 Hell blade [RUS] v1.ffpfsc",
                "-rw-r--r-- 1 root root 12 Feb 30 12:00 odd date.bin",
                "-rw-r--r-- 1 root 34 ноя 6 12:00 no group.bin",
                "drwxr-xr-x 2 root root 4096 ноя 6 12:00 папка",
                "lrwxrwxrwx 1 root root 7 ноя 6 12:00 link -> elsewhere",
                "total 12",
                "not a listing line",
            ]),
            false,
        );
        let got: Vec<(&str, bool, u64)> = got
            .iter()
            .map(|e| (e.name.as_str(), e.is_dir, e.size))
            .collect();
        assert!(
            got.contains(&("Hell blade [RUS] v1.ffpfsc", false, 53_687_091_200)),
            "{got:?}"
        );
        assert!(got.contains(&("odd date.bin", false, 12)), "{got:?}");
        assert!(got.contains(&("no group.bin", false, 34)), "{got:?}");
        assert!(got.contains(&("папка", true, 0)), "{got:?}");
        assert!(got.contains(&("link", false, 7)), "{got:?}");
        assert_eq!(got.len(), 5, "{got:?}");
    }

    /// No group column: a name with no space in it is listed, and a name that starts with a
    /// word from earlier in the line keeps all of itself.
    #[test]
    fn a_line_with_no_group_shows_a_name_with_no_space_in_it() {
        let got = parse_listing(
            &lines(&[
                "-rw-r--r-- 1 root 34 ноя 6 12:00 game.pkg",
                "-rw-r--r-- 1 root 5 ноя 6 12:00 root x.bin",
            ]),
            false,
        );
        let got: Vec<(&str, u64)> = got.iter().map(|e| (e.name.as_str(), e.size)).collect();
        assert_eq!(got, [("game.pkg", 34), ("root x.bin", 5)]);
    }

    #[test]
    fn an_mlsd_line_with_a_bad_date_still_shows_its_file() {
        let got = parse_listing(
            &lines(&[
                "type=file;size=53687091200;modify=00000000000000; game [v1].ffpfsc",
                "type=dir;modify=bad; folder name",
                "type=cdir; .",
            ]),
            true,
        );
        let got: Vec<(&str, bool, u64)> = got
            .iter()
            .map(|e| (e.name.as_str(), e.is_dir, e.size))
            .collect();
        assert!(
            got.contains(&("game [v1].ffpfsc", false, 53_687_091_200)),
            "{got:?}"
        );
        assert!(got.contains(&("folder name", true, 0)), "{got:?}");
    }

    /// A link is told from the listing (its size there is the link's own), under the name its
    /// entry has, so its file's size can be asked for.
    #[test]
    fn the_links_of_a_listing_are_named() {
        let ls = lines(&[
            "-rw-r--r--    1 1000     1000     53687091200 Nov 06 12:00 game.pkg",
            "lrwxrwxrwx    1 1000     1000           17 Nov 06 12:00 latest.pkg -> /pool/game v2.pkg",
            "drwxr-xr-x    2 1000     1000         4096 Nov 06 12:00 lib",
        ]);
        assert_eq!(listed_links(&ls, false), ["latest.pkg"]);
        let listed = parse_listing(&ls, false);
        assert!(triples(&listed).contains(&("latest.pkg", false, 17)));
        let mlsd = lines(&[
            "type=file;size=10; a.bin",
            "type=OS.unix=symlink;size=9; link to a.bin",
            "type=OS.unix=slink:/pool/a.bin;size=11; other",
            "type=dir; lib",
        ]);
        assert_eq!(listed_links(&mlsd, true), ["link to a.bin", "other"]);
    }

    fn triples(got: &[Entry]) -> Vec<(&str, bool, u64)> {
        got.iter()
            .map(|e| (e.name.as_str(), e.is_dir, e.size))
            .collect()
    }

    #[test]
    fn real_servers_listings_show_every_file() {
        const BIG: u64 = 53_687_091_200;
        // vsftpd (numeric ids, padded columns, this year's time and an older year).
        let vsftpd = parse_listing(
            &lines(&[
                "-rw-r--r--    1 1000     1000     53687091200 Nov 06 12:00 Hellblade [RUS] v1.ffpfsc",
                "-rw-r--r--    1 1000     1000         1024 Jan 02  2024 notes (copy).txt",
                "drwxr-xr-x    2 1000     1000         4096 Nov 06 12:00 Games [EU]",
                "lrwxrwxrwx    1 1000     1000           14 Nov 06 12:00 latest -> Games [EU]",
            ]),
            false,
        );
        let v = triples(&vsftpd);
        assert!(
            v.contains(&("Hellblade [RUS] v1.ffpfsc", false, BIG)),
            "{v:?}"
        );
        assert!(v.contains(&("notes (copy).txt", false, 1024)), "{v:?}");
        assert!(v.contains(&("Games [EU]", true, 0)), "{v:?}");
        assert!(v.iter().any(|e| e.0 == "latest"), "{v:?}");
        assert_eq!(v.len(), 4, "{v:?}");

        // ProFTPD MLSD with UNIX facts, a symlink type the library doesn't know, and a name with
        // "; " in it.
        let proftpd = parse_listing(
            &lines(&[
                "modify=20261106120000;perm=adfrw;size=53687091200;type=file;unique=FD01U2;UNIX.group=100;UNIX.mode=0644;UNIX.owner=1000; Hellblade [RUS] v1.ffpfsc",
                "modify=20261106120000;perm=flcdmpe;type=dir;unique=FD01U3;UNIX.group=100;UNIX.mode=0755;UNIX.owner=1000; Games [EU]",
                "modify=20261106120000;perm=adfrw;size=14;type=OS.unix=symlink;unique=FD01U4;UNIX.mode=0777; latest",
                "modify=20261106120000;perm=adfrw;size=10;type=file;UNIX.mode=0644; a; b.txt",
                "modify=20261106120000;perm=flcdmpe;type=cdir;unique=FD01U1; .",
                "modify=20261106120000;perm=flcdmpe;type=pdir;unique=FD01U0; ..",
            ]),
            true,
        );
        let p = triples(&proftpd);
        assert!(
            p.contains(&("Hellblade [RUS] v1.ffpfsc", false, BIG)),
            "{p:?}"
        );
        assert!(p.contains(&("Games [EU]", true, 0)), "{p:?}");
        assert!(p.iter().any(|e| e.0 == "latest"), "{p:?}");
        assert!(p.contains(&("a; b.txt", false, 10)), "{p:?}");
        assert_eq!(p.len(), 4, "{p:?}");

        // Windows IIS: the default two-digit year with AM/PM, four-digit years, a 24-hour clock,
        // and sizes with thousands separators.
        let iis = parse_listing(
            &lines(&[
                "11-06-26  12:00PM          53687091200 Hellblade [RUS] v1.ffpfsc",
                "11-06-2026  02:15PM       <DIR>          Games [EU]",
                "11-06-2026  14:15            1,048,576 big file.pkg",
                "06.11.2026  14:15       53.687.091.200 dotted.ffpfsc",
            ]),
            false,
        );
        let i = triples(&iis);
        assert!(
            i.contains(&("Hellblade [RUS] v1.ffpfsc", false, BIG)),
            "{i:?}"
        );
        assert!(i.contains(&("Games [EU]", true, 0)), "{i:?}");
        assert!(i.contains(&("big file.pkg", false, 1_048_576)), "{i:?}");
        assert!(i.contains(&("dotted.ffpfsc", false, BIG)), "{i:?}");
        assert_eq!(i.len(), 4, "{i:?}");

        // Synology DSM: ACL `+` after the mode, named owner and group, and the MLSD form.
        let syno = parse_listing(
            &lines(&[
                "-rwxrwxrwx+  1 admin    users    53687091200 Nov  6 12:00 Hellblade [RUS] v1.ffpfsc",
                "drwxrwxrwx+  3 admin    users           4096 Nov  6 12:00 #recycle",
            ]),
            false,
        );
        let s = triples(&syno);
        assert!(
            s.contains(&("Hellblade [RUS] v1.ffpfsc", false, BIG)),
            "{s:?}"
        );
        assert!(s.contains(&("#recycle", true, 0)), "{s:?}");
        let syno_mlsd = parse_listing(
            &lines(&["type=file;size=53687091200;modify=20261106120000;UNIX.mode=0777;UNIX.owner=admin;UNIX.group=users; Hellblade [RUS] v1.ffpfsc"]),
            true,
        );
        assert_eq!(
            triples(&syno_mlsd),
            [("Hellblade [RUS] v1.ffpfsc", false, BIG)]
        );
    }

    fn ent(name: &str) -> Entry {
        Entry {
            name: name.into(),
            is_dir: false,
            size: 1,
            mtime: None,
        }
    }

    #[test]
    fn a_rename_target_is_free_only_when_the_server_says_so_every_way() {
        let listed = || Ok(vec![ent("Game.pkg"), ent("b")]);
        // Free: listed folder without it, and SIZE/MDTM say absent (or cannot say).
        assert!(target_free("/g/new.pkg", "new.pkg", listed(), Probe::Absent).is_ok());
        assert!(target_free("/g/new.pkg", "new.pkg", listed(), Probe::Unknown).is_ok());
        // The same name in another case: a case-insensitive server would replace it.
        assert!(matches!(
            target_free("/g/GAME.PKG", "GAME.PKG", listed(), Probe::Absent),
            Err(RemoteError::Exists(_))
        ));
        // Hidden from the listing (a dot-file), but SIZE finds it.
        assert!(matches!(
            target_free("/g/.x", ".x", listed(), Probe::Present(Some(3))),
            Err(RemoteError::Exists(_))
        ));
        // A folder that cannot be listed proves nothing.
        assert!(matches!(
            target_free(
                "/g/new.pkg",
                "new.pkg",
                Err(RemoteError::NotFound("550".into())),
                Probe::Absent
            ),
            Err(RemoteError::NotFound(_))
        ));
        assert!(target_free(
            "/g/new.pkg",
            "new.pkg",
            Err(RemoteError::Io("421".into())),
            Probe::Absent
        )
        .is_err());
        assert_eq!(split_parent("/a.pkg"), ("/", "a.pkg"));
        assert_eq!(split_parent("/g/h/a.pkg"), ("/g/h", "a.pkg"));
    }

    #[test]
    fn paths_resolve_under_the_login_folder() {
        assert_eq!(under("/", "/games/a.pkg"), "/games/a.pkg");
        assert_eq!(under("/ftp/t", "/games/a.pkg"), "/ftp/t/games/a.pkg");
        assert_eq!(under("/ftp/t/", "/"), "/ftp/t");
        assert_eq!(under("/", "/"), "/");
    }

    #[test]
    fn reads_mlsd_listings() {
        let got = parse_listing(
            &lines(&[
                "type=cdir;modify=20240101000000; .",
                "type=dir;modify=20240101000000; games",
                "type=file;size=1234;modify=20240102030405; a.pkg",
            ]),
            true,
        );
        let names: Vec<_> = got
            .iter()
            .map(|e| (e.name.as_str(), e.is_dir, e.size))
            .collect();
        assert_eq!(names, [("a.pkg", false, 1234), ("games", true, 0)]);
    }

    #[test]
    fn reads_unix_and_windows_list_lines() {
        let unix = parse_listing(
            &lines(&[
                "drwxr-xr-x    2 ftp      ftp          4096 Jan 01 12:00 games",
                "-rw-r--r--    1 ftp      ftp       1048576 Jan 02  2024 My Game.pkg",
            ]),
            false,
        );
        assert_eq!(
            unix.iter()
                .map(|e| (e.name.as_str(), e.is_dir, e.size))
                .collect::<Vec<_>>(),
            [("games", true, 0), ("My Game.pkg", false, 1048576)]
        );
        let dos = parse_listing(
            &lines(&[
                "01-02-24  03:04PM       <DIR>          games",
                "01-02-24  03:04PM              2048 b.exfat",
            ]),
            false,
        );
        assert_eq!(
            dos.iter()
                .map(|e| (e.name.as_str(), e.is_dir, e.size))
                .collect::<Vec<_>>(),
            [("b.exfat", false, 2048), ("games", true, 0)]
        );
    }

    /// FTP: `docker run -d -p 2121:21 -p 21000-21010:21000-21010 -e USERS="t|t" -e ADDRESS=127.0.0.1
    /// -v <dir>:/ftp/t delfer/alpine-ftp-server`, then `PS5UPLOAD_FTP_TEST=127.0.0.1:2121`.
    #[tokio::test]
    #[ignore = "needs an FTP server; see the doc comment"]
    async fn ftp_meets_the_remote_contract() {
        let Ok(addr) = std::env::var("PS5UPLOAD_FTP_TEST") else {
            return;
        };
        let (host, port) = addr.split_once(':').unwrap();
        let mut conn = crate::remote::store::conn("t", crate::remote::store::Protocol::Ftp);
        conn.host = host.into();
        conn.port = port.parse().unwrap();
        conn.user = "t".into();
        let fs = FtpFs::connect(
            &conn,
            &Secret::Password {
                password: "t".into(),
            },
            false,
        )
        .await
        .unwrap();
        crate::remote::contract::check(&fs, "/").await;
        // A writable folder `w/` holding files `a` and `b` of different sizes, and a dot-file
        // `.hidden` that the server's LIST leaves out.
        if fs.stat("/w/a").await.is_ok() {
            crate::remote::contract::check_writes(&fs, "/w").await;
            assert!(matches!(
                fs.rename("/w/a", "/w/B").await,
                Err(RemoteError::Exists(_))
            ));
            if fs.stat("/w/.hidden").await.is_ok() {
                assert!(matches!(
                    fs.rename("/w/a", "/w/.hidden").await,
                    Err(RemoteError::Exists(_))
                ));
            }
            assert!(fs.rename("/w/a", "/nope-7f3a/x").await.is_err());
            assert_eq!(fs.stat("/w/a").await.unwrap().size, 3);
        }
    }

    /// FTPS with a self-signed certificate (the delfer image with TLS_CERT/TLS_KEY), then
    /// `PS5UPLOAD_FTPS_TEST=127.0.0.1:2990`. The first connection is refused with the
    /// certificate's fingerprint to accept; once accepted, the server meets the contract.
    #[tokio::test]
    #[ignore = "needs an FTPS server; see the doc comment"]
    async fn ftps_trusts_on_first_use_then_meets_the_contract() {
        let Ok(addr) = std::env::var("PS5UPLOAD_FTPS_TEST") else {
            return;
        };
        let (host, port) = addr.split_once(':').unwrap();
        let mut conn = crate::remote::store::conn("t", crate::remote::store::Protocol::Ftps);
        conn.host = host.into();
        conn.port = port.parse().unwrap();
        conn.user = "t".into();
        let secret = Secret::Password {
            password: "t".into(),
        };
        let fingerprint = match FtpFs::connect(&conn, &secret, true).await {
            Err(RemoteError::HostKey {
                fingerprint,
                changed: false,
            }) => fingerprint,
            Err(e) => panic!("expected an unknown key, got {e}"),
            Ok(_) => panic!("an unknown certificate must not be trusted"),
        };
        assert!(fingerprint.starts_with("SHA256:"));
        conn.host_key = Some(fingerprint);
        let fs = FtpFs::connect(&conn, &secret, true).await.unwrap();
        crate::remote::contract::check(&fs, "/").await;
        conn.host_key = Some("SHA256:someone-else".into());
        assert!(matches!(
            FtpFs::connect(&conn, &secret, true).await,
            Err(RemoteError::HostKey { changed: true, .. })
        ));
    }

    /// A folder of small files (a packed upload opens each one) must not sign in or list the
    /// folder once per file. Uses the FTP server of `ftp_meets_the_remote_contract`, with a
    /// folder `many/` of 12 small files.
    #[tokio::test]
    #[ignore = "needs an FTP server; see ftp_meets_the_remote_contract"]
    async fn many_small_files_reuse_sessions() {
        let Ok(addr) = std::env::var("PS5UPLOAD_FTP_TEST") else {
            return;
        };
        let (host, port) = addr.split_once(':').unwrap();
        let mut conn = crate::remote::store::conn("t", crate::remote::store::Protocol::Ftp);
        conn.host = host.into();
        conn.port = port.parse().unwrap();
        conn.user = "t".into();
        let fs = FtpFs::connect(
            &conn,
            &Secret::Password {
                password: "t".into(),
            },
            false,
        )
        .await
        .unwrap();
        let before = fs.counters();
        for i in 1..=12 {
            let f = fs.open(&format!("/many/f{i}.bin")).await.unwrap();
            let got = f.read_at(0, f.size()).await.unwrap();
            assert_eq!(got, format!("file {i}").as_bytes());
        }
        let (sign_ins, listings) = fs.counters();
        assert!(
            sign_ins - before.0 <= READ_SESSIONS,
            "signed in {} times",
            sign_ins - before.0
        );
        assert_eq!(listings - before.1, 0, "listed a folder to open a file");
    }

    /// The folder and file of the Discord report (title id changed), as Pure-FTPd lists them.
    const GLOB_DIR: &str =
        "/torrents/[PS5] Hellblade - Senua’s Sacrifice [RUS text, RUS sound, USA, v01.003.000, ffpfsc]";
    const GLOB_FILE: &str = "PPSA00000_Game_v01.003.000_FW10.ffpfsc";
    const GLOB_SIZE: u64 = 13_851_336_704;

    /// A file named in Latin-1 (not UTF-8), as an older NAS keeps it.
    const LATIN1_PATH: &[u8] = b"/caf\xE9.bin";
    const LATIN1_BODY: &[u8] = b"hello";

    /// A server whose root holds [`LATIN1_PATH`]: it answers SIZE and RETR only for those exact
    /// bytes, as a real one does.
    async fn latin1_server() -> u16 {
        use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
        let ctl = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = ctl.local_addr().unwrap().port();
        tokio::spawn(async move {
            while let Ok((sock, _)) = ctl.accept().await {
                tokio::spawn(async move {
                    let (rd, mut wr) = sock.into_split();
                    let mut rd = BufReader::new(rd);
                    let mut data: Option<tokio::net::TcpListener> = None;
                    wr.write_all(b"220 ready\r\n").await.ok();
                    let mut line = Vec::new();
                    while matches!(rd.read_until(b'\n', &mut line).await, Ok(n) if n > 0) {
                        let l = line.strip_suffix(b"\r\n").unwrap_or(&line).to_vec();
                        line.clear();
                        let sp = l.iter().position(|&b| b == b' ').unwrap_or(l.len());
                        let cmd = String::from_utf8_lossy(&l[..sp]).to_ascii_uppercase();
                        let arg = l.get(sp + 1..).unwrap_or_default();
                        let ours = arg == LATIN1_PATH;
                        let reply = match cmd.as_str() {
                            "USER" => "331 Password required".to_string(),
                            "PASS" => "230 OK".into(),
                            "TYPE" => "200 OK".into(),
                            "PWD" => "257 \"/\" is the current folder".into(),
                            "CWD" if arg == b"/" => "250 OK".into(),
                            "SIZE" if ours => format!("213 {}", LATIN1_BODY.len()),
                            "REST" => "350 Restarting".into(),
                            "PASV" => {
                                let l = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
                                let p = l.local_addr().unwrap().port();
                                data = Some(l);
                                format!(
                                    "227 Entering Passive Mode (127,0,0,1,{},{})",
                                    p / 256,
                                    p % 256
                                )
                            }
                            "LIST" | "RETR" if cmd == "LIST" || ours => {
                                let Some(l) = data.take() else {
                                    wr.write_all(b"425 No data connection\r\n").await.ok();
                                    continue;
                                };
                                wr.write_all(b"150 Opening data connection\r\n").await.ok();
                                let (mut d, _) = l.accept().await.unwrap();
                                if cmd == "LIST" {
                                    let mut row =
                                        b"-rw-r--r--    1 1000  1000  5 Nov  8 04:11 ".to_vec();
                                    row.extend_from_slice(&LATIN1_PATH[1..]);
                                    row.extend_from_slice(b"\r\n");
                                    d.write_all(&row).await.ok();
                                } else {
                                    d.write_all(LATIN1_BODY).await.ok();
                                }
                                drop(d);
                                "226 Transfer complete".into()
                            }
                            "QUIT" => {
                                wr.write_all(b"221 Goodbye\r\n").await.ok();
                                break;
                            }
                            "SIZE" | "MDTM" | "RETR" | "CWD" => "550 No such file".into(),
                            _ => "500 Unknown command".into(),
                        };
                        wr.write_all(format!("{reply}\r\n").as_bytes()).await.ok();
                    }
                });
            }
        });
        port
    }

    /// A file named in Latin-1 listed as lossy UTF-8 (`caf\u{FFFD}.bin`), which no server has:
    /// opening it failed. The name keeps its bytes, and the file opens and reads by it.
    #[tokio::test]
    async fn a_name_that_is_not_utf8_lists_and_opens() {
        let port = latin1_server().await;
        let mut conn = crate::remote::store::conn("t", crate::remote::store::Protocol::Ftp);
        conn.host = "127.0.0.1".into();
        conn.port = port;
        conn.user = "t".into();
        let secret = Secret::Password {
            password: "t".into(),
        };
        let fs = FtpFs::connect(&conn, &secret, false).await.unwrap();
        let page = fs.list("/", None).await.unwrap();
        assert_eq!(page.entries.len(), 1, "{:?}", triples(&page.entries));
        let name = page.entries[0].name.clone();
        assert!(!name.contains('\u{FFFD}'), "{name:?}");
        assert_eq!(
            super::super::name_bytes::encode(&format!("/{name}")),
            LATIN1_PATH
        );
        let f = fs.open(&format!("/{name}")).await.unwrap();
        assert_eq!(f.size(), LATIN1_BODY.len() as u64);
        assert_eq!(f.read_at(0, f.size()).await.unwrap(), LATIN1_BODY);
    }

    /// A server that, like Pure-FTPd (and the Keenetic router's FTP server of the report), reads a
    /// LIST argument as a glob: `[PS5]` is a character class, so listing the folder by its path
    /// matches nothing and answers an empty listing with success. Speaks no FEAT, so no MLSD.
    async fn globbing_server() -> u16 {
        use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
        let ctl = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = ctl.local_addr().unwrap().port();
        // The folders it holds, shared by its sessions.
        let folders: Arc<std::sync::Mutex<std::collections::HashSet<String>>> =
            Arc::new(std::sync::Mutex::new(
                ["/", GLOB_DIR, "/torrents", "/liar"]
                    .map(str::to_string)
                    .into(),
            ));
        tokio::spawn(async move {
            while let Ok((sock, _)) = ctl.accept().await {
                let folders = Arc::clone(&folders);
                tokio::spawn(async move {
                    let (rd, mut wr) = sock.into_split();
                    let mut rd = BufReader::new(rd);
                    let mut cwd = "/".to_string();
                    let mut data: Option<tokio::net::TcpListener> = None;
                    wr.write_all(b"220 Welcome to Pure-FTPd.\r\n").await.ok();
                    let mut line = String::new();
                    while matches!(rd.read_line(&mut line).await, Ok(n) if n > 0) {
                        let l = line.trim_end_matches(['\r', '\n']).to_string();
                        line.clear();
                        let (cmd, arg) = l.split_once(' ').unwrap_or((l.as_str(), ""));
                        let reply = match cmd.to_ascii_uppercase().as_str() {
                            "USER" => "331 Password required".to_string(),
                            "PASS" => "230 OK".into(),
                            "TYPE" => "200 TYPE is now 8-bit binary".into(),
                            "PWD" => format!("257 \"{cwd}\" is your current location"),
                            "CWD" if folders.lock().unwrap().contains(arg) => {
                                cwd = arg.to_string();
                                "250 OK".into()
                            }
                            "CWD" => "550 No such directory".into(),
                            // Made only inside a folder that is there; a folder under
                            // `/liar` is said to be made and is not, as a broken server can.
                            "MKD" if arg.starts_with("/liar/") => format!("257 \"{arg}\" created"),
                            "MKD" => {
                                let parent = arg.rsplit_once('/').map_or("/", |(p, _)| {
                                    if p.is_empty() {
                                        "/"
                                    } else {
                                        p
                                    }
                                });
                                let mut f = folders.lock().unwrap();
                                if f.contains(arg) || !f.contains(parent) {
                                    "550 Can't create the directory".into()
                                } else {
                                    f.insert(arg.to_string());
                                    format!("257 \"{arg}\" created")
                                }
                            }
                            "PASV" => {
                                let l = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
                                let p = l.local_addr().unwrap().port();
                                data = Some(l);
                                format!(
                                    "227 Entering Passive Mode (127,0,0,1,{},{})",
                                    p / 256,
                                    p % 256
                                )
                            }
                            "LIST" => {
                                let Some(l) = data.take() else {
                                    wr.write_all(b"425 No data connection\r\n").await.ok();
                                    continue;
                                };
                                wr.write_all(b"150 Accepted data connection\r\n").await.ok();
                                let (mut d, _) = l.accept().await.unwrap();
                                // A path argument is a pattern: one with `[` matches nothing.
                                let at = if arg.is_empty() { cwd.as_str() } else { arg };
                                if at == GLOB_DIR && !arg.contains('[') {
                                    let row = format!(
                                        "-rw-r--r--    1 1000       1000              {GLOB_SIZE} Nov  8 04:11 {GLOB_FILE}\r\n"
                                    );
                                    d.write_all(row.as_bytes()).await.ok();
                                }
                                drop(d);
                                "226 Options: -l".into()
                            }
                            // Takes the file and keeps nothing of it.
                            "STOR" => {
                                let Some(l) = data.take() else {
                                    wr.write_all(b"425 No data connection\r\n").await.ok();
                                    continue;
                                };
                                wr.write_all(b"150 Accepted data connection\r\n").await.ok();
                                let (mut d, _) = l.accept().await.unwrap();
                                let mut sink = Vec::new();
                                d.read_to_end(&mut sink).await.ok();
                                "226 File successfully transferred".into()
                            }
                            "QUIT" => {
                                wr.write_all(b"221 Goodbye\r\n").await.ok();
                                break;
                            }
                            _ => "500 Unknown command".into(),
                        };
                        wr.write_all(format!("{reply}\r\n").as_bytes()).await.ok();
                    }
                });
            }
        });
        port
    }

    /// Discord (11.2.6): a .ffpfsc in a folder named with `[…]` showed over SMB but the folder
    /// was empty over FTP, because the folder's path went to LIST as an argument and the server
    /// globbed it. Listing from inside the folder shows the file, with its size past 4 GiB.
    #[tokio::test]
    async fn a_folder_named_with_brackets_lists_on_a_server_that_globs() {
        let port = globbing_server().await;
        let mut conn = crate::remote::store::conn("t", crate::remote::store::Protocol::Ftp);
        conn.host = "127.0.0.1".into();
        conn.port = port;
        conn.user = "t".into();
        let secret = Secret::Password {
            password: "t".into(),
        };
        let fs = FtpFs::connect(&conn, &secret, false).await.unwrap();
        assert!(!fs.mlsd);
        let page = fs.list(GLOB_DIR, None).await.unwrap();
        assert_eq!(
            triples(&page.entries),
            [(GLOB_FILE, false, GLOB_SIZE)],
            "the folder listed empty"
        );
        let e = fs.stat(&format!("{GLOB_DIR}/{GLOB_FILE}")).await.unwrap();
        assert_eq!((e.is_dir, e.size), (false, GLOB_SIZE));
        // A folder the server won't enter, listed by its path: this server answers an empty
        // listing, which is no folder. It used to list as there and empty.
        assert!(matches!(
            fs.list("/nope", None).await,
            Err(RemoteError::NotFound(_))
        ));
    }

    /// Another job holds the control session (one command at a time); browsing meanwhile is
    /// answered over another session, not after it.
    #[tokio::test]
    async fn browsing_is_not_held_up_by_an_upload() {
        let port = globbing_server().await;
        let mut conn = crate::remote::store::conn("t", crate::remote::store::Protocol::Ftp);
        conn.host = "127.0.0.1".into();
        conn.port = port;
        conn.user = "t".into();
        let secret = Secret::Password {
            password: "t".into(),
        };
        let fs = FtpFs::connect(&conn, &secret, false).await.unwrap();
        let held = fs.session.lock().await;
        let page =
            tokio::time::timeout(std::time::Duration::from_secs(10), fs.list(GLOB_DIR, None))
                .await
                .expect("the listing waited for the upload")
                .unwrap();
        assert_eq!(triples(&page.entries), [(GLOB_FILE, false, GLOB_SIZE)]);
        // The session it signed in for is kept for the next one.
        let sign_ins = fs.counters().0;
        fs.list(GLOB_DIR, None).await.unwrap();
        assert_eq!(fs.counters().0, sign_ins);
        drop(held);
    }

    /// Audit 5: an upload writes over a session of its own, so another job's command on the same
    /// server (a folder made, a file sized) is answered while the file is still going, and the
    /// session is kept for the next file once the server confirms this one.
    #[tokio::test]
    async fn an_upload_does_not_hold_up_other_jobs_on_the_server() {
        let port = globbing_server().await;
        let mut conn = crate::remote::store::conn("t", crate::remote::store::Protocol::Ftp);
        conn.host = "127.0.0.1".into();
        conn.port = port;
        conn.user = "t".into();
        let secret = Secret::Password {
            password: "t".into(),
        };
        let fs = FtpFs::connect(&conn, &secret, false).await.unwrap();
        let mut w = fs.create_writer("/torrents/a.bin", 4, 0).await.unwrap();
        w.write(b"abcd").await.unwrap();
        tokio::time::timeout(
            std::time::Duration::from_secs(10),
            fs.create_dir("/torrents/made"),
        )
        .await
        .expect("another job waited for the upload")
        .unwrap();
        w.finish().await.unwrap();
        let sign_ins = fs.counters().0;
        let w = fs.create_writer("/torrents/b.bin", 0, 0).await.unwrap();
        w.finish().await.unwrap();
        assert_eq!(
            fs.counters().0,
            sign_ins,
            "the upload session was not reused"
        );
    }

    /// A server whose first RETR sends only the first `cut` bytes of `body` and closes the data
    /// connection (a NAS or router dropping it mid-file); every later RETR (with REST) is whole.
    async fn dropping_server(body: &'static [u8], cut: usize) -> u16 {
        use std::sync::atomic::{AtomicUsize, Ordering};
        use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
        let ctl = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = ctl.local_addr().unwrap().port();
        let retrs = Arc::new(AtomicUsize::new(0));
        tokio::spawn(async move {
            while let Ok((sock, _)) = ctl.accept().await {
                let retrs = Arc::clone(&retrs);
                tokio::spawn(async move {
                    let (rd, mut wr) = sock.into_split();
                    let mut rd = BufReader::new(rd);
                    let mut data: Option<tokio::net::TcpListener> = None;
                    let mut rest = 0usize;
                    wr.write_all(b"220 ready\r\n").await.ok();
                    let mut line = String::new();
                    while matches!(rd.read_line(&mut line).await, Ok(n) if n > 0) {
                        let l = line.trim_end_matches(['\r', '\n']).to_string();
                        line.clear();
                        let (cmd, arg) = l.split_once(' ').unwrap_or((l.as_str(), ""));
                        let reply = match cmd.to_ascii_uppercase().as_str() {
                            "USER" => "331 Password required".to_string(),
                            "PASS" => "230 OK".into(),
                            "TYPE" => "200 OK".into(),
                            "PWD" => "257 \"/\" is the current folder".into(),
                            "SIZE" => format!("213 {}", body.len()),
                            "REST" => {
                                rest = arg.parse().unwrap();
                                "350 Restarting".into()
                            }
                            "PASV" => {
                                let l = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
                                let p = l.local_addr().unwrap().port();
                                data = Some(l);
                                format!(
                                    "227 Entering Passive Mode (127,0,0,1,{},{})",
                                    p / 256,
                                    p % 256
                                )
                            }
                            "RETR" => {
                                let Some(l) = data.take() else {
                                    wr.write_all(b"425 No data connection\r\n").await.ok();
                                    continue;
                                };
                                wr.write_all(b"150 Opening data connection\r\n").await.ok();
                                let (mut d, _) = l.accept().await.unwrap();
                                let first = retrs.fetch_add(1, Ordering::SeqCst) == 0;
                                let end = if first { cut } else { body.len() };
                                d.write_all(&body[rest.min(end)..end]).await.ok();
                                drop(d);
                                rest = 0;
                                if first {
                                    "426 Connection closed; transfer aborted".into()
                                } else {
                                    "226 Transfer complete".into()
                                }
                            }
                            "QUIT" => {
                                wr.write_all(b"221 Goodbye\r\n").await.ok();
                                break;
                            }
                            _ => "500 Unknown command".into(),
                        };
                        wr.write_all(format!("{reply}\r\n").as_bytes()).await.ok();
                    }
                });
            }
        });
        port
    }

    /// A data connection the server dropped part way gave a short read, and was then kept to
    /// read on from: every later read of the file came back empty, and a copy failed with the
    /// file "ended early" where a fresh transfer from that byte would have finished it.
    #[tokio::test]
    async fn a_transfer_cut_short_is_not_read_on_from() {
        static BODY: &[u8] = b"0123456789abcdefghijklmnopqrstuvwxyz";
        let port = dropping_server(BODY, 10).await;
        let mut conn = crate::remote::store::conn("t", crate::remote::store::Protocol::Ftp);
        conn.host = "127.0.0.1".into();
        conn.port = port;
        conn.user = "t".into();
        let secret = Secret::Password {
            password: "t".into(),
        };
        let fs = FtpFs::connect(&conn, &secret, false).await.unwrap();
        let f = fs.open("/f.bin").await.unwrap();
        assert_eq!(f.size(), BODY.len() as u64);
        let first = f.read_at(0, BODY.len() as u64).await.unwrap();
        assert_eq!(first, &BODY[..10]);
        let rest = f.read_at(10, BODY.len() as u64 - 10).await.unwrap();
        assert_eq!(rest, &BODY[10..], "the rest of the file came back empty");
    }

    /// The same against a real Pure-FTPd: in `<dir>`, make the report's folder
    /// ([`GLOB_DIR`]) holding a sparse [`GLOB_FILE`] of [`GLOB_SIZE`] bytes (`truncate -s`), then
    /// `docker run -d -p 2122:21 -p 30000-30009:30000-30009 -v <dir>:/home/t alpine:3.20 sh -c
    /// 'apk add -q pure-ftpd && (echo t; echo t) | pure-pw useradd t -u 1000 -g 1000 -d /home/t -m
    /// && exec pure-ftpd -l puredb:/etc/pureftpd.pdb -E -P 127.0.0.1 -p 30000:30009'`
    /// and `PS5UPLOAD_PUREFTPD_TEST=127.0.0.1:2122`.
    #[tokio::test]
    #[ignore = "needs a Pure-FTPd server; see the doc comment"]
    async fn pure_ftpd_lists_and_reads_a_folder_named_with_brackets() {
        let Ok(addr) = std::env::var("PS5UPLOAD_PUREFTPD_TEST") else {
            return;
        };
        let (host, port) = addr.split_once(':').unwrap();
        let mut conn = crate::remote::store::conn("t", crate::remote::store::Protocol::Ftp);
        conn.host = host.into();
        conn.port = port.parse().unwrap();
        conn.user = "t".into();
        let secret = Secret::Password {
            password: "t".into(),
        };
        let fs = FtpFs::connect(&conn, &secret, false).await.unwrap();
        let page = fs.list(GLOB_DIR, None).await.unwrap();
        assert_eq!(triples(&page.entries), [(GLOB_FILE, false, GLOB_SIZE)]);
        let f = fs.open(&format!("{GLOB_DIR}/{GLOB_FILE}")).await.unwrap();
        assert_eq!(f.size(), GLOB_SIZE);
        let tail = f.read_at(GLOB_SIZE - 4096, 4096).await.unwrap();
        assert_eq!(tail.len(), 4096);
    }

    /// The audit's case: on a server that reads a LIST argument as a pattern, a folder that is
    /// not there listed as there and empty, so a MKD the server refused was reported as made.
    /// Whether a folder is there is now asked by entering it.
    #[tokio::test]
    async fn a_folder_that_is_not_there_is_never_made_or_listed_as_empty() {
        let port = globbing_server().await;
        let mut conn = crate::remote::store::conn("t", crate::remote::store::Protocol::Ftp);
        conn.host = "127.0.0.1".into();
        conn.port = port;
        conn.user = "t".into();
        let secret = Secret::Password {
            password: "t".into(),
        };
        let fs = FtpFs::connect(&conn, &secret, false).await.unwrap();
        // Its parent is not there: the MKD fails, and that is what is said.
        assert!(fs.create_dir("/missing/new").await.is_err());
        assert!(matches!(
            fs.list("/missing", None).await,
            Err(RemoteError::NotFound(_))
        ));
        assert!(fs.stat("/missing/new").await.is_err());
        // A folder that can be made is, and lists (empty) once it is.
        fs.create_dir("/torrents/new").await.unwrap();
        assert!(fs
            .list("/torrents/new", None)
            .await
            .unwrap()
            .entries
            .is_empty());
        // Made again: already there, which is fine.
        fs.create_dir("/torrents/new").await.unwrap();
        // A server that says it made a folder it did not.
        let e = fs.create_dir("/liar/new").await.unwrap_err();
        assert!(e.to_string().contains("not there"), "{e}");
        // A missing folder whose name is a pattern is not listed by its path at all.
        assert!(matches!(
            fs.list("/torrents/[PS5] gone", None).await,
            Err(RemoteError::NotFound(_))
        ));
    }

    /// The byte at `at` of the file [`ranged_server`] serves.
    /// A server that hangs up on a client which says nothing for 100 ms, as real ones do after some
    /// minutes. Returns the port and how often it was signed in to.
    async fn impatient_server() -> (u16, Arc<std::sync::atomic::AtomicUsize>) {
        use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
        let ctl = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = ctl.local_addr().unwrap().port();
        let logins = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let seen = Arc::clone(&logins);
        tokio::spawn(async move {
            while let Ok((sock, _)) = ctl.accept().await {
                let logins = Arc::clone(&seen);
                tokio::spawn(async move {
                    let (rd, mut wr) = sock.into_split();
                    let mut lines = BufReader::new(rd).lines();
                    wr.write_all(b"220 ready\r\n").await.ok();
                    while let Ok(Ok(Some(l))) = tokio::time::timeout(
                        std::time::Duration::from_millis(100),
                        lines.next_line(),
                    )
                    .await
                    {
                        let reply = match l.split(' ').next().unwrap_or("") {
                            "USER" => "331 Password required",
                            "PASS" => {
                                logins.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                                "230 OK"
                            }
                            "TYPE" | "NOOP" => "200 OK",
                            "PWD" => "257 \"/\" is the current folder",
                            "SIZE" => "213 5",
                            _ => "500 Unknown command",
                        };
                        wr.write_all(format!("{reply}\r\n").as_bytes()).await.ok();
                    }
                });
            }
        });
        (port, logins)
    }

    /// The control session sits idle while a big file is uploaded over another one; the server had
    /// closed it by then, and the rename into place failed after the whole file was sent.
    #[tokio::test]
    async fn a_control_session_the_server_closed_is_signed_in_to_again() {
        let (port, logins) = impatient_server().await;
        let fs = ranged_fs(port).await;
        assert!(matches!(fs.probe("/a").await, Probe::Present(Some(5))));
        let before = logins.load(std::sync::atomic::Ordering::SeqCst);
        tokio::time::sleep(CONTROL_IDLE + std::time::Duration::from_millis(100)).await;
        assert!(matches!(fs.probe("/a").await, Probe::Present(Some(5))));
        assert_eq!(logins.load(std::sync::atomic::Ordering::SeqCst), before + 1);
    }

    fn ranged_byte(at: u64) -> u8 {
        (at % 251) as u8 ^ (at >> 16) as u8
    }

    const RANGED_SIZE: u64 = 96 << 20;

    /// A server with one big file that answers `REST` + `RETR` from any offset and keeps
    /// sending until the file ends or the transfer is aborted, as a real one does. `ABOR` is
    /// answered `426` then `226` (or, with `odd_abort`, with a lone `225`, which leaves a
    /// client that expects the usual pair out of step). Returns the port and the number of
    /// `ABOR`s it has seen.
    async fn ranged_server(odd_abort: bool) -> (u16, Arc<std::sync::atomic::AtomicUsize>) {
        let (port, abors, _) = limited_server(odd_abort, usize::MAX).await;
        (port, abors)
    }

    /// [`ranged_server`] that takes `limit` connections at once and answers one more with 421, as
    /// Pure-FTPd does. The third number is how many it refused.
    async fn limited_server(
        odd_abort: bool,
        limit: usize,
    ) -> (
        u16,
        Arc<std::sync::atomic::AtomicUsize>,
        Arc<std::sync::atomic::AtomicUsize>,
    ) {
        breaking_server(odd_abort, limit, Arc::default(), false, 0).await
    }

    /// [`limited_server`] whose next `breaks` transfers end with a reset 1 MiB in; with `all`, every
    /// connection it has goes with them. It waits `pause_ms` after every 64 KiB.
    async fn breaking_server(
        odd_abort: bool,
        limit: usize,
        breaks: Arc<std::sync::atomic::AtomicUsize>,
        all: bool,
        pause_ms: u64,
    ) -> (
        u16,
        Arc<std::sync::atomic::AtomicUsize>,
        Arc<std::sync::atomic::AtomicUsize>,
    ) {
        use std::sync::atomic::{AtomicUsize, Ordering};
        use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
        let ctl = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = ctl.local_addr().unwrap().port();
        let abors = Arc::new(AtomicUsize::new(0));
        let seen = Arc::clone(&abors);
        let refused = Arc::new(AtomicUsize::new(0));
        let turned_away = Arc::clone(&refused);
        let here = Arc::new(AtomicUsize::new(0));
        let everyone = tokio::sync::watch::Sender::new(());
        tokio::spawn(async move {
            while let Ok((mut sock, _)) = ctl.accept().await {
                if here.load(Ordering::SeqCst) >= limit {
                    turned_away.fetch_add(1, Ordering::SeqCst);
                    sock.write_all(b"421 Too many connections from this IP\r\n")
                        .await
                        .ok();
                    continue;
                }
                here.fetch_add(1, Ordering::SeqCst);
                let here = Arc::clone(&here);
                let abors = Arc::clone(&seen);
                let (breaks, everyone) = (Arc::clone(&breaks), everyone.clone());
                let mut out = everyone.subscribe();
                tokio::spawn(async move {
                    let (rd, wr) = sock.into_split();
                    let wr = Arc::new(Mutex::new(wr));
                    let mut rd = BufReader::new(rd);
                    let mut data: Option<tokio::net::TcpListener> = None;
                    let mut rest = 0u64;
                    // The transfer running now, and whether it reached the file's end.
                    let mut sending: Option<(tokio::task::JoinHandle<()>, Arc<AtomicUsize>)> = None;
                    wr.lock().await.write_all(b"220 ready\r\n").await.ok();
                    let mut line = String::new();
                    loop {
                        let read = tokio::select! {
                            _ = out.changed() => break,
                            n = rd.read_line(&mut line) => n,
                        };
                        if !matches!(read, Ok(n) if n > 0) {
                            break;
                        }
                        let l = line.trim_end_matches(['\r', '\n']).to_string();
                        line.clear();
                        let (cmd, arg) = l.split_once(' ').unwrap_or((l.as_str(), ""));
                        let reply = match cmd.to_ascii_uppercase().as_str() {
                            "USER" => "331 Password required".to_string(),
                            "PASS" => "230 OK".into(),
                            "TYPE" | "NOOP" => "200 OK".into(),
                            "PWD" => "257 \"/\" is the current folder".into(),
                            "SIZE" => format!("213 {RANGED_SIZE}"),
                            "REST" => {
                                rest = arg.parse().unwrap();
                                "350 Restarting".into()
                            }
                            "PASV" => {
                                let l = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
                                let p = l.local_addr().unwrap().port();
                                data = Some(l);
                                format!(
                                    "227 Entering Passive Mode (127,0,0,1,{},{})",
                                    p / 256,
                                    p % 256
                                )
                            }
                            "RETR" => {
                                let Some(l) = data.take() else {
                                    wr.lock()
                                        .await
                                        .write_all(b"425 No data connection\r\n")
                                        .await
                                        .ok();
                                    continue;
                                };
                                wr.lock()
                                    .await
                                    .write_all(b"150 Opening data connection\r\n")
                                    .await
                                    .ok();
                                let (mut d, _) = l.accept().await.unwrap();
                                let from = std::mem::take(&mut rest);
                                let done = Arc::new(AtomicUsize::new(0));
                                let (ended, ctl) = (Arc::clone(&done), Arc::clone(&wr));
                                let (breaks, everyone) = (Arc::clone(&breaks), everyone.clone());
                                let task = tokio::spawn(async move {
                                    let mut at = from;
                                    while at < RANGED_SIZE {
                                        let due = at >= from + (1 << 20)
                                            && breaks
                                                .try_update(
                                                    Ordering::SeqCst,
                                                    Ordering::SeqCst,
                                                    |n| n.checked_sub(1),
                                                )
                                                .is_ok();
                                        if due {
                                            let _ = d.set_zero_linger();
                                            drop(d);
                                            if all {
                                                everyone.send_replace(());
                                            }
                                            return;
                                        }
                                        let n = (RANGED_SIZE - at).min(64 << 10);
                                        let chunk: Vec<u8> =
                                            (at..at + n).map(ranged_byte).collect();
                                        if d.write_all(&chunk).await.is_err() {
                                            return;
                                        }
                                        at += n;
                                        if pause_ms > 0 {
                                            tokio::time::sleep(std::time::Duration::from_millis(
                                                pause_ms,
                                            ))
                                            .await;
                                        }
                                    }
                                    drop(d);
                                    ended.store(1, Ordering::SeqCst);
                                    ctl.lock()
                                        .await
                                        .write_all(b"226 Transfer complete\r\n")
                                        .await
                                        .ok();
                                });
                                sending = Some((task, done));
                                continue;
                            }
                            "ABOR" => {
                                abors.fetch_add(1, Ordering::SeqCst);
                                let running = sending.take().is_some_and(|(task, done)| {
                                    task.abort();
                                    done.load(Ordering::SeqCst) == 0
                                });
                                if odd_abort {
                                    "225 ABOR command successful".into()
                                } else if running {
                                    "426 Transfer aborted\r\n226 Abort successful".into()
                                } else {
                                    "226 Abort successful".into()
                                }
                            }
                            "QUIT" => {
                                wr.lock().await.write_all(b"221 Goodbye\r\n").await.ok();
                                break;
                            }
                            _ => "500 Unknown command".into(),
                        };
                        wr.lock()
                            .await
                            .write_all(format!("{reply}\r\n").as_bytes())
                            .await
                            .ok();
                    }
                    if let Some((task, _)) = sending {
                        task.abort();
                    }
                    // A busy server sees that late.
                    if limit < usize::MAX {
                        tokio::time::sleep(std::time::Duration::from_millis(300)).await;
                    }
                    here.fetch_sub(1, Ordering::SeqCst);
                });
            }
        });
        (port, abors, refused)
    }

    /// Ten files read side by side on a server that takes only a few connections: each signed in on
    /// its own (up to 18 at once) and the upload failed with the server's 421.
    #[tokio::test]
    async fn files_read_side_by_side_stay_within_what_the_server_takes() {
        for limit in [8, 3, 2] {
            let (port, _, refused) = limited_server(false, limit).await;
            let fs = ranged_fs(port).await;
            let mut files = Vec::new();
            for n in 0..10 {
                files.push(fs.open(&format!("/{n}.bin")).await.unwrap());
            }
            let reads = files.iter().enumerate().map(|(n, file)| async move {
                let at = n as u64 * (3 << 20);
                for part in 0..3u64 {
                    let at = at + part * (5 << 20);
                    let got = file.read_at(at, 1 << 18).await.unwrap();
                    assert!(got
                        .iter()
                        .enumerate()
                        .all(|(i, &b)| b == ranged_byte(at + i as u64)));
                }
            });
            futures_util::future::join_all(reads).await;
            let refused = refused.load(std::sync::atomic::Ordering::SeqCst);
            if limit > READ_SESSIONS {
                assert_eq!(refused, 0, "with {limit}");
            } else {
                assert!(
                    refused <= 60,
                    "asked {refused} times too often with {limit}"
                );
            }
            // The control session still works, and so does a second one next to the reads.
            assert!(matches!(fs.probe("/0.bin").await, Probe::Present(Some(_))));
            assert!(fs.side_session().await.is_ok(), "with {limit}");
        }
    }

    /// A pool and a saved connection to the server at `port`.
    fn pooled(
        port: u16,
    ) -> (
        Arc<super::super::pool::Pool>,
        Arc<super::super::store::Store>,
        String,
    ) {
        use super::super::{pool, store};
        let store = Arc::new(store::Store::open(&store::test_dir()).unwrap());
        let mut conn = store::conn("t", store::Protocol::Ftp);
        conn.host = "127.0.0.1".into();
        conn.port = port;
        conn.user = "t".into();
        let secret = Secret::Password {
            password: "t".into(),
        };
        let id = store.add(conn, secret).unwrap().conn.id;
        let pool = Arc::new(pool::Pool::new(Box::new(pool::RealConnector)));
        (pool, store, id)
    }

    type SourceFile = Box<dyn ps5upload_core::source_fs::ReadSeek>;

    /// `/big.bin` opened as an upload does, and the source that holds its session as one does.
    async fn upload_opens(
        pool: &Arc<super::super::pool::Pool>,
        store: &Arc<super::super::store::Store>,
        id: &str,
    ) -> (SourceFile, Arc<super::super::source_fs::RemoteSourceFs>) {
        use ps5upload_core::source_fs::SourceFs;
        let source = Arc::new(
            super::super::source_fs::RemoteSourceFs::new(Arc::clone(pool), Arc::clone(store), id)
                .await
                .unwrap(),
        );
        let held = Arc::clone(&source);
        let file =
            tokio::task::spawn_blocking(move || source.open(std::path::Path::new("/big.bin")))
                .await
                .unwrap()
                .unwrap();
        (file, held)
    }

    /// Reads all of it and checks every byte.
    async fn upload_reads(mut file: SourceFile) -> std::io::Result<()> {
        tokio::task::spawn_blocking(move || {
            use std::io::Read;
            let mut got = Vec::new();
            file.read_to_end(&mut got)?;
            assert_eq!(got.len() as u64, RANGED_SIZE);
            assert!(got
                .iter()
                .enumerate()
                .all(|(i, &b)| b == ranged_byte(i as u64)));
            Ok(())
        })
        .await
        .unwrap()
    }

    /// A server that takes two connections, and a transfer that breaks: the upload signed in anew
    /// while its own old connections were still open, and was refused until it gave up.
    #[tokio::test]
    async fn a_broken_transfer_goes_on_when_the_server_has_no_connection_to_spare() {
        use std::sync::atomic::{AtomicUsize, Ordering::SeqCst};
        for all in [false, true] {
            for breaks in [1, 2] {
                let left = Arc::new(AtomicUsize::new(breaks));
                let (port, _, _) = breaking_server(false, 2, Arc::clone(&left), all, 0).await;
                let (pool, store, id) = pooled(port);
                let (file, _held) = upload_opens(&pool, &store, &id).await;
                let read = upload_reads(file).await;
                assert!(read.is_ok(), "all={all} breaks={breaks}: {read:?}");
                assert_eq!(left.load(SeqCst), 0, "nothing broke");
                if !all && breaks == 1 {
                    assert_eq!(pool.connects(), 1, "the control session still worked");
                }
            }
        }
    }

    /// Three files side by side on a server that takes three connections, all of which break at
    /// once: every file goes on, on one new session.
    #[tokio::test]
    async fn files_side_by_side_move_to_the_new_session_together() {
        let left = Arc::new(std::sync::atomic::AtomicUsize::new(2));
        let (port, _, _) = breaking_server(false, 3, Arc::clone(&left), true, 0).await;
        let (pool, store, id) = pooled(port);
        let (mut files, mut held) = (Vec::new(), Vec::new());
        for _ in 0..3 {
            let (file, source) = upload_opens(&pool, &store, &id).await;
            files.push(file);
            held.push(source);
        }
        let reads = futures_util::future::join_all(files.into_iter().map(upload_reads));
        for read in reads.await {
            assert!(read.is_ok(), "{read:?}");
        }
        assert_eq!(left.load(std::sync::atomic::Ordering::SeqCst), 0);
    }

    /// With two connections, a file behind a big one waits for as long as the big one moves, and
    /// does not keep asking the full server.
    #[tokio::test]
    async fn a_file_behind_a_big_one_waits_while_the_big_one_moves() {
        let (port, _, refused) = breaking_server(false, 2, Arc::default(), false, 70).await;
        let fs = ranged_fs(port).await;
        let big = fs.open("/big.bin").await.unwrap();
        let next = fs.open("/next.bin").await.unwrap();
        let since = std::time::Instant::now();
        let arrived = std::sync::atomic::AtomicU64::new(0);
        let so_far = || arrived.load(std::sync::atomic::Ordering::Relaxed);
        let (big, (midway, next)) = tokio::join!(big.read_counted(0, 8 << 20, &arrived), async {
            tokio::time::sleep(std::time::Duration::from_millis(300)).await;
            // Nine seconds in all: seen on its way however busy the computer is.
            while so_far() == 0 {
                tokio::time::sleep(std::time::Duration::from_millis(20)).await;
            }
            let midway = so_far();
            (midway, next.read_at(0, 1000).await)
        });
        assert_eq!(big.unwrap().len(), 8 << 20);
        assert!(midway < 8 << 20, "{midway}: counted while it comes in");
        assert_eq!(so_far(), 8 << 20);
        assert_eq!(next.unwrap().len(), 1000);
        assert!(since.elapsed() > SESSION_WAIT, "the big one was too fast");
        let refused = refused.load(std::sync::atomic::Ordering::SeqCst);
        assert!(refused <= 4, "asked {refused} times too often");
    }

    /// The control session of a long upload goes idle: the next file goes on with it, or signs in
    /// in its place, never next to it.
    #[tokio::test]
    async fn a_session_that_went_idle_is_not_left_open_next_to_a_new_one() {
        for all in [false, true] {
            let (port, _, _) = breaking_server(
                false,
                2,
                Arc::new(std::sync::atomic::AtomicUsize::new(usize::from(all))),
                all,
                0,
            )
            .await;
            let (pool, store, id) = pooled(port);
            let held = pool.fs(&store, &id).await.unwrap();
            let file = held.open("/big.bin").await.unwrap();
            // With `all` the server closes everything during this read.
            let read = file.read_at(0, 8 << 20).await;
            assert_eq!(read.is_err(), all, "{:?}", read.err());
            pool.age(&id);
            let again = pool.fs(&store, &id).await.unwrap();
            assert_eq!(pool.connects(), if all { 2 } else { 1 });
            assert!(again
                .open("/next.bin")
                .await
                .unwrap()
                .read_at(0, 9)
                .await
                .is_ok());
            // Who held the old one can go on with it, once the server has room again.
            drop(again);
            pool.invalidate(&id);
            assert!(held.open("/big.bin").await.is_ok());
        }
    }

    /// A real vsftpd, the login `t`/`t`, whose home holds `game/a.bin`, `empty/` and the folder
    /// `game/sys` with mode 711 owned by root: `PS5UPLOAD_VSFTPD_TEST=127.0.0.1:2921`, and one with
    /// `ssl_enable` and `require_ssl_reuse`: `PS5UPLOAD_VSFTPD_TLS_TEST=127.0.0.1:2922`.
    #[tokio::test]
    #[ignore = "needs vsftpd; see the doc comment"]
    async fn vsftpd_says_which_folder_it_cannot_read() {
        for (var, tls) in [
            ("PS5UPLOAD_VSFTPD_TEST", false),
            ("PS5UPLOAD_VSFTPD_TLS_TEST", true),
        ] {
            let Ok(addr) = std::env::var(var) else {
                continue;
            };
            let (host, port) = addr.split_once(':').unwrap();
            let protocol = if tls {
                crate::remote::store::Protocol::Ftps
            } else {
                crate::remote::store::Protocol::Ftp
            };
            let mut conn = crate::remote::store::conn("t", protocol);
            conn.host = host.into();
            conn.port = port.parse().unwrap();
            conn.user = "t".into();
            let secret = Secret::Password {
                password: "t".into(),
            };
            if tls {
                match FtpFs::connect(&conn, &secret, true).await {
                    Err(RemoteError::HostKey { fingerprint, .. }) => {
                        conn.host_key = Some(fingerprint)
                    }
                    Err(e) => panic!("{e}"),
                    Ok(_) => panic!("an unknown certificate must not be trusted"),
                }
            }
            let fs = FtpFs::connect(&conn, &secret, tls).await.unwrap();
            let stop = std::sync::atomic::AtomicBool::new(false);
            for _ in 0..3 {
                assert!(fs.list("/empty", None).await.unwrap().entries.is_empty());
                assert_eq!(fs.list("/game", None).await.unwrap().entries.len(), 2);
                let e = fs.walk_until("/game", 100, &stop).await.unwrap_err();
                assert!(
                    matches!(&e, RemoteError::Unsupported(m) if m.contains("sys")),
                    "{e}"
                );
            }
            // One sign-in: the second look left the session usable.
            assert_eq!(fs.counters().0, 1, "tls={tls}");
        }
    }

    #[test]
    fn the_port_of_a_passive_answer() {
        let at = |a| passive_port(a);
        assert_eq!(
            at("227 Entering Passive Mode (192,168,1,5,195,80)."),
            Some(50000)
        );
        assert_eq!(
            at("229 Entering Extended Passive Mode (|||6446|)"),
            Some(6446)
        );
        for bad in [
            "227 Entering Passive Mode",
            "227 (1,2,3)",
            "227 (1,2,3,4,5,999)",
        ] {
            assert_eq!(at(bad), None, "{bad}");
        }
        assert!(says_unreadable(
            "226 Transfer done (but failed to open directory)."
        ));
        assert!(!says_unreadable("226 Directory send OK."));
    }

    #[test]
    fn a_full_server_is_told_from_other_errors() {
        for full in [
            RemoteError::Unreachable("h:21: Invalid response: [421] Too many connections (8) from this IP".into()),
            RemoteError::Auth("530 Sorry, the maximum number of connections (3) for your host are already connected.".into()),
            RemoteError::Io("There are too many connected users, please try later.".into()),
        ] {
            assert!(too_many(&full), "{full}");
        }
        assert!(!too_many(&RemoteError::Auth("530 Login incorrect.".into())));
        for shut_out in [
            "h:21: Invalid response: [421] You are banned for too many failed login attempts",
            "[530] Too many login failures",
        ] {
            assert!(
                !too_many(&RemoteError::Unreachable(shut_out.into())),
                "{shut_out}"
            );
        }
        assert!(!too_many(&RemoteError::NotFound("too many".into())));
    }

    /// vsftpd's way with folders: `/full` holds a file, `/empty` nothing, and `/locked` may be
    /// entered but not read: an empty listing too, and only the message at its end tells.
    async fn listing_server() -> u16 {
        use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
        let ctl = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = ctl.local_addr().unwrap().port();
        tokio::spawn(async move {
            while let Ok((sock, _)) = ctl.accept().await {
                tokio::spawn(async move {
                    let (rd, mut wr) = sock.into_split();
                    let mut lines = BufReader::new(rd).lines();
                    let mut data: Option<tokio::net::TcpListener> = None;
                    let mut dir = "/".to_string();
                    wr.write_all(b"220 ready\r\n").await.ok();
                    while let Ok(Some(l)) = lines.next_line().await {
                        let (cmd, arg) = l.split_once(' ').unwrap_or((l.as_str(), ""));
                        let reply = match cmd {
                            "USER" => "331 Password required".to_string(),
                            "PASS" => "230 OK".into(),
                            "TYPE" | "NOOP" => "200 OK".into(),
                            "PWD" => "257 \"/\" is the current folder".into(),
                            "CWD" => {
                                dir = arg.to_string();
                                "250 Directory successfully changed.".into()
                            }
                            "PASV" => {
                                let l = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
                                let p = l.local_addr().unwrap().port();
                                data = Some(l);
                                format!(
                                    "227 Entering Passive Mode (127,0,0,1,{},{})",
                                    p / 256,
                                    p % 256
                                )
                            }
                            "LIST" => {
                                wr.write_all(b"150 Here comes the directory listing.\r\n")
                                    .await
                                    .ok();
                                let (mut d, _) = data.take().unwrap().accept().await.unwrap();
                                let row = |mode: &str, name: &str| {
                                    format!("{mode}    1 0        0               5 Nov 06 12:00 {name}\r\n")
                                };
                                let mut out = String::new();
                                match dir.as_str() {
                                    "/" => {
                                        for name in ["empty", "full", "locked"] {
                                            out += &row("drwxr-xr-x", name);
                                        }
                                    }
                                    "/full" => out += &row("-rw-r--r--", "a.bin"),
                                    _ => {}
                                }
                                d.write_all(out.as_bytes()).await.ok();
                                drop(d);
                                if dir == "/locked" {
                                    "226 Transfer done (but failed to open directory).".into()
                                } else {
                                    "226 Directory send OK.".into()
                                }
                            }
                            "SIZE" | "MDTM" => "550 Could not get file size.".into(),
                            "RNFR" => "350 Ready for RNTO.".into(),
                            "RNTO" => "250 Rename successful.".into(),
                            _ => "500 Unknown command.".into(),
                        };
                        wr.write_all(format!("{reply}\r\n").as_bytes()).await.ok();
                    }
                });
            }
        });
        port
    }

    /// 30 of 31 files were left out of an upload that ended as done.
    #[tokio::test]
    async fn a_folder_the_server_cannot_read_is_an_error_and_not_empty() {
        let fs = ranged_fs(listing_server().await).await;
        for _ in 0..2 {
            assert!(fs.entries("/empty").await.unwrap().is_empty());
            let e = fs.entries("/locked").await.unwrap_err();
            assert!(
                e.to_string().contains("cannot read the folder /locked"),
                "{e}"
            );
            assert!(!super::super::pool::is_transient(&e));
            // The session is still in step with the server.
            assert_eq!(fs.entries("/full").await.unwrap().len(), 1);
        }
        assert_eq!(fs.counters().0, 1, "signed in again");
        let go = std::sync::atomic::AtomicBool::new(false);
        let all = fs.walk_until("/", 100, &go).await.unwrap_err();
        assert!(all.to_string().contains("/locked"), "{all}");
        // A folder that only takes files in still does: the name is asked for by itself.
        assert!(matches!(
            fs.stat("/locked/a.bin").await,
            Err(RemoteError::NotFound(_))
        ));
        fs.rename("/full/a.bin", "/locked/b.bin").await.unwrap();
    }

    /// The ranges a streamed install asks for: `lanes` at a time, one after another through
    /// the file, so a session that has just read one range is parked where another lane's
    /// range already started.
    async fn read_out_of_order(file: &Arc<dyn RemoteFile>, rounds: u64, lanes: u64) {
        const RANGE: u64 = 1 << 20;
        for round in 0..rounds {
            let reads = (0..lanes).map(|lane| {
                let file = Arc::clone(file);
                // Not next to each other: no range starts where another ended.
                let at = (round * lanes + lane) * 3 * RANGE;
                async move {
                    let got = file.read_at(at, RANGE).await.unwrap();
                    assert_eq!(got.len() as u64, RANGE, "at {at}");
                    assert!(
                        got.iter()
                            .enumerate()
                            .all(|(i, &b)| b == ranged_byte(at + i as u64)),
                        "the bytes at {at} are not the file's"
                    );
                }
            });
            futures_util::future::join_all(reads).await;
        }
    }

    async fn ranged_fs(port: u16) -> FtpFs {
        let mut conn = crate::remote::store::conn("t", crate::remote::store::Protocol::Ftp);
        conn.host = "127.0.0.1".into();
        conn.port = port;
        conn.user = "t".into();
        let secret = Secret::Password {
            password: "t".into(),
        };
        FtpFs::connect(&conn, &secret, false).await.unwrap()
    }

    /// A streamed install reads its ranges out of order, several at once. Every session ends
    /// each range parked where no later range starts, and the next range used to close one and
    /// sign in again: a sign-in for almost every range. The parked transfer is aborted and its
    /// session reused instead, and the bytes are still the file's.
    #[tokio::test]
    async fn ranges_read_out_of_order_do_not_sign_in_again_each_time() {
        let (port, abors) = ranged_server(false).await;
        let fs = ranged_fs(port).await;
        let file = fs.open("/big.bin").await.unwrap();
        let before = fs.counters().0;
        read_out_of_order(&file, 6, 4).await;
        let sign_ins = fs.counters().0 - before;
        assert!(
            sign_ins <= READ_SESSIONS,
            "signed in {sign_ins} times for 24 ranges"
        );
        assert!(abors.load(std::sync::atomic::Ordering::SeqCst) > 0);
        // Reading on from where a range ended still uses its open transfer.
        let aborted = abors.load(std::sync::atomic::Ordering::SeqCst);
        let a = file.read_at(90 << 20, 1 << 20).await.unwrap();
        let b = file.read_at(91 << 20, 1 << 20).await.unwrap();
        assert!(a.len() == 1 << 20 && b[0] == ranged_byte(91 << 20));
        assert!(abors.load(std::sync::atomic::Ordering::SeqCst) <= aborted + 1);
        assert!(fs.counters().0 - before <= READ_SESSIONS);
    }

    /// A server that answers `ABOR` its own way: the session is not trusted (nothing is read
    /// from a control connection that may be out of step), the read signs in again as it
    /// always did, the bytes are right, and the server is not asked to abort again.
    #[tokio::test]
    async fn a_server_with_its_own_abort_answer_is_signed_in_to_again() {
        let (port, abors) = ranged_server(true).await;
        let fs = ranged_fs(port).await;
        let file = fs.open("/big.bin").await.unwrap();
        let before = fs.counters().0;
        read_out_of_order(&file, 4, 4).await;
        assert!(
            fs.counters().0 - before > READ_SESSIONS,
            "the sessions were reused after an abort answered out of step"
        );
        assert!(
            abors.load(std::sync::atomic::Ordering::SeqCst) <= READ_SESSIONS,
            "the server was asked to abort {} times",
            abors.load(std::sync::atomic::Ordering::SeqCst)
        );
    }
}
