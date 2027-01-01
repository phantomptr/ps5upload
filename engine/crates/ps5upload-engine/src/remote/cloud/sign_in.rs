//! Signing in to a cloud drive.
//!
//! - Google Drive: the browser, back to a port on 127.0.0.1 that is open only for this
//!   (<https://developers.google.com/identity/protocols/oauth2/native-app>), with PKCE and `state`.
//!   When the engine runs on another computer the browser finds nothing there: the person pastes
//!   the address it stopped at, and the same check of `state` is made.
//! - OneDrive and Baidu Pan: a code entered on the service's own page, from any device
//!   (<https://learn.microsoft.com/en-us/entra/identity-platform/v2-oauth2-device-code>,
//!   <https://pan.baidu.com/union/doc/使用入门/接入授权/设备码模式授权/>).
//! - Dropbox: the browser shows a code to paste (<https://developers.dropbox.com/oauth-guide>), PKCE.
//!
//! The port is its own listener, not a route of the engine: the engine's checks of `Host` and
//! `Origin` stay as they are. It answers only `Host: 127.0.0.1:<port>`, takes only the sign-in with
//! the right `state`, and closes with it.
//!
//! The log is told how a sign-in began and ended, with the service's own word for a refusal
//! ([`super::diag`]): never a code, a `state`, a verifier, a token or an address.

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use base64::Engine;
use serde_json::{json, Value};
use tokio::io::{AsyncReadExt, AsyncWriteExt};

use super::super::store::Tokens;
use super::super::RemoteError;
use super::account::{cloud, now, query, send, Account, Reply, Request};
use super::diag::{self, Failed};
use super::{lock, Service};

/// Seconds a sign-in in the browser may take.
const BROWSER_TIME: u64 = 15 * 60;

const GOOGLE_SCOPE: &str = "https://www.googleapis.com/auth/drive.readonly";
/// `Files.Read` is the least that lists and downloads a person's own files.
const ONEDRIVE_SCOPE: &str = "Files.Read offline_access";
const DROPBOX_SCOPE: &str = "account_info.read files.metadata.read files.content.read";

/// Why there is no token.
pub(crate) enum Refused {
    /// The sign-in is over: only the person can make a new one.
    Ended,
    Other(RemoteError),
}

enum State {
    Waiting,
    Done(Option<String>),
    /// The status (`denied`, `expired`, `failed`), and why.
    Failed(&'static str, RemoteError),
}

/// One sign-in under way.
pub struct Attempt {
    kind: &'static str,
    /// What the person opens.
    url: String,
    /// What the person types there; empty for a sign-in in the browser.
    user_code: String,
    /// What a QR code holds; empty for none.
    qr: String,
    /// Whether an address or a code may be pasted.
    paste: bool,
    ends_at: i64,
    /// How the log names the drive it is for ([`Account::tag`]).
    pub(crate) tag: String,
    // Never shown:
    state_param: String,
    verifier: String,
    redirect: String,
    state: Mutex<State>,
    /// Set by the first answer that is good: a code works once.
    taken: AtomicBool,
    stopped: AtomicBool,
    task: Mutex<Option<tokio::task::AbortHandle>>,
}

impl Attempt {
    pub(crate) fn stop(&self) {
        self.stopped.store(true, Ordering::SeqCst);
        if let Some(t) = lock(&self.task).take() {
            t.abort();
        }
    }

    fn fail(&self, e: RemoteError) {
        let status = match e.code() {
            c @ ("denied" | "expired") => c,
            _ => "failed",
        };
        *lock(&self.state) = State::Failed(status, e);
    }

    pub(crate) fn waiting(&self) -> bool {
        matches!(*lock(&self.state), State::Waiting) && now() < self.ends_at
    }

