//! One saved cloud drive's requests: the token added (to the service's own hosts only), the sign-in
//! renewed, the service's waits kept to.
//!
//! No error here carries an address or the transport's own words: both can hold a token or a
//! pre-signed address.

use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, OnceLock};
use std::time::{Duration, Instant};

use ureq::http::{HeaderMap, Uri};

use super::super::pool::url_encode;
use super::super::store::{Connection, Secret, Store, Tokens};
use super::super::RemoteError;
use super::{lock, Service, Shared};

pub(crate) fn cloud(code: &'static str, text: impl Into<String>) -> RemoteError {
    RemoteError::Cloud {
        code,
        text: text.into(),
    }
}

/// Where a service answers. Another set exists only in tests.
#[derive(Clone, Debug)]
pub(crate) struct Ends {
    /// The page a person signs in on, or where a device code comes from.
    pub sign_in: String,
    pub token: String,
    pub refresh: String,
    /// Where a sign-in is ended; empty where the service has no such request.
    pub revoke: String,
    pub api: String,
    /// Where files' bytes come from, when that is not `api`.
    pub content: String,
    /// One second; less in tests.
    pub second: Duration,
}

impl Ends {
    fn of(service: Service) -> Self {
        let (sign_in, token, refresh, revoke, api, content) = match service {
            Service::Google => (
                "https://accounts.google.com/o/oauth2/v2/auth",
                "https://oauth2.googleapis.com/token",
                "https://oauth2.googleapis.com/token",
                "https://oauth2.googleapis.com/revoke",
                "https://www.googleapis.com/drive/v3",
                "",
            ),
            Service::OneDrive => (
                "https://login.microsoftonline.com/common/oauth2/v2.0/devicecode",
                "https://login.microsoftonline.com/common/oauth2/v2.0/token",
                "https://login.microsoftonline.com/common/oauth2/v2.0/token",
                "",
                "https://graph.microsoft.com/v1.0",
                "",
            ),
            Service::Baidu => (
                "https://openapi.baidu.com/oauth/2.0/device/code",
                "https://openapi.baidu.com/oauth/2.0/token",
                "https://pan.baidu.com/xpan/oauth/refreshtoken",
                "",
                "https://pan.baidu.com/rest/2.0/xpan",
                "",
            ),
            Service::Dropbox => (
                "https://www.dropbox.com/oauth2/authorize",
                "https://api.dropboxapi.com/oauth2/token",
                "https://api.dropboxapi.com/oauth2/token",
                "https://api.dropboxapi.com/2/auth/token/revoke",
                "https://api.dropboxapi.com/2",
                "https://content.dropboxapi.com/2",
            ),
        };
        Self {
            sign_in: sign_in.into(),
            token: token.into(),
            refresh: refresh.into(),
            revoke: revoke.into(),
            api: api.into(),
            content: content.into(),
            second: Duration::from_secs(1),
        }
    }

    /// The same paths on a test's server.
    #[cfg(test)]
    fn on(service: Service, base: &str) -> Self {
        let real = Self::of(service);
        let moved = |u: &str| match u.split_once("://").and_then(|(_, r)| r.split_once('/')) {
            Some((_, path)) => format!("{base}/{path}"),
            None => String::new(),
        };
        Self {
            sign_in: moved(&real.sign_in),
            token: moved(&real.token),
            refresh: moved(&real.refresh),
            revoke: moved(&real.revoke),
            api: moved(&real.api),
            content: moved(&real.content),
            second: Duration::from_millis(1),
        }
    }

    /// Whether an access token may go to `url`.
    pub(crate) fn owns(&self, service: Service, url: &str) -> bool {
        let under = |base: &str| {
            !base.is_empty()
                && url
                    .strip_prefix(base)
                    .is_some_and(|rest| rest.starts_with(['/', '?']))
        };
        if under(&self.api) || under(&self.content) {
            return true;
        }
        // Baidu gives a file's address (`dlink`) on one of its own hosts, and wants the token there.
        if service != Service::Baidu {
            return false;
        }
        let Ok(uri) = url.parse::<Uri>() else {
            return false;
        };
        let plain = uri.authority().is_some_and(|a| !a.as_str().contains('@'));
        let host = uri.host().unwrap_or("").to_ascii_lowercase();
        // The tests' first server is Baidu's, `localhost` a stranger's.
        if cfg!(test) && host == "127.0.0.1" {
            return true;
        }
        plain && uri.scheme_str() == Some("https") && host.ends_with(".baidu.com")
    }
}

