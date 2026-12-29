//! The PS5s in Home Assistant: on, resting or off, the game that runs, the temperatures, and (when
//! the person allows it) a Wake and a Rest mode button. Through the person's own MQTT broker, with
//! Home Assistant's discovery messages, so the devices appear there by themselves.
//!
//! A small MQTT 3.1.1 client of its own ([`mqtt`]): this needs to connect, publish, subscribe to
//! one kind of topic and answer a ping, all at QoS 0. Plain TCP, as brokers at home are; the
//! password is kept sealed, as the alerts' secrets are, and never leaves the engine again.
//!
//! What Home Assistant asks for is done under the automations' rules: a PS5 is never put in rest
//! mode while a game is open, friends are playing or something is being installed on it.

use std::collections::{BTreeMap, HashMap};
use std::net::{TcpStream, ToSocketAddrs};
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};

use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use axum::Json;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

const FILE: &str = "home-assistant.json";
const KEY_FILE: &str = "home-assistant.key";
/// How often the consoles are looked at.
const LOOK_EVERY: Duration = Duration::from_secs(30);
/// Said again this often though nothing changed, for a broker that kept nothing.
const SAY_AGAIN: Duration = Duration::from_secs(300);
const KEEP_ALIVE_SECS: u16 = 120;
const CONNECT_TIMEOUT: Duration = Duration::from_secs(10);
/// Between tries when the broker does not answer.
const WAITS: [Duration; 4] = [
    Duration::from_secs(5),
    Duration::from_secs(15),
    Duration::from_secs(60),
    Duration::from_secs(300),
];
/// One packet to a console is lost now and then: off only after this many looks without a word.
const MISSES: u32 = 2;

// ── the wire ────────────────────────────────────────────────────────────

mod mqtt {
    use std::io::{ErrorKind, Read, Write};

    /// The largest packet taken from a broker.
    const MAX: usize = 64 * 1024;

    fn text(out: &mut Vec<u8>, s: &str) {
        let b = &s.as_bytes()[..s.len().min(u16::MAX as usize)];
        out.extend((b.len() as u16).to_be_bytes());
        out.extend(b);
    }

    fn packet(kind: u8, body: &[u8]) -> Vec<u8> {
        let mut out = vec![kind];
        let mut n = body.len();
        loop {
            let more = if n >= 128 { 0x80 } else { 0 };
            out.push((n % 128) as u8 | more);
            n /= 128;
            if n == 0 {
                break;
            }
        }
        out.extend(body);
        out
    }

