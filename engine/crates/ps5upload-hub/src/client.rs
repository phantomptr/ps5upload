//! Which program is talking to the hub, and whether the hub serves it (`HUB_CLIENT_GATE`,
//! PROTOCOL.md "Clients").
//!
//! Browsers are told apart by their `Origin`, which the hub already checks against its list (a
//! page on another site gets 403). Everything else is an app's own client: the PS5Upload engine
//! (desktop, phone, Docker) and PS5Upload Play on the PS5. They name themselves in the
//! [`CLIENT_HEADER`] (`engine/13.0.17`, `play/1.2.0`); Play releases from before the header are
//! known by their `User-Agent: PS5UploadPlay`. A browser page only ever joins: hosting a room is
//! the apps' job.
//!
//! The limits, honestly: the apps are open source, so a program can copy the header (or claim our
//! site's `Origin`, which only a browser can't fake). This keeps other websites off the hub, makes
//! a tool that uses it without asking stand out in the counts, and gives a clear answer
//! (`unknown_client`, `update_app`) to one that does not name itself. It is not a proof of who is
//! on the other end; the per-client limits and the blocklist stay what stops abuse.
//!
//! The gate has three modes so it can be turned on without breaking released apps: `off` (no
//! counting beyond the totals), `report` (every client is counted by kind in
//! `hub_clients_total`, nobody is refused) and `enforce` (unknown clients and apps below the
//! minimum versions are refused). It can change at run time (control lines `client_gate`,
//! `min_engine`, `min_play`).

use std::fmt::Write as _;
use std::sync::atomic::{AtomicU64, Ordering};

use axum::http::{header, HeaderMap};

use crate::metrics::ErrorKind;

/// The header an app's own client names itself in: `<product>/<version>`, products [`ENGINE`] and
/// [`PLAY`]. Anything after the first space is ignored (room for more later).
pub const CLIENT_HEADER: &str = "x-ps5upload-client";
/// The PS5Upload engine (desktop, phone, Docker, a built-in hub's own host).
pub const ENGINE: &str = "engine";
/// PS5Upload Play on the PS5.
pub const PLAY: &str = "play";
/// What Play releases from before [`CLIENT_HEADER`] send as their `User-Agent`.
pub const PLAY_LEGACY_AGENT: &str = "PS5UploadPlay";

/// The first engine release that names itself in [`CLIENT_HEADER`]: every engine the hub sees as
/// [`Client::Unidentified`] is older than this.
pub const FIRST_NAMED_ENGINE: Version = Version(13, 0, 17);
/// Where an old app is told to get a new one (no scheme: the apps show it as plain text).
pub const RELEASES: &str = "github.com/phantomptr/ps5upload/releases/latest";

/// The value of [`CLIENT_HEADER`] for `product` at `version`.
pub fn client_id(product: &str, version: &str) -> String {
    format!("{product}/{version}")
}

/// `HUB_CLIENT_GATE`.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum Gate {
    /// Nobody is refused for who they are (the default: a hub built into an engine, tests).
    #[default]
    Off,
    /// Nobody is refused; every client is counted by kind.
    Report,
    /// Unknown clients and apps below the minimum versions are refused.
    Enforce,
}

impl Gate {
    pub fn parse(s: &str) -> Option<Gate> {
        match s.trim() {
            "off" => Some(Gate::Off),
            "report" => Some(Gate::Report),
            "enforce" => Some(Gate::Enforce),
            _ => None,
        }
    }

    pub fn as_str(self) -> &'static str {
        match self {
            Gate::Off => "off",
            Gate::Report => "report",
            Gate::Enforce => "enforce",
        }
    }

    fn as_n(self) -> u64 {
        match self {
            Gate::Off => 0,
            Gate::Report => 1,
            Gate::Enforce => 2,
        }
    }
}

/// An app version, `major.minor.patch` (each at most 4 digits).
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord)]
pub struct Version(pub u32, pub u32, pub u32);

