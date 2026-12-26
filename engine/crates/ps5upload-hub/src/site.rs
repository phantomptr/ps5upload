//! Website visit counts: the site's pages (ps5upload.phantomptr.com) send one beacon per page
//! view to `POST /v`, and the hub adds 1 to a counter of (page, source). That is all it keeps:
//! no address, no browser, no cookie, no id, nothing per visitor. A page is one of a fixed list
//! and a source is the referring site sorted into a fixed list of names, so a counter label can
//! never carry anything a visitor typed. The counters live in memory only (a restart sets them
//! to 0); `/metrics` has them for Fly's Prometheus and `GET /site-stats` has the totals since the
//! start for the daily stats snapshot.
//!
//! The owner's homepage (phantomptr.com) sends the same beacon. Its views are counted apart and
//! shown only in the private `/metrics`, never in the public `/site-stats`.
//!
//! Abuse: only the two sites' own origins are counted, bodies over [`MAX_BODY`] bytes are refused, and
//! each client (an address, see `limits.rs`) counts at most [`PER_MINUTE`] views a minute. The
//! rate table is in memory and never logged.

use std::fmt::Write as _;
use std::net::SocketAddr;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use axum::body::Bytes;
use axum::extract::{ConnectInfo, State as AxState};
use axum::http::{header, HeaderMap, HeaderValue, StatusCode};
use axum::response::{IntoResponse, Response};

use crate::config::{GUEST_PAGE_ORIGIN, HOME_ORIGIN};
use crate::limits::{IpKey, RateTable};
use crate::Shared;

/// The site's pages, by path. Anything else is `other`.
pub const PAGES: [&str; 4] = ["/", "/faq/", "/rooms/", "other"];

/// The homepage's pages, by path. A post that is not named here is `/blog/other`, anything else
/// is `other`.
pub const HOME_PAGES: [&str; 16] = [
    "/",
    "/now/",
    "/uses/",
    "/notes/",
    "/play/",
    "/tools/",
    "/blog/",
    "/blog/usb-adapter/",
    "/blog/how-long-is-a-press/",
    "/blog/inside-ava1/",
    "/blog/linux-on-a-ps5/",
    "/blog/ps4-in-a-day/",
    "/blog/how-a-friend-joins/",
    "/blog/2026-in-review/",
    "/blog/other",
    "other",
];

/// Where a visit came from, by the referring site's host. `direct` is no referrer, `site` is a
/// page of the same site, `other` any site not named here.
pub const SOURCES: [&str; 18] = [
    "direct",
    "site",
    "google",
    "bing",
    "duckduckgo",
    "brave",
    "yahoo",
    "yandex",
    "baidu",
    "ecosia",
    "youtube",
    "reddit",
    "github",
    "discord",
    "x",
    "facebook",
    "phantomptr",
    "other",
];

/// Why a beacon was not counted (`hub_site_beacons_refused_total{why}`).
pub const REFUSALS: [&str; 5] = ["origin", "size", "rate", "bad", "dnt"];

/// The largest beacon body taken (the site sends about 40 bytes).
pub const MAX_BODY: usize = 512;
/// Views one client may add a minute; more are answered the same but not counted.
pub const PER_MINUTE: u32 = 30;
const WINDOW: Duration = Duration::from_secs(60);
/// Clients the rate table holds before refusing new ones until it is swept.
const MAX_TRACKED: usize = 50_000;

pub struct SiteStats {
    views: [[AtomicU64; SOURCES.len()]; PAGES.len()],
    home: [[AtomicU64; SOURCES.len()]; HOME_PAGES.len()],
    refused: [AtomicU64; REFUSALS.len()],
    rate: Mutex<(RateTable, Instant)>,
    /// When this process started counting (seconds since 1970): a different value in
    /// `/site-stats` tells the snapshot the counters started again from 0.
    pub started: u64,
}

impl Default for SiteStats {
    fn default() -> Self {
        Self {
            views: std::array::from_fn(|_| std::array::from_fn(|_| AtomicU64::new(0))),
            home: std::array::from_fn(|_| std::array::from_fn(|_| AtomicU64::new(0))),
            refused: std::array::from_fn(|_| AtomicU64::new(0)),
            rate: Mutex::new((RateTable::new(MAX_TRACKED), Instant::now())),
            started: SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .map(|d| d.as_secs())
                .unwrap_or(0),
        }
    }
}

