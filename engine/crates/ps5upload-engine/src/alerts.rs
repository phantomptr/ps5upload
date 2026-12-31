//! Alerts away from the screen: an install that finished, an upload that failed, a PS5 that runs
//! hot, sent to the person's phone through a service they already use.
//!
//! - `GET    /api/alerts` → `{targets: [..], events: [..]}` (never an address or a token)
//! - `POST   /api/alerts` `{kind, name, url, token, chat, events, ..}` → the new target
//! - `POST   /api/alerts/{id}` the same fields, each optional → the changed target
//! - `POST   /api/alerts/{id}/test` → sends one now and says how it went
//! - `DELETE /api/alerts/{id}`
//!
//! Nothing is sent until the person adds a target, and then only the events ticked for it. A
//! message holds the game's or file's name, the console's name and what happened: no address of
//! theirs, no account, no path. Where it goes is a secret (whoever has a webhook's address can
//! post to it), so it is kept encrypted like the saved connections (remote/store.rs) and the API
//! only says that there is one.

use std::collections::{BTreeMap, HashMap, VecDeque};
use std::path::{Path, PathBuf};
use std::sync::{mpsc, Mutex, OnceLock};
use std::time::{Duration, Instant};

use axum::{
    extract::Path as UrlPath,
    http::StatusCode,
    response::{IntoResponse, Response},
    Json,
};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

const FILE: &str = "alerts.json";
const KEY_FILE: &str = "alerts.key";
/// Targets one engine keeps.
const TARGETS_MAX: usize = 10;
const TIMEOUT: Duration = Duration::from_secs(15);
/// The waits between tries of one message: a phone service that is briefly down still gets it.
const RETRIES: [Duration; 3] = [
    Duration::from_secs(5),
    Duration::from_secs(30),
    Duration::from_secs(120),
];
/// At most this many messages to a target in [`FLOOD_WINDOW`]: a queue of 300 small files that
/// all fail says so a few times, not 300.
const FLOOD_MAX: usize = 15;
const FLOOD_WINDOW: Duration = Duration::from_secs(600);
/// Messages waiting to go out; more than this and the oldest news is not worth sending.
const WAITING_MAX: usize = 200;

/// What a target can be told. The order is the one the settings show.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum What {
    InstallDone,
    InstallFailed,
    TransferDone,
    TransferFailed,
    BackupDone,
    BackupFailed,
    TooHot,
    AutomationDone,
    AutomationFailed,
    FriendAsks,
}

impl What {
    pub(crate) const ALL: [What; 10] = [
        What::InstallDone,
        What::InstallFailed,
        What::TransferDone,
        What::TransferFailed,
        What::BackupDone,
        What::BackupFailed,
        What::TooHot,
        What::AutomationDone,
        What::AutomationFailed,
        What::FriendAsks,
    ];

    fn code(self) -> &'static str {
        match self {
            What::InstallDone => "install_done",
            What::InstallFailed => "install_failed",
            What::TransferDone => "transfer_done",
            What::TransferFailed => "transfer_failed",
            What::BackupDone => "backup_done",
            What::BackupFailed => "backup_failed",
            What::TooHot => "too_hot",
            What::AutomationDone => "automation_done",
            What::AutomationFailed => "automation_failed",
            What::FriendAsks => "friend_asks",
        }
    }

    /// The words when the target brought none in the person's language. `{name}` is the game or
    /// file, `{ps5}` the console, `{why}` what went wrong.
    fn text(self) -> &'static str {
        match self {
            What::InstallDone => "{name} is installed on {ps5}.",
            What::InstallFailed => "{name} was not installed on {ps5}. {why}",
            What::TransferDone => "{name} is on {ps5}.",
            What::TransferFailed => "{name} did not reach {ps5}. {why}",
            What::BackupDone => "Saves are backed up. {why}",
            What::BackupFailed => "A save backup needs a look. {why}",
            What::TooHot => "{ps5} is running hot. {why}",
            What::AutomationDone => "{name} is done on {ps5}. {why}",
            What::AutomationFailed => "{name} stopped on {ps5}. {why}",
            What::FriendAsks => "{name} asks to join your game on {ps5}.",
        }
    }

    /// Said even in quiet hours.
    fn urgent(self) -> bool {
        matches!(self, What::TooHot)
    }

    fn failed(self) -> bool {
        matches!(
            self,
            What::InstallFailed
                | What::TransferFailed
                | What::BackupFailed
                | What::TooHot
                | What::AutomationFailed
        )
    }
}

