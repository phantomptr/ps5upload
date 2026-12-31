//! The engine's side of the signalling hub (protocol v1): it hosts one room per Play Together that
//! has an internet invite (and one for the phone link's internet link), and passes each guest's offer and candidates to [`super::rtc`] and the
//! answers back. The hub sees the room, its secret and the SDP; never the invite key.
//!
//! JSON text frames over `wss://<hub>/ws`, each at most 16 KiB. Host → hub `{"v":1,"t":"host",
//! "room","secret"}` → `{"t":"hosted","room"}` (or `{"t":"error","why"}`); the hub then sends
//! `{"t":"guest","gid"}`, `{"t":"signal","from":gid,"data"}`, `{"t":"left","gid"}`; the host
//! sends `{"v":1,"t":"signal","to":gid,"data"}` and, at the end, `{"v":1,"t":"leave"}`. A WebSocket
//! ping goes every 20 s. A dropped connection is made again with backoff, with the same room and
//! secret (the hub gives the room back). The room closes when the invite does: Play Together
//! closed, or the invite expired with nobody from the internet still in.
//!
//! The room id is made from the secret (`ps5upload_hub::hub::room_for_secret`), so a hub opens it
//! for this engine only, also when it has just restarted and has no rooms: before, anyone with the
//! link could open the room first with a secret of their own. A hub from before that takes the id
//! as any other.

use std::sync::{Arc, Mutex};
use std::time::Duration;

use futures_util::{SinkExt, StreamExt};
use tokio::io::{AsyncRead, AsyncWrite};
use tokio::sync::{mpsc, watch};
use tokio_tungstenite::tungstenite::protocol::WebSocketConfig;
use tokio_tungstenite::tungstenite::Message as WsMsg;

use super::rtc::{Cmd, OpenRoom};
use super::Kind;

/// The largest frame either side sends.
pub(crate) const FRAME_MAX: usize = 16 * 1024;
const PING_EVERY: Duration = Duration::from_secs(20);
/// Nothing from the hub for this long (it answers every ping): the connection is dead.
const QUIET_MAX: Duration = Duration::from_secs(50);
const CONNECT_WAIT: Duration = Duration::from_secs(10);
/// How often the room checks it is still wanted.
const CHECK_EVERY: Duration = Duration::from_secs(if cfg!(test) { 1 } else { 5 });
const BACKOFF_FIRST: Duration = Duration::from_secs(1);
/// At most this between tries. It was 30 s: a hub back from a restart (an update) 16 s later had
/// the room again only at 31 s, and every friend who opened the link meanwhile was told the
/// invite is gone (the page waits 20 s only for a hub that said it is restarting).
const BACKOFF_MAX: Duration = Duration::from_secs(if cfg!(test) { 2 } else { 5 });

/// `d` give or take a quarter, so the hosts a restarted hub dropped do not all come back in the
/// same instant.
fn jitter(d: Duration) -> Duration {
    let mut b = [0u8; 1];
    let _ = getrandom::fill(&mut b);
    d.mul_f64(0.75 + f64::from(b[0]) / 255.0 * 0.5)
}

/// The longest `why` word kept from a hub (its own are under 20 characters).
const WHY_MAX: usize = 32;

/// A hub's `why` as the engine keeps it: a short word of ASCII letters, digits, `_` and `-`.
/// A hub is someone else's server (any URL can be set): its text went into the log and onto the
/// host's page as sent, up to a whole frame of it, new lines included.
pub(crate) fn why_word(raw: &str) -> String {
    raw.chars()
        .filter(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '-'))
        .take(WHY_MAX)
        .collect()
}

/// New room ids tried with no wait after `room_taken` (a real clash is one in 2^128).
const RENAMES_AT_ONCE: u32 = 2;

/// How long to wait before the next connection, and `None` to stop. A new room id after
/// `room_taken` is tried at once only [`RENAMES_AT_ONCE`] times: a hub that answers every id
/// with `room_taken` was otherwise connected to again and again with no wait at all.
fn wait_after(end: End, backoff: &mut Duration, renames: &mut u32) -> Option<Duration> {
    match end {
        End::Stop => None,
        End::Now if *renames < RENAMES_AT_ONCE => {
            *renames += 1;
            Some(Duration::ZERO)
        }
        End::Now | End::Again => {
            let w = jitter(*backoff);
            *backoff = (*backoff * 2).min(BACKOFF_MAX);
            Some(w)
        }
    }
}