impl Version {
    pub fn parse(s: &str) -> Option<Version> {
        let mut it = s.trim().split('.');
        let mut n = || -> Option<u32> {
            let p = it.next()?;
            (!p.is_empty() && p.len() <= 4 && p.bytes().all(|b| b.is_ascii_digit()))
                .then(|| p.parse().ok())
                .flatten()
        };
        let v = Version(n()?, n()?, n()?);
        it.next().is_none().then_some(v)
    }
}

impl std::fmt::Display for Version {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{}.{}.{}", self.0, self.1, self.2)
    }
}

/// Who opened a socket or asked for the list, from its headers alone.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Client {
    /// A browser page (it sent an `Origin`, which the hub has checked).
    Browser,
    Engine(Version),
    /// PS5Upload Play; None: a release from before the header, known by its `User-Agent`.
    Play(Option<Version>),
    /// No `Origin`, no client header, not Play's `User-Agent`: an engine from before the header,
    /// or a program that is not ours.
    Unidentified,
    /// A client header that names no product of ours, or no version.
    Unknown,
}

/// Who `headers` come from (the `Origin`, when there is one, must have been checked already).
pub fn identify(headers: &HeaderMap) -> Client {
    if headers.contains_key(header::ORIGIN) {
        return Client::Browser;
    }
    if let Some(v) = headers.get(CLIENT_HEADER) {
        let Ok(v) = v.to_str() else {
            return Client::Unknown;
        };
        let first = v.split_whitespace().next().unwrap_or("");
        let Some((product, ver)) = first.split_once('/') else {
            return Client::Unknown;
        };
        let Some(ver) = Version::parse(ver) else {
            return Client::Unknown;
        };
        return match product {
            ENGINE => Client::Engine(ver),
            PLAY => Client::Play(Some(ver)),
            _ => Client::Unknown,
        };
    }
    let legacy_play = headers
        .get(header::USER_AGENT)
        .and_then(|v| v.to_str().ok())
        .is_some_and(|ua| ua.starts_with(PLAY_LEGACY_AGENT));
    if legacy_play {
        Client::Play(None)
    } else {
        Client::Unidentified
    }
}

/// The gate in force (the config, then the control lines).
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct Policy {
    pub gate: Gate,
    /// Engines below this are refused under `enforce` (None: any version).
    pub min_engine: Option<Version>,
    /// Play below this (or a Play that does not say its version) is refused under `enforce`.
    pub min_play: Option<Version>,
    /// Under `enforce`, a client that does not name itself (an engine from before 13.0.17, which
    /// can't be changed) is refused in words its app shows: a rooms list with one card that says
    /// to update, and the update text as the socket's error (`HUB_CLIENT_TELL_OLD`, control line
    /// `tell_old`; on by default). Off: the plain `unknown_client` refusal.
    pub tell_old: bool,
}

/// What a client is counted as (`hub_clients_total{client=...}`).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Kind {
    Engine,
    Play,
    /// Play from before the client header.
    PlayLegacy,
    Browser,
    Unidentified,
    Unknown,
    /// An app below the minimum version.
    Old,
}

impl Kind {
    pub const ALL: [Kind; 7] = [
        Kind::Engine,
        Kind::Play,
        Kind::PlayLegacy,
        Kind::Browser,
        Kind::Unidentified,
        Kind::Unknown,
        Kind::Old,
    ];

    pub fn as_str(self) -> &'static str {
        match self {
            Kind::Engine => "engine",
            Kind::Play => "play",
            Kind::PlayLegacy => "play_legacy",
            Kind::Browser => "browser",
            Kind::Unidentified => "unidentified",
            Kind::Unknown => "unknown",
            Kind::Old => "old",
        }
    }

    fn index(self) -> usize {
        Self::ALL
            .iter()
            .position(|k| *k == self)
            .expect("every kind is in ALL")
    }

    /// Not one of ours as far as the hub can tell (what report mode is for).
    pub fn is_unknown(self) -> bool {
        matches!(self, Kind::Unidentified | Kind::Unknown)
    }
}