    pub struct Hello<'a> {
        pub client: &'a str,
        pub user: &'a str,
        pub password: &'a str,
        /// Said for us by the broker when we are gone without a word.
        pub will: (&'a str, &'a str),
        pub keep_alive: u16,
    }

    pub fn connect(h: &Hello) -> Vec<u8> {
        let mut b = Vec::new();
        text(&mut b, "MQTT");
        // Level 4 (3.1.1); a clean session, a will the broker keeps.
        let mut flags = 0x02 | 0x04 | 0x20;
        if !h.user.is_empty() {
            flags |= 0x80;
            // 3.1.1 allows no password without a user.
            if !h.password.is_empty() {
                flags |= 0x40;
            }
        }
        b.extend([4, flags]);
        b.extend(h.keep_alive.to_be_bytes());
        text(&mut b, h.client);
        text(&mut b, h.will.0);
        text(&mut b, h.will.1);
        if flags & 0x80 != 0 {
            text(&mut b, h.user);
        }
        if flags & 0x40 != 0 {
            text(&mut b, h.password);
        }
        packet(0x10, &b)
    }

    /// A message the broker keeps for whoever comes later. An empty one takes the kept one away.
    pub fn publish_kept(topic: &str, body: &str) -> Vec<u8> {
        let mut b = Vec::new();
        text(&mut b, topic);
        b.extend(body.as_bytes());
        packet(0x31, &b)
    }

    pub fn subscribe(topic: &str) -> Vec<u8> {
        let mut b = vec![0, 1];
        text(&mut b, topic);
        b.push(0);
        packet(0x82, &b)
    }

    pub const PING: [u8; 2] = [0xC0, 0];
    pub const BYE: [u8; 2] = [0xE0, 0];

    #[derive(Debug, PartialEq)]
    pub enum Got {
        /// The answer to `connect`: 0 is yes.
        Welcome(u8),
        Message {
            topic: String,
            body: String,
            /// Kept by the broker from earlier, not said now.
            kept: bool,
        },
        Other,
    }

    /// What arrives, a packet at a time however the network cuts it.
    #[derive(Default)]
    pub struct Inbox(Vec<u8>);

    impl Inbox {
        /// The next whole packet, or None when it is not all there yet.
        pub fn next(&mut self) -> Result<Option<Got>, String> {
            let (mut len, mut at) = (0usize, 1usize);
            loop {
                let Some(b) = self.0.get(at) else {
                    return Ok(None);
                };
                len |= usize::from(b & 0x7F) << (7 * (at - 1));
                at += 1;
                if b & 0x80 == 0 {
                    break;
                }
                if at > 4 {
                    return Err("that is not an MQTT broker".into());
                }
            }
            if len > MAX {
                return Err("the broker sent too large a message".into());
            }
            if self.0.len() < at + len {
                return Ok(None);
            }
            let head = self.0[0];
            let body: Vec<u8> = self.0.drain(..at + len).skip(at).collect();
            Ok(Some(match head >> 4 {
                2 if body.len() == 2 => Got::Welcome(body[1]),
                3 => message(head, &body).unwrap_or(Got::Other),
                _ => Got::Other,
            }))
        }

        /// Takes in what has arrived; false when the broker closed the connection.
        pub fn fill(&mut self, from: &mut impl Read) -> std::io::Result<bool> {
            let mut b = [0u8; 4096];
            match from.read(&mut b) {
                Ok(0) => Ok(false),
                Ok(n) => {
                    self.0.extend(&b[..n]);
                    Ok(true)
                }
                Err(e)
                    if matches!(
                        e.kind(),
                        ErrorKind::WouldBlock | ErrorKind::TimedOut | ErrorKind::Interrupted
                    ) =>
                {
                    Ok(true)
                }
                Err(e) => Err(e),
            }
        }
    }

    fn message(head: u8, body: &[u8]) -> Option<Got> {
        let n = usize::from(u16::from_be_bytes([*body.first()?, *body.get(1)?]));
        let topic = body.get(2..2 + n)?;
        // Above QoS 0 a number follows the topic; we ask for 0, so none should.
        let skip = if head & 0x06 != 0 { 2 } else { 0 };
        Some(Got::Message {
            topic: String::from_utf8_lossy(topic).into_owned(),
            body: String::from_utf8_lossy(body.get(2 + n + skip..)?).into_owned(),
            kept: head & 1 != 0,
        })
    }

    pub fn send(to: &mut impl Write, packet: &[u8]) -> Result<(), String> {
        to.write_all(packet)
            .map_err(|e| format!("the broker went away: {e}"))
    }
}

// ── settings ────────────────────────────────────────────────────────────

/// What the entities are called, in the app's language. Any left out are in English.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(default)]
struct Words {
    state: String,
    game: String,
    cpu: String,
    soc: String,
    wake: String,
    rest: String,
}

fn or<'a>(s: &'a str, english: &'a str) -> &'a str {
    if s.trim().is_empty() {
        english
    } else {
        s
    }
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(default)]
struct Settings {
    enabled: bool,
    host: String,
    port: u16,
    user: String,
    /// Sealed; empty for none.
    password: String,
    /// Home Assistant may wake a PS5 and put it in rest mode.
    control: bool,
    words: Words,
    /// This engine's name at the broker.
    client: String,
}

impl Default for Settings {
    fn default() -> Self {
        Settings {
            enabled: false,
            host: String::new(),
            port: 1883,
            user: String::new(),
            password: String::new(),
            control: false,
            words: Words::default(),
            client: String::new(),
        }
    }
}

/// What the settings screen sends; what is left out stays.
#[derive(Debug, Default, Deserialize)]
#[serde(default)]
pub struct Patch {
    enabled: Option<bool>,
    host: Option<String>,
    port: Option<u16>,
    user: Option<String>,
    /// Empty takes it away.
    password: Option<String>,
    control: Option<bool>,
    words: Option<Words>,
}