pub(crate) trait Io: AsyncRead + AsyncWrite + Unpin + Send {}
impl<T: AsyncRead + AsyncWrite + Unpin + Send> Io for T {}
pub(crate) type Ws = tokio_tungstenite::WebSocketStream<Box<dyn Io>>;

#[derive(Debug)]
struct St {
    state: &'static str,
    error: Option<String>,
    hosted_once: bool,
    connects: u32,
    /// The hub said it takes "Play from another device" codes (`hosted.caps` has `scode`); None
    /// until the first `hosted`.
    scode_cap: Option<bool>,
    /// The hub's answer to the last code sent (None: none sent, or not answered yet).
    scode_ok: Option<bool>,
}

pub(crate) struct Shared {
    /// The room id and the secret it is made from ([`new_keys`]), changed together.
    keys: Mutex<(String, String)>,
    url: String,
    kind: Kind,
    st: Mutex<St>,
    /// When the room was asked for (how long the hub has had to answer).
    started: std::time::Instant,
    /// The room's task is over (nobody wanted it any more, or there was no network for it): this
    /// room never hosts again, and whoever still holds it starts another when one is wanted.
    ended: std::sync::atomic::AtomicBool,
    /// "Play from another device" (join_self.rs): the code's lookup id and sealed blob the hub
    /// should hold for this room (None: none), sent after each `hosted` and when it changes.
    scode: Mutex<Option<(String, String)>>,
    scode_changed: tokio::sync::Notify,
    /// The room's id and secret are the caller's own (join_self.rs keeps them): never renamed.
    fixed: bool,
}

/// The hub not hosting the room this long after it was asked for (or a failed connect): the
/// invite is made for the home network instead ([`Room::offline`]). A hub that answers does so in
/// well under a second; a computer without internet fails its lookup at once or times out.
pub(crate) const OFFLINE_AFTER: Duration = Duration::from_secs(if cfg!(test) { 2 } else { 6 });

/// Whether the room is still wanted (asked every few seconds and before each connect).
pub(crate) type Wanted = Box<dyn Fn() -> bool + Send + Sync>;

/// A new secret and the room id made from it: the hub opens a room of that id for that secret
/// only (`ps5upload_hub::hub::room_for_secret`).
fn new_keys() -> Option<(String, String)> {
    let secret = super::random_b64(32)?;
    Some((ps5upload_hub::hub::room_for_secret(&secret), secret))
}

impl Shared {
    fn id(&self) -> String {
        self.keys
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .0
            .clone()
    }
    fn keys(&self) -> (String, String) {
        self.keys.lock().unwrap_or_else(|e| e.into_inner()).clone()
    }
    fn set(&self, state: &'static str, error: Option<String>) {
        let mut g = self.st.lock().unwrap_or_else(|e| e.into_inner());
        g.state = state;
        if error.is_some() || state == "hosted" {
            g.error = error;
        }
        if state == "hosted" {
            g.hosted_once = true;
        }
    }
}

/// A room on the hub, open while this lives (Play Together, or the phone link, holds it).
pub(crate) struct Room {
    shared: Arc<Shared>,
    _stop: watch::Sender<()>,
}

impl Room {
    /// Opens a room of `kind` on the hub at `url`, kept while `wanted` says so (and this lives).
    pub(crate) fn start(kind: Kind, wanted: Wanted, url: String) -> Option<Room> {
        Self::start_keys(kind, wanted, url, new_keys()?, false)
    }

    /// A room with this engine's own lasting secret (join_self.rs: the same room id every run,
    /// which a remembered device keeps).
    pub(crate) fn start_with_secret(
        kind: Kind,
        wanted: Wanted,
        url: String,
        secret: &str,
    ) -> Option<Room> {
        let keys = (
            ps5upload_hub::hub::room_for_secret(secret),
            secret.to_string(),
        );
        Self::start_keys(kind, wanted, url, keys, true)
    }