impl SiteStats {
    pub fn view(&self, page: usize, source: usize) {
        self.views[page][source].fetch_add(1, Ordering::Relaxed);
    }

    pub fn views(&self, page: usize, source: usize) -> u64 {
        self.views[page][source].load(Ordering::Relaxed)
    }

    pub fn home_view(&self, page: usize, source: usize) {
        self.home[page][source].fetch_add(1, Ordering::Relaxed);
    }

    fn refuse(&self, why: &'static str) {
        if let Some(i) = REFUSALS.iter().position(|w| *w == why) {
            self.refused[i].fetch_add(1, Ordering::Relaxed);
        }
    }

    /// One more view from `key` allowed this minute.
    fn allow(&self, key: IpKey, now: Instant) -> bool {
        let mut g = self.rate.lock().unwrap_or_else(|e| e.into_inner());
        let (table, swept) = &mut *g;
        if now.duration_since(*swept) >= WINDOW {
            table.sweep(now, WINDOW);
            *swept = now;
        }
        table.hit(key, now, WINDOW, PER_MINUTE)
    }

    /// The Prometheus lines (only counters that are not 0, so the scrape stays small).
    pub fn render(&self, out: &mut String) {
        out.push_str(
            "# HELP hub_site_views_total Website page views, by page and referring site.\n",
        );
        out.push_str("# TYPE hub_site_views_total counter\n");
        for (p, page) in PAGES.iter().enumerate() {
            for (s, source) in SOURCES.iter().enumerate() {
                let n = self.views(p, s);
                if n > 0 {
                    let _ = writeln!(
                        out,
                        "hub_site_views_total{{page=\"{page}\",source=\"{source}\"}} {n}"
                    );
                }
            }
        }
        out.push_str(
            "# HELP hub_home_views_total Homepage page views, by page and referring site.\n",
        );
        out.push_str("# TYPE hub_home_views_total counter\n");
        for (page, row) in HOME_PAGES.iter().zip(&self.home) {
            for (source, n) in SOURCES.iter().zip(row) {
                let n = n.load(Ordering::Relaxed);
                if n > 0 {
                    let _ = writeln!(
                        out,
                        "hub_home_views_total{{page=\"{page}\",source=\"{source}\"}} {n}"
                    );
                }
            }
        }
        out.push_str(
            "# HELP hub_site_beacons_refused_total Website beacons not counted, by why.\n",
        );
        out.push_str("# TYPE hub_site_beacons_refused_total counter\n");
        for (i, why) in REFUSALS.iter().enumerate() {
            let _ = writeln!(
                out,
                "hub_site_beacons_refused_total{{why=\"{why}\"}} {}",
                self.refused[i].load(Ordering::Relaxed)
            );
        }
    }

    /// `/site-stats`: totals since `started`, by page and source (zeros left out). It is public,
    /// so the homepage's views are not in it.
    pub fn json(&self) -> String {
        let mut pages = serde_json::Map::new();
        let mut total = 0u64;
        for (p, page) in PAGES.iter().enumerate() {
            let mut by = serde_json::Map::new();
            for (s, source) in SOURCES.iter().enumerate() {
                let n = self.views(p, s);
                if n > 0 {
                    total += n;
                    by.insert((*source).into(), n.into());
                }
            }
            if !by.is_empty() {
                pages.insert((*page).into(), by.into());
            }
        }
        serde_json::json!({"started": self.started, "total": total, "views": pages}).to_string()
    }
}

/// The page index of a path the site sent (`/?lang=de` and `/index.html` are `/`).
pub fn page_of(path: &str) -> usize {
    find_page(&PAGES, path).unwrap_or(PAGES.len() - 1)
}

/// The same for the homepage: a post without a name of its own is `/blog/other`.
pub fn home_page_of(path: &str) -> usize {
    find_page(&HOME_PAGES, path)
        .unwrap_or_else(|| HOME_PAGES.len() - if path.starts_with("/blog/") { 2 } else { 1 })
}