    fn view(&self) -> Value {
        let over = |status: &str, e: &RemoteError| {
            json!({
                "status": status,
                "code": e.code(),
                "error": e.to_string(),
                "hint": super::super::hints::hint_of(e),
            })
        };
        match &*lock(&self.state) {
            State::Waiting if now() >= self.ends_at => over("expired", &expired()),
            State::Waiting => json!({
                "status": "waiting",
                "kind": self.kind,
                "url": self.url,
                "user_code": self.user_code,
                "qr": self.qr,
                "paste": self.paste,
                "expires_in": self.ends_at - now(),
            }),
            State::Done(account) => json!({ "status": "done", "account": account }),
            State::Failed(status, e) => over(status, e),
        }
    }
}

fn expired() -> RemoteError {
    cloud(
        "expired",
        "The time for this sign-in is over. Start it again.",
    )
}

/// 43 characters nobody can guess (the least PKCE allows).
fn random() -> Result<String, RemoteError> {
    let mut r = [0u8; 32];
    getrandom::fill(&mut r).map_err(|e| RemoteError::Io(format!("reading OS randomness: {e}")))?;
    Ok(base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(r))
}

fn challenge(verifier: &str) -> String {
    use sha2::Digest;
    base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(sha2::Sha256::digest(verifier))
}

/// Compares without telling by its time how much was right.
fn same(a: &str, b: &str) -> bool {
    a.len() == b.len() && a.bytes().zip(b.bytes()).fold(0, |d, (x, y)| d | (x ^ y)) == 0
}

/// The sign-in's state for the app; `none` when there is none under way.
pub(crate) fn status(a: &Account) -> Value {
    lock(&a.shared.attempt)
        .as_ref()
        .map_or_else(|| json!({ "status": "none" }), |t| t.view())
}

/// What the browser's tab says at the end, in the person's language: that the sign-in is done, or
/// that it was not completed. Empty for the English words.
#[derive(Clone, Copy, Default)]
pub(crate) struct TabTexts<'a> {
    pub done: &'a str,
    pub failed: &'a str,
}

/// How a sign-in's answer comes, as the log names it.
fn how(service: Service) -> &'static str {
    match service {
        Service::Google => "loopback",
        Service::OneDrive | Service::Baidu => "device code",
        Service::Dropbox => "pasted",
    }
}

/// Why a step of a sign-in failed: the error for the app, and for the log what the service
/// answered.
struct Why {
    e: RemoteError,
    status: Option<u16>,
    /// The service's own word or number ([`Account::said`]).
    said: Option<String>,
    /// How a request broke on its way ([`Why::not_sent`]).
    broke: Option<String>,
    /// What else the log is told, in this program's own words.
    more: String,
}

impl From<RemoteError> for Why {
    fn from(e: RemoteError) -> Self {
        Self {
            e,
            status: None,
            said: None,
            broke: None,
            more: String::new(),
        }
    }
}

impl Why {
    /// `e` is what `reply` came to. `held`: what the request held, which an answer can repeat.
    fn answered(a: &Account, e: RemoteError, reply: &Reply, held: &[&str]) -> Self {
        Self {
            status: Some(reply.status),
            said: a.said(reply, held),
            ..e.into()
        }
    }

    /// `e` is [`send`]'s: its words are this program's own, what broke and never the address.
    fn not_sent(e: RemoteError) -> Self {
        Self {
            broke: Some(e.to_string()),
            ..e.into()
        }
    }

    /// Into the log and the bug report: the error's code, and of its words only [`send`]'s.
    fn tell(&self, a: &Account, head: &str) {
        let mut f = Failed::new("sign_in", self.e.code());
        (f.status, f.said) = (self.status, self.said.as_deref());
        f.detail = self.broke.as_deref();
        a.failed(true, head, &f, &self.more, false);
    }
}

/// The sign-in is over without one: for the app, the log and the bug report.
fn fail(a: &Account, t: &Attempt, why: Why, how: &str) {
    why.tell(a, &format!("sign-in failed ({how})"));
    t.fail(why.e);
}

/// Starts a sign-in, in the place of one under way.
pub(crate) async fn start(a: &Account, tab: TabTexts<'_>) -> Result<Value, RemoteError> {
    a.shared.stop_sign_in();
    let how = how(a.service);
    let attempt = match begin(a, tab).await {
        Ok(attempt) => attempt,
        Err(why) => {
            why.tell(a, &format!("sign-in could not start ({how})"));
            return Err(why.e);
        }
    };
    a.say(false, &format!("sign-in started ({how})"));
    let view = attempt.view();
    if let Some(other) = lock(&a.shared.attempt).replace(attempt) {
        other.stop();
    }
    Ok(view)
}

/// The first step of a sign-in: its page, or its code.
async fn begin(a: &Account, tab: TabTexts<'_>) -> Result<Arc<Attempt>, Why> {
    if a.client_id.is_empty() {
        let needs = format!("{} needs your own client ID first", a.service.name());
        return Err(cloud("key_missing", needs).into());
    }
    // An app with a secret: the service takes no sign-in without it, and says so in words of
    // its own only after the person has gone through its pages.
    if a.service.has_client_secret() && a.client_secret().is_empty() {
        let needs = match a.service {
            Service::Baidu => "Baidu Pan needs your app's SecretKey first".to_string(),
            other => format!("{} needs your app's client secret first", other.name()),
        };
        return Err(cloud("key_missing", needs).into());
    }
    match a.service {
        Service::Google | Service::Dropbox => Ok(browser(a, tab).await?),
        Service::OneDrive | Service::Baidu => device(a).await,
    }
}

// ── In the browser ──