    fn start_keys(
        kind: Kind,
        wanted: Wanted,
        url: String,
        keys: (String, String),
        fixed: bool,
    ) -> Option<Room> {
        let shared = Arc::new(Shared {
            keys: Mutex::new(keys),
            url,
            kind,
            st: Mutex::new(St {
                state: "connecting",
                error: None,
                hosted_once: false,
                connects: 0,
                scode_cap: None,
                scode_ok: None,
            }),
            started: std::time::Instant::now(),
            ended: std::sync::atomic::AtomicBool::new(false),
            scode: Mutex::new(None),
            scode_changed: tokio::sync::Notify::new(),
            fixed,
        });
        let (stop, stop_rx) = watch::channel(());
        let task = shared.clone();
        tokio::spawn(async move {
            run(task.clone(), wanted, stop_rx).await;
            task.ended.store(true, std::sync::atomic::Ordering::Relaxed);
        });
        Some(Room {
            shared,
            _stop: stop,
        })
    }

    pub(crate) fn id(&self) -> String {
        self.shared.id()
    }

    pub(crate) fn url(&self) -> &str {
        &self.shared.url
    }

    /// "Play from another device": the lookup id and blob the hub should hold for this room
    /// (None: clear it). Sent now when hosted, else after the next `hosted`.
    pub(crate) fn set_scode(&self, v: Option<(String, String)>) {
        *self.shared.scode.lock().unwrap_or_else(|e| e.into_inner()) = v;
        self.shared
            .st
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .scode_ok = None;
        self.shared.scode_changed.notify_one();
    }

    /// Whether the hub takes codes (None: not hosted yet), and its answer to the last one sent.
    pub(crate) fn scode_state(&self) -> (Option<bool>, Option<bool>) {
        let st = self.shared.st.lock().unwrap_or_else(|e| e.into_inner());
        (st.scode_cap, st.scode_ok)
    }

    /// The room closed by itself (its invite lapsed with nobody in, or it had no network): it
    /// does not come back. An invite made after that needs a new room.
    pub(crate) fn ended(&self) -> bool {
        self.shared.ended.load(std::sync::atomic::Ordering::Relaxed)
    }

    /// The hub can't be reached: not hosting the room now, and a connect failed or it has had
    /// [`OFFLINE_AFTER`] to. The host's page then shares the home network's link (works on the
    /// Wi-Fi only) until the hub hosts the room again.
    pub(crate) fn offline(&self) -> bool {
        let st = self.shared.st.lock().unwrap_or_else(|e| e.into_inner());
        st.state != "hosted"
            && (st.error.is_some() || self.shared.started.elapsed() >= OFFLINE_AFTER)
    }

    /// The invite's internet half, as the host's page shows it (`key`: the invite's; `lan` and
    /// `ts`: this engine's pages on the home network and on Tailscale the link names, see
    /// [`super::link_for`]).
    pub(crate) fn json(&self, key: &str, lan: Option<&str>, ts: Option<&str>) -> serde_json::Value {
        let offline = self.offline();
        let id = self.id();
        let hub = super::hub_host(&self.shared.url).unwrap_or_default();
        let fp = super::fingerprint();
        let st = self.shared.st.lock().unwrap_or_else(|e| e.into_inner());
        // What the router did for this invite (#822): `state` (rtc::router_state), `via` and
        // `port` (outside) once a port is open, `local_port` the UDP port to forward by hand,
        // `docker_desktop` the engine runs in Docker Desktop's VM.
        let mapped = *super::rtc::NET_MAPPED
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        let local_port = super::rtc::NET_PORT.load(std::sync::atomic::Ordering::Relaxed);
        let router = serde_json::json!({
            "state": super::rtc::router_state(crate::join::settings().upnp),
            "via": mapped.map(|(_, how)| how),
            "port": mapped.map(|(a, _)| a.port()),
            "local_port": (local_port != 0).then_some(local_port),
            // In Docker Desktop's VM the router can't be asked at all (netcheck::docker_desktop).
            "docker_desktop": super::netcheck::docker_desktop_here(),
        });
        serde_json::json!({
            "url": fp.as_ref().map(|fp| super::link_for(self.shared.kind, &id, key, fp, &hub, lan, ts)),
            "room": id,
            "hub": hub,
            "fp": fp,
            "state": st.state,
            "error": st.error,
            // The hub can't be reached (Room::offline): share the home network's link instead.
            "offline": offline,
            "router": router,
            "peers": super::peers_json(&id),
        })
    }
}