fn find_page(pages: &[&str], path: &str) -> Option<usize> {
    let path = path.split(['?', '#']).next().unwrap_or("");
    let path = path.strip_suffix("index.html").unwrap_or(path);
    let path = if path.is_empty() { "/" } else { path };
    let with_slash;
    let path = if path.ends_with('/') {
        path
    } else {
        with_slash = format!("{path}/");
        &with_slash
    };
    pages.iter().position(|p| *p == path)
}

/// The source index of a referrer: a host (what the site sends) or a whole URL (taken apart
/// here, in case). Empty is `direct`.
pub fn source_of(referrer: &str) -> usize {
    let idx = |name: &str| SOURCES.iter().position(|s| *s == name).expect("listed");
    let r = referrer.trim();
    if r.is_empty() {
        return idx("direct");
    }
    let r = r.split_once("://").map(|(_, rest)| rest).unwrap_or(r);
    let host = r
        .split(['/', '?', '#'])
        .next()
        .unwrap_or("")
        .rsplit('@')
        .next()
        .unwrap_or("");
    let host = host.split(':').next().unwrap_or("").trim_end_matches('.');
    let host = host.to_ascii_lowercase();
    if host.is_empty() || host.len() > 253 {
        return idx("other");
    }
    if host == "ps5upload.phantomptr.com" || host == "phantomptr.github.io" {
        return idx("site");
    }
    let labels: Vec<&str> = host.split('.').collect();
    let has = |l: &str| labels.contains(&l);
    let is = |d: &str| host == d || host.ends_with(&format!(".{d}"));
    let name = if has("google") {
        "google"
    } else if has("bing") {
        "bing"
    } else if has("duckduckgo") {
        "duckduckgo"
    } else if is("search.brave.com") || is("brave.com") {
        "brave"
    } else if has("yahoo") {
        "yahoo"
    } else if has("yandex") || is("ya.ru") {
        "yandex"
    } else if has("baidu") {
        "baidu"
    } else if has("ecosia") {
        "ecosia"
    } else if is("youtube.com") || is("youtu.be") {
        "youtube"
    } else if is("reddit.com") || is("redd.it") {
        "reddit"
    } else if is("github.com") || is("github.io") {
        "github"
    } else if is("discord.com") || is("discordapp.com") || is("discord.gg") {
        "discord"
    } else if is("x.com") || is("twitter.com") || is("t.co") {
        "x"
    } else if is("facebook.com") || is("fb.com") || is("messenger.com") {
        "facebook"
    } else if is("phantomptr.com") {
        "phantomptr"
    } else {
        "other"
    };
    idx(name)
}

/// The beacon body: `{"p": path, "r": referrer host}`, both short strings. Read into this fixed
/// shape only (no free-form JSON value); anything else is refused.
#[derive(serde::Deserialize)]
struct Beacon<'a> {
    #[serde(borrow, default)]
    p: Option<std::borrow::Cow<'a, str>>,
    #[serde(borrow, default)]
    r: Option<std::borrow::Cow<'a, str>>,
}

/// The same for the homepage, where phantomptr.com is `site` and the projects' sites are
/// `phantomptr`.
pub fn home_source_of(referrer: &str) -> usize {
    let idx = |name: &str| SOURCES.iter().position(|s| *s == name).expect("listed");
    let r = referrer.trim();
    if r.eq_ignore_ascii_case("phantomptr.com") || r.eq_ignore_ascii_case("www.phantomptr.com") {
        return idx("site");
    }
    match source_of(r) {
        s if s == idx("site") => idx("phantomptr"),
        s => s,
    }
}

/// The beacon body: `{"p": path, "r": referrer host}`. Missing fields are `/` and direct.
fn parse_beacon(body: &[u8], home: bool) -> Option<(usize, usize)> {
    if body.first() != Some(&b'{') {
        return None; // an object only (serde would also take `[path, referrer]`)
    }
    let b: Beacon = serde_json::from_slice(body).ok()?;
    let (p, r) = (b.p.as_deref().unwrap_or("/"), b.r.as_deref().unwrap_or(""));
    Some(if home {
        (home_page_of(p), home_source_of(r))
    } else {
        (page_of(p), source_of(r))
    })
}