async fn browser(a: &Account, tab: TabTexts<'_>) -> Result<Arc<Attempt>, RemoteError> {
    let (state_param, verifier) = (random()?, random()?);
    let code_challenge = challenge(&verifier);
    let mut fields = vec![
        ("client_id", a.client_id.as_str()),
        ("response_type", "code"),
        ("code_challenge", &code_challenge),
        ("code_challenge_method", "S256"),
    ];
    let mut listener = None;
    let mut redirect = String::new();
    if a.service == Service::Google {
        let l = tokio::net::TcpListener::bind("127.0.0.1:0")
            .await
            .map_err(|e| RemoteError::Io(format!("opening a port for the sign-in: {e}")))?;
        let port = l.local_addr().map_or(0, |a| a.port());
        redirect = format!("http://127.0.0.1:{port}");
        listener = Some((l, port));
        fields.extend([
            ("redirect_uri", redirect.as_str()),
            ("scope", GOOGLE_SCOPE),
            ("state", &state_param),
        ]);
    } else {
        fields.extend([("scope", DROPBOX_SCOPE), ("token_access_type", "offline")]);
    }
    let url = format!("{}?{}", a.ends.sign_in, query(&fields));
    let attempt = Arc::new(Attempt {
        kind: a.service.sign_in_kind(),
        url,
        user_code: String::new(),
        qr: String::new(),
        paste: true,
        ends_at: now() + BROWSER_TIME as i64,
        tag: a.tag(),
        state_param,
        verifier,
        redirect,
        state: Mutex::new(State::Waiting),
        taken: AtomicBool::new(false),
        stopped: AtomicBool::new(false),
        task: Mutex::new(None),
    });
    if let Some((listener, port)) = listener {
        let (a, t) = (a.clone(), Arc::clone(&attempt));
        let pages = Pages {
            done: page(tab.done, "You can close this tab and go back to PS5Upload."),
            failed: page(
                tab.failed,
                "The sign-in was not completed. You can close this tab and go back to PS5Upload.",
            ),
        };
        let task = tokio::spawn(async move {
            let all = wait_for_browser(a.clone(), Arc::clone(&t), listener, port, pages);
            let waited = tokio::time::timeout(Duration::from_secs(BROWSER_TIME), all).await;
            // Nobody came back, and nothing was pasted.
            if waited.is_err() && !t.taken.load(Ordering::SeqCst) {
                Why::from(expired()).tell(&a, "sign-in failed (loopback)");
            }
        });
        *lock(&attempt.task) = Some(task.abort_handle());
    }
    Ok(attempt)
}

/// The two pages a sign-in in the browser can end on.
struct Pages {
    done: String,
    failed: String,
}

/// The page at the end: one line of text (`or` when none was given), no script, nothing loaded.
fn page(text: &str, or: &str) -> String {
    let text = text.trim();
    let text: String = if text.is_empty() {
        or.into()
    } else {
        text.chars().take(300).collect()
    };
    let safe = text
        .replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;");
    format!(
        "<!doctype html><meta charset=\"utf-8\"><meta name=\"viewport\" \
         content=\"width=device-width\"><title>PS5Upload</title><p>{safe}</p>"
    )
}

async fn wait_for_browser(
    a: Account,
    t: Arc<Attempt>,
    listener: tokio::net::TcpListener,
    port: u16,
    pages: Pages,
) {
    // Each connection on its own: a browser opens spare ones that say nothing.
    let mut open = tokio::task::JoinSet::new();
    loop {
        tokio::select! {
            got = listener.accept() => {
                let Ok((socket, _)) = got else { return };
                if open.len() < 16 {
                    let t = Arc::clone(&t);
                    open.spawn(async move { hear_browser(&t, socket, port).await });
                }
            }
            Some(done) = open.join_next(), if !open.is_empty() => {
                if let Ok(Some((answer, socket))) = done {
                    drop(listener);
                    settle(&a, &t, answer, "loopback").await;
                    // The same answer pasted a moment earlier is being settled: its end is this
                    // tab's too.
                    while t.waiting() {
                        tokio::time::sleep(Duration::from_millis(50)).await;
                    }
                    // The tab says what came of it: a refusal, or a code the service did not
                    // take, is no sign-in.
                    let page = match *lock(&t.state) {
                        State::Done(_) => &pages.done,
                        _ => &pages.failed,
                    };
                    reply(socket, "200 OK", page).await;
                    return;
                }
            }
        }
    }
}

/// What the service sent back with the browser: a code, or its word for a refusal.
type Answer = Result<String, String>;