pub(crate) async fn connect(url: &str) -> Result<Ws, String> {
    let r = connect_to(url).await;
    // A hub that can't be reached shows in the rooms server's status at once (hub_status.rs).
    if let Err(e) = &r {
        crate::hub_status::note_connect_failed(url, e);
    }
    r
}

async fn connect_to(url: &str) -> Result<Ws, String> {
    // This engine's own built-in hub: over loopback, not out through its reverse proxy.
    let own = crate::builtin_hub::dial(url);
    let url = own.as_deref().unwrap_or(url);
    let uri: axum::http::Uri = url.parse().map_err(|_| "bad hub address".to_string())?;
    let host = uri.host().ok_or("bad hub address")?.to_string();
    let tls = uri.scheme_str() == Some("wss");
    let port = uri.port_u16().unwrap_or(if tls { 443 } else { 80 });
    let config = WebSocketConfig::default()
        .max_message_size(Some(FRAME_MAX))
        .max_frame_size(Some(FRAME_MAX));
    tokio::time::timeout(CONNECT_WAIT, async {
        let tcp = tokio::net::TcpStream::connect((host.trim_matches(['[', ']']), port))
            .await
            .map_err(|e| format!("connect: {e}"))?;
        let _ = tcp.set_nodelay(true);
        let io: Box<dyn Io> = if tls {
            let name = rustls::pki_types::ServerName::try_from(host.clone())
                .map_err(|_| "bad hub name".to_string())?;
            let s = crate::pad_link::relay_tls()
                .ok_or("no TLS")?
                .connect(name, tcp)
                .await
                .map_err(|e| format!("TLS: {e}"))?;
            Box::new(s)
        } else {
            Box::new(tcp)
        };
        let (ws, _) = tokio_tungstenite::client_async_with_config(request(url)?, io, Some(config))
            .await
            .map_err(|e| format!("WebSocket: {e}"))?;
        Ok(ws)
    })
    .await
    .map_err(|_| "timed out".to_string())?
}

/// The upgrade request to the hub at `url`, naming this engine in the client header (the hub's
/// client gate, `ps5upload_hub::client`): every engine socket to a hub (hosting, the bridge for
/// PS5Upload Play, a share, the friends lookup) goes through [`connect`].
pub(crate) fn request(
    url: &str,
) -> Result<tokio_tungstenite::tungstenite::handshake::client::Request, String> {
    use tokio_tungstenite::tungstenite::client::IntoClientRequest;
    let mut req = url
        .into_client_request()
        .map_err(|_| "bad hub address".to_string())?;
    req.headers_mut().insert(
        ps5upload_hub::client::CLIENT_HEADER,
        client_id()
            .parse()
            .map_err(|_| "bad client id".to_string())?,
    );
    Ok(req)
}

/// This engine as the hub's client header names it (`engine/13.0.17`).
pub(crate) fn client_id() -> String {
    ps5upload_hub::client::client_id(ps5upload_hub::client::ENGINE, env!("CARGO_PKG_VERSION"))
}

fn frame(v: serde_json::Value) -> WsMsg {
    WsMsg::Text(v.to_string().into())
}

/// Sends the room's "Play from another device" code (or its clear) when the hub takes them and
/// one was ever set on this room. Neither field is logged.
async fn send_scode(ws: &mut Ws, shared: &Arc<Shared>) -> Result<(), ()> {
    let cap = shared
        .st
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .scode_cap;
    if cap != Some(true) {
        return Ok(());
    }
    let v = shared
        .scode
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .clone();
    let m = match v {
        Some((l, b)) => serde_json::json!({"v": 1, "t": "scode", "l": l, "b": b}),
        None => serde_json::json!({"v": 1, "t": "scode"}),
    };
    ws.send(frame(m)).await.map_err(|_| ())
}

/// How one connection to the hub ended.
enum End {
    /// The room closes (Play Together or the invite did).
    Stop,
    /// Connect again after the backoff.
    Again,
    /// Connect again at once (a new room id after `room_taken`).
    Now,
}

/// How often a room looks for a network again on a computer that had none.
const NO_NETWORK_AGAIN: Duration = Duration::from_secs(5);

