//! WebDAV (RFC 4918) over plain HTTP or HTTPS: PROPFIND for listings and stat, ranged GET
//! for reads, and for the organizer's few writes MKCOL, MOVE (`Overwrite: F`) and DELETE of an
//! empty collection. Basic auth, which is what NAS boxes, Nextcloud, Alist and rclone serve, or
//! Digest when the server offers it (see [`super::http_digest`]).
//!
//! Paths are absolute on the server (`/remote.php/dav/files/me/games`): the DAV root goes
//! in the connection's start folder, and the browser walks down from there. Nothing here
//! writes file contents.

use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Arc;
use std::time::Duration;

use super::http_digest::Auth;
use super::store::{normalize_webdav_user_agent, Connection, Protocol, Secret, DEFAULT_USER_AGENT};
use super::{Entry, Page, RemoteError, RemoteFile, RemoteFs};

/// One request that is not a file's bytes (a listing, a delete, a rename), and how long a
/// read may go without a byte.
const REQUEST_TIMEOUT: Duration = Duration::from_secs(120);
/// A PUT has no limit on the whole: a game file over a NAS link takes as long as it takes. These
/// bound what can hang: the server taking no bytes, and its answer once it has them all.
const PUT_CONNECT: Duration = Duration::from_secs(30);
const PUT_STALL: Duration = Duration::from_secs(60);
const PUT_COMMIT: Duration = Duration::from_secs(5 * 60);
/// A listing of a folder with thousands of entries is still well under this.
const PROPFIND_MAX: u64 = 64 * 1024 * 1024;

/// A WebDAV server as typed or pasted: `nas`, `nas:5006`, `[fe80::1]:5006`,
/// `https://nas:5006/remote.php/dav`.
#[derive(Debug, PartialEq, Eq)]
pub(crate) struct TypedHost {
    pub host: String,
    pub port: Option<u16>,
    /// What came after the address, with no trailing slash; empty for none.
    pub path: String,
    /// What a typed scheme said: `Some(true)` for https.
    pub https: Option<bool>,
}

pub(crate) fn parse_host(raw: &str) -> TypedHost {
    let raw = raw.trim();
    let mut https = None;
    let mut rest = raw;
    for (scheme, secure) in [
        ("https://", true),
        ("davs://", true),
        ("http://", false),
        ("dav://", false),
    ] {
        // By `get`: a name in Chinese has no letter boundary at a scheme's length (#663).
        if raw
            .get(..scheme.len())
            .is_some_and(|p| p.eq_ignore_ascii_case(scheme))
        {
            https = Some(secure);
            rest = &raw[scheme.len()..];
            break;
        }
    }
    let (authority, path) = rest.split_once('/').unwrap_or((rest, ""));
    let path = path.trim_end_matches('/');
    let path = if path.is_empty() {
        String::new()
    } else {
        format!("/{path}")
    };
    // user:password@ in a pasted address: the form has its own fields for those.
    let authority = authority.rsplit_once('@').map_or(authority, |(_, a)| a);
    let (host, port) = if let Some(end) = authority.strip_prefix('[').and_then(|a| a.find(']')) {
        let (h, after) = authority.split_at(end + 2);
        (h, after.strip_prefix(':').and_then(|p| p.parse().ok()))
    } else {
        match authority.split_once(':') {
            // Exactly one colon: host:port. More than one is a bare IPv6 address.
            Some((h, p)) if !p.contains(':') => match p.parse() {
                Ok(port) => (h, Some(port)),
                Err(_) => (authority, None),
            },
            _ => (authority, None),
        }
    };
    TypedHost {
        host: host.to_string(),
        port: port.filter(|p: &u16| *p != 0),
        path,
        https,
    }
}

/// A ranged read has no limit on the whole either: 8 MiB in 120 s is 70 kB/s, and on a link
/// slower than that (a NAS over the internet) every read was cut while its bytes were still
/// arriving, tried again from the same place, and the copy failed. What can hang is bounded
/// instead: the connection, the wait for the answer, and each read of the body.
fn read_limits(
    b: ureq::config::ConfigBuilder<ureq::typestate::AgentScope>,
) -> ureq::config::ConfigBuilder<ureq::typestate::AgentScope> {
    b.timeout_connect(Some(PUT_CONNECT))
        .timeout_recv_response(Some(REQUEST_TIMEOUT))
        .timeout_per_read(Some(REQUEST_TIMEOUT))
}

/// Whether a read that the server sent on to `ip` may go there. `origin`: the addresses the
/// connection's own server answered at; `near`: that server is on this computer or a private
/// network itself, in every one of them.
///
/// The server the person named is theirs to name. Where it sends a read on to is the server's
/// choice: never this computer, the unspecified or a link-local address (where clouds answer with
/// credentials), and from a server out on the internet no machine of the home network either. A
/// server at home that sends on to another address at home is normal (OpenList and AList do).
fn redirect_allowed(ip: std::net::IpAddr, origin: &[std::net::IpAddr], near: bool) -> bool {
    use std::net::IpAddr;
    let ip = ip.to_canonical();
    // The same machine under another name: only of a server that is near. One on the internet
    // can put this computer's address beside its own in its name's answer.
    if near && origin.iter().any(|o| o.to_canonical() == ip) {
        return true;
    }
    match ip {
        IpAddr::V4(v4) => {
            let shared = v4.octets()[0] == 100 && (v4.octets()[1] & 0xc0) == 64;
            !(v4.is_loopback()
                || v4.is_unspecified()
                || v4.is_link_local()
                || v4.is_multicast()
                || v4.is_broadcast()
                || (!near && (v4.is_private() || shared)))
        }
        IpAddr::V6(v6) => {
            let first = v6.segments()[0];
            !(v6.is_loopback()
                || v6.is_unspecified()
                || v6.is_multicast()
                || (first & 0xffc0) == 0xfe80
                || (!near && (first & 0xfe00) == 0xfc00))
        }
    }
}

/// Whether `ip` is this computer or a private network.
fn is_near(ip: std::net::IpAddr) -> bool {
    !redirect_allowed(ip, &[], false)
}

/// Where the connection's own server was when its name was first looked up.
#[derive(Debug, Default)]
struct Origin {
    first: Vec<std::net::IpAddr>,
    looked: bool,
    /// Hosts a refusal was already written to the log for.
    said: Vec<String>,
}

impl Origin {
    /// On this computer or a private network, in every address it has.
    fn near(&self) -> bool {
        !self.first.is_empty() && self.first.iter().all(|ip| is_near(*ip))
    }

    /// Whether a connection may go to `ip`. `own`: it is for the saved server itself (its host and
    /// its port); anything else is a hop the server chose, also its own name on another port.
    /// `left_home`: this read already went through a server on the internet, so nothing on this
    /// computer or the home network may follow, whoever sent it there (net_scope.h, the same rule).
    fn allows(&self, ip: std::net::IpAddr, own: bool, left_home: bool) -> bool {
        if left_home && is_near(ip) {
            return false;
        }
        let near = self.near();
        if !own {
            return redirect_allowed(ip, &self.first, near);
        }
        // Its own name says where the server is, but only once. An address on this computer or
        // the home network that it did not have at first is its DNS saying so later, which anyone
        // who runs that name can do.
        let ip = ip.to_canonical();
        near || !is_near(ip) || self.first.iter().any(|o| o.to_canonical() == ip)
    }
}

thread_local! {
    /// The read this thread is making was sent through a server on the internet. ureq makes every
    /// hop of a call on the calling thread and asks the resolver for each, a kept connection too.
    static LEFT_HOME: std::cell::Cell<bool> = const { std::cell::Cell::new(false) };
}

const REFUSED_HOP: &str =
    "the server sent this read on to an address on this computer or the home \
                           network, which is not followed";

/// Name resolution for the reads, which follow redirects: every hop is held to [`Origin::allows`].
/// At this level it also covers a name that resolves differently the second time.
#[derive(Debug)]
struct RedirectGuard {
    inner: ureq::unversioned::resolver::DefaultResolver,
    /// The connection's own host, lower case, without brackets, and its port.
    host: String,
    port: u16,
    origin: std::sync::Mutex<Origin>,
}

impl RedirectGuard {
    fn new(host: &str, port: u16) -> Self {
        Self {
            inner: Default::default(),
            host: host.trim_matches(['[', ']']).to_ascii_lowercase(),
            port,
            origin: Default::default(),
        }
    }
}

impl ureq::unversioned::resolver::Resolver for RedirectGuard {
    fn resolve(
        &self,
        uri: &ureq::http::Uri,
        config: &ureq::config::Config,
        timeout: ureq::unversioned::transport::NextTimeout,
    ) -> Result<ureq::unversioned::resolver::ResolvedSocketAddrs, ureq::Error> {
        let found = self.inner.resolve(uri, config, timeout)?;
        // Through a proxy it is the proxy that connects, which the operator chose.
        if crate::remote_pkg::goes_through_proxy(config, uri) {
            return Ok(found);
        }
        let host = uri.host().unwrap_or_default().trim_matches(['[', ']']);
        let port = uri.port_u16().unwrap_or(match uri.scheme_str() {
            Some("https") => 443,
            _ => 80,
        });
        let own = host.eq_ignore_ascii_case(&self.host) && port == self.port;
        let mut origin = self.origin.lock().unwrap_or_else(|e| e.into_inner());
        if own && !origin.looked {
            origin.looked = true;
            origin.first = found.iter().map(|a| a.ip()).collect();
            LEFT_HOME.set(LEFT_HOME.get() || found.iter().any(|a| !is_near(a.ip())));
            return Ok(found);
        }
        let mut kept = self.empty();
        let left = LEFT_HOME.get();
        for addr in found.iter().filter(|a| origin.allows(a.ip(), own, left)) {
            kept.push(*addr);
        }
        LEFT_HOME.set(left || kept.iter().any(|a| !is_near(a.ip())));
        if kept.is_empty() {
            // Once for each host, and the host alone: the rest of the address can hold a sign-in.
            let to = host.to_ascii_lowercase();
            if origin.said.len() < 8 && !origin.said.contains(&to) {
                crate::log_warn!(
                    "remote webdav: {} sent a read on to {to}, which is on this computer or the \
                     home network: not followed (the saved server is {} such an address)",
                    self.host,
                    if origin.near() { "itself at" } else { "not at" }
                );
                origin.said.push(to);
            }
            return Err(ureq::Error::Io(std::io::Error::new(
                std::io::ErrorKind::PermissionDenied,
                REFUSED_HOP,
            )));
        }
        Ok(kept)
    }
}

fn put_limits(
    b: ureq::config::ConfigBuilder<ureq::typestate::AgentScope>,
) -> ureq::config::ConfigBuilder<ureq::typestate::AgentScope> {
    b.timeout_connect(Some(PUT_CONNECT))
        .timeout_per_write(Some(PUT_STALL))
        .timeout_recv_response(Some(PUT_COMMIT))
}

pub struct WebdavFs {
    agent: ureq::Agent,
    /// For PROPFIND and the writes: follows no redirect itself (see [`run_dav`]).
    dav: ureq::Agent,
    /// For a PUT: [`PUT_STALL`] and [`PUT_COMMIT`] instead of [`REQUEST_TIMEOUT`].
    put: ureq::Agent,
    /// `https://nas:5006`, no trailing slash.
    base: String,
    host: String,
    /// How requests are signed, when the connection has a user.
    auth: Arc<Auth>,
    /// Connection-level User-Agent for every request, including redirected reads.
    user_agent: String,
    /// Reads end at Baidu's servers, which want their own name ([`PAN_USER_AGENT`]). Shared by the
    /// connection's files, so only its first read is asked twice.
    pan: Arc<AtomicBool>,
    pages: super::Pages,
}