type Refused = (&'static str, String);

fn apply(s: &Settings, p: Patch, key: &[u8; 32]) -> Result<Settings, Refused> {
    let mut n = s.clone();
    if let Some(h) = p.host {
        let h = h.trim();
        let h = h.strip_prefix("mqtt://").unwrap_or(h).trim_end_matches('/');
        let ok = h.len() <= 253
            && h.chars()
                .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | '_' | ':' | '%'));
        if !ok {
            return Err((
                "host",
                "The address is a name or an IP address, like 192.168.1.20".into(),
            ));
        }
        n.host = h.to_string();
    }
    if let Some(port) = p.port {
        if port == 0 {
            return Err(("port", "The port is a number from 1 to 65535".into()));
        }
        n.port = port;
    }
    if let Some(u) = p.user {
        n.user = u.trim().chars().take(256).collect();
    }
    if let Some(pw) = p.password {
        n.password = if pw.is_empty() {
            String::new()
        } else {
            crate::remote::store::seal(key, pw.as_bytes()).map_err(|e| ("disk", e.to_string()))?
        };
    }
    if let Some(c) = p.control {
        n.control = c;
    }
    if let Some(w) = p.words {
        let cut = |s: String| s.trim().chars().take(60).collect::<String>();
        n.words = Words {
            state: cut(w.state),
            game: cut(w.game),
            cpu: cut(w.cpu),
            soc: cut(w.soc),
            wake: cut(w.wake),
            rest: cut(w.rest),
        };
    }
    if let Some(e) = p.enabled {
        n.enabled = e;
    }
    if n.enabled && n.host.is_empty() {
        return Err(("host", "Enter your MQTT broker's address first".into()));
    }
    if n.client.is_empty() {
        let mut r = [0u8; 5];
        let _ = getrandom::fill(&mut r);
        n.client = r.iter().map(|b| format!("{b:02x}")).collect();
    }
    Ok(n)
}

struct Shared {
    settings: Settings,
    /// Connected now, and why not.
    connected: bool,
    error: String,
    /// The PS5s told of, by name.
    told: Vec<String>,
}

fn shared() -> &'static Mutex<Shared> {
    static S: OnceLock<Mutex<Shared>> = OnceLock::new();
    S.get_or_init(|| {
        let settings = path(FILE)
            .and_then(|p| crate::state_io::read_json("Home Assistant", &p))
            .unwrap_or_default();
        Mutex::new(Shared {
            settings,
            connected: false,
            error: String::new(),
            told: Vec::new(),
        })
    })
}

fn lock() -> std::sync::MutexGuard<'static, Shared> {
    shared().lock().unwrap_or_else(|e| e.into_inner())
}

/// Counts changes of the settings: a connection made with the old ones ends.
static CHANGED: AtomicU64 = AtomicU64::new(0);

fn path(name: &str) -> Option<PathBuf> {
    if cfg!(test) {
        return None;
    }
    Some(ps5upload_core::state_dir::state_dir()?.join(name))
}

fn key() -> Result<[u8; 32], Refused> {
    let p = path(KEY_FILE).ok_or((
        "disk",
        "The engine has no data folder to keep this in.".to_string(),
    ))?;
    crate::remote::store::load_or_create_key(&p).map_err(|e| ("disk", format!("{e:#}")))
}

// ── what Home Assistant is told ─────────────────────────────────────────

/// A PS5 as it is now.
#[derive(Clone, Debug, Default, PartialEq)]
struct Seen {
    /// Its own id, which stays when its address changes.
    id: String,
    name: String,
    /// `on`, `rest` or `off`.
    state: &'static str,
    game: String,
    cpu: Option<i32>,
    soc: Option<i32>,
    firmware: String,
}

fn status_topic(client: &str) -> String {
    format!("ps5upload/{client}/status")
}

fn state_topic(id: &str) -> String {
    format!("ps5upload/ps5_{id}/state")
}

fn command_topic(id: &str) -> String {
    format!("ps5upload/ps5_{id}/command")
}

fn state_body(s: &Seen) -> String {
    json!({ "state": s.state, "game": s.game, "cpu": s.cpu, "soc": s.soc }).to_string()
}