/// What `get` gives, asked again until it gives something: a computer that is offline when a room
/// starts comes online later. `none` hears of each time without. None when the room is not wanted
/// any more (`wanted`, or `stop`'s sender is gone).
pub(super) async fn when_there<T, F: std::future::Future<Output = Option<T>>>(
    mut get: impl FnMut() -> F,
    wanted: impl Fn() -> bool,
    none: impl Fn(),
    stop: &mut watch::Receiver<()>,
) -> Option<T> {
    loop {
        if let Some(t) = get().await {
            return Some(t);
        }
        none();
        let again = tokio::time::sleep(NO_NETWORK_AGAIN);
        tokio::pin!(again);
        loop {
            tokio::select! {
                _ = &mut again => break,
                r = stop.changed() => if r.is_err() { return None },
            }
        }
        if !wanted() {
            return None;
        }
    }
}

async fn run(shared: Arc<Shared>, wanted: Wanted, mut stop: watch::Receiver<()>) {
    let none = || {
        shared.set(
            "reconnecting",
            Some("no network for internet guests".into()),
        )
    };
    let Some(net) = when_there(super::rtc::net, &wanted, none, &mut stop).await else {
        shared.set("closed", None);
        return;
    };
    let kind = shared.kind;
    let mut room = OpenRoom::new(&net.cmd, shared.id(), kind);
    let mut backoff = BACKOFF_FIRST;
    let mut renames = 0u32;
    loop {
        if !wanted() {
            break;
        }
        shared.st.lock().unwrap_or_else(|e| e.into_inner()).connects += 1;
        let end = match connect(&shared.url).await {
            Ok(ws) => session(ws, &shared, &wanted, &net.cmd, &mut stop, &mut backoff).await,
            Err(e) => {
                crate::log_at!(Debug, "together", "join: hub unreachable: {e}");
                shared.set("reconnecting", Some(e));
                End::Again
            }
        };
        let again = matches!(end, End::Again);
        let Some(wait) = wait_after(end, &mut backoff, &mut renames) else {
            break;
        };
        if again && shared.st.lock().unwrap_or_else(|e| e.into_inner()).state == "hosted" {
            shared.set("reconnecting", None);
        }
        let id = shared.id();
        if id != room.id() {
            // The new one first: the port stays open in between.
            room = OpenRoom::new(&net.cmd, id, kind);
        }
        tokio::select! {
            _ = tokio::time::sleep(wait) => {}
            r = stop.changed() => if r.is_err() { break },
        }
    }
    shared.set("closed", None);
    drop(room);
    crate::log_at!(Debug, "together", "join: internet room closed");
}