/// How a target is reached.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum Kind {
    /// ntfy: a topic's address (`https://ntfy.sh/<topic>`, or the person's own server).
    Ntfy,
    Discord,
    Telegram,
    /// Any address that takes a JSON `POST`.
    Webhook,
}

/// The hours nothing but an urgent alert is sent, in minutes since midnight where the person is.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub(crate) struct Quiet {
    pub from_min: u16,
    pub to_min: u16,
    /// Minutes east of UTC, as the app that saved this saw it.
    #[serde(default)]
    pub utc_offset_min: i32,
    /// Its IANA name, which is right after the clocks change too; the minutes stand in for one
    /// that is not known here.
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub zone: String,
}

impl Quiet {
    fn now(&self, unix: i64) -> bool {
        let east = jiff::tz::TimeZone::get(&self.zone)
            .ok()
            .filter(|_| !self.zone.is_empty())
            .zip(jiff::Timestamp::from_second(unix).ok())
            .map_or(self.utc_offset_min, |(z, t)| z.to_offset(t).seconds() / 60);
        let min = (unix / 60 + i64::from(east)).rem_euclid(24 * 60) as u16;
        if self.from_min <= self.to_min {
            (self.from_min..self.to_min).contains(&min)
        } else {
            min >= self.from_min || min < self.to_min
        }
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub(crate) struct Target {
    pub id: String,
    pub kind: Kind,
    pub name: String,
    pub enabled: bool,
    pub events: Vec<What>,
    /// The messages in the person's language, by event: the engine has no languages of its own.
    #[serde(default)]
    pub texts: BTreeMap<String, String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub quiet: Option<Quiet>,
}

/// Where a target's messages go. Never in an answer or a log.
#[derive(Clone, Default, PartialEq, Serialize, Deserialize)]
struct Secret {
    url: String,
    #[serde(default)]
    token: String,
    /// Telegram's chat.
    #[serde(default)]
    chat: String,
}

#[derive(Serialize, Deserialize)]
struct Stored {
    #[serde(flatten)]
    target: Target,
    secret: String,
}

#[derive(Default, Serialize, Deserialize)]
struct FileShape {
    version: u32,
    #[serde(default)]
    targets: Vec<Stored>,
}

/// What the settings send. Everything optional, so one switch can be changed on its own.
#[derive(Clone, Debug, Default, Deserialize)]
#[serde(default)]
pub struct Input {
    pub(crate) kind: Option<Kind>,
    pub(crate) name: Option<String>,
    pub(crate) enabled: Option<bool>,
    pub(crate) events: Option<Vec<What>>,
    pub(crate) texts: Option<BTreeMap<String, String>>,
    /// `null` turns quiet hours off; left out keeps them.
    #[serde(deserialize_with = "given")]
    pub(crate) quiet: Option<Option<Quiet>>,
    pub(crate) url: Option<String>,
    pub(crate) token: Option<String>,
    pub(crate) chat: Option<String>,
}

/// A field where `null` says something else than leaving it out.
pub(crate) fn given<'de, D: serde::Deserializer<'de>, T: Deserialize<'de>>(
    d: D,
) -> Result<Option<Option<T>>, D::Error> {
    Option::<T>::deserialize(d).map(Some)
}

/// Why an input was refused: a code for the client's words, and the English.
type Refused = (&'static str, String);

/// The address checked and in the form it is posted to.
fn checked(kind: Kind, s: &Secret) -> Result<Secret, Refused> {
    let (url, token, chat) = (s.url.trim(), s.token.trim(), s.chat.trim());
    if kind == Kind::Telegram {
        let good = |t: &str| {
            t.split_once(':').is_some_and(|(id, key)| {
                !id.is_empty()
                    && id.bytes().all(|b| b.is_ascii_digit())
                    && key.len() >= 20
                    && key
                        .bytes()
                        .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
            })
        };
        if !good(token) {
            return Err(("token", "That is not a Telegram bot token.".into()));
        }
        let chat_ok = !chat.is_empty()
            && chat.len() <= 64
            && chat
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b"-_@".contains(&b));
        if !chat_ok {
            return Err(("chat", "Enter the chat's id.".into()));
        }
        return Ok(Secret {
            url: String::new(),
            token: token.into(),
            chat: chat.into(),
        });
    }
    let parsed = url
        .parse::<axum::http::Uri>()
        .ok()
        .filter(|u| matches!(u.scheme_str(), Some("http" | "https")))
        .filter(|u| u.host().is_some_and(|h| !h.is_empty()))
        // `user:password@host`: a mistyped address, or a password that would sit in it.
        .filter(|u| !u.authority().is_some_and(|a| a.as_str().contains('@')))
        .ok_or_else(|| {
            (
                "url",
                "Enter the full address, starting with https://.".to_string(),
            )
        })?;
    let host = parsed.host().unwrap_or_default().to_ascii_lowercase();
    match kind {
        Kind::Discord => {
            let site =
                host == "discord.com" || host == "discordapp.com" || host.ends_with(".discord.com");
            if parsed.scheme_str() != Some("https")
                || !site
                || !parsed.path().contains("/api/webhooks/")
            {
                return Err((
                    "discord",
                    "That is not a Discord webhook address (Edit channel, Integrations).".into(),
                ));
            }
        }
        Kind::Ntfy => {
            let topic = parsed.path().trim_matches('/');
            if topic.is_empty() || topic.contains('/') {
                return Err((
                    "ntfy",
                    "The address needs the topic at its end, like https://ntfy.sh/my-topic.".into(),
                ));
            }
        }
        _ => {}
    }
    Ok(Secret {
        url: parsed.to_string(),
        token: token.into(),
        chat: String::new(),
    })
}

pub(crate) struct Store {
    dir: PathBuf,
    key: [u8; 32],
    targets: Mutex<Vec<(Target, Secret)>>,
}

impl Store {
    pub(crate) fn open(dir: &Path) -> anyhow::Result<Self> {
        std::fs::create_dir_all(dir)?;
        let key = crate::remote::store::load_or_create_key(&dir.join(KEY_FILE))?;
        let shape: FileShape =
            crate::state_io::read_json("alerts", &dir.join(FILE)).unwrap_or_default();
        let mut targets = Vec::new();
        for st in shape.targets {
            let secret = crate::remote::store::open_sealed(&key, &st.secret)
                .and_then(|p| serde_json::from_slice::<Secret>(&p).ok());
            match secret {
                Some(s) => targets.push((st.target, s)),
                None => crate::log_warn!(
                    "alerts: where {} goes can't be read any more; add it again",
                    st.target.id
                ),
            }
        }
        Ok(Store {
            dir: dir.to_path_buf(),
            key,
            targets: Mutex::new(targets),
        })
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, Vec<(Target, Secret)>> {
        self.targets.lock().unwrap_or_else(|e| e.into_inner())
    }

    fn save(&self, list: &[(Target, Secret)]) -> anyhow::Result<()> {
        let targets = list
            .iter()
            .map(|(t, s)| {
                Ok(Stored {
                    target: t.clone(),
                    secret: crate::remote::store::seal(&self.key, &serde_json::to_vec(s)?)?,
                })
            })
            .collect::<anyhow::Result<_>>()?;
        let bytes = serde_json::to_vec_pretty(&FileShape {
            version: 1,
            targets,
        })?;
        let path = self.dir.join(FILE);
        let tmp = self.dir.join(format!("{FILE}.tmp"));
        std::fs::write(&tmp, bytes)?;
        std::fs::rename(&tmp, &path)?;
        Ok(())
    }

    /// Adds a target (`id` None) or changes one. Saved first: a failed save changes nothing.
    pub(crate) fn put(&self, id: Option<&str>, inp: &Input) -> Result<Value, Refused> {
        let mut list = self.lock();
        let at = match id {
            None => None,
            Some(id) => Some(
                list.iter()
                    .position(|(t, _)| t.id == id)
                    .ok_or(("not_found", "That alert is gone.".to_string()))?,
            ),
        };
        if at.is_none() && list.len() >= TARGETS_MAX {
            return Err(("too_many", format!("At most {TARGETS_MAX} are kept.")));
        }
        let old = at.map(|i| list[i].clone());
        let kind = match (&old, inp.kind) {
            (Some((t, _)), _) => t.kind,
            (None, Some(k)) => k,
            (None, None) => return Err(("kind", "Pick where the alerts go.".into())),
        };
        let was = old.as_ref().map(|(_, s)| s.clone()).unwrap_or_default();
        let secret = checked(
            kind,
            &Secret {
                url: inp.url.clone().unwrap_or(was.url),
                token: inp.token.clone().unwrap_or(was.token),
                chat: inp.chat.clone().unwrap_or(was.chat),
            },
        )?;
        let mut t = old.map(|(t, _)| t).unwrap_or_else(|| Target {
            id: new_id(),
            kind,
            name: String::new(),
            enabled: true,
            events: vec![
                What::InstallDone,
                What::InstallFailed,
                What::TransferFailed,
                What::BackupFailed,
                What::TooHot,
                What::AutomationFailed,
            ],
            texts: BTreeMap::new(),
            quiet: None,
        });
        if let Some(n) = &inp.name {
            t.name = n.trim().chars().take(60).collect();
        }
        if let Some(on) = inp.enabled {
            t.enabled = on;
        }
        if let Some(ev) = &inp.events {
            let mut ev = ev.clone();
            ev.sort_unstable();
            ev.dedup();
            t.events = ev;
        }
        if let Some(texts) = &inp.texts {
            t.texts = texts
                .iter()
                .filter(|(k, v)| {
                    (*k == "test" || What::ALL.iter().any(|w| w.code() == *k)) && v.len() <= 600
                })
                .map(|(k, v)| (k.clone(), v.clone()))
                .collect();
        }
        if let Some(q) = &inp.quiet {
            t.quiet = q
                .clone()
                .filter(|q| q.from_min < 1440 && q.to_min < 1440 && q.from_min != q.to_min);
        }
        let mut next = list.clone();
        match at {
            Some(i) => next[i] = (t.clone(), secret),
            None => next.push((t.clone(), secret)),
        }
        self.save(&next)
            .map_err(|e| ("disk", format!("Could not save it: {e}")))?;
        *list = next;
        Ok(json!(t))
    }

    pub(crate) fn remove(&self, id: &str) -> bool {
        let mut list = self.lock();
        let mut next = list.clone();
        next.retain(|(t, _)| t.id != id);
        if next.len() == list.len() || self.save(&next).is_err() {
            return false;
        }
        *list = next;
        true
    }

    pub(crate) fn list(&self) -> Vec<Target> {
        self.lock().iter().map(|(t, _)| t.clone()).collect()
    }
}

fn new_id() -> String {
    let mut r = [0u8; 6];
    let _ = getrandom::fill(&mut r);
    r.iter().map(|b| format!("{b:02x}")).collect()
}

fn store() -> Option<&'static Store> {
    static STORE: OnceLock<Option<Store>> = OnceLock::new();
    STORE
        .get_or_init(|| {
            if cfg!(test) {
                return None;
            }
            let dir = ps5upload_core::state_dir::state_dir()?;
            Store::open(&dir)
                .map_err(|e| crate::log_warn!("alerts: not available: {e:#}"))
                .ok()
        })
        .as_ref()
}

// ---- what is said ----

/// Something that happened.
#[derive(Clone, Debug)]
pub(crate) struct News {
    pub what: What,
    /// The game or file.
    pub name: String,
    /// The console's address; the message shows its name, never this.
    pub console: String,
    /// What went wrong, or a short count.
    pub why: String,
}

/// `t`'s message for `n`, in the words it was saved with. `ps5` is the console's name.
fn message(t: &Target, n: &News, ps5: &str) -> String {
    let words = t
        .texts
        .get(n.what.code())
        .map(String::as_str)
        .filter(|s| !s.trim().is_empty())
        .unwrap_or(n.what.text());
    let ps5 = if ps5.is_empty() { "the PS5" } else { ps5 };
    let name = if n.name.is_empty() {
        "PS5Upload"
    } else {
        &n.name
    };
    // One pass, so a game called "{why}" stays what it is.
    let mut out = String::new();
    let mut rest = words;
    while let Some(i) = rest.find('{') {
        out.push_str(&rest[..i]);
        rest = &rest[i..];
        let (put, len) = if rest.starts_with("{name}") {
            (name, 6)
        } else if rest.starts_with("{ps5}") {
            (ps5, 5)
        } else if rest.starts_with("{why}") {
            (n.why.as_str(), 5)
        } else {
            ("{", 1)
        };
        out.push_str(put);
        rest = &rest[len..];
    }
    out.push_str(rest);
    let out = out.trim();
    match out.char_indices().nth(700) {
        Some((cut, _)) => format!("{}…", &out[..cut]),
        None => out.to_string(),
    }
}

/// The part of an error a person can use: its first sentence or line, without an address or a
/// path of theirs (the message leaves the house).
fn plain_reason(why: &str) -> String {
    let line = why.lines().next().unwrap_or_default();
    let words: Vec<&str> = line
        .split_whitespace()
        .filter(|w| {
            let w = w.trim_matches(|c: char| "()[],.:;'\"".contains(c));
            let path = w.starts_with('/') || w.contains(":\\") || w.contains("://");
            let host = w.split(':').next().unwrap_or_default();
            !path && host.parse::<std::net::IpAddr>().is_err()
        })
        .collect();
    words.join(" ").chars().take(240).collect()
}

/// The request for one message: address, headers, JSON body.
type Post = (String, Vec<(&'static str, String)>, Value);

fn request(t: &Target, s: &Secret, text: &str, what: What) -> Post {
    match t.kind {
        // The JSON form posts to the server itself, with the topic in the body: it takes any
        // letters, which a header does not.
        Kind::Ntfy => {
            let (server, topic) = s
                .url
                .trim_end_matches('/')
                .rsplit_once('/')
                .unwrap_or((&s.url, ""));
            let mut body = json!({
                "topic": topic,
                "title": "PS5Upload",
                "message": text,
            });
            if what.failed() {
                body["priority"] = json!(4);
                body["tags"] = json!(["warning"]);
            }
            let auth = (!s.token.is_empty())
                .then(|| ("authorization", format!("Bearer {}", s.token)))
                .into_iter()
                .collect();
            (format!("{server}/"), auth, body)
        }
        // `allowed_mentions` empty: a file named "@everyone" pings nobody.
        Kind::Discord => (
            s.url.clone(),
            Vec::new(),
            json!({
                "username": "PS5Upload",
                "content": text,
                "allowed_mentions": { "parse": [] },
            }),
        ),
        Kind::Telegram => (
            format!("https://api.telegram.org/bot{}/sendMessage", s.token),
            Vec::new(),
            json!({ "chat_id": s.chat, "text": text }),
        ),
        Kind::Webhook => {
            let auth = (!s.token.is_empty())
                .then(|| ("authorization", format!("Bearer {}", s.token)))
                .into_iter()
                .collect();
            let body = json!({
                "source": "ps5upload",
                "event": what.code(),
                "failed": what.failed(),
                "text": text,
            });
            (s.url.clone(), auth, body)
        }
    }
}

/// Why a message did not go out: whether another try can help, and the words (never the address:
/// it is the secret).
#[derive(Debug, PartialEq)]
struct NotSent {
    again: bool,
    why: String,
}

fn send(post: &Post) -> Result<(), NotSent> {
    let (url, headers, body) = post;
    let agent: ureq::Agent = ureq::Agent::config_builder()
        .timeout_global(Some(TIMEOUT))
        .http_status_as_error(false)
        .max_redirects(0)
        .build()
        .into();
    let mut r = agent.post(url).header("content-type", "application/json");
    for (k, v) in headers {
        r = r.header(*k, v);
    }
    match r.send(body.to_string()) {
        Ok(a) => match a.status().as_u16() {
            200..=299 => Ok(()),
            s @ (408 | 429 | 500..=599) => Err(NotSent {
                again: true,
                why: format!("the service answered {s}"),
            }),
            s @ (401 | 403 | 404) => Err(NotSent {
                again: false,
                why: format!("the service answered {s}: check the address or the token"),
            }),
            s => Err(NotSent {
                again: false,
                why: format!("the service answered {s}"),
            }),
        },
        Err(e) => Err(NotSent {
            again: true,
            why: match e {
                ureq::Error::Timeout(_) => "the service did not answer in time".into(),
                ureq::Error::HostNotFound => "that server was not found".into(),
                _ => "the service could not be reached".into(),
            },
        }),
    }
}

/// How many messages went to each target lately.
#[derive(Default)]
struct Flood(HashMap<String, VecDeque<Instant>>);

#[derive(Debug, PartialEq)]
enum Room {
    Yes,
    /// The last one for now: it says that more are left out.
    Last,
    No,
}

impl Flood {
    fn take(&mut self, id: &str, now: Instant) -> Room {
        let q = self.0.entry(id.to_string()).or_default();
        while q
            .front()
            .is_some_and(|t| now.duration_since(*t) >= FLOOD_WINDOW)
        {
            q.pop_front();
        }
        if q.len() >= FLOOD_MAX {
            return Room::No;
        }
        q.push_back(now);
        if q.len() == FLOOD_MAX {
            Room::Last
        } else {
            Room::Yes
        }
    }
}

/// Who hears of `n` now, with what they are told.
fn due(targets: &[(Target, Secret)], n: &News, ps5: &str, unix: i64) -> Vec<(String, Post)> {
    targets
        .iter()
        .filter(|(t, _)| t.enabled && t.events.contains(&n.what))
        .filter(|(t, _)| n.what.urgent() || !t.quiet.as_ref().is_some_and(|q| q.now(unix)))
        .map(|(t, s)| (t.id.clone(), request(t, s, &message(t, n, ps5), n.what)))
        .collect()
}

fn sender() -> Option<&'static mpsc::SyncSender<News>> {
    static TX: OnceLock<Option<mpsc::SyncSender<News>>> = OnceLock::new();
    TX.get_or_init(|| {
        let store = store()?;
        let (tx, rx) = mpsc::sync_channel::<News>(WAITING_MAX);
        std::thread::Builder::new()
            .name("alerts".into())
            .spawn(move || {
                let mut flood = Flood::default();
                for n in rx {
                    let ps5 = console_name(&n.console);
                    let unix = (crate::now_ms() / 1000) as i64;
                    let list = store.lock().clone();
                    for (id, mut post) in due(&list, &n, &ps5, unix) {
                        match flood.take(&id, Instant::now()) {
                            Room::No => continue,
                            Room::Yes => {}
                            Room::Last => more_left_out(&mut post),
                        }
                        deliver(id, post);
                    }
                }
            })
            .ok()?;
        Some(tx)
    })
    .as_ref()
}

/// The name the person gave `console` in the app, or nothing.
pub(crate) fn console_name(console: &str) -> String {
    let host = ps5upload_core::events::console_host(console);
    let Some(doc) = crate::shared_state::read("consoles").value else {
        return String::new();
    };
    doc["profiles"]
        .as_array()
        .and_then(|a| a.iter().find(|p| p["host"].as_str() == Some(host.as_str())))
        .and_then(|p| p["name"].as_str())
        .unwrap_or_default()
        .to_string()
}

/// Adds "more are left out for ten minutes" to a message.
fn more_left_out(post: &mut Post) {
    for k in ["message", "content", "text"] {
        if let Some(s) = post.2.get(k).and_then(Value::as_str) {
            post.2[k] = json!(format!("{s}\n…more in the app"));
            return;
        }
    }
}

/// Off the worker: a service that is down holds up nobody else's message.
fn deliver(id: String, post: Post) {
    let _ = std::thread::Builder::new()
        .name("alert".into())
        .spawn(move || {
            for wait in std::iter::once(Duration::ZERO).chain(RETRIES) {
                std::thread::sleep(wait);
                match send(&post) {
                    Ok(()) => return,
                    Err(e) if e.again => {
                        crate::log_debug!("alerts: {id}: {}; trying again", e.why);
                    }
                    Err(e) => {
                        crate::log_warn!("alerts: {id}: not sent: {}", e.why);
                        return;
                    }
                }
            }
            crate::log_warn!("alerts: {id}: not sent after {} tries", RETRIES.len() + 1);
        });
}

/// Tells whoever asked to hear of it. Never blocks and never fails: what happened matters more
/// than the message about it.
pub(crate) fn tell(what: What, console: &str, name: &str, why: &str) {
    let Some(tx) = sender() else { return };
    let _ = tx.try_send(News {
        what,
        name: name.chars().take(120).collect(),
        console: console.to_string(),
        why: plain_reason(why),
    });
}

/// Whether any target wants `what`: a watcher looks at the console only then.
pub(crate) fn wanted(what: What) -> bool {
    store().is_some_and(|s| {
        s.lock()
            .iter()
            .any(|(t, _)| t.enabled && t.events.contains(&what))
    })
}

// ---- a PS5 that runs hot ----

/// How often a console's temperature is read, and only while someone asked to hear of it.
const HEAT_EVERY: Duration = Duration::from_secs(60);
/// The hottest of the processor's two readings (°C) worth waking someone for. Games run well
/// below it; a blocked vent or a stopped fan does not.
const HOT_C: i32 = 88;
/// It has to fall this far before it can be said again.
const COOL_C: i32 = 78;
/// Readings in a row: one spike is not a hot console.
const HOT_READINGS: u32 = 3;

#[derive(Default)]
struct Heat {
    hot: u32,
    said: bool,
}

impl Heat {
    /// Takes a reading (0 or less: none); true when it is time to say so.
    fn take(&mut self, c: i32) -> bool {
        if c <= 0 {
            return false;
        }
        if c >= HOT_C {
            self.hot += 1;
        } else {
            self.hot = 0;
        }
        if c <= COOL_C {
            self.said = false;
        }
        let now = self.hot >= HOT_READINGS && !self.said;
        self.said |= now;
        now
    }
}

/// The consoles saved in the app.
pub(crate) fn saved_consoles() -> Vec<String> {
    crate::shared_state::read("consoles")
        .value
        .and_then(|d| d["profiles"].as_array().cloned())
        .unwrap_or_default()
        .iter()
        .filter_map(|p| p["host"].as_str().map(str::to_string))
        .collect()
}

/// Watches the saved consoles' temperature here, not in a window: it goes on with no app open.
pub(crate) fn spawn_heat_watch() {
    let _ = std::thread::Builder::new()
        .name("heat-watch".into())
        .spawn(|| {
            let mut seen: HashMap<String, Heat> = HashMap::new();
            loop {
                std::thread::sleep(HEAT_EVERY);
                if !wanted(What::TooHot) {
                    seen.clear();
                    continue;
                }
                for host in saved_consoles() {
                    // Off or resting: nothing to read, and nothing hot.
                    let Ok(t) = ps5upload_core::hw::hw_temps(&host, false) else {
                        seen.remove(&host);
                        continue;
                    };
                    let c = t.cpu_temp.max(t.soc_temp);
                    if seen.entry(host.clone()).or_default().take(c) {
                        tell(What::TooHot, &host, "", &format!("{c} °C"));
                    }
                }
            }
        });
}

// ---- the API ----

fn refused((code, message): Refused) -> Response {
    let status = match code {
        "not_found" => StatusCode::NOT_FOUND,
        "disk" => StatusCode::INTERNAL_SERVER_ERROR,
        _ => StatusCode::BAD_REQUEST,
    };
    (status, Json(json!({ "error": message, "code": code }))).into_response()
}

fn no_store() -> Response {
    refused((
        "disk",
        "The engine has no data folder to keep alerts in.".into(),
    ))
}

pub async fn get_list() -> Response {
    match store() {
        Some(s) => Json(json!({
            "targets": s.list(),
            "events": What::ALL,
        }))
        .into_response(),
        None => no_store(),
    }
}

async fn put(id: Option<String>, inp: Input) -> Response {
    let Some(s) = store() else { return no_store() };
    match tokio::task::spawn_blocking(move || s.put(id.as_deref(), &inp)).await {
        Ok(Ok(t)) => Json(t).into_response(),
        Ok(Err(e)) => refused(e),
        Err(e) => refused(("disk", e.to_string())),
    }
}

pub async fn post_add(Json(inp): Json<Input>) -> Response {
    put(None, inp).await
}

pub async fn post_change(UrlPath(id): UrlPath<String>, Json(inp): Json<Input>) -> Response {
    put(Some(id), inp).await
}

pub async fn delete_one(UrlPath(id): UrlPath<String>) -> Response {
    let Some(s) = store() else { return no_store() };
    if s.remove(&id) {
        Json(json!({ "ok": true })).into_response()
    } else {
        refused(("not_found", "That alert is gone.".into()))
    }
}

/// Sends one message now, whatever is ticked and whatever the hour, and says how it went.
pub async fn post_test(UrlPath(id): UrlPath<String>) -> Response {
    let Some(s) = store() else { return no_store() };
    let found = s.lock().iter().find(|(t, _)| t.id == id).cloned();
    let Some((t, secret)) = found else {
        return refused(("not_found", "That alert is gone.".into()));
    };
    let post = request(
        &t,
        &secret,
        t.texts
            .get("test")
            .map_or("Alerts from PS5Upload arrive here.", String::as_str),
        What::InstallDone,
    );
    match tokio::task::spawn_blocking(move || send(&post)).await {
        Ok(Ok(())) => Json(json!({ "ok": true })).into_response(),
        Ok(Err(e)) => (
            StatusCode::BAD_GATEWAY,
            Json(json!({ "error": e.why, "code": "not_sent" })),
        )
            .into_response(),
        Err(e) => refused(("disk", e.to_string())),
    }
}

#[cfg(test)]
#[path = "alerts_tests.rs"]
mod tests;