/// The discovery messages of one PS5: topic and body, an empty body to take an entity away.
fn discovery(s: &Seen, set: &Settings) -> Vec<(String, String)> {
    let w = &set.words;
    let id = &s.id;
    let mut device = json!({
        "identifiers": [format!("ps5_{id}")],
        "name": s.name,
        "manufacturer": "Sony",
        "model": "PlayStation 5",
    });
    if !s.firmware.is_empty() {
        device["sw_version"] = json!(s.firmware);
    }
    let entity = |kind: &str, what: &str, name: &str, more: Value| {
        let mut body = json!({
            "name": name,
            "unique_id": format!("ps5_{id}_{what}"),
            "availability_topic": status_topic(&set.client),
            "device": device,
        });
        if let (Some(b), Value::Object(m)) = (body.as_object_mut(), more) {
            b.extend(m);
        }
        (
            format!("homeassistant/{kind}/ps5_{id}/{what}/config"),
            body.to_string(),
        )
    };
    let sensor = |what: &str, name: &str, more: Value| {
        let mut m = json!({
            "state_topic": state_topic(id),
            "value_template": format!("{{{{ value_json.{what} }}}}"),
        });
        if let (Some(b), Value::Object(x)) = (m.as_object_mut(), more) {
            b.extend(x);
        }
        entity("sensor", what, name, m)
    };
    let heat = json!({
        "device_class": "temperature",
        "unit_of_measurement": "°C",
        "state_class": "measurement",
    });
    let mut out = vec![
        sensor(
            "state",
            or(&w.state, "State"),
            json!({"device_class": "enum", "options": ["on", "rest", "off"], "icon": "mdi:sony-playstation"}),
        ),
        sensor(
            "game",
            or(&w.game, "Game"),
            json!({"icon": "mdi:gamepad-variant"}),
        ),
        sensor("cpu", or(&w.cpu, "CPU temperature"), heat.clone()),
        sensor("soc", or(&w.soc, "SoC temperature"), heat),
    ];
    for (what, name, icon) in [
        ("wake", or(&w.wake, "Wake"), "mdi:power"),
        ("rest", or(&w.rest, "Rest mode"), "mdi:power-sleep"),
    ] {
        let mut e = entity(
            "button",
            what,
            name,
            json!({"command_topic": command_topic(id), "payload_press": what, "icon": icon}),
        );
        if !set.control {
            e.1.clear();
        }
        out.push(e);
    }
    out
}

/// Something Home Assistant asks of a PS5.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Ask {
    Wake,
    Rest,
}

/// The PS5 and the ask in a message, if it is one: never one the broker kept from earlier, which
/// would put a PS5 in rest mode each time this connects.
fn ask_of(topic: &str, body: &str, kept: bool) -> Option<(String, Ask)> {
    let id = topic
        .strip_prefix("ps5upload/ps5_")?
        .strip_suffix("/command")?;
    let ask = match body.trim() {
        "wake" => Ask::Wake,
        "rest" => Ask::Rest,
        _ => return None,
    };
    (!kept && !id.is_empty() && !id.contains('/')).then(|| (id.to_string(), ask))
}

// ── the connection ──────────────────────────────────────────────────────

/// What a connection needs from outside; tests bring their own.
trait Around {
    fn look(&mut self) -> Vec<Seen>;
    fn asked(&mut self, id: &str, ask: Ask);
    fn connected(&mut self, _told: &[Seen]) {}
    /// The settings changed: say goodbye. Some(true) when it is switched off, and what Home
    /// Assistant was told is to be taken away.
    fn over(&mut self) -> Option<bool>;
    /// How often the PS5s are looked at, and how long the broker may hear nothing from us.
    fn pace(&self) -> (Duration, u16) {
        (LOOK_EVERY, KEEP_ALIVE_SECS)
    }
}

fn refusal(code: u8) -> String {
    match code {
        4 | 5 => "The broker refused the user name or password".into(),
        2 => "The broker refused this computer's name".into(),
        3 => "The broker is not taking connections now".into(),
        n => format!("The broker refused the connection ({n})"),
    }
}

fn dial(host: &str, port: u16) -> Result<TcpStream, String> {
    let bare = host.trim_start_matches('[').trim_end_matches(']');
    let addrs: Vec<_> = (bare, port)
        .to_socket_addrs()
        .map_err(|_| format!("{host} was not found on the network"))?
        .collect();
    let mut why = format!("{host} was not found on the network");
    for a in addrs {
        match TcpStream::connect_timeout(&a, CONNECT_TIMEOUT) {
            Ok(s) => return Ok(s),
            Err(e) => why = format!("{host} port {port} did not answer: {e}"),
        }
    }
    Err(why)
}