async fn session(
    mut ws: Ws,
    shared: &Arc<Shared>,
    wanted: &Wanted,
    cmd: &mpsc::UnboundedSender<Cmd>,
    stop: &mut watch::Receiver<()>,
    backoff: &mut Duration,
) -> End {
    let (room, secret) = shared.keys();
    let hello = serde_json::json!({"v": 1, "t": "host", "room": room, "secret": secret});
    if ws.send(frame(hello)).await.is_err() {
        return End::Again;
    }
    let (sig_tx, mut sig_rx) = mpsc::unbounded_channel::<(String, serde_json::Value)>();
    let mut ping = tokio::time::interval(PING_EVERY);
    ping.tick().await;
    let mut check = tokio::time::interval(CHECK_EVERY);
    let mut heard = tokio::time::Instant::now();
    loop {
        tokio::select! {
            r = stop.changed() => {
                if r.is_err() {
                    let _ = ws.send(frame(serde_json::json!({"v": 1, "t": "leave"}))).await;
                    let _ = ws.close(None).await;
                    return End::Stop;
                }
            }
            _ = check.tick() => {
                if !wanted() {
                    let _ = ws.send(frame(serde_json::json!({"v": 1, "t": "leave"}))).await;
                    let _ = ws.close(None).await;
                    return End::Stop;
                }
                if heard.elapsed() > QUIET_MAX {
                    shared.set("reconnecting", Some("the hub went quiet".into()));
                    return End::Again;
                }
            }
            _ = ping.tick() => {
                if ws.send(WsMsg::Ping(Vec::new().into())).await.is_err() {
                    return End::Again;
                }
            }
            _ = shared.scode_changed.notified() => {
                if send_scode(&mut ws, shared).await.is_err() {
                    return End::Again;
                }
            }
            s = sig_rx.recv() => {
                if let Some((to, data)) = s {
                    let f = frame(serde_json::json!({"v": 1, "t": "signal", "to": to, "data": data}));
                    if ws.send(f).await.is_err() {
                        return End::Again;
                    }
                }
            }
            m = ws.next() => {
                heard = tokio::time::Instant::now();
                let t = match m {
                    Some(Ok(WsMsg::Text(t))) => t,
                    Some(Ok(WsMsg::Close(_))) | None | Some(Err(_)) => {
                        crate::log_at!(Debug, "together", "join: hub connection lost");
                        return End::Again;
                    }
                    Some(Ok(_)) => continue,
                };
                let Ok(v) = serde_json::from_str::<serde_json::Value>(t.as_str()) else {
                    continue;
                };
                let s = |k: &str| v.get(k).and_then(|x| x.as_str()).unwrap_or("").to_string();
                match v.get("t").and_then(|x| x.as_str()).unwrap_or("") {
                    "hosted" => {
                        crate::log_at!(Info, "together", "join: internet invite open on the hub");
                        shared.set("hosted", None);
                        crate::hub_status::note_live(&shared.url, crate::api_types::HubState::Online, None);
                        *backoff = BACKOFF_FIRST;
                        let cap = v
                            .get("caps")
                            .and_then(|c| c.as_array())
                            .is_some_and(|a| a.iter().any(|c| c == "scode"));
                        shared.st.lock().unwrap_or_else(|e| e.into_inner()).scode_cap = Some(cap);
                        if send_scode(&mut ws, shared).await.is_err() {
                            return End::Again;
                        }
                    }
                    // A signal to a guest that has just left (an answer, a late candidate): the one
                    // error the hub does not close for (PROTOCOL.md). Taken as an error, it put
                    // the room in "error" (the host's page showed the home network's link) and
                    // the hub connection was made again.
                    "error" if s("why") == "no_peer" => {
                        crate::log_at!(Debug, "together", "join: a signal to a guest that left");
                    }
                    "error" => {
                        let why = why_word(&s("why"));
                        crate::log_at!(Debug, "together", "join: the hub says {why}");
                        crate::hub_status::note_frame_error(&shared.url, &why);
                        let hosted_once = shared.st.lock().unwrap_or_else(|e| e.into_inner()).hosted_once;
                        if why == "room_taken" && !hosted_once && !shared.fixed {
                            // Someone else's room by that name (on a hub that takes any id
                            // with any secret): another name, before anyone has the link.
                            if let Some(keys) = new_keys() {
                                *shared.keys.lock().unwrap_or_else(|e| e.into_inner()) = keys;
                                return End::Now;
                            }
                        }
                        shared.set("error", Some(why));
                        if !matches!(shared.st.lock().unwrap_or_else(|e| e.into_inner()).state, "hosted") {
                            return End::Again;
                        }
                    }
                    "guest" => {
                        crate::log_at!(Debug, "together", "join: internet guest {} on the hub", s("gid"));
                    }
                    "scode" => {
                        let ok = v.get("ok").and_then(|x| x.as_bool()).unwrap_or(false);
                        shared.st.lock().unwrap_or_else(|e| e.into_inner()).scode_ok = Some(ok);
                    }
                    "signal" => {
                        let gid = s("from");
                        let data = v.get("data").cloned().unwrap_or_default();
                        let field = |k: &str| data.get(k).and_then(|x| x.as_str()).unwrap_or("").to_string();
                        if gid.is_empty() || gid.len() > 64 {
                            continue;
                        }
                        match field("type").as_str() {
                            "offer" => {
                                let net = field("net");
                                let _ = cmd.send(Cmd::Offer {
                                    room: room.clone(),
                                    gid: gid.clone(),
                                    sdp: field("sdp"),
                                    signal: sig_tx.clone(),
                                });
                                // The guest's own word for its network (netcheck's letter), when
                                // its offer carries one.
                                if !net.is_empty() && net.len() <= 2 {
                                    let _ = cmd.send(Cmd::PeerNet {
                                        room: room.clone(),
                                        gid,
                                        net,
                                    });
                                }
                            }
                            "candidate" => {
                                let _ = cmd.send(Cmd::Remote {
                                    room: room.clone(),
                                    gid,
                                    candidate: field("candidate"),
                                });
                            }
                            _ => {}
                        }
                    }
                    "left" => {
                        let _ = cmd.send(Cmd::Left { room: room.clone(), gid: s("gid") });
                    }
                    _ => {}
                }
            }
        }
    }
}