impl Policy {
    /// What `c` counts as under this policy (minimum versions apply in every mode, so report
    /// mode shows how many would be refused).
    pub fn kind(&self, c: Client) -> Kind {
        let below = |v: Option<Version>, min: Option<Version>| match (v, min) {
            (_, None) => false,
            (None, Some(_)) => true,
            (Some(v), Some(m)) => v < m,
        };
        match c {
            Client::Browser => Kind::Browser,
            Client::Engine(v) if below(Some(v), self.min_engine) => Kind::Old,
            Client::Engine(_) => Kind::Engine,
            Client::Play(v) if below(v, self.min_play) => Kind::Old,
            Client::Play(Some(_)) => Kind::Play,
            Client::Play(None) => Kind::PlayLegacy,
            Client::Unidentified => Kind::Unidentified,
            Client::Unknown => Kind::Unknown,
        }
    }

    /// The refusal for a client of `kind`, under `enforce` only.
    pub fn refusal(&self, kind: Kind) -> Option<ErrorKind> {
        if self.gate != Gate::Enforce {
            return None;
        }
        match kind {
            Kind::Unidentified | Kind::Unknown => Some(ErrorKind::UnknownClient),
            Kind::Old => Some(ErrorKind::UpdateApp),
            _ => None,
        }
    }

    /// Refused, but told in words an old app shows that it must update (see [`Policy::tell_old`]):
    /// a client that names nothing, under `enforce`. One that names something that is not ours
    /// keeps the plain `unknown_client`.
    pub fn tells_update(&self, kind: Kind) -> bool {
        self.gate == Gate::Enforce && self.tell_old && kind == Kind::Unidentified
    }

    /// The version an old app is told to update to: the first that names itself, or the minimum
    /// engine when that is higher.
    pub fn update_to(&self) -> Version {
        self.min_engine
            .map_or(FIRST_NAMED_ENGINE, |m| m.max(FIRST_NAMED_ENGINE))
    }

    /// What an old engine's socket is refused with (the error's `why`): engines 12.4 to 13.0.16
    /// show this text in the invite panel, after "Couldn't reach the PS5Upload invite service".
    pub fn update_text(&self) -> String {
        format!(
            "This PS5Upload is too old for internet invites and rooms: update to {} or newer \
             from {RELEASES}",
            self.update_to()
        )
    }

    /// A browser page asked to host a room: refused under `enforce`.
    pub fn browser_may_host(&self) -> bool {
        self.gate != Gate::Enforce
    }
}

/// Where a client was seen.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Via {
    /// A WebSocket to `/ws`.
    Ws,
    /// A rooms HTTP ask (`/rooms`, `/rooms/status`, `/rooms/art`, a preview).
    Http,
}

/// Counts by kind; never who.
#[derive(Default)]
pub struct ClientMetrics {
    ws: [AtomicU64; Kind::ALL.len()],
    http: [AtomicU64; Kind::ALL.len()],
    /// Browser pages that sent `host`.
    pub browser_hosts: AtomicU64,
    /// Refused under `enforce`: unknown clients, old apps, browser pages hosting.
    refused_unknown: AtomicU64,
    refused_old: AtomicU64,
    refused_browser_host: AtomicU64,
    /// Refused under `enforce` with the update text or the update card (`Policy::tells_update`).
    refused_update_shown: AtomicU64,
}

impl ClientMetrics {
    pub fn seen(&self, via: Via, kind: Kind) {
        let a = match via {
            Via::Ws => &self.ws,
            Via::Http => &self.http,
        };
        a[kind.index()].fetch_add(1, Ordering::Relaxed);
    }

    pub fn count(&self, via: Via, kind: Kind) -> u64 {
        let a = match via {
            Via::Ws => &self.ws,
            Via::Http => &self.http,
        };
        a[kind.index()].load(Ordering::Relaxed)
    }

    pub fn refused(&self, why: ErrorKind) {
        let c = match why {
            ErrorKind::UpdateApp => &self.refused_old,
            _ => &self.refused_unknown,
        };
        c.fetch_add(1, Ordering::Relaxed);
    }