fn site_origin(headers: &HeaderMap) -> Option<HeaderValue> {
    let o = headers.get(header::ORIGIN)?;
    [GUEST_PAGE_ORIGIN, HOME_ORIGIN]
        .iter()
        .any(|ours| o.as_bytes() == ours.as_bytes())
        .then(|| o.clone())
}

/// The answer to every beacon, counted or not: an empty 204 the browser does not read.
fn no_content(origin: Option<HeaderValue>) -> Response {
    let mut r = StatusCode::NO_CONTENT.into_response();
    let h = r.headers_mut();
    h.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    if let Some(o) = origin {
        h.insert(header::ACCESS_CONTROL_ALLOW_ORIGIN, o);
        h.insert(header::VARY, HeaderValue::from_static("origin"));
    }
    r
}

/// `POST /v`. Never says why a beacon was not counted (a refusal is counted by kind instead),
/// except a foreign origin, which gets 403 and no CORS header.
pub(crate) async fn beacon_handler(
    AxState(sh): AxState<Arc<Shared>>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    let site = &sh.site;
    let Some(origin) = site_origin(&headers) else {
        site.refuse("origin");
        return (StatusCode::FORBIDDEN, "origin not allowed\n").into_response();
    };
    // The page does not send when the browser asks not to be tracked; the hub checks again.
    let dnt = |name: &str| headers.get(name).is_some_and(|v| v.as_bytes() == b"1");
    if dnt("dnt") || dnt("sec-gpc") {
        site.refuse("dnt");
        return no_content(Some(origin));
    }
    if body.len() > MAX_BODY {
        site.refuse("size");
        return no_content(Some(origin));
    }
    let home = origin.as_bytes() == HOME_ORIGIN.as_bytes();
    let Some((page, source)) = parse_beacon(&body, home) else {
        site.refuse("bad");
        return no_content(Some(origin));
    };
    let key = IpKey::of(crate::hub::client_ip(&sh.config, peer.ip(), &headers));
    if !site.allow(key, Instant::now()) {
        site.refuse("rate");
        return no_content(Some(origin));
    }
    if home {
        site.home_view(page, source);
    } else {
        site.view(page, source);
    }
    no_content(Some(origin))
}

