//! Is the rooms server working for this engine? (`GET /api/join/hub-status`.)
//!
//! The rooms server is the signalling hub in Settings › Play Together (`hub_url`): the Rooms list,
//! internet invites and the phone link all go through it. This answers one of three things, the
//! same on every screen that shows it:
//!
//! * `online`: it answers and takes this engine (its friends lookup answered 200, or a live socket
//!   was hosted);
//! * `unreachable`: no answer, or a broken one (DNS, refused, TLS, timeout, 5xx). `cause` says
//!   whose side it is when this engine can tell: `internet` when our own website does not answer
//!   either (this computer is offline), `server` when the website answers and the hub does not
//!   (or the hub answered 5xx);
//! * `update`: the hub refused this engine as too old or as an unknown client (its client gate,
//!   `ps5upload_hub::client`: 403 `update_app` / `unknown_client`).
//!
//! **The probe** asks the hub twice: `GET /health` (any hub has it), then `GET /rooms/status` with
//! no ids and this engine's client header, the cheapest call that passes the client gate (a refused
//! engine gets its 403 there). `ms` is the round trip of that second ask, on the connection the
//! first one opened. One probe at a time, and at most one a minute while something asks
//! ([`FRESH`]); a refresh probes again unless the last answer is only seconds old ([`REFRESH_MIN`]).
//!
//! **Live sockets** count too: what this engine's own hub connections learn (a room hosted, a
//! refusal, a connect that failed) and the Rooms list it fetches for the apps replace the last
//! answer when they are newer, so the status never says "online" while the invite next to it
//! says it can't reach the hub.

use std::collections::HashMap;
use std::sync::Mutex;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use axum::extract::{ConnectInfo, Query};
use axum::http::HeaderMap;
use axum::response::{IntoResponse, Response};
use axum::Json;

use crate::api_types::{HubCause, HubState, HubStatus, HubVia};

/// An answer this young is given again instead of probing.
pub(crate) const FRESH: Duration = Duration::from_secs(60);
/// A refresh does not probe again before this.
pub(crate) const REFRESH_MIN: Duration = Duration::from_secs(5);
/// Each of the probe's asks gives up after this.
const ASK_WAIT: Duration = Duration::from_secs(6);
/// The second check when the hub does not answer: our own website (another provider than the
/// hub). It answering means this computer is online and the hub is the one down.
const REFERENCE: &str = "ps5upload.phantomptr.com:443";
const REFERENCE_WAIT: Duration = Duration::from_secs(4);

/// One thing learnt about a hub.
#[derive(Clone, Debug, PartialEq)]
pub(crate) struct Obs {
    pub state: HubState,
    pub cause: Option<HubCause>,
    pub ms: Option<u32>,
    pub detail: Option<String>,
    pub via: HubVia,
    pub at: Instant,
    pub at_unix_ms: u64,
}

impl Obs {
    fn new(
        state: HubState,
        cause: Option<HubCause>,
        ms: Option<u32>,
        detail: Option<String>,
        via: HubVia,
    ) -> Obs {
        Obs {
            state,
            cause,
            ms,
            detail,
            via,
            at: Instant::now(),
            at_unix_ms: SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .map(|d| d.as_millis() as u64)
                .unwrap_or(0),
        }
    }

    fn view(&self, url: &str) -> HubStatus {
        HubStatus {
            cause: self.cause,
            checked_at: self.at_unix_ms,
            detail: self.detail.clone(),
            ms: self.ms,
            state: self.state,
            url: url.to_string(),
            via: self.via,
        }
    }
}

/// The last thing learnt, by hub address (a few: a bridge may join a friend's hub).
static LAST: Mutex<Option<HashMap<String, Obs>>> = Mutex::new(None);
/// One probe at a time: a second asker waits for the first one's answer.
static PROBING: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

fn last(url: &str) -> Option<Obs> {
    LAST.lock()
        .unwrap_or_else(|e| e.into_inner())
        .as_ref()
        .and_then(|m| m.get(url).cloned())
}

fn record(url: &str, o: Obs) {
    let mut g = LAST.lock().unwrap_or_else(|e| e.into_inner());
    let m = g.get_or_insert_with(HashMap::new);
    if m.len() >= 8 && !m.contains_key(url) {
        m.clear();
    }
    m.insert(url.to_string(), o);
}