    /// A client was refused with the words that tell it to update (`Policy::tells_update`).
    pub fn update_shown(&self) {
        self.refused_update_shown.fetch_add(1, Ordering::Relaxed);
    }

    pub fn browser_host(&self, refused: bool) {
        self.browser_hosts.fetch_add(1, Ordering::Relaxed);
        if refused {
            self.refused_browser_host.fetch_add(1, Ordering::Relaxed);
        }
    }

    /// Sockets and asks that were not one of ours as far as the hub can tell, and browser pages
    /// that tried to host: the number report mode is watched for.
    pub fn unknown_total(&self) -> u64 {
        Kind::ALL
            .iter()
            .filter(|k| k.is_unknown())
            .map(|k| self.count(Via::Ws, *k) + self.count(Via::Http, *k))
            .sum::<u64>()
            + self.browser_hosts.load(Ordering::Relaxed)
    }

    /// Prometheus text: `hub_client_gate`, `hub_clients_total{via,client}`,
    /// `hub_browser_hosts_total`, `hub_clients_refused_total{why}`.
    pub fn render(&self, gate: Gate, s: &mut String) {
        let _ = writeln!(
            s,
            "# HELP hub_client_gate The client gate: 0 off, 1 report, 2 enforce.\n\
             # TYPE hub_client_gate gauge\nhub_client_gate {}",
            gate.as_n()
        );
        let _ = writeln!(
            s,
            "# HELP hub_clients_total Sockets (ws) and rooms asks (http) by the client that made \
             them (an app by its header, a browser by its Origin).\n\
             # TYPE hub_clients_total counter"
        );
        for (via, name) in [(Via::Ws, "ws"), (Via::Http, "http")] {
            for k in Kind::ALL {
                let _ = writeln!(
                    s,
                    "hub_clients_total{{via=\"{name}\",client=\"{}\"}} {}",
                    k.as_str(),
                    self.count(via, k)
                );
            }
        }
        let _ = writeln!(
            s,
            "# HELP hub_browser_hosts_total Browser pages that asked to host a room.\n\
             # TYPE hub_browser_hosts_total counter\nhub_browser_hosts_total {}",
            self.browser_hosts.load(Ordering::Relaxed)
        );
        let _ = writeln!(
            s,
            "# HELP hub_clients_refused_total Refused by the client gate (enforce mode); \
             update_shown: an app that does not name itself, told to update.\n\
             # TYPE hub_clients_refused_total counter"
        );
        for (why, c) in [
            ("unknown_client", &self.refused_unknown),
            ("update_app", &self.refused_old),
            ("browser_host", &self.refused_browser_host),
            ("update_shown", &self.refused_update_shown),
        ] {
            let _ = writeln!(
                s,
                "hub_clients_refused_total{{why=\"{why}\"}} {}",
                c.load(Ordering::Relaxed)
            );
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::http::HeaderValue;

    fn headers(pairs: &[(&'static str, &'static str)]) -> HeaderMap {
        let mut h = HeaderMap::new();
        for (k, v) in pairs {
            h.insert(*k, HeaderValue::from_static(v));
        }
        h
    }

    #[test]
    fn versions_parse_and_order() {
        assert_eq!(Version::parse("13.0.17"), Some(Version(13, 0, 17)));
        assert_eq!(Version::parse(" 1.2.3 "), Some(Version(1, 2, 3)));
        for bad in [
            "",
            "13",
            "13.0",
            "13.0.17.1",
            "a.b.c",
            "13.0.-1",
            "13.0.12345",
        ] {
            assert_eq!(Version::parse(bad), None, "{bad}");
        }
        assert!(Version(13, 0, 9) < Version(13, 0, 17));
        assert!(Version(13, 1, 0) > Version(13, 0, 99));
    }

    #[test]
    fn clients_are_told_apart_by_their_headers() {
        assert_eq!(
            identify(&headers(&[("origin", "https://ps5upload.phantomptr.com")])),
            Client::Browser
        );
        assert_eq!(
            identify(&headers(&[(CLIENT_HEADER, "engine/13.0.17")])),
            Client::Engine(Version(13, 0, 17))
        );
        assert_eq!(
            identify(&headers(&[(CLIENT_HEADER, "play/1.2.0 extra")])),
            Client::Play(Some(Version(1, 2, 0)))
        );
        assert_eq!(
            identify(&headers(&[("user-agent", "PS5UploadPlay")])),
            Client::Play(None)
        );
        assert_eq!(identify(&headers(&[])), Client::Unidentified);
        assert_eq!(
            identify(&headers(&[("user-agent", "python-requests/2.32")])),
            Client::Unidentified
        );
        for bad in ["other/1.0.0", "engine", "engine/x", "engine/13.0"] {
            let h = {
                let mut h = HeaderMap::new();
                h.insert(CLIENT_HEADER, HeaderValue::from_str(bad).unwrap());
                h
            };
            assert_eq!(identify(&h), Client::Unknown, "{bad}");
        }
    }

    #[test]
    fn only_enforce_refuses_and_minimum_versions_apply() {
        let mut p = Policy {
            gate: Gate::Report,
            min_engine: Some(Version(13, 0, 17)),
            min_play: Some(Version(1, 1, 0)),
            tell_old: true,
        };
        let old = Client::Engine(Version(13, 0, 16));
        assert_eq!(p.kind(old), Kind::Old);
        assert_eq!(p.kind(Client::Engine(Version(13, 0, 17))), Kind::Engine);
        assert_eq!(
            p.kind(Client::Play(None)),
            Kind::Old,
            "no version, minimum set"
        );
        assert_eq!(p.kind(Client::Play(Some(Version(1, 1, 0)))), Kind::Play);
        assert_eq!(p.kind(Client::Unidentified), Kind::Unidentified);
        for k in Kind::ALL {
            assert_eq!(p.refusal(k), None, "report refuses nobody");
        }
        assert!(p.browser_may_host());
        p.gate = Gate::Enforce;
        assert_eq!(p.refusal(Kind::Old), Some(ErrorKind::UpdateApp));
        assert_eq!(p.refusal(Kind::Unknown), Some(ErrorKind::UnknownClient));
        assert_eq!(
            p.refusal(Kind::Unidentified),
            Some(ErrorKind::UnknownClient)
        );
        for ok in [Kind::Engine, Kind::Play, Kind::PlayLegacy, Kind::Browser] {
            assert_eq!(p.refusal(ok), None);
        }
        assert!(!p.browser_may_host());
        // Only a client that names nothing is told to update, and only under enforce.
        for k in Kind::ALL {
            assert_eq!(p.tells_update(k), k == Kind::Unidentified, "{k:?}");
        }
        p.tell_old = false;
        assert!(!p.tells_update(Kind::Unidentified));
        p.tell_old = true;
        p.gate = Gate::Report;
        assert!(!p.tells_update(Kind::Unidentified));
        p.gate = Gate::Enforce;
        p.min_play = None;
        assert_eq!(p.kind(Client::Play(None)), Kind::PlayLegacy);
    }

    #[test]
    fn old_apps_are_told_the_first_version_that_names_itself_or_the_minimum() {
        let mut p = Policy {
            gate: Gate::Enforce,
            tell_old: true,
            ..Policy::default()
        };
        assert_eq!(p.update_to(), FIRST_NAMED_ENGINE);
        p.min_engine = Some(Version(13, 0, 9));
        assert_eq!(p.update_to(), FIRST_NAMED_ENGINE, "never below 13.0.17");
        p.min_engine = Some(Version(13, 1, 0));
        assert_eq!(p.update_to(), Version(13, 1, 0));
        assert_eq!(
            p.update_text(),
            "This PS5Upload is too old for internet invites and rooms: update to 13.1.0 or newer \
             from github.com/phantomptr/ps5upload/releases/latest"
        );
        assert_eq!(Version(13, 0, 17).to_string(), "13.0.17");
    }
}