/// Whether `url` is an address without encryption on one of Baidu's own file servers: the only
/// place a file may come from that way.
///
/// A download address of Baidu's, asked for over an encrypted connection with the sign-in, answers
/// with the address of the server that has the file ("服务端可能先返回 HTTP 302，再跳转到实际文件地址",
/// its host "以 dlink 返回的实际域名为准": <https://pan.baidu.com/union/doc/基础网盘服务/下载/>). That
/// page names no scheme. It is `https://` today as far as public programs show, was `http://`
/// until 2025, and the servers still answer both ways.
pub(crate) fn baidus_file_server(url: &str) -> bool {
    let Ok(uri) = url.parse::<Uri>() else {
        return false;
    };
    let plain = uri.authority().is_some_and(|a| !a.as_str().contains('@'));
    let host = uri.host().unwrap_or("").to_ascii_lowercase();
    let baidus = [".baidupcs.com", ".baidu.com"]
        .iter()
        .any(|own| host.ends_with(own));
    plain && uri.scheme_str() == Some("http") && baidus
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub(crate) enum Want {
    /// A JSON answer.
    Json,
    /// These bytes of a file.
    Bytes { offset: u64, len: u64 },
}

#[derive(Clone)]
pub(crate) struct Request {
    pub method: &'static str,
    pub url: String,
    pub headers: Vec<(&'static str, String)>,
    pub body: Vec<u8>,
    pub want: Want,
    pub arrived: Option<Arc<AtomicU64>>,
    /// Its address may be one without encryption. Only [`Account::direct`] says so, for what
    /// [`Account::unencrypted`] lets through.
    pub plain: bool,
}

impl Request {
    pub fn get(url: String) -> Self {
        Self {
            method: "GET",
            url,
            headers: Vec::new(),
            body: Vec::new(),
            want: Want::Json,
            arrived: None,
            plain: false,
        }
    }

    pub fn post(url: String, kind: &str, body: Vec<u8>) -> Self {
        Self {
            method: "POST",
            headers: vec![("Content-Type", kind.to_string())],
            body,
            ..Self::get(url)
        }
    }

    pub fn form(url: &str, fields: &[(&str, &str)]) -> Self {
        Self::post(
            url.to_string(),
            "application/x-www-form-urlencoded",
            query(fields).into_bytes(),
        )
    }

    pub fn header(mut self, name: &'static str, value: impl Into<String>) -> Self {
        self.headers.push((name, value.into()));
        self
    }

    pub fn bytes(mut self, offset: u64, len: u64, arrived: &Arc<AtomicU64>) -> Self {
        self.want = Want::Bytes { offset, len };
        self.arrived = Some(Arc::clone(arrived));
        self.header("Range", format!("bytes={offset}-{}", offset + len - 1))
    }
}

/// `a=1&b=x%20y`.
pub(crate) fn query(fields: &[(&str, &str)]) -> String {
    fields
        .iter()
        .map(|(k, v)| format!("{k}={}", url_encode(v)))
        .collect::<Vec<_>>()
        .join("&")
}

pub(crate) struct Reply {
    pub status: u16,
    pub headers: HeaderMap,
    pub body: Vec<u8>,
}

impl Reply {
    pub fn header(&self, name: &str) -> Option<&str> {
        self.headers.get(name)?.to_str().ok()
    }

    pub fn json(&self) -> serde_json::Value {
        serde_json::from_slice(&self.body).unwrap_or_default()
    }

    /// The entries of a folder's page. An answer without them is no empty folder.
    pub fn list(&self, service: Service, key: &str) -> Result<serde_json::Value, RemoteError> {
        let body = self.json();
        if body[key].is_array() {
            return Ok(body);
        }
        Err(RemoteError::Io(format!(
            "{} sent an answer that is no list of files",
            service.name()
        )))
    }

    fn retry_after(&self) -> Option<u64> {
        self.header("retry-after")?.trim().parse().ok()
    }

    /// A wait for a limit ([`Verdict::Wait`]), as long as the answer says.
    pub fn limited(&self) -> Verdict {
        Verdict::Wait {
            seconds: self.retry_after(),
            limit: true,
        }
    }

    /// A service's own trouble (5xx): the same waits, other words.
    pub fn trouble(&self) -> Verdict {
        Verdict::Wait {
            seconds: self.retry_after(),
            limit: false,
        }
    }

    pub fn redirect(&self) -> Option<&str> {
        matches!(self.status, 301 | 302 | 303 | 307 | 308)
            .then(|| self.header("location"))
            .flatten()
    }
}

pub(crate) enum Verdict {
    Fine,
    /// The access token isn't taken: renew it and ask once more.
    Stale,
    /// The person withdrew the sign-in: renewing is no use.
    Withdrawn,
    /// The service wants a pause.
    Wait {
        seconds: Option<u64>,
        limit: bool,
    },
    Failed(RemoteError),
}

/// Waits before an answer is given up, in all. A listing's caller waits no longer than this either.
const PATIENCE: u64 = 40;
const TRIES: u32 = 6;

fn agent() -> &'static ureq::Agent {
    static AGENT: OnceLock<ureq::Agent> = OnceLock::new();
    AGENT.get_or_init(|| {
        ureq::Agent::new_with_config(
            ureq::Agent::config_builder()
                .http_status_as_error(false)
                // But for a request that says otherwise: see `run`.
                .https_only(true)
                // Every redirect is looked at here: none may take a token along.
                .max_redirects(0)
                // Packed bytes would not be the range that was asked for.
                .accept_encoding("identity")
                .user_agent("ps5upload")
                .max_idle_connections_per_host(8)
                .timeout_connect(Some(Duration::from_secs(30)))
                .timeout_recv_response(Some(Duration::from_secs(60)))
                .timeout_per_read(Some(Duration::from_secs(60)))
                .build(),
        )
    })
}

/// The most of a JSON answer that is read; a page of 1000 files is well under it.
const JSON_MAX: u64 = 32 << 20;
const ERROR_MAX: u64 = 64 << 10;

/// Runs `r` on an encrypted connection, or `plain` on one without: a file from one of Baidu's own
/// servers ([`Request::plain`]), and the tests' stand-ins.
fn run<B: ureq::AsSendBody>(
    r: ureq::http::Request<B>,
    plain: bool,
) -> Result<ureq::http::Response<ureq::Body>, ureq::Error> {
    if plain {
        agent().run(agent().configure_request(r).https_only(false).build())
    } else {
        agent().run(r)
    }
}

/// Sends one request as it is. The error says what broke, never the address.
pub(crate) async fn send(service: Service, req: Request) -> Result<Reply, RemoteError> {
    tokio::task::spawn_blocking(move || {
        let failed = |e: &str| {
            let e = e.to_ascii_lowercase();
            let has = |w: &[&str]| w.iter().any(|w| e.contains(w));
            let name = service.name();
            if has(&["certificate", "tls", "handshake"]) {
                RemoteError::Io(format!("{name}: the secure connection failed"))
            } else if has(&["timed out", "timeout"]) {
                RemoteError::Io(format!("{name} took too long to answer"))
            } else if has(&["disconnect", "reset", "closed"]) {
                RemoteError::Io(format!("{name}: the connection broke"))
            } else if has(&[
                "connect", "refused", "resolve", "dns", "lookup", "host", "reach",
            ]) {
                RemoteError::Unreachable(name.to_string())
            } else {
                RemoteError::Io(format!("{name}: the connection broke"))
            }
        };
        let mut b = ureq::http::Request::builder()
            .method(req.method)
            .uri(&req.url);
        for (k, v) in &req.headers {
            b = b.header(*k, v);
        }
        let plain = !req.url.starts_with("https://") && (req.plain || cfg!(test));
        let resp = if req.method == "GET" {
            b.body(())
                .map_err(|_| failed(""))
                .and_then(|r| run(r, plain).map_err(|e| failed(&e.to_string())))?
        } else {
            b.body(req.body)
                .map_err(|_| failed(""))
                .and_then(|r| run(r, plain).map_err(|e| failed(&e.to_string())))?
        };
        let (parts, mut body) = resp.into_parts();
        let status = parts.status.as_u16();
        // Baidu says an error with a 200 too: a small read must not cut it short.
        let json = parts
            .headers
            .get("content-type")
            .and_then(|v| v.to_str().ok())
            .is_some_and(|t| t.contains("json"));
        let limit = match req.want {
            Want::Json if status < 300 => JSON_MAX,
            Want::Bytes { len, .. } if status == 206 => len,
            // The whole file, of which the start may be what was asked for.
            Want::Bytes { offset: 0, len } if status == 200 && json => len.max(ERROR_MAX),
            Want::Bytes { offset: 0, len } if status == 200 => len,
            _ => ERROR_MAX,
        };
        use std::io::Read;
        let mut reader = body.as_reader().take(limit);
        let mut buf = Vec::new();
        let mut piece = [0u8; 32 << 10];
        loop {
            match reader.read(&mut piece) {
                Ok(0) => break,
                Ok(n) => {
                    buf.extend_from_slice(&piece[..n]);
                    if let Some(a) = req.arrived.as_ref().filter(|_| status < 300) {
                        a.fetch_add(n as u64, Ordering::Relaxed);
                    }
                }
                Err(e) => return Err(failed(&e.to_string())),
            }
        }
        Ok(Reply {
            status,
            headers: parts.headers,
            body: buf,
        })
    })
    .await
    .map_err(|_| RemoteError::Io(format!("{}: the request was stopped", service.name())))?
}

/// The bytes of a ranged read, checked to be the ones asked for, of a file of the size it was
/// opened with.
pub(crate) fn ranged(
    service: Service,
    name: &str,
    size: u64,
    offset: u64,
    len: u64,
    reply: Reply,
) -> Result<Vec<u8>, RemoteError> {
    let told = match reply.status {
        206 => {
            let range = reply
                .header("content-range")
                .and_then(crate::remote_pkg::parse_content_range);
            match range {
                Some((start, total)) if start == offset => total,
                _ => {
                    return Err(RemoteError::Io(format!(
                        "{} answered with another part of {name}",
                        service.name()
                    )))
                }
            }
        }
        200 if offset == 0 => reply
            .header("content-length")
            .and_then(|v| v.trim().parse().ok()),
        200 => {
            return Err(RemoteError::Unsupported(format!(
                "{} sent {name} from its start instead of the part that was asked for",
                service.name()
            )))
        }
        s => {
            return Err(RemoteError::Io(format!(
                "{}: reading {name} failed (HTTP {s})",
                service.name()
            )))
        }
    };
    if let Some(now) = told.filter(|n| *n != size) {
        return Err(super::super::not_as_listed(name, now, size));
    }
    let mut body = reply.body;
    body.truncate(len as usize);
    if body.len() as u64 != len {
        return Err(RemoteError::Io(format!(
            "{}: the connection ended in the middle of {name}",
            service.name()
        )));
    }
    Ok(body)
}

#[derive(Clone)]
pub(crate) struct Account {
    pub service: Service,
    pub id: String,
    pub client_id: String,
    /// Baidu: the app's name, which is its folder's.
    pub app: String,
    pub store: Arc<Store>,
    pub shared: Arc<Shared>,
    pub ends: Arc<Ends>,
}

impl Account {
    pub fn new(store: &Arc<Store>, conn: &Connection) -> Result<Self, RemoteError> {
        let service = conn
            .protocol
            .cloud()
            .ok_or_else(|| RemoteError::Unsupported("not a cloud drive".into()))?;
        #[cfg(test)]
        let (ends, open) = if conn.host.starts_with("http://127.0.0.1:") {
            (Ends::on(service, &conn.host), true)
        } else {
            (Ends::of(service), false)
        };
        #[cfg(not(test))]
        let (ends, open) = (Ends::of(service), false);
        if !service.available() && !open {
            return Err(cloud(
                "unavailable",
                format!(
                    "{} is not available in this version of PS5Upload",
                    service.name()
                ),
            ));
        }
        let built_in = service.built_in_key();
        Ok(Self {
            service,
            id: conn.id.clone(),
            client_id: if built_in.is_empty() {
                conn.user.clone()
            } else {
                built_in.to_string()
            },
            app: conn.share.clone(),
            store: Arc::clone(store),
            shared: store.cloud(&conn.id),
            ends: Arc::new(ends),
        })
    }

    fn secret(&self) -> (String, Option<Tokens>) {
        match self.store.get(&self.id) {
            Some((
                _,
                Secret::Cloud {
                    client_secret,
                    tokens,
                    ..
                },
            )) => (client_secret, tokens),
            _ => (String::new(), None),
        }
    }

    pub fn client_secret(&self) -> String {
        self.secret().0
    }

    pub fn signed_in(&self) -> Result<Tokens, RemoteError> {
        match self.store.get(&self.id) {
            None => Err(RemoteError::UnknownConnection(self.id.clone())),
            Some((_, Secret::Cloud { ended: true, .. })) => Err(self.ended()),
            Some((_, s)) => s.tokens().cloned().ok_or_else(|| {
                cloud(
                    "not_signed_in",
                    format!(
                        "Sign-in failed: not signed in to {} yet",
                        self.service.name()
                    ),
                )
            }),
        }
    }

    fn ended(&self) -> RemoteError {
        cloud(
            "signed_out",
            format!(
                "Sign-in failed: the sign-in to {} has expired or was withdrawn. Sign in again",
                self.service.name()
            ),
        )
    }

    /// Forgets the sign-in `access` belongs to: nothing is asked with it again.
    fn forget(&self, access: &str) -> RemoteError {
        if let Some(t) = self.secret().1.filter(|t| t.access == access) {
            let _ = self
                .store
                .set_tokens(&self.id, Some(&t.refresh), None, true);
        }
        self.ended()
    }

    /// An access token that works for some time yet. `stale` is one the service just refused.
    async fn token(&self, stale: Option<&str>) -> Result<String, RemoteError> {
        let good = |t: &Tokens| stale != Some(t.access.as_str()) && t.expires_at > now() + 120;
        let t = self.signed_in()?;
        if good(&t) {
            return Ok(t.access);
        }
        // In a task of its own: Baidu's refresh token works once, and a request given up between
        // the answer and the store would lose the new one.
        let (a, stale) = (self.clone(), stale.map(str::to_string));
        tokio::spawn(async move { a.renew(stale.as_deref()).await })
            .await
            .map_err(|_| RemoteError::Io("the sign-in could not be renewed".into()))?
    }

    async fn renew(&self, stale: Option<&str>) -> Result<String, RemoteError> {
        let _one = self.shared.renewing.lock().await;
        let old = self.signed_in()?;
        // Somebody else did it while this one waited.
        if stale != Some(old.access.as_str()) && old.expires_at > now() + 120 {
            return Ok(old.access);
        }
        let answer = super::sign_in::refresh(self, &old).await;
        match answer {
            Ok(new) => {
                let access = new.access.clone();
                // On disk before it is used.
                let kept = self
                    .store
                    .set_tokens(&self.id, Some(&old.refresh), Some(new), false)
                    .map_err(|e| RemoteError::Unsupported(e.to_string()))?;
                if kept {
                    Ok(access)
                } else {
                    Err(self.ended())
                }
            }
            Err(super::sign_in::Refused::Ended) => Err(self.forget(&old.access)),
            Err(super::sign_in::Refused::Other(e)) => {
                // Not reached just now, and the old one has some time left.
                if stale.is_none() && old.expires_at > now() + 5 {
                    Ok(old.access)
                } else {
                    Err(e)
                }
            }
        }
    }

    /// A signed request to the service itself.
    pub async fn api(&self, req: Request) -> Result<Reply, RemoteError> {
        if !self.ends.owns(self.service, &req.url) {
            return Err(cloud(
                "refused",
                format!(
                    "{} pointed to a server that is not its own",
                    self.service.name()
                ),
            ));
        }
        self.ask(req, true).await
    }

    /// Whether the file at `url`, an address without encryption, may be read all the same: from
    /// one of Baidu's own file servers, where Baidu itself sent the reader over an encrypted
    /// connection. Never with anything of the sign-in in the address, and for no other service.
    pub(crate) fn unencrypted(&self, url: &str) -> bool {
        // The tests' stand-ins.
        let stand_in = ["http://127.0.0.1:", "http://localhost:"];
        if cfg!(test) && stand_in.iter().any(|s| url.starts_with(s)) {
            return true;
        }
        let secret = self.store.get(&self.id).map(|(_, secret)| secret);
        let holds_the_sign_in = secret.is_some_and(|secret| {
            let all = secret.sensitive();
            all.iter()
                .any(|s| url.contains(s) || url.contains(&url_encode(s)))
        });
        self.service == Service::Baidu && baidus_file_server(url) && !holds_the_sign_in
    }

    /// A request to an address that needs no token, and gets none.
    pub async fn direct(&self, mut url: String, req: Request) -> Result<Reply, RemoteError> {
        for _ in 0..4 {
            let plain = !url.starts_with("https://");
            if plain && !self.unencrypted(&url) {
                break;
            }
            let reply = self
                .ask(
                    Request {
                        url: url.clone(),
                        plain,
                        ..req.clone()
                    },
                    false,
                )
                .await?;
            match reply.redirect() {
                Some(next) => url = next.to_string(),
                None => return Ok(reply),
            }
        }
        Err(RemoteError::Io(format!(
            "{}: the file's address leads nowhere",
            self.service.name()
        )))
    }

    async fn ask(&self, req: Request, signed: bool) -> Result<Reply, RemoteError> {
        let drive = self.service.drive();
        let mut waited = 0;
        let mut tries = 0u32;
        let mut stale: Option<String> = None;
        // A pause is for everything that is asked of the service with this sign-in. Files come from
        // other servers at OneDrive and Baidu: Baidu's limit on requests must not end a download.
        let for_all = signed && !(self.service == Service::Baidu && req.want != Want::Json);
        let mut own_pause: Option<Instant> = None;
        loop {
            let hold = if for_all {
                *lock(&self.shared.hold)
            } else {
                own_pause
            };
            self.keep_to(hold, &mut waited).await?;
            let mut r = req.clone();
            let token = if signed {
                let t = self.token(stale.as_deref()).await?;
                drive.sign(&mut r, &t);
                t
            } else {
                String::new()
            };
            let reply = send(self.service, r).await?;
            let verdict = if signed {
                drive.judge(&req, &reply)
            } else {
                match reply.status {
                    429 => reply.limited(),
                    500..=599 => reply.trouble(),
                    _ => Verdict::Fine,
                }
            };
            match verdict {
                Verdict::Fine => return Ok(reply),
                Verdict::Failed(e) => return Err(e),
                Verdict::Withdrawn => return Err(self.forget(&token)),
                // Refused with a new token as well: asking on would go on for ever.
                Verdict::Stale if stale.is_some() => return Err(self.forget(&token)),
                Verdict::Stale => stale = Some(token),
                Verdict::Wait { seconds, limit } => {
                    tries += 1;
                    // Baidu: every request counts against the hour, so none is made again here.
                    let ends_here =
                        tries >= TRIES || self.service == Service::Baidu || (!limit && tries >= 4);
                    let pause = self.pause(seconds, tries);
                    if limit || !ends_here {
                        let until = Some(Instant::now() + pause);
                        if for_all {
                            *lock(&self.shared.hold) = until;
                        } else {
                            own_pause = until;
                        }
                    }
                    if ends_here {
                        return Err(if limit {
                            self.limit_words(pause)
                        } else {
                            RemoteError::Io(format!(
                                "{} has a problem right now (HTTP {})",
                                self.service.name(),
                                reply.status
                            ))
                        });
                    }
                }
            }
        }
    }

    /// The pause a service asked for, or 1, 2, 4... seconds and a bit, as Google, Microsoft and
    /// Dropbox all describe it.
    fn pause(&self, seconds: Option<u64>, tries: u32) -> Duration {
        let second = self.ends.second;
        if let Some(s) = seconds {
            return second * s.clamp(1, 24 * 3600) as u32;
        }
        let mut r = [0u8; 2];
        let _ = getrandom::fill(&mut r);
        let bit = second * u32::from(u16::from_le_bytes(r)) / 65_536;
        if self.service == Service::Baidu {
            return second * 60;
        }
        second * (1 << (tries - 1).min(5)) + bit
    }

    /// Waits out a pause this or another request was told to make, or says that it is too long.
    async fn keep_to(&self, until: Option<Instant>, waited: &mut u64) -> Result<(), RemoteError> {
        let Some(until) = until else {
            return Ok(());
        };
        let left = until.saturating_duration_since(Instant::now());
        if left.is_zero() {
            return Ok(());
        }
        let seconds = left.as_nanos().div_ceil(self.ends.second.as_nanos()) as u64;
        if self.service == Service::Baidu || *waited + seconds > PATIENCE {
            return Err(self.limit_words(left));
        }
        *waited += seconds;
        tokio::time::sleep(left).await;
        Ok(())
    }

    pub fn limit_words(&self, left: Duration) -> RemoteError {
        if self.service == Service::Baidu {
            return cloud(
                "rate_limited",
                "Baidu Pan's limit for your app is reached. Baidu allows an app without a review \
                 10 requests per hour: try again in an hour",
            );
        }
        let minutes = (left.as_secs() / 60) + 1;
        cloud(
            "rate_limited",
            format!(
                "{} asks for a pause because of too many requests: try again in {minutes} min",
                self.service.name()
            ),
        )
    }
}

pub(crate) fn now() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0, |d| d.as_secs() as i64)
}

#[cfg(test)]
pub(crate) fn real_ends(service: Service) -> [String; 6] {
    let e = Ends::of(service);
    [e.sign_in, e.token, e.refresh, e.revoke, e.api, e.content]
}