/// Reads one connection's request. The sign-in's answer, when it is that, with the connection to
/// say on what came of it; anything else is answered here.
async fn hear_browser(
    t: &Attempt,
    mut socket: tokio::net::TcpStream,
    port: u16,
) -> Option<(Answer, tokio::net::TcpStream)> {
    let mut head = Vec::new();
    let read = async {
        let mut piece = [0u8; 2048];
        while !head.windows(4).any(|w| w == b"\r\n\r\n") {
            match socket.read(&mut piece).await {
                Ok(n) if n > 0 && head.len() < 16 << 10 => head.extend_from_slice(&piece[..n]),
                _ => return false,
            }
        }
        true
    };
    if !tokio::time::timeout(Duration::from_secs(10), read)
        .await
        .unwrap_or(false)
    {
        return None;
    }
    match from_head(t, &String::from_utf8_lossy(&head), port) {
        Some(answer) => Some((answer, socket)),
        None => {
            let nothing = "<!doctype html><title>PS5Upload</title>";
            reply(socket, "404 Not Found", nothing).await;
            None
        }
    }
}

async fn reply(mut socket: tokio::net::TcpStream, status: &str, body: &str) {
    let reply = format!(
        "HTTP/1.1 {status}\r\nContent-Type: text/html; charset=utf-8\r\nContent-Length: {}\r\n\
         Cache-Control: no-store\r\nReferrer-Policy: no-referrer\r\n\
         Content-Security-Policy: default-src 'none'; frame-ancestors 'none'\r\n\
         X-Content-Type-Options: nosniff\r\nConnection: close\r\n\r\n{body}",
        body.len()
    );
    let _ = socket.write_all(reply.as_bytes()).await;
    let _ = socket.shutdown().await;
}

/// The answer in a request's head: only `GET /?...` for this very address with this sign-in's
/// `state`.
fn from_head(t: &Attempt, head: &str, port: u16) -> Option<Answer> {
    let mut lines = head.split("\r\n");
    let mut first = lines.next()?.split(' ');
    if first.next()? != "GET" {
        return None;
    }
    let target = first.next()?;
    let mut hosts = lines.filter_map(|l| {
        let (k, v) = l.split_once(':')?;
        k.eq_ignore_ascii_case("host").then(|| v.trim())
    });
    // A page that pointed its own name at this computer comes with that name.
    if hosts.next()? != format!("127.0.0.1:{port}") || hosts.next().is_some() {
        return None;
    }
    from_query(t, target.strip_prefix("/?")?).ok()
}

/// The answer in the part of an address after `?`, when its `state` is this sign-in's.
fn from_query(t: &Attempt, q: &str) -> Result<Answer, RemoteError> {
    let q = q.split('#').next().unwrap_or("");
    let field = |name: &str| {
        q.split('&')
            .filter_map(|p| p.split_once('='))
            .find(|(k, _)| *k == name)
            .map(|(_, v)| super::super::webdav_fs::decode_percent(&format!("{v} ")))
            .map(|v| v.trim_end().to_string())
    };
    if !field("state").is_some_and(|s| same(&s, &t.state_param)) {
        return Err(cloud(
            "wrong_address",
            "That address is not from this sign-in. Start it again and copy the address the \
             browser stops at.",
        ));
    }
    if let Some(code) = field("code").filter(|c| !c.is_empty()) {
        return Ok(Ok(code));
    }
    match field("error") {
        Some(e) => Ok(Err(e)),
        None => Err(cloud("wrong_address", "That address has no sign-in in it.")),
    }
}

/// The address the browser stopped at (or, for Dropbox, the code it shows), pasted by the person.
pub(crate) async fn finish(a: &Account, pasted: &str) -> Result<Value, RemoteError> {
    let taken = take_pasted(a, pasted).await;
    // The sign-in itself goes on waiting, and nothing has failed: why what was pasted is no
    // answer to it, by the error's code.
    if let Err(e) = &taken {
        let why = e.code();
        a.say(
            false,
            &format!("sign-in: what was pasted is not taken: {why}"),
        );
    }
    taken
}

async fn take_pasted(a: &Account, pasted: &str) -> Result<Value, RemoteError> {
    let t = lock(&a.shared.attempt).clone().filter(|t| t.paste);
    let Some(t) = t.filter(|t| t.waiting()) else {
        return Err(cloud(
            "expired",
            "There is no sign-in waiting. Start it again.",
        ));
    };
    let pasted = pasted.trim();
    let answer = if a.service == Service::Dropbox {
        // Without a redirect there is no `state` to come back; the code is useless without the
        // verifier that never left this engine.
        let ok = |c: char| c.is_ascii_alphanumeric() || "-_".contains(c);
        if pasted.is_empty() || pasted.len() > 512 || !pasted.chars().all(ok) {
            return Err(cloud(
                "wrong_address",
                "That is not the code Dropbox shows.",
            ));
        }
        Ok(pasted.to_string())
    } else {
        from_query(&t, pasted.split_once('?').map_or("", |(_, q)| q))?
    };
    // In a task of its own: a code works once, and a page that is closed or reloaded meanwhile must
    // not leave the sign-in waiting for an answer it already had.
    let (of, at) = (a.clone(), Arc::clone(&t));
    let _ = tokio::spawn(async move { settle(&of, &at, answer, "pasted").await }).await;
    Ok(t.view())
}