impl WebdavFs {
    pub async fn connect(conn: &Connection, secret: &Secret) -> Result<Self, RemoteError> {
        let scheme = if conn.protocol == Protocol::Webdavs {
            "https"
        } else {
            "http"
        };
        // Connections saved before the form moved a typed port or path out of Server.
        let typed = parse_host(&conn.host);
        let host = typed.host.as_str();
        let port = typed.port.unwrap_or(conn.port);
        let hostport = if host.contains(':') && !host.starts_with('[') {
            format!("[{host}]:{port}")
        } else {
            format!("{host}:{port}")
        };
        let password = match secret {
            Secret::Password { password } => password.as_str(),
            _ => "",
        };
        let user = conn.user.trim().to_string();
        let auth = if user.is_empty() {
            Auth::None
        } else {
            Auth::basic(&user, password)
        };
        // Connections normally arrive validated from the API. Validate again here so a
        // hand-edited connections.json cannot put a control character into an HTTP header.
        let user_agent = match normalize_webdav_user_agent(conn.webdav_user_agent()) {
            Ok(value) => value.unwrap_or_else(|| DEFAULT_USER_AGENT.to_string()),
            Err(message) => return Err(RemoteError::Io(format!("WebDAV User-Agent: {message}"))),
        };
        // A certificate the user accepted, as SFTP's host key and FTPS's certificate are. Checked
        // once per connection, then the requests don't verify: ureq has no place for a verifier
        // of our own. Weaker than checking on each request, and far stronger than the
        // verify-nothing switch a self-signed NAS needed before.
        let https = conn.protocol == Protocol::Webdavs;
        let pinned = https && !conn.insecure_tls && conn.host_key.is_some();
        if pinned {
            let shown = super::ftp_fs::certificate_fingerprint(&hostport).await?;
            super::host_key::check_host_key(conn.host_key.as_deref(), &shown)?;
        }
        let unverified = conn.insecure_tls || pinned;
        let builder = |redirects: u32| {
            ureq::Agent::config_builder()
                .tls_config(
                    ureq::tls::TlsConfig::builder()
                        .disable_verification(unverified)
                        .build(),
                )
                .http_status_as_error(false)
                // PROPFIND is not in ureq's method list.
                .allow_non_standard_methods(true)
                .max_idle_connections_per_host(8)
                .max_redirects(redirects)
                // ureq re-applies this configured header on every redirect hop, including
                // requests whose original headers were dropped.
                .user_agent(user_agent.clone())
        };
        let timed = |redirects: u32| {
            ureq::Agent::new_with_config(
                builder(redirects)
                    .timeout_global(Some(REQUEST_TIMEOUT))
                    .build(),
            )
        };
        let mut fs = Self {
            // A pinned connection doesn't verify, so a redirect could lead reads anywhere.
            agent: ureq::Agent::with_parts(
                read_limits(builder(if pinned { 0 } else { 10 })).build(),
                ureq::unversioned::transport::DefaultConnector::default(),
                RedirectGuard::new(host, port),
            ),
            dav: timed(0),
            put: ureq::Agent::new_with_config(put_limits(builder(0)).build()),
            base: format!("{scheme}://{hostport}"),
            host: hostport,
            auth: Arc::new(auth),
            user_agent,
            pan: Arc::default(),
            pages: Default::default(),
        };
        // Signing in = one PROPFIND of the start folder (or the root).
        let start = if conn.start_path.trim().is_empty() {
            "/".to_string()
        } else {
            conn.start_path.trim().to_string()
        };
        if !user.is_empty() {
            if let Some(digest) = fs.digest_offered(&start, &user, password).await {
                fs.auth = Arc::new(digest);
            }
        }
        match fs.propfind(&start, 0).await {
            Ok(_) => Ok(fs),
            // A certificate no authority vouches for, as a NAS's usually is: offer it for
            // acceptance. The usual trust is untouched when the server has a proper one.
            Err(RemoteError::Io(m)) if https && !unverified && is_certificate_error(&m) => {
                let shown = super::ftp_fs::certificate_fingerprint(&fs.host).await?;
                Err(RemoteError::HostKey {
                    fingerprint: shown,
                    changed: false,
                })
            }
            Err(e) => Err(e),
        }
    }

    fn file(&self, path: &str, size: u64, listed: Option<Self>) -> Arc<dyn RemoteFile> {
        Arc::new(WebdavFile {
            fs: Arc::new(WebdavInner {
                agent: self.agent.clone(),
                base: self.base.clone(),
                host: self.host.clone(),
                auth: Arc::clone(&self.auth),
                user_agent: self.user_agent.clone(),
                pan: Arc::clone(&self.pan),
            }),
            path: normal(path),
            size,
            listed,
        })
    }

    fn url(&self, path: &str) -> String {
        format!("{}{}", self.base, encode_path(path))
    }

    /// PROPFIND `path` with `depth` 0 or 1, parsed.
    /// The connection's Digest form, when an unsigned request says the server offers it.
    async fn digest_offered(&self, path: &str, user: &str, password: &str) -> Option<Auth> {
        let agent = self.dav.clone();
        let url = self.url(path);
        let user_agent = self.user_agent.clone();
        let (user, password) = (user.to_string(), password.to_string());
        tokio::task::spawn_blocking(move || {
            let req = ureq::http::Request::builder()
                .method("PROPFIND")
                .uri(url.as_str())
                .header("Depth", "0")
                .header("User-Agent", user_agent)
                .body(())
                .ok()?;
            let resp = agent.run(req).ok()?;
            if resp.status().as_u16() != 401 {
                return None;
            }
            Auth::digest_from(&user, &password, challenges(&resp))
        })
        .await
        .ok()
        .flatten()
    }

    async fn propfind(&self, path: &str, depth: u8) -> Result<Vec<DavItem>, RemoteError> {
        let agent = self.dav.clone();
        let base = self.base.clone();
        let url = self.url(path);
        let auth = self.auth.clone();
        let host = self.host.clone();
        let user_agent = self.user_agent.clone();
        tokio::task::spawn_blocking(move || {
            let mut resp = run_dav(&agent, &base, &url, &host, &auth, |url| {
                let mut req = ureq::http::Request::builder()
                    .method("PROPFIND")
                    .uri(url)
                    .header("Depth", depth.to_string())
                    .header("Content-Type", "application/xml; charset=utf-8")
                    .header("User-Agent", user_agent.as_str());
                if let Some(a) = auth.header("PROPFIND", url) {
                    req = req.header("Authorization", a);
                }
                req.body(PROPFIND_BODY)
                    .map_err(|e| RemoteError::Io(format!("{host}: {e}")))
            })?;
            let status = resp.status().as_u16();
            match status {
                207 | 200 => {}
                401 | 403 => return Err(RemoteError::Auth(auth_reason(status))),
                404 => return Err(RemoteError::NotFound(format!("{url} not found"))),
                405 | 501 => {
                    return Err(RemoteError::Io(format!(
                        "{host} does not answer PROPFIND (HTTP {status}): not a WebDAV server, or the start folder is not its DAV root"
                    )))
                }
                _ => return Err(RemoteError::Io(format!("{host}: PROPFIND returned HTTP {status}"))),
            }
            let xml = resp
                .body_mut()
                .with_config()
                .limit(PROPFIND_MAX)
                .read_to_string()
                .map_err(|e| RemoteError::Io(format!("{host}: {e}")))?;
            Ok(parse_multistatus(&xml))
        })
        .await
        .map_err(|e| RemoteError::Io(format!("{e}")))?
    }

    /// One bodiless request; the status, with sign-in failures already turned into errors.
    async fn send(
        &self,
        method: &'static str,
        path: &str,
        headers: Vec<(&'static str, String)>,
    ) -> Result<u16, RemoteError> {
        let agent = self.dav.clone();
        let base = self.base.clone();
        let url = self.url(path);
        let auth = self.auth.clone();
        let host = self.host.clone();
        let user_agent = self.user_agent.clone();
        tokio::task::spawn_blocking(move || {
            let resp = run_dav(&agent, &base, &url, &host, &auth, |url| {
                let mut req = ureq::http::Request::builder()
                    .method(method)
                    .uri(url)
                    .header("User-Agent", user_agent.as_str());
                for (k, v) in &headers {
                    req = req.header(*k, v);
                }
                if let Some(a) = auth.header(method, url) {
                    req = req.header("Authorization", a);
                }
                req.body(())
                    .map_err(|e| RemoteError::Io(format!("{host}: {e}")))
            })?;
            match resp.status().as_u16() {
                s @ (401 | 403) => Err(RemoteError::Auth(auth_reason(s))),
                s => Ok(s),
            }
        })
        .await
        .map_err(|e| RemoteError::Io(format!("{e}")))?
    }

    /// The entries directly under `path`, excluding `path` itself.
    async fn entries(&self, path: &str) -> Result<Vec<Entry>, RemoteError> {
        let me = normal(path);
        let mut out: Vec<Entry> = self
            .propfind(path, 1)
            .await?
            .into_iter()
            .filter(|i| normal(&i.path) != me)
            .map(|i| i.entry())
            .collect();
        out.sort_by(|a, b| a.name.cmp(&b.name));
        Ok(out)
    }
}

/// A response's `WWW-Authenticate` values.
fn challenges<B>(resp: &ureq::http::Response<B>) -> impl Iterator<Item = &str> {
    resp.headers()
        .get_all("WWW-Authenticate")
        .iter()
        .filter_map(|v| v.to_str().ok())
}

/// The path (and query) of `to` when it is on the server `base` names, whatever way the port is
/// written: Apache leaves the scheme's own one out (`http://nas/x/` for `http://nas:80/x`), which
/// read as another server. The request goes to `base` in any case, so the sign-in goes nowhere else.
fn on_same_server<'a>(base: &str, to: &'a str) -> Option<&'a str> {
    let place = |u: &str| -> Option<(String, String, u16)> {
        let u: ureq::http::Uri = u.parse().ok()?;
        let scheme = u.scheme_str()?.to_ascii_lowercase();
        let own = if scheme == "https" { 443 } else { 80 };
        let host = u.host()?.to_ascii_lowercase();
        Some((scheme, host, u.port_u16().unwrap_or(own)))
    };
    if place(base)? != place(to)? {
        return None;
    }
    let after = to.find("://")? + 3;
    Some(to[after..].find('/').map_or("/", |i| &to[after + i..]))
}

/// Sends `make(url)`, and once more to where a redirect points when that is on the same
/// server. ureq's own redirects drop the Authorization header, and Apache (behind many NAS
/// WebDAV shares) redirects a folder's URL without its trailing slash to the one with it.
fn run_dav<B: ureq::AsSendBody>(
    agent: &ureq::Agent,
    base: &str,
    url: &str,
    host: &str,
    auth: &Auth,
    make: impl Fn(&str) -> Result<ureq::http::Request<B>, RemoteError>,
) -> Result<ureq::http::Response<ureq::Body>, RemoteError> {
    let mut resp = agent.run(make(url)?).map_err(|e| map_err(host, e))?;
    if resp.status().as_u16() == 401 && auth.renew(challenges(&resp)) {
        resp = agent.run(make(url)?).map_err(|e| map_err(host, e))?;
    }
    if !matches!(resp.status().as_u16(), 301 | 302 | 307 | 308) {
        return Ok(resp);
    }
    let to = resp
        .headers()
        .get("Location")
        .and_then(|v| v.to_str().ok())
        .unwrap_or("");
    let next = if to.starts_with('/') {
        format!("{base}{to}")
    } else if let Some(rest) = on_same_server(base, to) {
        format!("{base}{rest}")
    } else {
        return Err(RemoteError::Io(format!(
            "{host} redirected to another server ({to})"
        )));
    };
    agent.run(make(&next)?).map_err(|e| map_err(host, e))
}

const PROPFIND_BODY: &str = r#"<?xml version="1.0" encoding="utf-8"?>
<D:propfind xmlns:D="DAV:"><D:prop><D:resourcetype/><D:getcontentlength/><D:getlastmodified/></D:prop></D:propfind>"#;

/// Whether a failed request's words say the server's certificate wasn't trusted.
fn is_certificate_error(message: &str) -> bool {
    let m = message.to_ascii_lowercase();
    m.contains("certificate") || m.contains("unknownissuer") || m.contains("unknown issuer")
}

/// Pieces queued between a WebDAV writer and its PUT.
const PUT_QUEUE: usize = 4;

/// What a writer hands its PUT: the next bytes, or the end of the body.
enum BodyPiece {
    Data(Vec<u8>),
    End,
}

/// A PUT's body, read on the request's thread from what the writer sends. The writer gone
/// without saying the body ended is an error, so a given-up write never looks complete.
struct BodyReader {
    rx: tokio::sync::mpsc::Receiver<BodyPiece>,
    piece: Vec<u8>,
    at: usize,
    ended: bool,
    /// The bytes the request has taken so far.
    taken: Arc<AtomicU64>,
}

impl std::io::Read for BodyReader {
    fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
        while self.at >= self.piece.len() {
            if self.ended {
                return Ok(0);
            }
            match self.rx.blocking_recv() {
                Some(BodyPiece::Data(d)) => {
                    self.piece = d;
                    self.at = 0;
                }
                Some(BodyPiece::End) => self.ended = true,
                None => return Err(std::io::Error::other("cancelled")),
            }
        }
        let n = buf.len().min(self.piece.len() - self.at);
        buf[..n].copy_from_slice(&self.piece[self.at..self.at + n]);
        self.at += n;
        self.taken.fetch_add(n as u64, Ordering::Relaxed);
        Ok(n)
    }
}