/// One connection, from hello to goodbye. Ok when the settings changed, Err with why it was lost.
fn session(set: &Settings, password: &str, around: &mut dyn Around) -> Result<(), String> {
    use mqtt::{send, Got};
    let mut s = dial(&set.host, set.port)?;
    let io = |e: std::io::Error| format!("the broker went away: {e}");
    s.set_nodelay(true).map_err(io)?;
    s.set_write_timeout(Some(CONNECT_TIMEOUT)).map_err(io)?;
    s.set_read_timeout(Some(Duration::from_secs(1)))
        .map_err(io)?;
    let status = status_topic(&set.client);
    let (look_every, keep_alive) = around.pace();
    send(
        &mut s,
        &mqtt::connect(&mqtt::Hello {
            client: &format!("ps5upload-{}", set.client),
            user: &set.user,
            password,
            will: (&status, "offline"),
            keep_alive,
        }),
    )?;
    let mut inbox = mqtt::Inbox::default();
    let hello = Instant::now();
    loop {
        match inbox.next()? {
            Some(Got::Welcome(0)) => break,
            Some(Got::Welcome(n)) => return Err(refusal(n)),
            Some(_) => return Err("that is not an MQTT broker".into()),
            None => {}
        }
        if hello.elapsed() > CONNECT_TIMEOUT {
            return Err("The broker did not answer".into());
        }
        if !inbox.fill(&mut s).map_err(io)? {
            return Err("The broker closed the connection".into());
        }
    }
    send(&mut s, &mqtt::publish_kept(&status, "online"))?;
    if set.control {
        send(&mut s, &mqtt::subscribe("ps5upload/+/command"))?;
    }
    // What was said of each PS5, by its id: the discovery, and its state with when.
    let mut told: BTreeMap<String, Seen> = BTreeMap::new();
    let mut said: HashMap<String, (String, Instant)> = HashMap::new();
    let mut looked: Option<Instant> = None;
    // Looks in a row a PS5 was not among those saved in the app.
    let mut missing: HashMap<String, u32> = HashMap::new();
    let (mut pinged, mut heard) = (Instant::now(), Instant::now());
    let alive = Duration::from_secs(u64::from(keep_alive));
    around.connected(&[]);
    loop {
        if let Some(gone) = around.over() {
            if gone {
                for seen in told.values() {
                    for (topic, _) in discovery(seen, set) {
                        send(&mut s, &mqtt::publish_kept(&topic, ""))?;
                    }
                }
            }
            send(&mut s, &mqtt::publish_kept(&status, "offline"))?;
            send(&mut s, &mqtt::BYE)?;
            return Ok(());
        }
        if looked.is_none_or(|t| t.elapsed() >= look_every) {
            let looks = around.look();
            missing.retain(|id, _| !looks.iter().any(|s| s.id == *id));
            for seen in looks.iter().cloned() {
                let known = told
                    .get(&seen.id)
                    .is_some_and(|k| k.name == seen.name && k.firmware == seen.firmware);
                if !known {
                    for (topic, body) in discovery(&seen, set) {
                        send(&mut s, &mqtt::publish_kept(&topic, &body))?;
                    }
                }
                let body = state_body(&seen);
                let stale = said
                    .get(&seen.id)
                    .is_none_or(|(b, at)| *b != body || at.elapsed() >= SAY_AGAIN);
                if stale {
                    send(&mut s, &mqtt::publish_kept(&state_topic(&seen.id), &body))?;
                    said.insert(seen.id.clone(), (body, Instant::now()));
                }
                told.insert(seen.id.clone(), seen);
            }
            // Taken off the list in the app (twice in a row: one empty read is not that): gone
            // from Home Assistant too, instead of "on" for ever.
            let left: Vec<String> = told
                .keys()
                .filter(|id| !looks.iter().any(|s| s.id == **id))
                .cloned()
                .collect();
            for id in left {
                let n = missing.entry(id.clone()).or_default();
                *n += 1;
                if *n < 2 {
                    continue;
                }
                missing.remove(&id);
                said.remove(&id);
                if let Some(seen) = told.remove(&id) {
                    for (topic, _) in discovery(&seen, set) {
                        send(&mut s, &mqtt::publish_kept(&topic, ""))?;
                    }
                }
            }
            looked = Some(Instant::now());
            around.connected(&told.values().cloned().collect::<Vec<_>>());
        }
        // On its own clock, not only when there is nothing else to say: a broker never answers
        // what it is told, only this, and its answer is how we know that it is there.
        if pinged.elapsed() >= alive / 2 {
            send(&mut s, &mqtt::PING)?;
            pinged = Instant::now();
        }
        if heard.elapsed() > alive * 2 {
            return Err("The broker stopped answering".into());
        }
        if !inbox.fill(&mut s).map_err(io)? {
            return Err("The broker closed the connection".into());
        }
        while let Some(got) = inbox.next()? {
            heard = Instant::now();
            if let Got::Message { topic, body, kept } = got {
                if let Some((id, ask)) = ask_of(&topic, &body, kept).filter(|_| set.control) {
                    around.asked(&id, ask);
                    // How it went shows on the next look, which need not wait its turn.
                    looked = looked.and_then(|t| t.checked_sub(look_every / 2));
                }
            }
        }
    }
}