/// Turns the browser's answer into a sign-in, once. `how` it came: to the port, or pasted.
async fn settle(a: &Account, t: &Attempt, answer: Answer, how: &str) {
    if t.taken.swap(true, Ordering::SeqCst) {
        return;
    }
    // What this sign-in is made of, and an answer can repeat.
    let made_of = [
        t.state_param.as_str(),
        t.verifier.as_str(),
        t.redirect.as_str(),
    ];
    let code = match answer {
        Ok(code) => code,
        // The service's word for it came with the browser, or with what was pasted.
        Err(word) => {
            let mut why = Why::from(denied(a.service));
            why.said = diag::word(&word, &a.unsaid(&made_of)).map(str::to_string);
            return fail(a, t, why, how);
        }
    };
    let secret = a.client_secret();
    let mut fields = vec![
        ("client_id", a.client_id.as_str()),
        ("grant_type", "authorization_code"),
        ("code", &code),
        ("code_verifier", &t.verifier),
    ];
    if !secret.is_empty() {
        fields.push(("client_secret", &secret));
    }
    if !t.redirect.is_empty() {
        fields.push(("redirect_uri", &t.redirect));
    }
    let mut held = made_of.to_vec();
    held.push(&code);
    match send(a.service, Request::form(&a.ends.token, &fields)).await {
        Ok(reply) => accept(a, t, &reply, how, &held).await,
        Err(e) => fail(a, t, Why::not_sent(e), how),
    }
}

fn denied(service: Service) -> RemoteError {
    cloud(
        "denied",
        format!("The sign-in was refused at {}.", service.name()),
    )
}

/// Saves what a token request answered, or says why there is no sign-in. `held`: what that
/// request held.
async fn accept(a: &Account, t: &Attempt, reply: &Reply, how: &str, held: &[&str]) {
    if t.stopped.load(Ordering::SeqCst) {
        return;
    }
    let body = reply.json();
    let tokens = match tokens_of(&body, None) {
        Some(tokens) => tokens,
        None => {
            let why = Why::answered(a, token_error(a.service, reply), reply, held);
            return fail(a, t, why, how);
        }
    };
    // Google's page lets a person take a permission away one by one, and Baidu's has a box for the
    // drive. Without it Baidu answers every request with -6, as for a sign-in that is over
    // (https://pan.baidu.com/union/doc/使用入门/接入授权/faq/, 1), and signing in again the same way
    // ends the same way.
    let scope = body["scope"].as_str().unwrap_or("");
    let has = |word: &str| scope.split([' ', ',']).any(|s| s == word);
    let allowed = match a.service {
        Service::Google => has(GOOGLE_SCOPE),
        // Judged only where the list is as Baidu's page shows it ("basic netdisk").
        Service::Baidu => !has("basic") || scope.contains("netdisk"),
        Service::OneDrive | Service::Dropbox => true,
    };
    // What the service says the sign-in allows, by the names it has for that: the one thing the
    // log holds of an answer that went well.
    let mut theirs = a.unsaid(held);
    theirs.extend([tokens.access.clone(), tokens.refresh.clone()]);
    let granted = match diag::allowed(scope, &theirs) {
        names if names.is_empty() => "; the answer does not say what is allowed".to_string(),
        names => format!("; allowed: {names}"),
    };
    if !allowed {
        let mut why = Why::from(cloud(
            "permission_missing",
            format!(
                "{} was not allowed for this sign-in. Start it again and leave the permission \
                 to see your files on.",
                a.service.name()
            ),
        ));
        why.more = granted;
        return fail(a, t, why, how);
    }
    let refresh = tokens.refresh.clone();
    match a.store.set_tokens(&a.id, None, Some(tokens), false) {
        Ok(true) => {}
        Ok(false) => {
            return fail(
                a,
                t,
                RemoteError::UnknownConnection(a.id.clone()).into(),
                how,
            )
        }
        Err(e) => return fail(a, t, RemoteError::Io(e.to_string()).into(), how),
    }
    // Only now: a folder listed in between was asked for with the sign-in before, and would
    // otherwise be kept for this one.
    a.shared.clear();
    // The name is only for the eye: without it the sign-in is as good.
    let account = a.service.drive().whose(a).await.ok().flatten();
    if let Err(e) = a.signed_in() {
        return fail(a, t, e.into(), how);
    }
    if let (Some(name), Ok(now)) = (&account, a.signed_in()) {
        if now.refresh == refresh {
            let named = Tokens {
                account: Some(name.chars().take(200).collect()),
                ..now
            };
            let _ = a
                .store
                .set_tokens(&a.id, Some(&refresh), Some(named), false);
        }
    }
    a.say(false, &format!("sign-in done ({how}){granted}"));
    *lock(&t.state) = State::Done(account);
}