/// A file being written by one streamed PUT.
struct WebdavWriter {
    tx: Option<tokio::sync::mpsc::Sender<BodyPiece>>,
    /// `None` once its result was taken: asking a finished task again panics.
    job: Option<tokio::task::JoinHandle<Result<(), RemoteError>>>,
    path: String,
    /// The Content-Length, and what the request has taken of it.
    size: u64,
    taken: Arc<AtomicU64>,
}

impl WebdavWriter {
    /// The PUT ended before its body did: its own failure says why.
    async fn ended_early(&mut self) -> RemoteError {
        self.tx = None;
        match self.outcome().await {
            Err(e) => e,
            Ok(()) => RemoteError::Io(format!(
                "the server answered before {} was all sent",
                self.path
            )),
        }
    }

    /// How the PUT ended.
    async fn outcome(&mut self) -> Result<(), RemoteError> {
        let Some(job) = &mut self.job else {
            return Err(RemoteError::Io(format!("{} was given up", self.path)));
        };
        // Waited for in place, so that a write that is dropped here leaves it for `abort`.
        let ended = job.await;
        self.job = None;
        ended.unwrap_or_else(|e| Err(RemoteError::Io(format!("{e}"))))
    }
}

#[async_trait::async_trait]
impl super::RemoteWriter for WebdavWriter {
    async fn write(&mut self, data: &[u8]) -> Result<(), RemoteError> {
        let Some(tx) = &self.tx else {
            return Err(RemoteError::Io(format!("{} was given up", self.path)));
        };
        if tx.send(BodyPiece::Data(data.to_vec())).await.is_err() {
            return Err(self.ended_early().await);
        }
        Ok(())
    }

    async fn finish(mut self: Box<Self>) -> Result<(), RemoteError> {
        if let Some(tx) = self.tx.take() {
            // With a Content-Length the request is done with the last byte and does not wait for
            // the end: a quick server has answered by now, and nobody takes this any more. The
            // answer decides, once the request took the whole file.
            if tx.send(BodyPiece::End).await.is_err()
                && self.taken.load(Ordering::Relaxed) != self.size
            {
                return Err(self.ended_early().await);
            }
        }
        self.outcome().await
    }

    /// The body ends in an error, so the PUT fails rather than store a short file.
    async fn abort(mut self: Box<Self>) {
        self.tx = None;
        let _ = self.outcome().await;
    }
}

fn auth_reason(status: u16) -> String {
    if status == 403 {
        "the server refused this user (HTTP 403)".into()
    } else {
        "the server rejected the user and password (HTTP 401). Basic and Digest authentication are supported".into()
    }
}

fn map_err(host: &str, e: ureq::Error) -> RemoteError {
    let s = e.to_string();
    // Asking again leads to the same place.
    if s.contains(REFUSED_HOP) {
        return RemoteError::Unsupported(format!("{host}: {REFUSED_HOP}"));
    }
    let l = s.to_ascii_lowercase();
    if l.contains("certificate") || l.contains("tls") || l.contains("handshake") {
        RemoteError::Io(format!("{host}: {s}"))
    } else if l.contains("timed out") || l.contains("timeout") {
        RemoteError::Io(format!("{host}: timed out"))
    } else if l.contains("connect")
        || l.contains("refused")
        || l.contains("resolve")
        || l.contains("dns")
        || l.contains("unreachable")
    {
        RemoteError::Unreachable(format!("{host}: {s}"))
    } else {
        RemoteError::Io(format!("{host}: {s}"))
    }
}

/// `/a b/c` → `/a%20b/c`: path characters that are not safe in a URL are percent-encoded.
pub(crate) fn encode_path(path: &str) -> String {
    let p = if path.starts_with('/') {
        path.to_string()
    } else {
        format!("/{path}")
    };
    let mut out = String::with_capacity(p.len() + 8);
    for b in p.bytes() {
        match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' | b'/' => {
                out.push(b as char)
            }
            _ => out.push_str(&format!("%{b:02X}")),
        }
    }
    out
}

pub(crate) fn decode_percent(s: &str) -> String {
    let bytes = s.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            // `get` rather than a slice: a literal `%` followed by a multibyte character
            // would otherwise cut inside the character and panic.
            if let Some(v) = s
                .get(i + 1..i + 3)
                .and_then(|h| u8::from_str_radix(h, 16).ok())
            {
                out.push(v);
                i += 3;
                continue;
            }
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

/// A path with one leading slash and no trailing slash ("" for the root).
pub(crate) fn normal(p: &str) -> String {
    let t = p.trim().trim_end_matches('/');
    if t.is_empty() {
        String::new()
    } else if t.starts_with('/') {
        t.to_string()
    } else {
        format!("/{t}")
    }
}

/// One `<response>` of a multistatus body.
#[derive(Debug, Clone, PartialEq)]
pub(crate) struct DavItem {
    /// Decoded, normalised server path.
    pub path: String,
    pub is_dir: bool,
    pub size: u64,
    pub mtime: Option<i64>,
}

impl DavItem {
    fn entry(&self) -> Entry {
        Entry {
            name: self.path.rsplit('/').next().unwrap_or("").to_string(),
            is_dir: self.is_dir,
            size: if self.is_dir { 0 } else { self.size },
            mtime: self.mtime,
        }
    }
}

/// The text between `<[prefix:]name ...>` and `</[prefix:]name>`, prefix-agnostic. An
/// empty element (`<D:collection/>`) yields `Some("")`.
fn element<'a>(xml: &'a str, name: &str) -> Option<(&'a str, &'a str)> {
    let (body, after) = element_at(&xml.to_ascii_lowercase(), &name.to_ascii_lowercase())?;
    Some((&xml[body], &xml[after..]))
}

/// [`element`] on text already in lower case (`name` too): where the body is, and where the text
/// after the element starts. ASCII lower-casing keeps every byte offset, so the offsets hold for
/// the original text. A caller that looks for one element after another lower-cases once.
fn element_at(lower: &str, name: &str) -> Option<(std::ops::Range<usize>, usize)> {
    let mut from = 0;
    while let Some(lt) = lower[from..].find('<') {
        let start = from + lt;
        let rest = &lower[start + 1..];
        // Skip closing tags, comments and processing instructions.
        if rest.starts_with('/') || rest.starts_with('!') || rest.starts_with('?') {
            from = start + 1;
            continue;
        }
        let tag_end = rest
            .find(|c: char| c == '>' || c.is_whitespace() || c == '/')
            .unwrap_or(rest.len());
        let tag = &rest[..tag_end];
        let local = tag.rsplit(':').next().unwrap_or(tag);
        if local == name {
            let gt = rest.find('>')?;
            let self_closing = rest[..gt].ends_with('/');
            let body_start = start + 1 + gt + 1;
            if self_closing {
                return Some((body_start..body_start, body_start));
            }
            // The matching close tag: the first `</…name>` after the body (no nesting of
            // same-named elements in a PROPFIND body).
            let close = find_close(&lower[body_start..], name)?;
            let body_end = body_start + close;
            let after = lower[body_end..].find('>').map(|g| body_end + g + 1)?;
            return Some((body_start..body_end, after));
        }
        from = start + 1;
    }
    None
}

fn find_close(lower: &str, name: &str) -> Option<usize> {
    let mut from = 0;
    while let Some(lt) = lower[from..].find("</") {
        let at = from + lt;
        let rest = &lower[at + 2..];
        let end = rest.find('>').unwrap_or(rest.len());
        let tag = rest[..end].trim();
        if tag.rsplit(':').next().unwrap_or(tag) == name {
            return Some(at);
        }
        from = at + 2;
    }
    None
}

fn unescape(s: &str) -> String {
    s.replace("&lt;", "<")
        .replace("&gt;", ">")
        .replace("&quot;", "\"")
        .replace("&apos;", "'")
        .replace("&#39;", "'")
        .replace("&amp;", "&")
}

/// Every `<response>` in a 207 body. Tolerant of any namespace prefix and of servers that
/// put an absolute URL in `href`.
pub(crate) fn parse_multistatus(xml: &str) -> Vec<DavItem> {
    let mut out = Vec::new();
    // Lower-cased once: doing it again for what was left after each response made a big
    // folder's listing take time with the square of its size (minutes for 50,000 files).
    let lower = xml.to_ascii_lowercase();
    let mut at = 0;
    while let Some((body, after)) = element_at(&lower[at..], "response") {
        let body = &xml[at + body.start..at + body.end];
        at += after;
        let Some((href, _)) = element(body, "href") else {
            continue;
        };
        let href = unescape(href.trim());
        // `http://host/a/b` → `/a/b`; `/a/b` stays.
        let path_part = match href.find("://") {
            Some(i) => href[i + 3..]
                .find('/')
                .map(|j| &href[i + 3 + j..])
                .unwrap_or("/"),
            None => href.as_str(),
        };
        let path = normal(&decode_percent(path_part));
        let is_dir = element(body, "resourcetype")
            .map(|(rt, _)| element(rt, "collection").is_some())
            .unwrap_or(false)
            || href.ends_with('/');
        let size = element(body, "getcontentlength")
            .and_then(|(s, _)| s.trim().parse::<u64>().ok())
            .unwrap_or(0);
        let mtime = element(body, "getlastmodified").and_then(|(s, _)| parse_http_date(s.trim()));
        out.push(DavItem {
            path,
            is_dir,
            size,
            mtime,
        });
    }
    out
}

/// `Sat, 11 Oct 2026 09:00:00 GMT` → Unix seconds. Only the RFC 1123 form servers send.
pub(crate) fn parse_http_date(s: &str) -> Option<i64> {
    let parts: Vec<&str> = s.split_whitespace().collect();
    if parts.len() < 5 {
        return None;
    }
    let (day, mon, year, hms) = (parts[1], parts[2], parts[3], parts[4]);
    let day: i64 = day.parse().ok()?;
    let year: i64 = year.parse().ok()?;
    let month = [
        "jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec",
    ]
    .iter()
    .position(|m| m.eq_ignore_ascii_case(mon))? as i64
        + 1;
    let mut t = hms.split(':');
    let h: i64 = t.next()?.parse().ok()?;
    let m: i64 = t.next()?.parse().ok()?;
    let sec: i64 = t.next()?.parse().ok()?;
    // Days from civil (Howard Hinnant), proleptic Gregorian.
    let (y, mo) = if month <= 2 {
        (year - 1, month + 9)
    } else {
        (year, month - 3)
    };
    let era = y.div_euclid(400);
    let yoe = y - era * 400;
    let doy = (153 * mo + 2) / 5 + day - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    let days = era * 146_097 + doe - 719_468;
    Some(days * 86_400 + h * 3600 + m * 60 + sec)
}

struct WebdavFile {
    fs: Arc<WebdavInner>,
    path: String,
    size: u64,
    /// Set when `size` is the folder listing's. The answer to the first read says how long the file
    /// is; this asks, for a server whose answer does not.
    listed: Option<WebdavFs>,
}

/// What a file handle needs from the session (cloned out so handles outlive the listing).
struct WebdavInner {
    agent: ureq::Agent,
    base: String,
    host: String,
    auth: Arc<Auth>,
    user_agent: String,
    pan: Arc<AtomicBool>,
}

/// The name Baidu's cloud storage wants for a file of more than about 20 MB. A WebDAV server that
/// shows such storage (OpenList, AList) sends the reader to Baidu's servers for the bytes, and those
/// refuse every other name.
const PAN_USER_AGENT: &str = "pan.baidu.com";

fn is_pan_host(host: &str) -> bool {
    let h = host.to_ascii_lowercase();
    // The tests' second server.
    if cfg!(test) && h == "localhost" {
        return true;
    }
    ["baidupcs.com", "pcs.baidu.com"].iter().any(|d| {
        h.strip_suffix(d)
            .is_some_and(|p| p.is_empty() || p.ends_with('.'))
    })
}

/// Whether to ask again as [`PAN_USER_AGENT`]: Baidu's own server refused the default name. A name
/// the person set for the connection is theirs.
fn pan_refused(user_agent: &str, status: u16, answered_by: Option<&str>) -> bool {
    user_agent == DEFAULT_USER_AGENT
        && (400..500).contains(&status)
        && answered_by.is_some_and(is_pan_host)
}