/// `GET /site-stats`: the totals since the hub started (no per-visitor data exists to show).
pub(crate) async fn stats_handler(AxState(sh): AxState<Arc<Shared>>) -> Response {
    (
        [
            (header::CONTENT_TYPE, "application/json"),
            (header::CACHE_CONTROL, "no-store"),
        ],
        sh.site.json(),
    )
        .into_response()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn src(r: &str) -> &'static str {
        SOURCES[source_of(r)]
    }

    #[test]
    fn pages_are_a_fixed_list() {
        assert_eq!(PAGES[page_of("/")], "/");
        assert_eq!(PAGES[page_of("")], "/");
        assert_eq!(PAGES[page_of("/index.html")], "/");
        assert_eq!(PAGES[page_of("/?lang=de")], "/");
        assert_eq!(PAGES[page_of("/faq")], "/faq/");
        assert_eq!(PAGES[page_of("/faq/index.html")], "/faq/");
        assert_eq!(PAGES[page_of("/rooms/#x")], "/rooms/");
        assert_eq!(PAGES[page_of("/join/")], "other");
        assert_eq!(PAGES[page_of("/anything/a-visitor/typed")], "other");
    }

    #[test]
    fn sources_are_bucketed() {
        assert_eq!(src(""), "direct");
        assert_eq!(src("ps5upload.phantomptr.com"), "site");
        assert_eq!(src("www.google.com"), "google");
        assert_eq!(src("www.google.co.uk"), "google");
        assert_eq!(src("https://www.google.de/search?q=x"), "google");
        assert_eq!(src("www.bing.com"), "bing");
        assert_eq!(src("duckduckgo.com"), "duckduckgo");
        assert_eq!(src("search.brave.com"), "brave");
        assert_eq!(src("m.youtube.com"), "youtube");
        assert_eq!(src("youtu.be"), "youtube");
        assert_eq!(src("old.reddit.com"), "reddit");
        assert_eq!(src("out.reddit.com:443"), "reddit");
        assert_eq!(src("github.com"), "github");
        assert_eq!(src("discord.com"), "discord");
        assert_eq!(src("t.co"), "x");
        assert_eq!(src("TWITTER.COM."), "x");
        assert_eq!(src("l.facebook.com"), "facebook");
        assert_eq!(src("phantomptr.com"), "phantomptr");
        // Look-alikes are not the site they imitate.
        assert_eq!(src("notreddit.com"), "other");
        assert_eq!(src("github.com.evil.example"), "other");
        assert_eq!(src("user:pass@evil.example"), "other");
        assert_eq!(src(&"a".repeat(300)), "other");
    }

    #[test]
    fn the_homepage_has_its_own_lists() {
        let page = |p: &str| HOME_PAGES[home_page_of(p)];
        assert_eq!(page("/"), "/");
        assert_eq!(page("/?lang=de"), "/");
        assert_eq!(page("/now"), "/now/");
        assert_eq!(page("/blog/"), "/blog/");
        assert_eq!(page("/blog/usb-adapter"), "/blog/usb-adapter/");
        assert_eq!(page("/play"), "/play/");
        assert_eq!(page("/tools/"), "/tools/");
        assert_eq!(page("/blog/2026-in-review"), "/blog/2026-in-review/");
        assert_eq!(page("/blog/a-visitor-typed-this"), "/blog/other");
        assert_eq!(page("/blog/other"), "/blog/other");
        assert_eq!(page("/a-visitor-typed-this"), "other");
        assert_eq!(page("other"), "other");
        let from = |r: &str| SOURCES[home_source_of(r)];
        assert_eq!(from("phantomptr.com"), "site");
        assert_eq!(from("ps5upload.phantomptr.com"), "phantomptr");
        assert_eq!(from("ns2bench.phantomptr.com"), "phantomptr");
        assert_eq!(from("www.google.com"), "google");
        assert_eq!(from(""), "direct");
        assert_eq!(from("phantomptr.com.evil.example"), "other");
    }

    #[test]
    fn beacon_body() {
        assert_eq!(
            parse_beacon(br#"{"p":"/faq/","r":"github.com"}"#, false),
            Some((1, 12))
        );
        assert_eq!(parse_beacon(b"{}", false), Some((0, 0)));
        assert_eq!(parse_beacon(br#"{"p":5}"#, false), None);
        assert_eq!(parse_beacon(b"not json", false), None);
        assert_eq!(parse_beacon(b"[]", false), None);
        // a JSON escape in a field is read like the plain text
        assert_eq!(
            parse_beacon(br#"{"p":"\/faq\/"}"#, false),
            parse_beacon(br#"{"p":"/faq/"}"#, false)
        );
        assert_eq!(parse_beacon(br#"["/faq/","github.com"]"#, false), None);
    }

    #[test]
    fn rate_limit_per_client() {
        let s = SiteStats::default();
        let t0 = Instant::now();
        let k = IpKey::V4(1);
        for _ in 0..PER_MINUTE {
            assert!(s.allow(k, t0));
        }
        assert!(!s.allow(k, t0));
        assert!(
            s.allow(IpKey::V4(2), t0),
            "another client has its own limit"
        );
        assert!(s.allow(k, t0 + WINDOW), "a new minute");
    }

    #[test]
    fn render_and_json_hold_only_counts() {
        let s = SiteStats::default();
        s.view(0, 2);
        s.view(0, 2);
        s.view(1, 0);
        let mut m = String::new();
        s.render(&mut m);
        assert!(m.contains("hub_site_views_total{page=\"/\",source=\"google\"} 2\n"));
        assert!(m.contains("hub_site_views_total{page=\"/faq/\",source=\"direct\"} 1\n"));
        assert!(!m.contains("source=\"bing\""), "zeros left out");
        let j: serde_json::Value = serde_json::from_str(&s.json()).unwrap();
        assert_eq!(j["total"], 3);
        assert_eq!(j["views"]["/"]["google"], 2);
        assert_eq!(j["started"], s.started);
    }
}