/// The tokens in an answer; a renewal without a new refresh token keeps the `old` one.
fn tokens_of(body: &Value, old: Option<&Tokens>) -> Option<Tokens> {
    let text = |k: &str| body[k].as_str().filter(|s| !s.is_empty());
    Some(Tokens {
        access: text("access_token")?.to_string(),
        refresh: text("refresh_token")
            .or(old.map(|t| t.refresh.as_str()))?
            .to_string(),
        expires_at: now() + body["expires_in"].as_i64().unwrap_or(3600).max(0),
        account: old.and_then(|t| t.account.clone()),
    })
}

/// An OAuth error in plain words. The service's own text is left out: it can repeat what was sent.
fn token_error(service: Service, reply: &Reply) -> RemoteError {
    let body = reply.json();
    let name = service.name();
    let word = body["error"].as_str().unwrap_or("");
    let text = body["error_description"].as_str().unwrap_or("");
    let microsoft = |codes: &[&str]| codes.iter().any(|c| text.contains(c));
    if microsoft(&["AADSTS7000218"]) {
        return cloud(
            "public_client_off",
            "Your app at Microsoft does not allow this sign-in yet: open it there, choose \
             Authentication and turn on \"Allow public client flows\".",
        );
    }
    if microsoft(&["AADSTS50059", "AADSTS50194", "AADSTS9002331"]) {
        return cloud(
            "account_types",
            "Your app at Microsoft must be open to \"Any Entra ID Tenant + Personal Microsoft \
             accounts\".",
        );
    }
    match word {
        "invalid_client" | "unauthorized_client" | "deleted_client" => cloud(
            "bad_key",
            match service.has_client_secret() {
                true => format!(
                    "{name} does not know this client ID and secret. Check both for typing errors."
                ),
                false => format!("{name} does not know this client ID. Check it for typing errors."),
            },
        ),
        "redirect_uri_mismatch" => cloud(
            "redirect_mismatch",
            format!("Your app at {name} must be of the type \"Desktop app\"."),
        ),
        "invalid_grant" => cloud(
            "code_used",
            format!(
                "{name} did not take the sign-in: it was used already or is too old. Start it again."
            ),
        ),
        "access_denied" | "authorization_declined" => denied(service),
        _ if reply.status >= 500 => cloud(
            "service_trouble",
            format!("{name} has a problem right now (HTTP {})", reply.status),
        ),
        _ => cloud(
            "refused",
            format!("{name} did not take the sign-in (HTTP {}).", reply.status),
        ),
    }
}

// ── With a code on another page ──

async fn device(a: &Account) -> Result<Arc<Attempt>, Why> {
    let baidu = a.service == Service::Baidu;
    let req = if baidu {
        Request::get(format!(
            "{}?{}",
            a.ends.sign_in,
            query(&[
                ("response_type", "device_code"),
                ("client_id", &a.client_id),
                ("scope", "basic,netdisk"),
            ])
        ))
        .header("User-Agent", super::baidu::USER_AGENT)
    } else {
        Request::form(
            &a.ends.sign_in,
            &[("client_id", &a.client_id), ("scope", ONEDRIVE_SCOPE)],
        )
    };
    let reply = send(a.service, req).await.map_err(Why::not_sent)?;
    let body = reply.json();
    let text = |k: &str| body[k].as_str().unwrap_or("").to_string();
    let (device_code, user_code) = (text("device_code"), text("user_code"));
    let url = if baidu {
        text("verification_url")
    } else {
        text("verification_uri")
    };
    // What a code needs, and which of it the answer lacks: a service that names them another
    // way than its pages say answers without an error.
    let needs = [
        ("no device_code", device_code.is_empty()),
        ("no user_code", user_code.is_empty()),
        ("no https page to enter it on", !url.starts_with("https://")),
    ];
    if needs.iter().any(|(_, lacks)| *lacks) {
        let mut why = Why::answered(a, token_error(a.service, &reply), &reply, &[]);
        let lacks: Vec<&str> = needs.iter().filter(|n| n.1).map(|n| n.0).collect();
        why.more = format!("; the answer has {}", lacks.join(", "));
        return Err(why);
    }
    let lasts = body["expires_in"].as_u64().unwrap_or(300).clamp(30, 3600);
    // Baidu's page: more than 5 seconds apart, and fewer questions than expires_in / interval.
    let every = body["interval"].as_u64().unwrap_or(5).clamp(5, 60) + u64::from(baidu);
    let times = format!("the code is good for {lasts} s and asked about every {every} s");
    a.say(false, &format!("sign-in: {times}"));
    let qr = if baidu {
        // The content Baidu's page gives for a QR code of one's own.
        format!(
            "https://openapi.baidu.com/device?{}",
            query(&[("display", "mobile"), ("code", &user_code)])
        )
    } else {
        url.clone()
    };
    let attempt = Arc::new(Attempt {
        kind: a.service.sign_in_kind(),
        url,
        user_code,
        qr,
        paste: false,
        ends_at: now() + lasts as i64,
        tag: a.tag(),
        state_param: String::new(),
        verifier: String::new(),
        redirect: String::new(),
        state: Mutex::new(State::Waiting),
        taken: AtomicBool::new(false),
        stopped: AtomicBool::new(false),
        task: Mutex::new(None),
    });
    let (a, t) = (a.clone(), Arc::clone(&attempt));
    let task = tokio::spawn(async move { poll(&a, &t, &device_code, every, lasts).await });
    *lock(&attempt.task) = Some(task.abort_handle());
    Ok(attempt)
}