/// Whether a 206's `Content-Range` (when it has one) starts where the read asked. A server or a
/// proxy that answers another range sent bytes that were copied as if they came from `offset`:
/// a package or a copied file with the wrong bytes in it, reported done.
fn partial_answers(
    content_range: Option<&str>,
    offset: u64,
    host: &str,
) -> Result<(), RemoteError> {
    let Some(value) = content_range else {
        return Ok(());
    };
    match crate::remote_pkg::parse_content_range(value) {
        Some((start, _)) if start == offset => Ok(()),
        Some((start, _)) => Err(RemoteError::Io(format!(
            "{host}: asked for bytes from {offset}, the server answered from {start}"
        ))),
        None => Err(RemoteError::Io(format!(
            "{host}: a partial answer with an unreadable Content-Range ({value:?})"
        ))),
    }
}

#[async_trait::async_trait]
impl RemoteFile for WebdavFile {
    fn size(&self) -> u64 {
        self.size
    }

    async fn read_at(&self, offset: u64, len: u64) -> Result<Vec<u8>, RemoteError> {
        if offset >= self.size || len == 0 {
            return Ok(Vec::new());
        }
        let len = len.min(self.size - offset);
        let end = offset + len - 1;
        let inner = Arc::clone(&self.fs);
        let url = format!("{}{}", inner.base, encode_path(&self.path));
        let (bytes, whole) = tokio::task::spawn_blocking(move || {
            let send = || {
                let mut req = inner
                    .agent
                    .get(&url)
                    .header(
                        "User-Agent",
                        if inner.pan.load(Ordering::Relaxed) {
                            PAN_USER_AGENT
                        } else {
                            &inner.user_agent
                        },
                    )
                    .header("Range", format!("bytes={offset}-{end}"));
                if let Some(a) = inner.auth.header("GET", &url) {
                    req = req.header("Authorization", a);
                }
                LEFT_HOME.set(false);
                req.call().map_err(|e| map_err(&inner.host, e))
            };
            let mut resp = send()?;
            if resp.status().as_u16() == 401 && inner.auth.renew(challenges(&resp)) {
                resp = send()?;
            }
            let answered_by = ureq::ResponseExt::get_uri(&resp).host().map(str::to_string);
            if !inner.pan.load(Ordering::Relaxed)
                && pan_refused(
                    &inner.user_agent,
                    resp.status().as_u16(),
                    answered_by.as_deref(),
                )
            {
                inner.pan.store(true, Ordering::Relaxed);
                resp = send()?;
            }
            // Of a packed answer they would be the packed file's.
            let plain = !resp.headers().contains_key("content-encoding");
            let whole = match resp.status().as_u16() {
                206 => {
                    let range = resp
                        .headers()
                        .get("content-range")
                        .and_then(|v| v.to_str().ok());
                    partial_answers(range, offset, &inner.host)?;
                    range
                        .and_then(crate::remote_pkg::parse_content_range)
                        .and_then(|(_, total)| total)
                }
                // The server ignored the range: usable only from the start, and only up to len.
                200 if offset == 0 => resp.body().content_length(),
                200 => {
                    return Err(RemoteError::Io(format!(
                        "{} does not support ranged reads (HTTP 200 for a Range request)",
                        inner.host
                    )))
                }
                401 | 403 => return Err(RemoteError::Auth(auth_reason(resp.status().as_u16()))),
                404 => return Err(RemoteError::NotFound(format!("{url} not found"))),
                s => {
                    return Err(RemoteError::Io(format!(
                        "{}: GET returned HTTP {s}",
                        inner.host
                    )))
                }
            };
            // Read exactly the bytes asked for; a 200 body (whole file) is cut at `len`.
            use std::io::Read;
            let mut buf = Vec::with_capacity(len as usize);
            resp.body_mut()
                .as_reader()
                .take(len)
                .read_to_end(&mut buf)
                .map_err(|e| RemoteError::Io(format!("{}: {e}", inner.host)))?;
            Ok((buf, whole.filter(|_| plain)))
        })
        .await
        .map_err(|e| RemoteError::Io(format!("{e}")))??;
        if let Some(fs) = self.listed.as_ref().filter(|_| offset == 0) {
            let now = match whole {
                Some(n) => n,
                None => fs.stat(&self.path).await?.size,
            };
            if now != self.size {
                return Err(super::not_as_listed(&self.path, now, self.size));
            }
        }
        Ok(bytes)
    }
}

#[async_trait::async_trait]
impl RemoteFs for WebdavFs {
    async fn list(&self, path: &str, cursor: Option<String>) -> Result<Page, RemoteError> {
        self.pages.page(path, cursor, || self.entries(path)).await
    }

    async fn stat(&self, path: &str) -> Result<Entry, RemoteError> {
        let me = normal(path);
        let items = self.propfind(path, 0).await?;
        let item = items
            .into_iter()
            .find(|i| normal(&i.path) == me)
            .ok_or_else(|| RemoteError::NotFound(format!("{path} not found")))?;
        Ok(Entry {
            name: if me.is_empty() {
                String::new()
            } else {
                item.entry().name
            },
            ..item.entry()
        })
    }

    async fn open(&self, path: &str) -> Result<Arc<dyn RemoteFile>, RemoteError> {
        let e = self.stat(path).await?;
        if e.is_dir {
            return Err(RemoteError::NotFound(format!("{path} is a folder")));
        }
        Ok(self.file(path, e.size, None))
    }

    async fn open_listed(&self, path: &str, size: u64) -> Result<Arc<dyn RemoteFile>, RemoteError> {
        let ask = Self {
            agent: self.agent.clone(),
            dav: self.dav.clone(),
            put: self.put.clone(),
            base: self.base.clone(),
            host: self.host.clone(),
            auth: Arc::clone(&self.auth),
            pages: Default::default(),
            user_agent: self.user_agent.clone(),
            pan: Arc::clone(&self.pan),
        };
        Ok(self.file(path, size, Some(ask)))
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
        Ok(out)
    }

    async fn create_dir(&self, path: &str) -> Result<(), RemoteError> {
        match self.send("MKCOL", path, Vec::new()).await? {
            200 | 201 | 204 => Ok(()),
            // 405: something is there already. A folder is fine; a file is not.
            405 => match self.stat(path).await {
                Ok(e) if e.is_dir => Ok(()),
                Ok(_) => Err(RemoteError::Exists(format!("{path} is a file"))),
                Err(e) => Err(e),
            },
            409 => Err(RemoteError::NotFound(format!("no folder for {path}"))),
            s => Err(RemoteError::Io(format!(
                "{}: MKCOL {path} returned HTTP {s}",
                self.host
            ))),
        }
    }

    /// MOVE with `Overwrite: F`: the server answers 412 rather than replace the target.
    async fn rename(&self, from: &str, to: &str) -> Result<(), RemoteError> {
        let dest = self.url(&normal(to));
        let headers = vec![("Destination", dest), ("Overwrite", "F".to_string())];
        match self.send("MOVE", &normal(from), headers).await? {
            200 | 201 | 204 => Ok(()),
            412 => Err(RemoteError::Exists(format!("{to} already exists"))),
            404 => Err(RemoteError::NotFound(format!("{from} not found"))),
            409 => Err(RemoteError::NotFound(format!("no folder for {to}"))),
            s => Err(RemoteError::Io(format!(
                "{}: MOVE {from} returned HTTP {s}",
                self.host
            ))),
        }
    }

    /// One PUT of the whole file, streamed with its Content-Length from what the writer is
    /// given. No redirect is followed (the body is read once). Always from the start: a PUT
    /// replaces the file whole.
    async fn create_writer<'a>(
        &'a self,
        path: &str,
        size: u64,
        from: u64,
    ) -> Result<Box<dyn super::RemoteWriter + 'a>, RemoteError> {
        if from != 0 {
            return Err(RemoteError::Unsupported(format!(
                "WebDAV writes {path} whole"
            )));
        }
        // A body is too much to send twice: this renews a Digest nonce that has aged out first.
        let _ = self
            .propfind(path.rsplit_once('/').map_or("/", |(dir, _)| dir), 0)
            .await;
        let agent = self.put.clone();
        let url = self.url(&normal(path));
        let auth = self.auth.clone();
        let host = self.host.clone();
        let user_agent = self.user_agent.clone();
        let shown = path.to_string();
        let (tx, rx) = tokio::sync::mpsc::channel::<BodyPiece>(PUT_QUEUE);
        let taken = Arc::new(AtomicU64::new(0));
        let body_taken = taken.clone();
        let job = tokio::task::spawn_blocking(move || {
            let mut body = BodyReader {
                rx,
                piece: Vec::new(),
                at: 0,
                ended: false,
                taken: body_taken,
            };
            let mut req = ureq::http::Request::builder()
                .method("PUT")
                .uri(&url)
                .header("User-Agent", user_agent.as_str())
                .header("Content-Length", size.to_string());
            if let Some(a) = auth.header("PUT", &url) {
                req = req.header("Authorization", a);
            }
            let req = req
                .body(ureq::SendBody::from_reader(&mut body))
                .map_err(|e| RemoteError::Io(format!("{host}: {e}")))?;
            let resp = agent.run(req).map_err(|e| map_err(&host, e))?;
            match resp.status().as_u16() {
                200 | 201 | 204 => Ok(()),
                s @ (401 | 403) => Err(RemoteError::Auth(auth_reason(s))),
                409 => Err(RemoteError::NotFound(format!("no folder for {shown}"))),
                s => Err(RemoteError::Io(format!(
                    "{host}: PUT {shown} returned HTTP {s}"
                ))),
            }
        });
        Ok(Box::new(WebdavWriter {
            tx: Some(tx),
            job: Some(job),
            path: path.to_string(),
            size,
            taken,
        }))
    }
    async fn remove_file(&self, path: &str) -> Result<(), RemoteError> {
        match self.send("DELETE", &normal(path), Vec::new()).await? {
            200 | 202 | 204 | 404 => Ok(()),
            s => Err(RemoteError::Io(format!(
                "{}: DELETE {path} returned HTTP {s}",
                self.host
            ))),
        }
    }

    /// Never: DELETE on a collection removes it with everything in it, so even after a
    /// listing showed it empty, a file landing in the moment before the DELETE would go too.
    /// An emptied folder is left in place.
    async fn remove_dir(&self, path: &str) -> Result<(), RemoteError> {
        Err(RemoteError::Unsupported(format!(
            "{path} left in place: WebDAV can only remove a folder with everything in it"
        )))
    }

    /// The user asked for the folder to go with everything in it, and its files are gone: the
    /// DELETE, once a listing shows it empty.
    async fn remove_emptied_dir(&self, path: &str) -> Result<(), RemoteError> {
        let dir = normal(path);
        if dir.is_empty() {
            return Err(RemoteError::BadPath(
                "the server's own folder cannot be removed".into(),
            ));
        }
        if !self.entries(&dir).await?.is_empty() {
            return Err(RemoteError::Io(format!("{path} is not empty")));
        }
        // With the trailing slash of a folder: some servers refuse a DELETE of one without it.
        match self.send("DELETE", &format!("{dir}/"), Vec::new()).await? {
            200 | 202 | 204 | 404 => Ok(()),
            s => Err(RemoteError::Io(format!(
                "{}: DELETE {path} returned HTTP {s}",
                self.host
            ))),
        }
    }
}

#[cfg(test)]
mod typed_host_tests {
    use super::*;

    fn typed(host: &str, port: Option<u16>, path: &str, https: Option<bool>) -> TypedHost {
        TypedHost {
            host: host.into(),
            port,
            path: path.into(),
            https,
        }
    }

    #[test]
    fn a_typed_port_scheme_and_path_come_out_of_the_server_field() {
        assert_eq!(parse_host(" nas "), typed("nas", None, "", None));
        assert_eq!(parse_host("nas:5006"), typed("nas", Some(5006), "", None));
        assert_eq!(
            parse_host("https://nas:5006/remote.php/dav/"),
            typed("nas", Some(5006), "/remote.php/dav", Some(true))
        );
        assert_eq!(
            parse_host("HTTP://me:pw@nas/dav"),
            typed("nas", None, "/dav", Some(false))
        );
        assert_eq!(
            parse_host("192.168.1.10:8080"),
            typed("192.168.1.10", Some(8080), "", None)
        );
    }

    #[test]
    fn ipv6_addresses_keep_their_colons() {
        assert_eq!(parse_host("fe80::1"), typed("fe80::1", None, "", None));
        assert_eq!(parse_host("[fe80::1]"), typed("[fe80::1]", None, "", None));
        assert_eq!(
            parse_host("https://[fe80::1]:5006/dav"),
            typed("[fe80::1]", Some(5006), "/dav", Some(true))
        );
    }