/// What a live connection or the list proxy learnt (`state`), newer than any probe. An `online`
/// after an `online` keeps the probe's round trip.
pub(crate) fn note_live(url: &str, state: HubState, detail: Option<String>) {
    let mut o = Obs::new(state, None, None, detail, HubVia::Live);
    if let Some(prev) = last(url) {
        if prev.state == HubState::Online && state == HubState::Online {
            o.ms = prev.ms;
            if o.detail.is_none() {
                o.detail = prev.detail;
            }
        }
    }
    record(url, o);
}

/// A hub's refusal reason (`why` in its 403 body or its `error` frame) that means "update the
/// app": the client gate's `update_app` and `unknown_client`.
pub(crate) fn is_update_why(why: &str) -> bool {
    matches!(why, "update_app" | "unknown_client")
}

/// What the hub's `error` frame on a live socket says about the status (only the client gate's
/// refusals; any other error is about the room, not the hub).
pub(crate) fn note_frame_error(url: &str, why: &str) {
    if is_update_why(why) {
        note_live(url, HubState::Update, Some(why.to_string()));
    }
}

/// A hub socket that could not be opened (DNS, refused, TLS, timeout).
pub(crate) fn note_connect_failed(url: &str, err: &str) {
    note_live(
        url,
        HubState::Unreachable,
        Some(err.chars().take(120).collect()),
    );
}

/// The status of the hub at `url`: the last answer while it is fresh, otherwise a probe (one at a
/// time). `refresh`: probe again unless the last answer is under [`REFRESH_MIN`] old.
pub(crate) async fn status_of(url: &str, refresh: bool) -> HubStatus {
    status_with(url, refresh, REFERENCE).await
}

async fn status_with(url: &str, refresh: bool, reference: &str) -> HubStatus {
    let keep = if refresh { REFRESH_MIN } else { FRESH };
    let asked = Instant::now();
    if let Some(o) = last(url).filter(|o| o.at.elapsed() < keep) {
        return o.view(url);
    }
    let _one = PROBING.lock().await;
    // Another asker probed while this one waited: its answer is as new as one from here.
    if let Some(o) = last(url).filter(|o| o.at >= asked) {
        return o.view(url);
    }
    let o = probe(url, reference).await;
    record(url, o.clone());
    o.view(url)
}

/// How one ask of the probe went: an HTTP status and body, or why there was none.
pub(crate) type Ask = Result<(u16, String), String>;

/// Probes the hub at its WebSocket address `url`.
async fn probe(url: &str, reference: &str) -> Obs {
    let Some(base) = crate::join::room_api::hub_http(url) else {
        return Obs::new(
            HubState::Unreachable,
            None,
            None,
            Some("bad hub address".into()),
            HubVia::Probe,
        );
    };
    let reference = reference.to_string();
    let got = tokio::task::spawn_blocking(move || {
        let (health, status, ms) = probe_http(&base);
        // Only when the hub gave no answer at all: is it this computer or the hub?
        let site_ok = (health.is_err() && status.as_ref().is_none_or(|s| s.is_err()))
            .then(|| reference_answers(&reference));
        (health, status, ms, site_ok)
    })
    .await;
    match got {
        Ok((health, status, ms, site_ok)) => {
            let (state, cause, detail) = classify(&health, status.as_ref(), site_ok);
            let ms = (state == HubState::Online).then_some(ms).flatten();
            if state != HubState::Online {
                crate::log_at!(
                    Info,
                    "together",
                    "rooms server: {} ({})",
                    state.as_str(),
                    detail.as_deref().unwrap_or("")
                );
            }
            Obs::new(state, cause, ms, detail, HubVia::Probe)
        }
        Err(e) => Obs::new(
            HubState::Unreachable,
            None,
            None,
            Some(format!("probe failed: {e}")),
            HubVia::Probe,
        ),
    }
}