/// Asks for the token until the person has entered the code, refused, or let the time run out.
async fn poll(a: &Account, t: &Attempt, device_code: &str, mut every: u64, lasts: u64) {
    let how = how(a.service);
    let held = [device_code, t.user_code.as_str()];
    let mut spent = 0;
    loop {
        tokio::time::sleep(a.ends.second * every as u32).await;
        spent += every;
        if spent >= lasts {
            return fail(a, t, expired().into(), how);
        }
        let req = if a.service == Service::Baidu {
            // Baidu describes this request only as a GET.
            Request::get(format!(
                "{}?{}",
                a.ends.token,
                query(&[
                    ("grant_type", "device_token"),
                    ("code", device_code),
                    ("client_id", &a.client_id),
                    ("client_secret", &a.client_secret()),
                ])
            ))
            .header("User-Agent", super::baidu::USER_AGENT)
        } else {
            Request::form(
                &a.ends.token,
                &[
                    ("grant_type", "urn:ietf:params:oauth:grant-type:device_code"),
                    ("client_id", &a.client_id),
                    ("device_code", device_code),
                ],
            )
        };
        // Not reached this time: the code is still good.
        let reply = match send(a.service, req).await {
            Ok(reply) => reply,
            Err(e) => {
                // The words are `send`'s own: what broke, never the address.
                let words = e.to_string();
                let f = Failed::new("sign_in", e.code()).because(&words);
                let head = "sign-in: asking whether the code was entered failed";
                a.failed(false, head, &f, "; asking again", true);
                continue;
            }
        };
        match reply.json()["error"].as_str() {
            Some("authorization_pending") => {}
            Some("slow_down") => every += 5,
            Some("expired_token" | "code_expired") => {
                return fail(a, t, Why::answered(a, expired(), &reply, &held), how);
            }
            None if reply.status >= 500 || reply.status == 429 => {
                let f = Failed::new("sign_in", "service_trouble").answered(reply.status, None);
                let head = "sign-in: asking whether the code was entered failed";
                a.failed(false, head, &f, "; asking less often", true);
                every += 5;
            }
            _ => return accept(a, t, &reply, how, &held).await,
        }
    }
}

// ── Afterwards ──