// ── the real consoles ───────────────────────────────────────────────────

struct Real {
    changed: u64,
    /// Looks in a row without a word, and the last that was known, by address.
    quiet: HashMap<String, (u32, Seen)>,
    hosts: HashMap<String, String>,
}

/// `1360` out of `13600007`, as people write it: `13.60`.
fn firmware(v: &str) -> String {
    match (v.get(..2), v.get(2..4)) {
        (Some(a), Some(b)) if v.bytes().all(|c| c.is_ascii_digit()) => {
            format!("{}.{b}", a.trim_start_matches('0'))
        }
        _ => String::new(),
    }
}

impl Real {
    fn see(&mut self, host: &str) -> Option<Seen> {
        let name = Some(crate::alerts::console_name(host)).filter(|n| !n.is_empty());
        let said = ps5upload_core::ddp::probe(host, Duration::from_millis(1500));
        // Waiting on its power loss screen (#1386) it says nothing about itself: like no answer.
        let Some(d) = said
            .ok()
            .filter(|d| d.code != ps5upload_core::ddp::CODE_POWER_LOSS_SCREEN)
        else {
            // Never answered: nothing to call it by. Answered before: off, once it is sure.
            let (misses, last) = self.quiet.get_mut(host)?;
            *misses += 1;
            if *misses >= MISSES {
                *last = Seen {
                    state: "off",
                    game: String::new(),
                    cpu: None,
                    soc: None,
                    ..last.clone()
                };
            }
            return Some(last.clone());
        };
        let id: String = d
            .host_id
            .chars()
            .filter(char::is_ascii_alphanumeric)
            .collect::<String>()
            .to_ascii_lowercase();
        if id.is_empty() {
            return None;
        }
        let on = d.code == 200;
        // The helper may not run: the state and the game still show.
        let t = on
            .then(|| ps5upload_core::hw::hw_temps(host, false).ok())
            .flatten();
        let degrees = |c: Option<i32>| c.filter(|c| *c > 0);
        let seen = Seen {
            id: id.clone(),
            name: name.unwrap_or(d.host_name),
            state: if on { "on" } else { "rest" },
            game: if on {
                d.running_app_name
            } else {
                String::new()
            },
            cpu: degrees(t.as_ref().map(|t| t.cpu_temp)),
            soc: degrees(t.as_ref().map(|t| t.soc_temp)),
            firmware: firmware(&d.system_version),
        };
        self.quiet.insert(host.into(), (0, seen.clone()));
        self.hosts.insert(id, host.into());
        Some(seen)
    }
}

impl Around for Real {
    fn look(&mut self) -> Vec<Seen> {
        crate::alerts::saved_consoles()
            .iter()
            .filter_map(|h| self.see(h))
            .collect()
    }