/// `GET /health`, then (when the hub answered at all) `GET /rooms/status` with the client header,
/// and the second ask's round trip in ms.
fn probe_http(base: &str) -> (Ask, Option<Ask>, Option<u32>) {
    let cfg = ureq::Agent::config_builder()
        .http_status_as_error(false)
        .timeout_global(Some(ASK_WAIT))
        .build();
    let agent = ureq::Agent::new_with_config(cfg);
    let ask = |path: &str| -> (Ask, u32) {
        let t = Instant::now();
        let r = agent
            .get(&format!("{base}{path}"))
            .header(
                ps5upload_hub::client::CLIENT_HEADER,
                crate::join_net::hub::client_id(),
            )
            .call()
            .map_err(|e| e.to_string())
            .map(|mut r| {
                let code = r.status().as_u16();
                let body = r
                    .body_mut()
                    .with_config()
                    .limit(16 * 1024)
                    .read_to_string()
                    .unwrap_or_default();
                (code, body)
            });
        (r, t.elapsed().as_millis().min(u128::from(u32::MAX)) as u32)
    };
    let (health, health_ms) = ask("/health");
    if health.is_err() {
        return (health, None, None);
    }
    let (status, status_ms) = ask("/rooms/status");
    let ms = match &status {
        Ok(_) => Some(status_ms),
        Err(_) => Some(health_ms),
    };
    (health, Some(status), ms)
}

/// Does our website answer a TCP connect (DNS and a route out)?
fn reference_answers(reference: &str) -> bool {
    use std::net::ToSocketAddrs;
    let Ok(addrs) = reference.to_socket_addrs() else {
        return false;
    };
    addrs
        .take(2)
        .any(|a| std::net::TcpStream::connect_timeout(&a, REFERENCE_WAIT).is_ok())
}

/// The hub's refusal reason in a 403 body (`{"why": …}`).
fn why_of(body: &str) -> Option<String> {
    serde_json::from_str::<serde_json::Value>(body)
        .ok()?
        .get("why")?
        .as_str()
        .map(str::to_string)
}

/// What the probe's answers mean. `health`: `GET /health`; `status`: `GET /rooms/status` (None:
/// not asked, the hub gave no answer to the first); `site_ok`: whether our website answered when
/// the hub gave none (None: not checked).
pub(crate) fn classify(
    health: &Ask,
    status: Option<&Ask>,
    site_ok: Option<bool>,
) -> (HubState, Option<HubCause>, Option<String>) {
    use HubState::*;
    let server = Some(HubCause::Server);
    let http = |c: u16| Some(format!("http {c}"));
    match status {
        Some(Ok((200, _))) => (Online, None, None),
        // Busy (rate limited) is still a hub that answers and takes us.
        Some(Ok((429, _))) => (Online, None, Some("busy".into())),
        Some(Ok((403, body))) => match why_of(body) {
            Some(w) if is_update_why(&w) => (Update, None, Some(w)),
            Some(w) => (Unreachable, server, Some(w)),
            None => (Unreachable, server, http(403)),
        },
        // A hub without rooms (an older self-hosted one) that is up: invites still work.
        Some(Ok((404, _))) if matches!(health, Ok((200, _))) => {
            (Online, None, Some("no_rooms".into()))
        }
        Some(Ok((c, _))) => (Unreachable, server, http(*c)),
        Some(Err(e)) => (Unreachable, None, Some(short(e))),
        None => match health {
            Ok((c, _)) => (Unreachable, server, http(*c)),
            Err(e) => (
                Unreachable,
                site_ok.map(|ok| {
                    if ok {
                        HubCause::Server
                    } else {
                        HubCause::Internet
                    }
                }),
                Some(short(e)),
            ),
        },
    }
}

fn short(e: &str) -> String {
    e.chars().take(120).collect()
}

#[derive(serde::Deserialize, Default)]
pub struct HubStatusQuery {
    /// `1`: probe again now (unless the last answer is seconds old).
    #[serde(default)]
    refresh: Option<String>,
}