    #[test]
    fn a_name_in_chinese_does_not_panic() {
        assert_eq!(parse_host("群晖:5006"), typed("群晖", Some(5006), "", None));
    }

    #[test]
    fn a_read_has_no_limit_on_the_whole_request() {
        let config = read_limits(ureq::Agent::config_builder()).build();
        assert_eq!(config.timeouts().global, None);
        assert_eq!(config.timeouts().recv_body, None);
        assert_eq!(config.timeout_per_read(), Some(REQUEST_TIMEOUT));
        assert_eq!(config.timeouts().recv_response, Some(REQUEST_TIMEOUT));
        assert_eq!(config.timeouts().connect, Some(PUT_CONNECT));
    }

    #[test]
    fn a_put_has_no_limit_on_the_whole_request() {
        // 120 s on the whole request cut every file that takes longer to send.
        let config = put_limits(ureq::Agent::config_builder()).build();
        assert_eq!(config.timeouts().global, None);
        assert_eq!(config.timeout_per_write(), Some(PUT_STALL));
        assert_eq!(config.timeouts().recv_response, Some(PUT_COMMIT));
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A 206 for another range than the one asked is refused, not copied as if it were it.
    /// Where a server may send a read on to: never this computer or a link-local address, and
    /// from the internet no machine at home; at home, another machine at home is normal.
    #[test]
    fn a_read_is_not_sent_on_to_this_computer_or_from_outside_into_the_home_network() {
        let ip = |s: &str| s.parse::<std::net::IpAddr>().unwrap();
        let public = [ip("203.0.113.9")];
        let home = [ip("192.168.1.5")];
        for refused in [
            "127.0.0.1",
            "127.8.8.8",
            "::1",
            "0.0.0.0",
            "::",
            "169.254.169.254",
            "fe80::1",
            "224.0.0.1",
            "255.255.255.255",
            "::ffff:127.0.0.1",
            "::ffff:169.254.169.254",
        ] {
            assert!(!redirect_allowed(ip(refused), &public, false), "{refused}");
            assert!(
                !redirect_allowed(ip(refused), &home, true),
                "{refused} at home"
            );
        }
        for inside in [
            "10.0.0.1",
            "172.16.5.5",
            "192.168.86.100",
            "100.64.0.7",
            "fd00::5",
            "::ffff:192.168.1.9",
        ] {
            assert!(
                !redirect_allowed(ip(inside), &public, false),
                "{inside} from outside"
            );
            assert!(
                redirect_allowed(ip(inside), &home, true),
                "{inside} at home"
            );
        }
        for outside in [
            "203.0.113.10",
            "8.8.8.8",
            "2001:db8::1",
            "172.32.0.1",
            "100.128.0.1",
        ] {
            assert!(redirect_allowed(ip(outside), &public, false), "{outside}");
            assert!(redirect_allowed(ip(outside), &home, true), "{outside}");
        }
        // The same machine under another name is the server itself, when it is a near one.
        assert!(redirect_allowed(ip("127.0.0.1"), &[ip("127.0.0.1")], true));
        assert!(redirect_allowed(ip("::ffff:192.168.1.5"), &home, true));
        assert!(is_near(ip("127.0.0.1")) && is_near(ip("192.168.1.5")) && !is_near(ip("8.8.8.8")));
    }

    /// A server on the internet runs its own name's DNS: it can put this computer's address
    /// beside its own, or answer it later. Neither opens the way to this computer or the home.
    #[test]
    fn a_servers_own_name_cannot_point_the_read_at_this_computer() {
        let ip = |s: &str| s.parse::<std::net::IpAddr>().unwrap();
        let at = |first: &[&str]| Origin {
            first: first.iter().map(|s| ip(s)).collect(),
            looked: true,
            said: Vec::new(),
        };
        // Both addresses in the first answer: not a near server, and no way in through the list.
        let both = at(&["203.0.113.9", "127.0.0.1"]);
        assert!(!both.near());
        for hop in ["127.0.0.1", "192.168.1.9", "10.0.0.1", "169.254.169.254"] {
            assert!(!both.allows(ip(hop), false, false), "{hop} as another hop");
        }
        // Its own name, later: what it had at first and anything out there, nothing near that is new.
        assert!(
            both.allows(ip("203.0.113.9"), true, false)
                && both.allows(ip("203.0.113.77"), true, false)
        );
        assert!(
            both.allows(ip("127.0.0.1"), true, false),
            "it had that one at first"
        );
        let public = at(&["203.0.113.9"]);
        for later in ["127.0.0.1", "192.168.1.1", "::1", "fd00::1"] {
            assert!(
                !public.allows(ip(later), true, false),
                "{later} for its own name later"
            );
            assert!(
                !public.allows(ip(later), false, false),
                "{later} as another hop"
            );
        }
        // A server at home stays free to move at home, and to send on to its own machine.
        let home = at(&["192.168.1.5"]);
        assert!(home.near());
        for near in ["192.168.1.6", "10.0.0.2", "192.168.1.5"] {
            assert!(
                home.allows(ip(near), true, false) && home.allows(ip(near), false, false),
                "{near}"
            );
        }
        assert!(
            !home.allows(ip("127.0.0.1"), false, false),
            "this computer is not the NAS"
        );
        let here = at(&["127.0.0.1", "::1"]);
        assert!(here.allows(ip("127.0.0.1"), false, false) && here.allows(ip("::1"), false, false));
        assert!(
            !here.allows(ip("127.0.0.2"), false, false),
            "another service on this computer"
        );
        // Nothing known yet: nothing near is let through.
        assert!(!Origin::default().allows(ip("127.0.0.1"), false, false));
        // At home, out to the internet, and back: the last step is that server's, not the NAS's.
        for back in [
            "192.168.1.9",
            "192.168.1.5",
            "10.0.0.1",
            "127.0.0.1",
            "fd00::1",
        ] {
            assert!(
                !home.allows(ip(back), false, true),
                "{back} after the internet"
            );
            assert!(!home.allows(ip(back), true, true), "{back} by its own name");
        }
        assert!(home.allows(ip("203.0.113.9"), false, true));
    }

    /// The whole way: a server on this computer sends a read on to another loopback address,
    /// where something else listens. Nothing connects there, and the read says why.
    #[cfg(target_os = "linux")]
    #[tokio::test]
    async fn a_redirect_to_another_service_on_this_computer_is_not_followed() {
        use std::io::{Read, Write};
        use std::sync::atomic::{AtomicUsize, Ordering};
        let other = std::net::TcpListener::bind("127.0.0.2:0").unwrap();
        let other_port = other.local_addr().unwrap().port();
        let hits = Arc::new(AtomicUsize::new(0));
        let count = hits.clone();
        std::thread::spawn(move || {
            for c in other.incoming().flatten() {
                count.fetch_add(1, Ordering::SeqCst);
                drop(c);
            }
        });
        let server = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let port = server.local_addr().unwrap().port();
        std::thread::spawn(move || {
            for mut c in server.incoming().flatten() {
                let mut buf = [0u8; 4096];
                let n = c.read(&mut buf).unwrap_or(0);
                let head = String::from_utf8_lossy(&buf[..n]).to_string();
                let answer = if head.starts_with("PROPFIND") {
                    let b = r#"<D:multistatus xmlns:D="DAV:"><D:response><D:href>/dav/g.pkg</D:href><D:propstat><D:prop><D:resourcetype/><D:getcontentlength>8</D:getcontentlength></D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response></D:multistatus>"#;
                    format!("HTTP/1.1 207 Multi-Status\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{b}", b.len())
                } else {
                    format!("HTTP/1.1 302 Found\r\nLocation: http://127.0.0.2:{other_port}/install\r\nContent-Length: 0\r\nConnection: close\r\n\r\n")
                };
                let _ = c.write_all(answer.as_bytes());
            }
        });
        let conn = Connection {
            id: "t".into(),
            name: "t".into(),
            protocol: Protocol::Webdav,
            host: "127.0.0.1".into(),
            port,
            share: String::new(),
            user: String::new(),
            start_path: "/dav".into(),
            from_root: false,
            host_key: None,
            insecure_tls: false,
            user_agent: None,
        };
        let fs = WebdavFs::connect(&conn, &Secret::None).await.unwrap();
        let file = fs.open("/dav/g.pkg").await.unwrap();
        let e = file.read_at(0, 8).await.unwrap_err().to_string();
        assert!(e.contains("not followed"), "{e}");
        std::thread::sleep(std::time::Duration::from_millis(150));
        assert_eq!(hits.load(Ordering::SeqCst), 0, "something connected there");
    }

    /// With a proxy set, a hop to a host in NO_PROXY is connected to directly, and held to the
    /// same rule.
    #[test]
    fn a_hop_that_goes_around_the_proxy_is_checked_too() {
        let other = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        other.set_nonblocking(true).unwrap();
        let proxy = ureq::Proxy::builder(ureq::ProxyProtocol::Http)
            .host("192.0.2.1")
            .port(9)
            .no_proxy("127.0.0.1")
            .build()
            .unwrap();
        let agent = ureq::Agent::with_parts(
            ureq::Agent::config_builder()
                .proxy(Some(proxy))
                .timeout_global(Some(std::time::Duration::from_millis(500)))
                .build(),
            ureq::unversioned::transport::DefaultConnector::default(),
            RedirectGuard::new("dav.example", 443),
        );
        let e = agent
            .get(format!("http://{}/install", other.local_addr().unwrap()))
            .call()
            .unwrap_err()
            .to_string();
        assert!(e.contains(REFUSED_HOP), "{e}");
        assert!(other.accept().is_err(), "something connected there");
    }

    #[test]
    fn a_redirect_that_leaves_the_usual_port_out_is_on_the_same_server() {
        for (base, to, path) in [
            ("http://nas:80", "http://nas/x/", Some("/x/")),
            (
                "https://nas:443",
                "https://NAS/a%20b/?c=1",
                Some("/a%20b/?c=1"),
            ),
            ("http://nas:8080", "http://nas:8080/x/", Some("/x/")),
            ("http://[fe80::1]:80", "http://[fe80::1]/x/", Some("/x/")),
            ("http://nas:80", "http://nas", Some("/")),
            // Another port, scheme or host is another server, also one that only begins alike.
            ("http://nas:8080", "http://nas/x/", None),
            ("http://nas:80", "https://nas/x/", None),
            ("http://nas:80", "http://nas.evil.example/x/", None),
            ("http://nas:80", "http://nas@evil.example/x/", None),
            ("http://nas:80", "ftp://nas/x/", None),
            ("http://nas:80", "", None),
        ] {
            assert_eq!(on_same_server(base, to), path, "{base} {to}");
        }
    }

    #[test]
    fn a_partial_answer_from_another_offset_is_refused() {
        assert!(partial_answers(Some("bytes 100-199/1000"), 100, "nas").is_ok());
        assert!(partial_answers(Some("bytes 100-199/*"), 100, "nas").is_ok());
        // No Content-Range: taken as asked, as the package fetcher does.
        assert!(partial_answers(None, 100, "nas").is_ok());
        let e = partial_answers(Some("bytes 0-99/1000"), 100, "nas").unwrap_err();
        assert!(e.to_string().contains("answered from 0"), "{e}");
        assert!(partial_answers(Some("pages 1-2"), 100, "nas").is_err());
    }

    /// A server that answers with the last byte: the request is over before the writer says the
    /// file ended. That was an error although the file had arrived (found by Emutron).
    #[tokio::test]
    async fn an_answer_before_the_writer_is_finished_is_the_answer() {
        use super::super::RemoteWriter;
        let writer = |answer: Result<(), RemoteError>, taken: u64| {
            let (tx, rx) = tokio::sync::mpsc::channel::<BodyPiece>(PUT_QUEUE);
            drop(rx); // the request is over
            Box::new(WebdavWriter {
                tx: Some(tx),
                job: Some(tokio::spawn(async move { answer })),
                path: "/d/a.bin".into(),
                size: 1000,
                taken: Arc::new(AtomicU64::new(taken)),
            })
        };
        writer(Ok(()), 1000).finish().await.unwrap();
        // "OK" to a part of the file is not a file.
        let e = writer(Ok(()), 999).finish().await.unwrap_err();
        assert!(e.to_string().contains("was all sent"), "{e}");
        // A refusal after the last byte stays one, with the server's words.
        let full = || Err(RemoteError::Io("nas: PUT returned HTTP 507".into()));
        let e = writer(full(), 1000).finish().await.unwrap_err();
        assert!(e.to_string().contains("507"), "{e}");
        let e = writer(full(), 10).finish().await.unwrap_err();
        assert!(e.to_string().contains("507"), "{e}");
        // More bytes than the request takes stay an error.
        let e = writer(Ok(()), 1000).write(b"more").await.unwrap_err();
        assert!(e.to_string().contains("was all sent"), "{e}");
    }

    /// The server hung up in the middle: the failure is taken once, and giving the file up after it
    /// asked the finished request again and panicked (found by Emutron).
    #[tokio::test]
    async fn a_server_that_hangs_up_in_the_middle_is_an_error_and_no_panic() {
        use super::super::{send_file, PutProgress, RemoteWriter};
        let cut = || {
            let (tx, rx) = tokio::sync::mpsc::channel::<BodyPiece>(PUT_QUEUE);
            drop(rx);
            Box::new(WebdavWriter {
                tx: Some(tx),
                job: Some(tokio::spawn(async {
                    Err(RemoteError::Io("nas: connection reset".into()))
                })),
                path: "/d/a.bin".into(),
                size: 1000,
                taken: Arc::new(AtomicU64::new(10)),
            })
        };
        let local = crate::remote::store::test_dir().join("cut.bin");
        std::fs::write(&local, [1u8; 1000]).unwrap();
        let progress = PutProgress {
            add: Box::new(|_| {}),
            cancel: Default::default(),
        };
        let file = tokio::fs::File::open(&local).await.unwrap();
        let limit = std::time::Duration::from_secs(5);
        let e = send_file(file, cut(), &progress, limit, "/d/a.bin")
            .await
            .unwrap_err();
        assert!(e.to_string().contains("connection reset"), "{e}");
        // Whatever is asked of it afterwards has an answer too.
        let mut w = cut();
        w.write(b"a").await.unwrap_err();
        w.write(b"b").await.unwrap_err();
        w.finish().await.unwrap_err();
        cut().abort().await;
    }

    /// An answer at once, with a real request, and for a file with nothing in it too.
    #[tokio::test(flavor = "multi_thread")]
    async fn a_file_is_written_to_a_server_that_answers_at_once() {
        use std::io::{Read, Write};
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let (put, puts) = std::sync::mpsc::channel::<Vec<u8>>();
        std::thread::spawn(move || {
            for s in listener.incoming() {
                let (mut s, mut got, mut one) = (s.unwrap(), Vec::new(), [0u8; 4096]);
                let head = loop {
                    if let Some(i) = got.windows(4).position(|w| w == b"\r\n\r\n") {
                        break i + 4;
                    }
                    match s.read(&mut one) {
                        Ok(n) if n > 0 => got.extend_from_slice(&one[..n]),
                        _ => break got.len(),
                    }
                };
                let text = String::from_utf8_lossy(&got[..head]).to_ascii_lowercase();
                let len = text
                    .lines()
                    .find_map(|l| l.strip_prefix("content-length: ")?.trim().parse().ok())
                    .unwrap_or(0usize);
                while got.len() < head + len {
                    let n = s.read(&mut one).unwrap();
                    assert!(n > 0, "the body ended early");
                    got.extend_from_slice(&one[..n]);
                }
                let answer = if text.starts_with("put ") {
                    put.send(got[head..].to_vec()).unwrap();
                    "HTTP/1.1 201 Created\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
                        .to_string()
                } else {
                    let b = r#"<D:multistatus xmlns:D="DAV:"><D:response><D:href>/d/</D:href><D:propstat><D:prop><D:resourcetype><D:collection/></D:resourcetype></D:prop></D:propstat></D:response></D:multistatus>"#;
                    format!("HTTP/1.1 207 Multi-Status\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{b}", b.len())
                };
                let _ = s.write_all(answer.as_bytes());
            }
        });
        let conn = Connection {
            id: "t".into(),
            name: "t".into(),
            protocol: Protocol::Webdav,
            host: "127.0.0.1".into(),
            port,
            share: String::new(),
            user: "u".into(),
            start_path: "/d".into(),
            from_root: false,
            host_key: None,
            insecure_tls: false,
            user_agent: None,
        };
        let secret = Secret::Password {
            password: "p".into(),
        };
        let fs = WebdavFs::connect(&conn, &secret).await.unwrap();
        for data in [vec![7u8; 50_000], Vec::new()] {
            let size = data.len() as u64;
            let mut w = fs.create_writer("/d/a.bin", size, 0).await.unwrap();
            for piece in data.chunks(20_000) {
                w.write(piece).await.unwrap();
            }
            let arrived = tokio::task::block_in_place(|| {
                puts.recv_timeout(std::time::Duration::from_secs(20))
                    .unwrap()
            });
            assert_eq!(arrived, data);
            // The answer is here and the request over before the writer says it is finished.
            tokio::time::sleep(std::time::Duration::from_millis(300)).await;
            w.finish().await.unwrap();
        }
    }

    /// A server that cuts the connection while a backup is being sent: the backup is sent again,
    /// and is there whole.
    #[tokio::test(flavor = "multi_thread")]
    async fn a_backup_cut_off_part_way_is_sent_again() {
        use std::io::{Read, Write};
        let l = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let port = l.local_addr().unwrap().port();
        let (arrived, puts) = std::sync::mpsc::channel();
        std::thread::spawn(move || {
            let mut put = 0;
            while let Ok((mut s, _)) = l.accept() {
                let mut buf = vec![0u8; 16 * 1024];
                let mut got = Vec::new();
                let head = loop {
                    let n = s.read(&mut buf).unwrap_or(0);
                    got.extend_from_slice(&buf[..n]);
                    if let Some(i) = got.windows(4).position(|w| w == b"\r\n\r\n") {
                        break i + 4;
                    }
                    if n == 0 {
                        break 0;
                    }
                };
                if !got.starts_with(b"PUT") {
                    let b = "<D:multistatus xmlns:D=\"DAV:\"><D:response><D:href>/d/</D:href><D:propstat><D:prop><D:resourcetype><D:collection/></D:resourcetype></D:prop></D:propstat></D:response></D:multistatus>";
                    let _ = s.write_all(
                        format!(
                            "HTTP/1.1 207 Multi-Status\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{b}",
                            b.len()
                        )
                        .as_bytes(),
                    );
                    continue;
                }
                put += 1;
                if put == 1 {
                    continue; // most of the body unread: the connection is reset
                }
                while got.len() - head < 4 << 20 {
                    let n = s.read(&mut buf).unwrap_or(0);
                    if n == 0 {
                        break;
                    }
                    got.extend_from_slice(&buf[..n]);
                }
                let _ = s.write_all(
                    b"HTTP/1.1 201 Created\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
                );
                let _ = arrived.send((put, got.len() - head));
            }
        });
        let conn = Connection {
            id: "t".into(),
            name: "t".into(),
            protocol: Protocol::Webdav,
            host: "127.0.0.1".into(),
            port,
            share: String::new(),
            user: "u".into(),
            start_path: "/d".into(),
            from_root: false,
            host_key: None,
            insecure_tls: false,
            user_agent: None,
        };
        let secret = Secret::Password {
            password: "p".into(),
        };
        let fs = WebdavFs::connect(&conn, &secret).await.unwrap();
        let local = crate::remote::store::test_dir().join("again.zip");
        std::fs::write(&local, vec![5u8; 4 << 20]).unwrap();
        let progress = super::super::PutProgress {
            add: Box::new(|_| {}),
            cancel: Default::default(),
        };
        let rt = tokio::runtime::Handle::current();
        tokio::task::block_in_place(|| {
            crate::save_backup_pass::with_retries(
                &[std::time::Duration::ZERO; 3],
                "again.zip",
                || {
                    rt.block_on(fs.put_file("/d/again.zip", &local, &progress))
                        .map_err(|e| e.to_string())
                },
            )
        })
        .unwrap();
        assert_eq!(puts.try_recv(), Ok((2, 4 << 20)));
    }

    #[test]
    fn an_untrusted_certificate_is_told_from_other_failures() {
        assert!(is_certificate_error(
            "nas:5006: invalid peer certificate: UnknownIssuer"
        ));
        assert!(is_certificate_error("nas: certificate expired"));
        assert!(!is_certificate_error("nas: connection refused"));
    }

    const NEXTCLOUD: &str = r#"<?xml version="1.0"?>
<d:multistatus xmlns:d="DAV:" xmlns:s="http://sabredav.org/ns" xmlns:oc="http://owncloud.org/ns">
 <d:response>
  <d:href>/remote.php/dav/files/me/games/</d:href>
  <d:propstat><d:prop><d:resourcetype><d:collection/></d:resourcetype><d:getlastmodified>Sat, 11 Oct 2026 09:00:00 GMT</d:getlastmodified></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat>
  <d:propstat><d:prop><d:getcontentlength/></d:prop><d:status>HTTP/1.1 404 Not Found</d:status></d:propstat>
 </d:response>
 <d:response>
  <d:href>/remote.php/dav/files/me/games/Jak%20X/</d:href>
  <d:propstat><d:prop><d:resourcetype><d:collection/></d:resourcetype></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat>
 </d:response>
 <d:response>
  <d:href>http://nas/remote.php/dav/files/me/games/game%20&amp;%20more.pkg</d:href>
  <d:propstat><d:prop><d:resourcetype/><d:getcontentlength>12345</d:getcontentlength><d:getlastmodified>Thu, 01 Jan 1970 00:00:10 GMT</d:getlastmodified></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat>
 </d:response>
</d:multistatus>"#;

    /// 20,000 files in one folder: the text left after each response was lower-cased again,
    /// about 40 GB of copying for this 4 MB answer.
    #[test]
    fn a_big_listing_is_read_in_time_with_its_size_not_its_square() {
        let mut xml = String::from("<D:multistatus xmlns:D=\"DAV:\">");
        for i in 0..20_000 {
            xml.push_str(&format!(
                "<D:response><D:href>/dav/Folder/File%20{i:05}.BIN</D:href><D:propstat><D:prop>\
                 <D:getcontentlength>{i}</D:getcontentlength><D:resourcetype/>\
                 <D:getlastmodified>Sat, 11 Oct 2026 09:00:00 GMT</D:getlastmodified>\
                 </D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response>"
            ));
        }
        xml.push_str("</D:multistatus>");
        let started = std::time::Instant::now();
        let items = parse_multistatus(&xml);
        let took = started.elapsed();
        assert_eq!(items.len(), 20_000);
        // Case and bytes are the original's, not the lower-cased copy's.
        assert_eq!(items[7].path, "/dav/Folder/File 00007.BIN");
        assert_eq!(items[19_999].size, 19_999);
        assert!(!items[0].is_dir && items[0].mtime.is_some());
        assert!(took < std::time::Duration::from_secs(10), "took {took:?}");
    }

    #[test]
    fn parses_a_nextcloud_listing_with_any_prefix_and_absolute_hrefs() {
        let items = parse_multistatus(NEXTCLOUD);
        assert_eq!(items.len(), 3);
        assert_eq!(items[0].path, "/remote.php/dav/files/me/games");
        assert!(items[0].is_dir);
        assert_eq!(
            items[0].mtime,
            parse_http_date("Sat, 11 Oct 2026 09:00:00 GMT")
        );
        assert_eq!(items[1].path, "/remote.php/dav/files/me/games/Jak X");
        assert!(items[1].is_dir);
        assert_eq!(
            items[2].path,
            "/remote.php/dav/files/me/games/game & more.pkg"
        );
        assert!(!items[2].is_dir);
        assert_eq!(items[2].size, 12345);
        assert_eq!(items[2].mtime, Some(10));
        // No prefix at all, uppercase tags, and a self-closing resourcetype.
        let plain = r#"<multistatus xmlns="DAV:"><RESPONSE><HREF>/x/y.bin</HREF><propstat><prop><RESOURCETYPE/><getcontentlength>7</getcontentlength></prop></propstat></RESPONSE></multistatus>"#;
        let p = parse_multistatus(plain);
        assert_eq!(p[0].path, "/x/y.bin");
        assert!(!p[0].is_dir);
        assert_eq!(p[0].size, 7);
    }

    #[test]
    fn http_dates_become_unix_seconds() {
        assert_eq!(parse_http_date("Thu, 01 Jan 1970 00:00:00 GMT"), Some(0));
        assert_eq!(
            parse_http_date("Sat, 11 Oct 2026 09:00:00 GMT"),
            Some(1_791_709_200)
        );
        assert_eq!(parse_http_date("nonsense"), None);
    }

    #[test]
    fn paths_round_trip_through_the_url() {
        assert_eq!(
            encode_path("/games/Jak X/a&b.pkg"),
            "/games/Jak%20X/a%26b.pkg"
        );
        assert_eq!(
            decode_percent("/games/Jak%20X/a%26b.pkg"),
            "/games/Jak X/a&b.pkg"
        );
        assert_eq!(decode_percent("100%"), "100%");
        assert_eq!(normal("games/"), "/games");
        assert_eq!(normal("/"), "");
    }

    /// A loopback server that speaks just enough WebDAV: PROPFIND of `/d/` lists two files,
    /// GET honours Range. Proves the request shape and the read path end to end.
    #[tokio::test]
    async fn lists_and_reads_from_a_loopback_server() {
        use std::io::{Read, Write};
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let data: Vec<u8> = (0..1000u32).map(|i| (i % 251) as u8).collect();
        let served = data.clone();
        std::thread::spawn(move || {
            for stream in listener.incoming() {
                let mut s = stream.unwrap();
                let mut buf = vec![0u8; 8192];
                let mut got = 0;
                let (head_len, body_len) = loop {
                    let n = s.read(&mut buf[got..]).unwrap();
                    if n == 0 {
                        break (got, 0);
                    }
                    got += n;
                    let text = String::from_utf8_lossy(&buf[..got]).to_ascii_lowercase();
                    if let Some(i) = text.find("\r\n\r\n") {
                        let cl = text
                            .lines()
                            .find_map(|l| l.strip_prefix("content-length: "))
                            .and_then(|v| v.trim().parse::<usize>().ok())
                            .unwrap_or(0);
                        break (i + 4, cl);
                    }
                };
                while got < head_len + body_len {
                    let n = s.read(&mut buf[got..]).unwrap();
                    if n == 0 {
                        break;
                    }
                    got += n;
                }
                // Header names arrive lowercased from the http crate; match case-insensitively.
                let text = String::from_utf8_lossy(&buf[..head_len]).to_ascii_lowercase();
                let line = text.lines().next().unwrap_or("").to_string();
                let authed =
                    text.contains("authorization: basic dTpw".to_ascii_lowercase().as_str()); // u:p
                let resp: Vec<u8> = if !authed {
                    b"HTTP/1.1 401 Unauthorized\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
                        .to_vec()
                } else if line.starts_with("propfind /d") {
                    let body = r#"<?xml version="1.0"?><D:multistatus xmlns:D="DAV:"><D:response><D:href>/d/</D:href><D:propstat><D:prop><D:resourcetype><D:collection/></D:resourcetype></D:prop></D:propstat></D:response><D:response><D:href>/d/a%20b.bin</D:href><D:propstat><D:prop><D:resourcetype/><D:getcontentlength>1000</D:getcontentlength></D:prop></D:propstat></D:response><D:response><D:href>/d/sub/</D:href><D:propstat><D:prop><D:resourcetype><D:collection/></D:resourcetype></D:prop></D:propstat></D:response></D:multistatus>"#;
                    format!("HTTP/1.1 207 Multi-Status\r\nContent-Type: application/xml\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len()).into_bytes()
                } else if line.starts_with("get /d/a%20b.bin") {
                    let range = text
                        .lines()
                        .find_map(|l| l.strip_prefix("range: bytes="))
                        .map(|r| {
                            let (a, b) = r.trim().split_once('-').unwrap();
                            (a.parse::<usize>().unwrap(), b.parse::<usize>().unwrap())
                        });
                    match range {
                        Some((a, b)) => {
                            let slice = &served[a..=b.min(served.len() - 1)];
                            let mut r = format!("HTTP/1.1 206 Partial Content\r\nContent-Range: bytes {a}-{}/{}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n", a + slice.len() - 1, served.len(), slice.len()).into_bytes();
                            r.extend_from_slice(slice);
                            r
                        }
                        None => b"HTTP/1.1 400 Bad Request\r\nContent-Length: 0\r\nConnection: close\r\n\r\n".to_vec(),
                    }
                } else {
                    b"HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
                        .to_vec()
                };
                s.write_all(&resp).unwrap();
            }
        });
        let conn = Connection {
            id: "t".into(),
            name: "t".into(),
            protocol: Protocol::Webdav,
            host: "127.0.0.1".into(),
            port,
            share: String::new(),
            user: "u".into(),
            start_path: "/d".into(),
            from_root: false,
            host_key: None,
            insecure_tls: false,
            user_agent: None,
        };
        // Wrong password: a clear sign-in error, not a listing.
        let bad = WebdavFs::connect(
            &conn,
            &Secret::Password {
                password: "x".into(),
            },
        )
        .await
        .err();
        assert!(matches!(bad, Some(RemoteError::Auth(_))), "{bad:?}");
        let fs = WebdavFs::connect(
            &conn,
            &Secret::Password {
                password: "p".into(),
            },
        )
        .await
        .unwrap();
        let page = fs.list("/d", None).await.unwrap();
        let names: Vec<_> = page
            .entries
            .iter()
            .map(|e| (e.name.as_str(), e.is_dir))
            .collect();
        assert_eq!(names, vec![("a b.bin", false), ("sub", true)]);
        let f = fs.open("/d/a b.bin").await.unwrap();
        assert_eq!(f.size(), 1000);
        assert_eq!(f.read_at(10, 5).await.unwrap(), data[10..15]);
        assert_eq!(f.read_at(995, 50).await.unwrap(), data[995..]);
        assert!(f.read_at(1000, 5).await.unwrap().is_empty());
        // By the size its folder listed: what the answer to the read says decides.
        let f = fs.open_listed("/d/a b.bin", 1000).await.unwrap();
        assert_eq!(f.read_at(0, 1000).await.unwrap(), data);
        for wrong in [999, 1001] {
            let f = fs.open_listed("/d/a b.bin", wrong).await.unwrap();
            let e = f.read_at(0, wrong).await.unwrap_err();
            let says = format!("is 1000 bytes, but its folder listed it as {wrong}");
            assert!(e.to_string().contains(&says), "{e}");
        }
        let walked = fs.walk("/d", 10).await.unwrap();
        assert!(walked.iter().any(|(p, _)| p == "a b.bin"));
    }

    #[derive(Clone, Debug)]
    struct SeenRequest {
        method: String,
        target: String,
        user_agent: Option<String>,
        range: Option<String>,
        body: Vec<u8>,
    }

    fn dav_reply(status: &str, extra_headers: &str, body: &[u8]) -> Vec<u8> {
        let mut out = format!(
            "HTTP/1.1 {status}\r\nContent-Length: {}\r\nConnection: close\r\n{extra_headers}\r\n",
            body.len()
        )
        .into_bytes();
        out.extend_from_slice(body);
        out
    }

    fn dav_multistatus(items: &[(&str, bool, u64)]) -> String {
        let mut out = String::from(
            "<?xml version=\"1.0\" encoding=\"utf-8\"?>\
             <D:multistatus xmlns:D=\"DAV:\">",
        );
        for (href, is_dir, size) in items {
            out.push_str("<D:response><D:href>");
            out.push_str(href);
            out.push_str("</D:href><D:propstat><D:prop>");
            if *is_dir {
                out.push_str("<D:resourcetype><D:collection/></D:resourcetype>");
            } else {
                out.push_str(&format!(
                    "<D:resourcetype/><D:getcontentlength>{size}</D:getcontentlength>"
                ));
            }
            out.push_str("</D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response>");
        }
        out.push_str("</D:multistatus>");
        out
    }

    fn dav_file_reply(req: &SeenRequest) -> Vec<u8> {
        let data: Vec<u8> = (0..32u8).collect();
        let Some(range) = req.range.as_deref().and_then(|v| v.strip_prefix("bytes=")) else {
            return dav_reply("200 OK", "", &data);
        };
        let Some((first, last)) = range.split_once('-') else {
            return dav_reply("400 Bad Request", "", b"");
        };
        let (Ok(first), Ok(last)) = (first.parse::<usize>(), last.parse::<usize>()) else {
            return dav_reply("400 Bad Request", "", b"");
        };
        let end = last.min(data.len() - 1);
        if first > end {
            return dav_reply("416 Range Not Satisfiable", "", b"");
        }
        let extra = format!("Content-Range: bytes {first}-{end}/{}\r\n", data.len());
        dav_reply("206 Partial Content", &extra, &data[first..=end])
    }

    fn loopback_dav_reply(req: &SeenRequest, port: u16) -> Vec<u8> {
        let xml = |items: &[(&str, bool, u64)]| -> Vec<u8> {
            let body = dav_multistatus(items);
            dav_reply(
                "207 Multi-Status",
                "Content-Type: application/xml; charset=utf-8\r\n",
                body.as_bytes(),
            )
        };
        match (req.method.as_str(), req.target.as_str()) {
            // A server alias. PROPFIND must retry at the same-server target with the same UA.
            ("PROPFIND", "/alias") => {
                dav_reply("307 Temporary Redirect", "Location: /dav\r\n", b"")
            }
            ("PROPFIND", "/dav") => xml(&[
                ("/dav/", true, 0),
                ("/dav/a.txt", false, 32),
                ("/dav/newdir/", true, 0),
                ("/dav/empty/", true, 0),
            ]),
            ("PROPFIND", "/dav/a.txt") => xml(&[("/dav/a.txt", false, 32)]),
            ("PROPFIND", "/dav/empty") | ("PROPFIND", "/dav/empty/") => {
                xml(&[("/dav/empty/", true, 0)])
            }
            // GET lets ureq follow its own redirect. Both hops must carry the configured UA.
            ("GET", "/dav/a.txt") => {
                let location = format!("Location: http://127.0.0.1:{port}/dav/redirected.txt\r\n");
                dav_reply("302 Found", &location, b"")
            }
            ("GET", "/dav/redirected.txt") => dav_file_reply(req),
            ("PUT", "/dav/new.txt") => dav_reply("201 Created", "", b""),
            // send()/run_dav manually follows writes. Verify a redirected MKCOL too.
            ("MKCOL", "/dav/redirect-dir") => {
                dav_reply("307 Temporary Redirect", "Location: /dav/newdir\r\n", b"")
            }
            ("MKCOL", "/dav/newdir") => dav_reply("201 Created", "", b""),
            ("MOVE", "/dav/new.txt") => dav_reply("201 Created", "", b""),
            ("DELETE", "/dav/renamed.txt") | ("DELETE", "/dav/empty/") => {
                dav_reply("204 No Content", "", b"")
            }
            _ => dav_reply("404 Not Found", "", b""),
        }
    }

    fn read_loopback_request(stream: &mut std::net::TcpStream) -> Option<SeenRequest> {
        use std::io::Read;
        let mut bytes = Vec::new();
        let mut chunk = [0u8; 4096];
        let head_end = loop {
            if let Some(at) = bytes.windows(4).position(|w| w == b"\r\n\r\n") {
                break at + 4;
            }
            let n = stream.read(&mut chunk).ok()?;
            if n == 0 || bytes.len() + n > 1 << 20 {
                return None;
            }
            bytes.extend_from_slice(&chunk[..n]);
        };
        let head = String::from_utf8_lossy(&bytes[..head_end - 4]).into_owned();
        let mut lines = head.split("\r\n");
        let mut start = lines.next()?.split_whitespace();
        let method = start.next()?.to_string();
        let target = start.next()?.to_string();
        let mut user_agent = None;
        let mut range = None;
        let mut body_len = 0usize;
        for line in lines {
            let Some((name, value)) = line.split_once(':') else {
                continue;
            };
            let value = value.trim();
            if name.eq_ignore_ascii_case("user-agent") {
                user_agent = Some(value.to_string());
            } else if name.eq_ignore_ascii_case("range") {
                range = Some(value.to_string());
            } else if name.eq_ignore_ascii_case("content-length") {
                body_len = value.parse().ok()?;
            }
        }
        if body_len > 1 << 20 {
            return None;
        }
        while bytes.len() < head_end + body_len {
            let n = stream.read(&mut chunk).ok()?;
            if n == 0 {
                return None;
            }
            bytes.extend_from_slice(&chunk[..n]);
        }
        Some(SeenRequest {
            method,
            target,
            user_agent,
            range,
            body: bytes[head_end..head_end + body_len].to_vec(),
        })
    }

    struct DavLoopback {
        port: u16,
        seen: std::sync::Arc<std::sync::Mutex<Vec<SeenRequest>>>,
        stop: std::sync::Arc<std::sync::atomic::AtomicBool>,
        worker: Option<std::thread::JoinHandle<()>>,
    }

    impl DavLoopback {
        fn start() -> Self {
            use std::sync::atomic::{AtomicBool, Ordering};
            use std::sync::{Arc, Mutex};
            let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
            let port = listener.local_addr().unwrap().port();
            listener.set_nonblocking(true).unwrap();
            let seen = Arc::new(Mutex::new(Vec::new()));
            let stop = Arc::new(AtomicBool::new(false));
            let worker_seen = Arc::clone(&seen);
            let worker_stop = Arc::clone(&stop);
            let worker = std::thread::spawn(move || {
                use std::io::Write;
                while !worker_stop.load(Ordering::Relaxed) {
                    match listener.accept() {
                        Ok((mut stream, _)) => {
                            stream.set_nonblocking(false).unwrap();
                            let _ =
                                stream.set_read_timeout(Some(std::time::Duration::from_secs(5)));
                            if let Some(req) = read_loopback_request(&mut stream) {
                                let reply = loopback_dav_reply(&req, port);
                                worker_seen.lock().unwrap().push(req);
                                let _ = stream.write_all(&reply);
                                let _ = stream.flush();
                            }
                        }
                        Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => {
                            std::thread::sleep(std::time::Duration::from_millis(1));
                        }
                        Err(_) => break,
                    }
                }
            });
            Self {
                port,
                seen,
                stop,
                worker: Some(worker),
            }
        }

        fn requests(&self) -> Vec<SeenRequest> {
            self.seen.lock().unwrap().clone()
        }
    }

    impl Drop for DavLoopback {
        fn drop(&mut self) {
            self.stop.store(true, std::sync::atomic::Ordering::Relaxed);
            if let Some(worker) = self.worker.take() {
                let _ = worker.join();
            }
        }
    }

    /// OpenList in front of Baidu's storage: the share sends a read on to Baidu's server, which
    /// refuses every name but its own. Asked once more, and from then on with that name at once.
    #[tokio::test]
    async fn a_read_sent_on_to_baidu_uses_the_name_it_wants() {
        use std::io::{Read, Write};
        let listen = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listen.local_addr().unwrap().port();
        let seen = Arc::new(std::sync::Mutex::new(Vec::new()));
        let log = Arc::clone(&seen);
        std::thread::spawn(move || {
            for c in listen.incoming() {
                let Ok(mut c) = c else { return };
                let log = Arc::clone(&log);
                std::thread::spawn(move || {
                    let mut head = Vec::new();
                    let mut b = [0u8; 1];
                    while !head.ends_with(b"\r\n\r\n") {
                        if c.read(&mut b).unwrap_or(0) == 0 {
                            return;
                        }
                        head.push(b[0]);
                    }
                    let head = String::from_utf8(head).unwrap();
                    let field = |n: &str| {
                        head.lines()
                            .find_map(|l| {
                                l.to_ascii_lowercase().strip_prefix(n).map(str::to_string)
                            })
                            .unwrap_or_default()
                    };
                    let agent = field("user-agent: ");
                    let pan = field("host: ").starts_with("localhost");
                    let line = head.lines().next().unwrap().to_string();
                    log.lock().unwrap().push((
                        pan,
                        agent.clone(),
                        !field("authorization: ").is_empty(),
                    ));
                    let answer = if line.starts_with("PROPFIND") {
                        let b = r#"<D:multistatus xmlns:D="DAV:"><D:response><D:href>/dav/g.pkg</D:href><D:propstat><D:prop><D:resourcetype/><D:getcontentlength>8</D:getcontentlength></D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response></D:multistatus>"#;
                        format!("HTTP/1.1 207 Multi-Status\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{b}", b.len())
                    } else if !pan {
                        format!("HTTP/1.1 302 Found\r\nLocation: http://localhost:{port}/file?sign=a%2Fb\r\nContent-Length: 0\r\nConnection: close\r\n\r\n")
                    } else if agent != "pan.baidu.com" {
                        "HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
                            .into()
                    } else {
                        "HTTP/1.1 206 Partial Content\r\nContent-Range: bytes 0-7/8\r\nContent-Length: 8\r\nConnection: close\r\n\r\nthe game".into()
                    };
                    let _ = c.write_all(answer.as_bytes());
                });
            }
        });
        let mut conn = Connection {
            id: "t".into(),
            name: "t".into(),
            protocol: Protocol::Webdav,
            host: "127.0.0.1".into(),
            port,
            share: String::new(),
            user: "me".into(),
            start_path: "/alias".into(),
            from_root: false,
            host_key: None,
            insecure_tls: false,
            user_agent: None,
        };
        let secret = Secret::Password {
            password: "hunter2".into(),
        };
        let fs = WebdavFs::connect(&conn, &secret).await.unwrap();
        let file = fs.open("/dav/g.pkg").await.unwrap();
        seen.lock().unwrap().clear();
        assert_eq!(file.read_at(0, 8).await.unwrap(), b"the game");
        assert_eq!(file.read_at(0, 8).await.unwrap(), b"the game");
        let got = std::mem::take(&mut *seen.lock().unwrap());
        let agents: Vec<(bool, &str)> = got.iter().map(|(p, a, _)| (*p, a.as_str())).collect();
        assert_eq!(
            agents,
            [
                (false, "ps5upload"),
                (true, "ps5upload"),
                (false, "pan.baidu.com"),
                (true, "pan.baidu.com"),
                (false, "pan.baidu.com"),
                (true, "pan.baidu.com")
            ]
        );
        // The share's sign-in never goes to the other server.
        assert!(
            got.iter().all(|(pan, _, signed)| !(*pan && *signed)),
            "{got:?}"
        );

        // A name the person chose is used as it is, and the refusal is told.
        conn.user_agent = Some("Mine/1.0".into());
        let fs = WebdavFs::connect(&conn, &secret).await.unwrap();
        let file = fs.open("/dav/g.pkg").await.unwrap();
        seen.lock().unwrap().clear();
        assert!(file.read_at(0, 8).await.is_err());
        assert!(seen.lock().unwrap().iter().all(|(_, a, _)| a == "mine/1.0"));

        for (host, pan) in [
            ("d.pcs.baidu.com", true),
            ("allall02.baidupcs.com", true),
            ("BaiduPCS.com", true),
            ("notbaidupcs.com", false),
            ("baidupcs.com.example.org", false),
            ("pan.baidu.com", false),
        ] {
            assert_eq!(is_pan_host(host), pan, "{host}");
        }
    }

    async fn exercise_loopback_user_agent(raw_agent: Option<&str>, expected: &str) {
        let server = DavLoopback::start();
        let conn = Connection {
            id: "t".into(),
            name: "t".into(),
            protocol: Protocol::Webdav,
            host: "127.0.0.1".into(),
            port: server.port,
            share: String::new(),
            user: "me".into(),
            start_path: "/alias".into(),
            from_root: false,
            host_key: None,
            insecure_tls: false,
            user_agent: raw_agent.map(str::to_string),
        };
        let secret = Secret::Password {
            password: "hunter2".into(),
        };
        let fs = WebdavFs::connect(&conn, &secret).await.unwrap();
        let listed = fs.list("/dav", None).await.unwrap();
        assert!(listed
            .entries
            .iter()
            .any(|e| e.name == "a.txt" && !e.is_dir));
        assert!(listed
            .entries
            .iter()
            .any(|e| e.name == "newdir" && e.is_dir));
        let file = fs.open("/dav/a.txt").await.unwrap();
        assert_eq!(file.read_at(1, 4).await.unwrap(), vec![1, 2, 3, 4]);

        let mut writer = fs.create_writer("/dav/new.txt", 8, 0).await.unwrap();
        writer.write(b"new ").await.unwrap();
        writer.write(b"file").await.unwrap();
        writer.finish().await.unwrap();
        fs.create_dir("/dav/redirect-dir").await.unwrap();
        fs.rename("/dav/new.txt", "/dav/renamed.txt").await.unwrap();
        fs.remove_file("/dav/renamed.txt").await.unwrap();
        fs.remove_emptied_dir("/dav/empty").await.unwrap();

        let requests = server.requests();
        for req in &requests {
            assert_eq!(
                req.user_agent.as_deref(),
                Some(expected),
                "{} {} used the wrong User-Agent",
                req.method,
                req.target
            );
        }
        let calls: Vec<(&str, &str)> = requests
            .iter()
            .map(|r| (r.method.as_str(), r.target.as_str()))
            .collect();
        for wanted in [
            ("PROPFIND", "/alias"),
            ("PROPFIND", "/dav"),
            ("PROPFIND", "/dav/a.txt"),
            ("GET", "/dav/a.txt"),
            ("GET", "/dav/redirected.txt"),
            ("PUT", "/dav/new.txt"),
            ("MKCOL", "/dav/redirect-dir"),
            ("MKCOL", "/dav/newdir"),
            ("MOVE", "/dav/new.txt"),
            ("DELETE", "/dav/renamed.txt"),
            ("PROPFIND", "/dav/empty"),
            ("DELETE", "/dav/empty/"),
        ] {
            assert!(
                calls.contains(&wanted),
                "{wanted:?} was not exercised; requests: {calls:?}"
            );
        }
        // The unsigned Digest probe and the signed-in PROPFIND both hit the alias first.
        assert!(
            requests
                .iter()
                .filter(|r| r.method == "PROPFIND" && r.target == "/alias")
                .count()
                >= 2
        );
        // The redirected GET really was followed and served on the second hop.
        assert!(calls.contains(&("GET", "/dav/redirected.txt")));
        let put = requests
            .iter()
            .find(|r| r.method == "PUT")
            .expect("PUT request");
        assert_eq!(put.body.as_slice(), b"new file");
    }

    #[tokio::test]
    async fn every_request_uses_the_default_user_agent() {
        exercise_loopback_user_agent(None, "ps5upload").await;
        exercise_loopback_user_agent(Some("   "), "ps5upload").await;
    }

    #[tokio::test]
    async fn every_request_uses_its_connections_custom_user_agent_across_redirects() {
        exercise_loopback_user_agent(Some("  LivingRoom/2.7 (PC)  "), "LivingRoom/2.7 (PC)").await;
    }

    #[tokio::test]
    async fn a_hand_edited_connection_with_an_unsafe_agent_is_refused_before_sending() {
        let mut conn = crate::remote::store::conn("t", Protocol::Webdav);
        for (raw, reason) in [
            ("bad\r\nX-Injected: yes", "control characters"),
            ("bad\0agent", "control characters"),
            ("Agent/1.0 家庭", "printable ASCII"),
        ] {
            conn.user_agent = Some(raw.into());
            match WebdavFs::connect(&conn, &Secret::None).await {
                Err(RemoteError::Io(message)) => {
                    assert!(message.starts_with("WebDAV User-Agent:"), "{message}");
                    assert!(message.contains(reason), "{message}");
                }
                Err(other) => panic!("unexpected error: {other}"),
                Ok(_) => panic!("an unsafe connection User-Agent was accepted: {raw:?}"),
            }
        }
        conn.user_agent = Some("A".repeat(crate::remote::store::MAX_USER_AGENT_LEN + 1));
        match WebdavFs::connect(&conn, &Secret::None).await {
            Err(RemoteError::Io(message)) => {
                assert!(message.starts_with("WebDAV User-Agent:"), "{message}");
                assert!(message.contains("at most"), "{message}");
            }
            Err(other) => panic!("unexpected error: {other}"),
            Ok(_) => panic!("an overlong connection User-Agent was accepted"),
        }
    }

    /// A real server: `docker run -d -p 8088:80 -e AUTH_TYPE=Basic -e USERNAME=t -e PASSWORD=t
    /// bytemark/webdav` with files `w/a` and `w/b` of different sizes in its /var/lib/dav/data,
    /// then `PS5UPLOAD_WEBDAV_TEST=127.0.0.1:8088`.
    #[tokio::test]
    #[ignore = "needs a WebDAV server; see the doc comment"]
    async fn webdav_meets_the_remote_contract() {
        let Ok(addr) = std::env::var("PS5UPLOAD_WEBDAV_TEST") else {
            return;
        };
        let (host, port) = addr.split_once(':').unwrap();
        let mut conn = crate::remote::store::conn("t", Protocol::Webdav);
        conn.host = host.into();
        conn.port = port.parse().unwrap();
        conn.user = "t".into();
        let fs = WebdavFs::connect(
            &conn,
            &Secret::Password {
                password: "t".into(),
            },
        )
        .await
        .unwrap();
        crate::remote::contract::check(&fs, "/").await;
        crate::remote::contract::check_writes(&fs, "/w").await;
    }
}