/// A new access token for `old`.
pub(crate) async fn refresh(a: &Account, old: &Tokens) -> Result<Tokens, Refused> {
    let secret = a.client_secret();
    let mut fields = vec![
        ("client_id", a.client_id.as_str()),
        ("refresh_token", old.refresh.as_str()),
    ];
    if !secret.is_empty() {
        fields.push(("client_secret", &secret));
    }
    let req = if a.service == Service::Baidu {
        // https://pan.baidu.com/union/doc/使用入门/接入授权/faq/ (3): this request for every kind of
        // sign-in.
        let body: serde_json::Map<String, Value> = fields
            .iter()
            .map(|(k, v)| (k.to_string(), json!(v)))
            .collect();
        Request::post(
            a.ends.refresh.clone(),
            "application/json",
            Value::Object(body).to_string().into_bytes(),
        )
        .header("User-Agent", super::baidu::USER_AGENT)
    } else {
        fields.push(("grant_type", "refresh_token"));
        Request::form(&a.ends.refresh, &fields)
    };
    let head = "renewing the sign-in failed";
    let reply = send(a.service, req).await.map_err(|e| {
        // The words are `send`'s own: what broke, never the address.
        let words = e.to_string();
        let f = Failed::new("renew", e.code()).because(&words);
        a.failed(true, head, &f, "", true);
        Refused::Other(e)
    })?;
    let body = reply.json();
    if reply.status < 300 {
        if let Some(t) = tokens_of(&body, Some(old)) {
            return Ok(t);
        }
    }
    let busy = || {
        Refused::Other(RemoteError::Io(format!(
            "{} could not renew the sign-in just now (HTTP {})",
            a.service.name(),
            reply.status
        )))
    };
    let refused = if reply.status >= 500 || reply.status == 429 || body["errno"] == 20033 {
        busy()
    } else if a.service == Service::Baidu {
        // "If the request fails, the old refresh token is no longer good": never try it again.
        Refused::Ended
    } else {
        match body["error"].as_str() {
            Some("invalid_grant" | "interaction_required" | "consent_required") => Refused::Ended,
            Some("temporarily_unavailable") => busy(),
            _ => Refused::Other(token_error(a.service, &reply)),
        }
    };
    // What the service answered, and whether that ends the sign-in or only this try.
    let (code, tail) = match &refused {
        Refused::Ended => ("signed_out", "; the sign-in is over"),
        // `busy`, of which the error's own code says nothing.
        Refused::Other(RemoteError::Io(_)) => ("service_trouble", "; the sign-in is kept"),
        Refused::Other(e) => (e.code(), "; the sign-in is kept"),
    };
    let said = a.said(&reply, &[&old.refresh, &old.access]);
    let f = Failed::new("renew", code).answered(reply.status, said.as_deref());
    a.failed(true, head, &f, tail, true);
    Err(refused)
}

/// Tells the service that the sign-in is over, where it has a request for that. Already forgotten
/// here, so an answer changes nothing. `done`: what was done here (`signed out`, `removed`), for
/// the log.
pub(crate) async fn revoke(a: Account, t: Tokens, done: &str) {
    let name = a.service.name();
    let req = match a.service {
        Service::Google if shared_at_google(&a, &t) => {
            let why = "another saved connection is signed in with a key of the same project, \
                       and would be signed out with it";
            return a.say(false, &format!("{done}; {name} was not told: {why}"));
        }
        Service::Google => Request::form(&a.ends.revoke, &[("token", &t.refresh)]),
        Service::Dropbox => Request {
            method: "POST",
            ..Request::get(a.ends.revoke.clone())
        }
        .header("Authorization", format!("Bearer {}", t.access)),
        Service::OneDrive | Service::Baidu => {
            let why = "it has no request that ends a sign-in";
            return a.say(false, &format!("{done}; {name} was not told: {why}"));
        }
    };
    let head = format!("{done}; telling {name} failed");
    match send(a.service, req).await {
        Ok(reply) if reply.status < 300 => {
            a.say(
                false,
                &format!("{done}; {name} was told to end the sign-in"),
            );
        }
        Ok(reply) => {
            let said = a.said(&reply, &[&t.refresh, &t.access]);
            let f = Failed::new("sign_out", "refused").answered(reply.status, said.as_deref());
            a.failed(true, &head, &f, "", false);
        }
        Err(e) => {
            // The words are `send`'s own: what broke, never the address.
            let words = e.to_string();
            let f = Failed::new("sign_out", e.code()).because(&words);
            a.failed(true, &head, &f, "", false);
        }
    }
}

/// Whether another saved connection is signed in to Google as the same person with a key of the
/// same project. Google would end that sign-in too: "Revocation removes all OAuth 2.0 scopes
/// previously granted to a project, invalidating any issued access or refresh tokens for all
/// clients registered under that project"
/// (<https://developers.google.com/identity/protocols/oauth2/native-app#tokenrevoke>).
fn shared_at_google(a: &Account, t: &Tokens) -> bool {
    // A client ID begins with the number of its project.
    let project = |id: &str| -> Option<String> {
        let (number, _) = id.split_once('-')?;
        let digits = !number.is_empty() && number.bytes().all(|b| b.is_ascii_digit());
        digits.then(|| number.to_string())
    };
    let same_key = |other: &str| {
        other == a.client_id || project(other).is_some_and(|p| Some(p) == project(&a.client_id))
    };
    a.store.list().iter().any(|v| {
        v.conn.id != a.id
            && v.conn.protocol.cloud() == Some(Service::Google)
            && same_key(&v.conn.user)
            && v.cloud.as_ref().is_some_and(|c| {
                // Whose it is, where Google told: unknown counts as the same person.
                let same_person =
                    c.account.is_none() || t.account.is_none() || c.account == t.account;
                c.sign_in == "ok" && same_person
            })
    })
}