    fn asked(&mut self, id: &str, ask: Ask) {
        let Some(host) = self.hosts.get(id).cloned() else {
            return;
        };
        let _ = std::thread::Builder::new()
            .name("ha-ask".into())
            .spawn(move || {
                let r = match ask {
                    Ask::Wake => crate::automations::wake_now(&host),
                    Ask::Rest => crate::automations::rest_now(&host),
                };
                match r {
                    Ok(()) => crate::log_info!("Home Assistant: {ask:?} done on {host}"),
                    Err(e) => crate::log_warn!("Home Assistant: {ask:?} on {host}: {e}"),
                }
            });
    }

    fn connected(&mut self, told: &[Seen]) {
        let mut s = lock();
        s.connected = true;
        s.error.clear();
        s.told = told.iter().map(|t| t.name.clone()).collect();
    }

    fn over(&mut self) -> Option<bool> {
        (CHANGED.load(Ordering::SeqCst) != self.changed).then(|| !lock().settings.enabled)
    }
}

/// Keeps the connection for as long as it is switched on.
pub(crate) fn spawn() {
    let _ = std::thread::Builder::new()
        .name("home-assistant".into())
        .spawn(|| {
            let mut tries = 0usize;
            loop {
                let changed = CHANGED.load(Ordering::SeqCst);
                let set = lock().settings.clone();
                let wait = if !set.enabled {
                    Duration::from_secs(3600)
                } else {
                    let password = open_password(&set);
                    let mut around = Real {
                        changed,
                        quiet: HashMap::new(),
                        hosts: HashMap::new(),
                    };
                    let began = Instant::now();
                    let r = password.and_then(|p| session(&set, &p, &mut around));
                    let mut s = lock();
                    s.connected = false;
                    s.told.clear();
                    match r {
                        Ok(()) => {
                            tries = 0;
                            continue;
                        }
                        Err(e) => {
                            if s.error != e {
                                crate::log_warn!("Home Assistant: {e}");
                            }
                            s.error = e;
                        }
                    }
                    if began.elapsed() > Duration::from_secs(120) {
                        tries = 0;
                    }
                    tries += 1;
                    WAITS[(tries - 1).min(WAITS.len() - 1)]
                };
                let until = Instant::now() + wait;
                while Instant::now() < until && CHANGED.load(Ordering::SeqCst) == changed {
                    std::thread::sleep(Duration::from_millis(500));
                }
            }
        });
}

fn open_password(set: &Settings) -> Result<String, String> {
    if set.password.is_empty() {
        return Ok(String::new());
    }
    key()
        .ok()
        .and_then(|k| crate::remote::store::open_sealed(&k, &set.password))
        .and_then(|b| String::from_utf8(b).ok())
        .ok_or_else(|| "The password can't be read any more; enter it again".into())
}

// ── the API ─────────────────────────────────────────────────────────────

fn view() -> Value {
    let s = lock();
    let x = &s.settings;
    json!({
        "enabled": x.enabled,
        "host": x.host,
        "port": x.port,
        "user": x.user,
        "has_password": !x.password.is_empty(),
        "control": x.control,
        "connected": s.connected,
        "error": s.error,
        "consoles": s.told,
    })
}

/// `GET /api/home-assistant` — the settings (never the password) and how the connection is.
pub async fn get_view() -> Response {
    Json(view()).into_response()
}

/// `PUT /api/home-assistant` — changes what is sent and leaves the rest.
pub async fn put_settings(Json(p): Json<Patch>) -> Response {
    let r = tokio::task::spawn_blocking(move || {
        let key = key()?;
        let mut s = lock();
        let next = apply(&s.settings, p, &key)?;
        if next != s.settings {
            let to = path(FILE).ok_or(("disk", "no data folder".to_string()))?;
            crate::save_backup::save_to(&to, &next).map_err(|e| ("disk", e.to_string()))?;
            s.settings = next;
            s.error.clear();
            CHANGED.fetch_add(1, Ordering::SeqCst);
        }
        Ok::<_, Refused>(())
    })
    .await;
    match r {
        Ok(Ok(())) => Json(view()).into_response(),
        Ok(Err((code, message))) => {
            let status = if code == "disk" {
                StatusCode::INTERNAL_SERVER_ERROR
            } else {
                StatusCode::BAD_REQUEST
            };
            (status, Json(json!({ "error": message, "code": code }))).into_response()
        }
        Err(e) => crate::save_backup::json_error(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()),
    }
}

#[cfg(test)]
#[path = "home_assistant_tests.rs"]
mod tests;