/// `GET /api/join/hub-status[?refresh=1]`: the rooms server's status ([`HubStatus`]), for the
/// Rooms list and Play Together's invite. The host's own screens only, like the list.
pub async fn route(
    ConnectInfo(peer): ConnectInfo<std::net::SocketAddr>,
    headers: HeaderMap,
    Query(q): Query<HubStatusQuery>,
) -> Response {
    if let Some(r) = crate::join::guard(&peer, &headers) {
        return r;
    }
    let refresh = matches!(q.refresh.as_deref(), Some("1" | "true"));
    let url = crate::join::settings().hub_url;
    Json(status_of(&url, refresh).await).into_response()
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::http::StatusCode;
    use axum::routing::get;
    use std::sync::atomic::{AtomicU16, AtomicUsize, Ordering};
    use std::sync::Arc;

    fn ok(c: u16, b: &str) -> Ask {
        Ok((c, b.to_string()))
    }

    #[test]
    fn answers_are_classified() {
        use HubState::*;
        let up = ok(200, "ok\n");
        assert_eq!(
            classify(&up, Some(&ok(200, "{\"rooms\":{}}")), None).0,
            Online
        );
        assert_eq!(classify(&up, Some(&ok(429, "")), None).0, Online);
        let (s, c, d) = classify(&up, Some(&ok(403, "{\"why\":\"update_app\"}")), None);
        assert_eq!((s, c, d.as_deref()), (Update, None, Some("update_app")));
        let (s, _, d) = classify(&up, Some(&ok(403, "{\"why\":\"unknown_client\"}")), None);
        assert_eq!((s, d.as_deref()), (Update, Some("unknown_client")));
        // Blocked is the hub refusing for another reason: not something an update fixes.
        let (s, c, _) = classify(&up, Some(&ok(403, "{\"why\":\"blocked\"}")), None);
        assert_eq!((s, c), (Unreachable, Some(HubCause::Server)));
        assert_eq!(classify(&up, Some(&ok(404, "not found")), None).0, Online);
        let (s, c, d) = classify(&up, Some(&ok(503, "")), None);
        assert_eq!(
            (s, c, d.as_deref()),
            (Unreachable, Some(HubCause::Server), Some("http 503"))
        );
        // No answer from the hub: whose side is told by the second check, when it ran.
        let down: Ask = Err("dns error".into());
        assert_eq!(classify(&down, None, Some(true)).1, Some(HubCause::Server));
        assert_eq!(
            classify(&down, None, Some(false)).1,
            Some(HubCause::Internet)
        );
        assert_eq!(classify(&down, None, None).1, None);
        // A proxy in front of a dead hub answers /health with 502.
        let (s, c, _) = classify(&ok(502, ""), None, None);
        assert_eq!((s, c), (Unreachable, Some(HubCause::Server)));
    }

    /// A fake hub: /health always "ok"; /rooms/status answers `code` (403 with `why`).
    struct Fake {
        url: String,
        code: Arc<AtomicU16>,
        asks: Arc<AtomicUsize>,
    }

    async fn fake_hub(why: &'static str) -> Fake {
        let code = Arc::new(AtomicU16::new(200));
        let asks = Arc::new(AtomicUsize::new(0));
        let (c, a) = (code.clone(), asks.clone());
        let app = axum::Router::new()
            .route("/health", get(|| async { "ok\n" }))
            .route(
                "/rooms/status",
                get(move |h: HeaderMap| {
                    let (c, a) = (c.clone(), a.clone());
                    async move {
                        a.fetch_add(1, Ordering::SeqCst);
                        // The engine names itself, as the hub's gate needs.
                        let named = h
                            .get(ps5upload_hub::client::CLIENT_HEADER)
                            .and_then(|v| v.to_str().ok())
                            .is_some_and(|v| v.starts_with("engine/"));
                        let code = c.load(Ordering::SeqCst);
                        let body = if code == 403 {
                            format!("{{\"why\":\"{why}\"}}")
                        } else if named {
                            "{\"rooms\":{}}".to_string()
                        } else {
                            "{\"why\":\"unknown_client\"}".to_string()
                        };
                        let code = if named { code } else { 403 };
                        (StatusCode::from_u16(code).unwrap(), body)
                    }
                }),
            );
        let l = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = l.local_addr().unwrap();
        tokio::spawn(async move {
            let _ = axum::serve(l, app).await;
        });
        Fake {
            url: format!("ws://{addr}/ws"),
            code,
            asks,
        }
    }

    /// A port nothing listens on (bound, then let go).
    fn dead_port() -> u16 {
        let l = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        l.local_addr().unwrap().port()
    }

    #[tokio::test]
    async fn probe_follows_the_hub() {
        let hub = fake_hub("update_app").await;
        let st = status_with(&hub.url, false, "127.0.0.1:1").await;
        assert_eq!(st.state, HubState::Online);
        assert!(st.ms.is_some());
        assert_eq!(st.via, HubVia::Probe);
        assert_eq!(hub.asks.load(Ordering::SeqCst), 1);

        // Fresh: no second probe.
        let again = status_with(&hub.url, false, "127.0.0.1:1").await;
        assert_eq!(again.checked_at, st.checked_at);
        assert_eq!(hub.asks.load(Ordering::SeqCst), 1);

        // The hub starts refusing this engine as too old; a refresh only seconds after the last
        // probe keeps the answer, an older one probes again.
        hub.code.store(403, Ordering::SeqCst);
        freshen(&hub.url);
        assert_eq!(
            status_with(&hub.url, true, "127.0.0.1:1").await.state,
            HubState::Online
        );
        age(&hub.url, REFRESH_MIN + Duration::from_secs(1));
        let st = status_with(&hub.url, true, "127.0.0.1:1").await;
        assert_eq!(
            (st.state, st.detail.as_deref()),
            (HubState::Update, Some("update_app"))
        );
        assert_eq!(st.ms, None);

        // Down for a while: after the fresh minute it is asked again.
        hub.code.store(503, Ordering::SeqCst);
        age(&hub.url, FRESH + Duration::from_secs(1));
        let st = status_with(&hub.url, false, "127.0.0.1:1").await;
        assert_eq!(
            (st.state, st.cause),
            (HubState::Unreachable, Some(HubCause::Server))
        );
    }

    #[tokio::test]
    async fn no_answer_says_whose_side() {
        let url = format!("ws://127.0.0.1:{}/ws", dead_port());
        // Our website "answers" (a listener here): the hub is the one down.
        let site = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let site_addr = site.local_addr().unwrap().to_string();
        let st = status_with(&url, true, &site_addr).await;
        assert_eq!(
            (st.state, st.cause),
            (HubState::Unreachable, Some(HubCause::Server))
        );
        // Nothing answers: this computer's internet.
        age(&url, REFRESH_MIN + Duration::from_secs(1));
        let st = status_with(&url, true, &format!("127.0.0.1:{}", dead_port())).await;
        assert_eq!(
            (st.state, st.cause),
            (HubState::Unreachable, Some(HubCause::Internet))
        );
    }

    #[tokio::test]
    async fn live_sockets_win_over_an_older_probe() {
        let hub = fake_hub("update_app").await;
        let st = status_with(&hub.url, false, "127.0.0.1:1").await;
        assert_eq!(st.state, HubState::Online);
        // An invite's socket could not connect: the status says so at once (no probe).
        note_connect_failed(&hub.url, "connect: refused");
        let st = status_with(&hub.url, false, "127.0.0.1:1").await;
        assert_eq!((st.state, st.via), (HubState::Unreachable, HubVia::Live));
        assert_eq!(hub.asks.load(Ordering::SeqCst), 1);
        // Hosted again; then a hosted after a hosted keeps no stale ms of the failure.
        note_live(&hub.url, HubState::Online, None);
        let st = status_with(&hub.url, false, "127.0.0.1:1").await;
        assert_eq!((st.state, st.ms), (HubState::Online, None));
        // The client gate's refusal on a socket; any other error frame changes nothing.
        note_frame_error(&hub.url, "room_taken");
        assert_eq!(
            status_with(&hub.url, false, "x:1").await.state,
            HubState::Online
        );
        note_frame_error(&hub.url, "update_app");
        assert_eq!(
            status_with(&hub.url, false, "x:1").await.state,
            HubState::Update
        );
    }

    #[test]
    fn online_after_online_keeps_the_round_trip() {
        let url = "ws://keep.invalid/ws";
        record(
            url,
            Obs::new(HubState::Online, None, Some(42), None, HubVia::Probe),
        );
        note_live(url, HubState::Online, None);
        let o = last(url).unwrap();
        assert_eq!((o.ms, o.via), (Some(42), HubVia::Live));
    }

    /// Makes the last answer for `url` brand new (the test does not depend on how fast it runs).
    fn freshen(url: &str) {
        let mut g = LAST.lock().unwrap();
        if let Some(o) = g.as_mut().and_then(|m| m.get_mut(url)) {
            o.at = Instant::now();
        }
    }

    /// Makes the last answer for `url` look `by` older.
    fn age(url: &str, by: Duration) {
        let mut g = LAST.lock().unwrap();
        if let Some(o) = g.as_mut().and_then(|m| m.get_mut(url)) {
            o.at = o.at.checked_sub(by).unwrap();
        }
    }
}