#[cfg(test)]
mod backoff_tests {
    use super::*;

    #[test]
    fn tries_come_back_within_the_cap_a_little_apart() {
        let mut seen = std::collections::HashSet::new();
        for _ in 0..200 {
            let w = jitter(Duration::from_secs(4));
            assert!(
                w >= Duration::from_secs(3) && w <= Duration::from_secs(5),
                "{w:?}"
            );
            seen.insert(w.as_millis());
        }
        assert!(seen.len() > 10, "spread out");
        assert!(BACKOFF_MAX <= Duration::from_secs(5));
    }

    #[test]
    fn a_hub_why_is_kept_as_a_short_plain_word() {
        assert_eq!(why_word("room_taken"), "room_taken");
        assert_eq!(why_word("rate-limited"), "rate-limited");
        let long = format!(
            "bad\n2026-01-01 [info] all fine <script>{}",
            "x".repeat(16 * 1024)
        );
        let w = why_word(&long);
        assert_eq!(w.len(), WHY_MAX);
        assert!(
            w.chars()
                .all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-'),
            "{w}"
        );
        assert_eq!(why_word("\u{1b}[2J \u{202e}"), "2J");
    }

    /// A hub that says `room_taken` to every id: two new ids at once, then the same growing wait
    /// as any other failed connection.
    #[test]
    fn room_taken_every_time_backs_off() {
        let (mut backoff, mut renames) = (BACKOFF_FIRST, 0u32);
        let mut waits = Vec::new();
        for _ in 0..8 {
            waits.push(wait_after(End::Now, &mut backoff, &mut renames).unwrap());
        }
        assert_eq!(&waits[..2], &[Duration::ZERO, Duration::ZERO]);
        assert!(
            waits[2..].iter().all(|w| *w >= BACKOFF_FIRST.mul_f64(0.75)),
            "{waits:?}"
        );
        assert_eq!(backoff, BACKOFF_MAX, "the wait grew to its cap");
        assert!(*waits.last().unwrap() >= BACKOFF_MAX.mul_f64(0.75));
        assert!(wait_after(End::Stop, &mut backoff, &mut renames).is_none());
    }

    /// The room id is made from the secret, so the hub opens it for this engine only; still the
    /// form every hub takes (22 base64url characters, a 43-character secret).
    #[test]
    fn a_room_id_is_made_from_its_secret() {
        let (room, secret) = new_keys().unwrap();
        assert_eq!((room.len(), secret.len()), (22, 43));
        assert!(room
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_'));
        assert_eq!(room, ps5upload_hub::hub::room_for_secret(&secret));
        assert!(ps5upload_hub::hub::is_bound_room(&room));
        assert_ne!(new_keys().unwrap(), (room, secret));
    }
}

#[cfg(test)]
mod network_tests {
    use super::*;
    use std::sync::atomic::{AtomicU32, Ordering::SeqCst};

    /// A room started offline gave up for good: its code never worked, also when the network was
    /// back (found by Emutron).
    #[tokio::test(start_paused = true)]
    async fn a_room_started_without_a_network_waits_for_one() {
        let (asked, told) = (AtomicU32::new(0), AtomicU32::new(0));
        let get = || {
            let n = asked.fetch_add(1, SeqCst);
            async move { (n >= 2).then_some(n) }
        };
        let none = || {
            told.fetch_add(1, SeqCst);
        };
        let (_open, mut stop) = watch::channel(());
        assert_eq!(when_there(get, || true, none, &mut stop).await, Some(2));
        assert_eq!(told.load(SeqCst), 2);
        // Closed, or not wanted any more, meanwhile.
        let never = || async { None::<()> };
        assert_eq!(when_there(never, || false, || {}, &mut stop).await, None);
        let (gone, mut stop) = watch::channel(());
        drop(gone);
        assert_eq!(when_there(never, || true, || {}, &mut stop).await, None);
    }
}
