//! What the log and the bug report say about a cloud drive: which step failed, and the service's
//! own word or number for it. Nobody who works on this has an account at every one of these
//! services to try it with, so a person's report has to tell what happened.
//!
//! Never in a line or in the summary: a token, a secret, a code of a sign-in, an address beyond a
//! host's last names, the name of a file, a folder, an account or the saved connection, anything
//! of a client ID. An answer can repeat whatever it was sent, so only a number or a plain word is
//! ever taken from one ([`said`]), and no word that is part of what was sent or of the sign-in.
//!
//! Nothing is written for a request that went well, and nothing for each read of a file: failures,
//! and what happens for the first time. The same failure again within half a minute is counted,
//! not written ([`Seen::due`]).

use std::collections::{HashMap, HashSet, VecDeque};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Mutex;
use std::time::{Duration, Instant};

use serde_json::{json, Value};

use super::account::Reply;
use super::lock;

/// What did not go well: this program's word for it, and what the service answered.
pub(crate) struct Failed<'a> {
    /// The step: `list`, `find`, `address`, `read`, `account`, `sign_in`, `renew`, `sign_out`.
    pub doing: &'static str,
    pub code: &'a str,
    pub status: Option<u16>,
    /// The service's own word or number ([`said`]).
    pub said: Option<&'a str>,
    /// More of this program's own words, where the code says too little (`io`): never an
    /// error's text that can hold a name, a path or an address.
    pub detail: Option<&'a str>,
}

impl<'a> Failed<'a> {
    pub fn new(doing: &'static str, code: &'a str) -> Self {
        Self {
            doing,
            code,
            status: None,
            said: None,
            detail: None,
        }
    }

    /// With what the service answered.
    pub fn answered(mut self, status: u16, said: Option<&'a str>) -> Self {
        (self.status, self.said) = (Some(status), said);
        self
    }

    pub fn because(mut self, detail: &'a str) -> Self {
        self.detail = Some(detail);
        self
    }

    /// `bad_key, HTTP 400, invalid_client`.
    pub fn words(&self) -> String {
        let mut out = self.code.to_string();
        if let Some(detail) = self.detail {
            out.push_str(&format!(" ({detail})"));
        }
        if let Some(status) = self.status {
            out.push_str(&format!(", HTTP {status}"));
        }
        if let Some(said) = self.said {
            out.push_str(&format!(", {said}"));
        }
        out
    }
}

struct Last {
    doing: &'static str,
    code: String,
    status: Option<u16>,
    said: Option<String>,
    detail: Option<String>,
    at_ms: u64,
}

/// The last of what happened with one cloud drive, for the bug report. In memory only.
#[derive(Default)]
pub(crate) struct Seen {
    failed: Mutex<Option<Last>>,
    /// How many failures were kept here, ever: who asks before and after a step knows whether
    /// the step told of its own.
    failures: AtomicU64,
    /// When a request last went well, in Unix milliseconds; 0 for never.
    went_well: AtomicU64,
    /// Baidu, which counts them: when each request of the last hour went out.
    asked: Mutex<VecDeque<Instant>>,
    /// What the log was told once for this sign-in: each host files come from, the size of a
    /// folder's listing.
    once: Mutex<HashSet<String>>,
    /// The failures the log was told of lately: when, and how often each came again since.
    told: Mutex<HashMap<String, (Instant, u32)>>,
    /// The lines written for this drive, where a test finds them whatever else is logged
    /// meanwhile.
    #[cfg(test)]
    lines: Mutex<Vec<String>>,
}

/// The most that is kept of each.
const ONCE_MAX: usize = 32;
const TOLD_MAX: usize = 32;
const ASKED_MAX: usize = 4096;
const HOUR: Duration = Duration::from_secs(3600);
/// For so long the same failure is not written to the log again.
pub(crate) const QUIET: Duration = Duration::from_secs(30);

impl Seen {
    pub fn went_well(&self) {
        self.went_well.store(crate::now_ms(), Ordering::Relaxed);
    }

    /// Keeps `f` as the last error.
    pub fn failed(&self, f: &Failed<'_>) {
        self.failures.fetch_add(1, Ordering::Relaxed);
        *lock(&self.failed) = Some(Last {
            doing: f.doing,
            code: f.code.to_string(),
            status: f.status,
            said: f.said.map(str::to_string),
            detail: f.detail.map(str::to_string),
            at_ms: crate::now_ms(),
        });
    }

    /// How many failures there were so far.
    pub fn failures(&self) -> u64 {
        self.failures.load(Ordering::Relaxed)
    }

    /// Whether the failure `key` is written to the log now: `Some` with how often it was left out
    /// since its last line, `None` while that line is younger than `quiet`. A copy that fails the
    /// same way for every file must not fill the log.
    pub fn due(&self, key: &str, quiet: Duration) -> Option<u32> {
        let mut told = lock(&self.told);
        let now = Instant::now();
        if let Some((at, more)) = told.get_mut(key) {
            if now.duration_since(*at) < quiet {
                *more += 1;
                return None;
            }
            *at = now;
            return Some(std::mem::take(more));
        }
        if told.len() >= TOLD_MAX {
            let oldest = told.iter().min_by_key(|(_, (at, _))| *at);
            if let Some(key) = oldest.map(|(key, _)| key.clone()) {
                told.remove(&key);
            }
        }
        told.insert(key.to_string(), (now, 0));
        Some(0)
    }

    /// The line of a failure when it is written now ([`Seen::due`]), with how many like it were
    /// not written since.
    pub fn told(&self, key: &str, quiet: Duration, line: String) -> Option<String> {
        Some(match self.due(key, quiet)? {
            0 => line,
            more => format!("{line} ({more} more like it were not written)"),
        })
    }

    /// One line of the log.
    pub fn say(&self, warn: bool, line: String) {
        #[cfg(test)]
        lock(&self.lines).push(format!("{} {line}", if warn { "warn" } else { "info" }));
        if warn {
            crate::log_warn!("{line}");
        } else {
            crate::log_info!("{line}");
        }
    }

    /// Every line written for this drive, each after its level.
    #[cfg(test)]
    pub fn lines(&self) -> Vec<String> {
        lock(&self.lines).clone()
    }

    /// One more request that counts against the service's hour.
    pub fn asked(&self) {
        let mut asked = lock(&self.asked);
        let now = Instant::now();
        while asked
            .front()
            .is_some_and(|at| now.duration_since(*at) > HOUR || asked.len() >= ASKED_MAX)
        {
            asked.pop_front();
        }
        asked.push_back(now);
    }

    /// Whether `what` is said for the first time with this sign-in.
    pub fn first(&self, what: &str) -> bool {
        let mut once = lock(&self.once);
        !once.contains(what) && once.len() < ONCE_MAX && once.insert(what.to_string())
    }

    /// A new sign-in, or none any more: what was said once is said again.
    pub fn again(&self) {
        lock(&self.once).clear();
        lock(&self.told).clear();
    }

    /// For the bug report. `counted`: the service counts requests by the hour.
    pub fn view(&self, counted: bool) -> Value {
        let failed = lock(&self.failed).as_ref().map(|f| {
            json!({
                "doing": f.doing,
                // Not named `code`: the summary a bug report takes has no field of that name,
                // which is what a code of a sign-in or an invitation would be under.
                "kind": f.code,
                "status": f.status,
                "said": f.said,
                "detail": f.detail,
                "at_ms": f.at_ms,
            })
        });
        let went_well = self.went_well.load(Ordering::Relaxed);
        let mut view = json!({
            "last_error": failed,
            "last_ok_ms": (went_well > 0).then_some(went_well),
        });
        if counted {
            let now = Instant::now();
            let asked = lock(&self.asked);
            let in_the_hour = asked.iter().filter(|at| now.duration_since(**at) <= HOUR);
            view["requests_last_hour"] = json!(in_the_hour.count());
        }
        view
    }
}

/// Whether `w` is, holds or is a piece of something that must stay unsaid. Something of fewer
/// than six characters (a short name) is not looked for inside a word: it would be found in most.
fn unsaid_in<S: AsRef<str>>(w: &str, unsaid: &[S]) -> bool {
    let w = w.to_ascii_lowercase();
    unsaid.iter().any(|u| {
        let u = u.as_ref().to_ascii_lowercase();
        !u.is_empty() && (u.contains(&w) || (u.len() >= 6 && w.contains(&u)))
    })
}

/// `w` when the log may hold it: shaped as a service names an error (a letter, then letters,
/// digits and `_`, and short), and nothing of `unsaid`. A token, an address or a name with a dot,
/// a dash or a space in it is no such word.
pub(crate) fn word<'a, S: AsRef<str>>(w: &'a str, unsaid: &[S]) -> Option<&'a str> {
    let plain = (2..=40).contains(&w.len())
        && w.starts_with(|c: char| c.is_ascii_alphabetic())
        && w.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_');
    (plain && !unsaid_in(w, unsaid)).then_some(w)
}

/// Microsoft's number for a refusal, which says more than its word: `AADSTS7000218`.
fn aadsts(text: &str) -> Option<&str> {
    text.match_indices("AADSTS").find_map(|(at, name)| {
        let digits = text[at + name.len()..]
            .bytes()
            .take_while(u8::is_ascii_digit)
            .count();
        (1..=10)
            .contains(&digits)
            .then(|| &text[at..at + name.len() + digits])
    })
}

/// The service's own word or number for what went wrong: `invalid_client`, `rateLimitExceeded`,
/// `path/not_found`, `AADSTS7000218`, Baidu's `errno -6`. `None` where the answer has none.
///
/// `unsaid` is what must never come out: what the request held and what the sign-in is made of
/// ([`word`]).
pub(crate) fn said<S: AsRef<str>>(reply: &Reply, unsaid: &[S]) -> Option<String> {
    let body = reply.json();
    // Baidu says a number, also with a 200.
    for key in ["errno", "error_code"] {
        if let Some(n) = body[key].as_i64().filter(|n| *n != 0) {
            return Some(format!("{key} {n}"));
        }
    }
    let ours = |w: &&str| word(w, unsaid).is_some();
    let error = &body["error"];
    // Dropbox: `path/not_found/..`, of which the first two names; nothing of one that does not
    // begin with a name.
    let summary = body["error_summary"].as_str().and_then(|s| {
        let mut names = s.split('/');
        let first = names.next().filter(ours)?;
        Some(match names.next().filter(ours) {
            Some(second) => format!("{first}/{second}"),
            None => first.to_string(),
        })
    });
    let named = [
        // OAuth, at every one of them.
        error.as_str(),
        // Google's API, Microsoft Graph.
        error["errors"][0]["reason"].as_str(),
        error["status"].as_str(),
        error["code"].as_str(),
    ]
    .into_iter()
    .flatten()
    .find(ours)
    .map(str::to_string)
    .or(summary);
    let number = body["error_description"].as_str().and_then(aadsts);
    match (named, number) {
        (Some(named), Some(number)) => Some(format!("{named} {number}")),
        (named, number) => named.or(number.map(str::to_string)),
    }
}

/// What a request's body holds that is somebody's: all of it, or of JSON what its fields say.
/// The names of the fields are the service's own (`path`), and its word for an error can be one.
pub(crate) fn held(body: &[u8]) -> Vec<String> {
    fn values(v: &Value, out: &mut Vec<String>) {
        match v {
            Value::String(s) => out.push(s.clone()),
            Value::Array(all) => all.iter().for_each(|v| values(v, out)),
            Value::Object(all) => all.values().for_each(|v| values(v, out)),
            _ => {}
        }
    }
    let mut out = Vec::new();
    match serde_json::from_slice::<Value>(body) {
        Ok(json) => values(&json, &mut out),
        Err(_) => out.push(String::from_utf8_lossy(body).into_owned()),
    }
    out
}

/// What a sign-in allows, as the service lists it: `basic netdisk`, `drive.readonly`. Of each
/// permission its last name, and `?` for one that is not shaped like a name.
pub(crate) fn allowed<S: AsRef<str>>(scope: &str, unsaid: &[S]) -> String {
    let name = |piece: &str| -> Option<String> {
        let name = piece.rsplit('/').next()?;
        // `Files.Read`: a word but for its dots.
        let shaped = word::<&str>(&name.replace('.', "_"), &[]).is_some();
        (shaped && !unsaid_in(name, unsaid)).then(|| name.to_string())
    };
    let pieces = scope.split([' ', ',']).filter(|p| !p.is_empty());
    let names: Vec<String> = pieces
        .take(12)
        .map(|p| name(p).unwrap_or_else(|| "?".into()))
        .collect();
    names.join(" ")
}

/// Where an address leads, as the log may say it: `https://*.baidupcs.com`. The scheme and the
/// host's last two names (three under a country's `com` or `co`); what stands in front of them
/// can be the name of an account or of a company.
pub(crate) fn host_of(url: &str) -> Option<String> {
    let uri = url.parse::<ureq::http::Uri>().ok()?;
    let (scheme, host) = (uri.scheme_str()?, uri.host()?.to_ascii_lowercase());
    let names: Vec<&str> = host.trim_end_matches('.').split('.').collect();
    let kept = match names[..] {
        [.., second, top] if top.len() == 2 && second.len() <= 3 => 3,
        _ => 2,
    };
    // An address in numbers has no names.
    let numbers = host.starts_with('[') || host.parse::<std::net::Ipv4Addr>().is_ok();
    if numbers || names.len() <= kept {
        return Some(format!("{scheme}://{host}"));
    }
    Some(format!(
        "{scheme}://*.{}",
        names[names.len() - kept..].join(".")
    ))
}

/// The four digits at the end of a saved connection's ID, by which the lines of two drives are
/// told apart. They are random; what stands in front of them is the name the person gave.
pub(crate) fn mark(id: &str) -> Option<&str> {
    let (_, end) = id.rsplit_once('-')?;
    (end.len() == 4 && end.bytes().all(|b| b.is_ascii_hexdigit())).then_some(end)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Nothing that must stay unsaid.
    const NONE: &[&str] = &[];

    fn answer(status: u16, body: Value) -> Reply {
        Reply {
            status,
            headers: Default::default(),
            body: body.to_string().into_bytes(),
        }
    }

    #[test]
    fn the_services_own_word_or_number_is_taken_from_an_answer() {
        let says = |body: Value| said::<&str>(&answer(400, body), &[]);
        // OAuth, as all four answer a token request.
        let oauth = json!({ "error": "invalid_client", "error_description": "Unknown client." });
        assert_eq!(says(oauth).as_deref(), Some("invalid_client"));
        // Microsoft's number says which setting is wrong.
        let microsoft = json!({ "error": "invalid_client", "error_codes": [7000218],
            "error_description": "AADSTS7000218: The request body must contain..." });
        assert_eq!(
            says(microsoft).as_deref(),
            Some("invalid_client AADSTS7000218")
        );
        let google = json!({ "error": { "code": 403, "message": "Rate limit",
            "errors": [{ "domain": "usageLimits", "reason": "rateLimitExceeded" }] } });
        assert_eq!(says(google).as_deref(), Some("rateLimitExceeded"));
        let graph = json!({ "error": { "code": "InvalidAuthenticationToken", "message": "..." } });
        assert_eq!(says(graph).as_deref(), Some("InvalidAuthenticationToken"));
        let dropbox = json!({ "error_summary": "path/not_found/..",
            "error": { ".tag": "path", "path": { ".tag": "not_found" } } });
        assert_eq!(says(dropbox).as_deref(), Some("path/not_found"));
        // Baidu: a number, under either name.
        let baidu = json!({ "errno": -6, "errmsg": "Invalid Bduss", "request_id": 1 });
        assert_eq!(says(baidu).as_deref(), Some("errno -6"));
        let baidu = json!({ "error_code": 111, "error_msg": "Access token expired" });
        assert_eq!(says(baidu).as_deref(), Some("error_code 111"));
        // Nothing to take.
        assert_eq!(says(json!({ "errno": 0, "list": [] })), None);
        assert_eq!(said::<&str>(&answer(500, json!("<html>")), &[]), None);
    }

    /// A service that repeats what it was sent, where its word for the error belongs.
    #[test]
    fn nothing_of_the_request_or_the_sign_in_is_taken_for_the_services_word() {
        let unsaid = [
            "ClientSecretXyz",
            "https://api.example.test/files?dir=%2Fapps%2Fmine%2FGames&order=name",
            "Holiday",
            "al",
        ];
        let says = |error: &str| said(&answer(400, json!({ "error": error })), &unsaid);
        // The very thing, in any case of letters, a piece of it, and a word around it.
        for theirs in [
            "ClientSecretXyz",
            "clientsecretxyz",
            "SecretXyz",
            "bad_ClientSecretXyz",
            "Games",
            "Holiday",
            "al",
        ] {
            assert_eq!(says(theirs), None, "{theirs}");
        }
        // Not shaped as a word: an address, a token, a sentence, a number that is a name.
        for odd in [
            "https://example.test/a",
            "ya29.a0AfH6",
            "1//0gAbc",
            "not found",
            "2024",
            "x",
            "a-b",
            "abcdefghijklmnopqrstuvwxyzabcdefghijklmnop",
            "",
        ] {
            assert_eq!(says(odd), None, "{odd}");
        }
        // A short name is not looked for inside a word: `al` is in most of them.
        assert_eq!(says("invalid_client").as_deref(), Some("invalid_client"));
        // The same for the other places a word is read from, and for a path that is no name.
        let reason = json!({ "error": { "errors": [{ "reason": "Holiday" }], "status": "Games",
            "code": "ClientSecretXyz" }, "error_summary": "Holiday/Games/" });
        assert_eq!(said(&answer(403, reason), &unsaid), None);
        let summary = json!({ "error_summary": "path/Holiday/" });
        assert_eq!(
            said(&answer(409, summary), &unsaid).as_deref(),
            Some("path")
        );
        // Microsoft's number is read out of a text that may hold anything else.
        let text = json!({ "error_description": "ClientSecretXyz AADSTS AADSTS50059: Holiday" });
        assert_eq!(
            said(&answer(400, text), &unsaid).as_deref(),
            Some("AADSTS50059")
        );
    }

    #[test]
    fn of_a_json_body_only_what_its_fields_say_is_somebodys() {
        let body = br#"{"path":"/Games/Sub","limit":2000,"z":[{"cursor":"AbCdEf"}, true]}"#;
        assert_eq!(held(body), ["/Games/Sub", "AbCdEf"]);
        let form = b"client_id=abc&code=4%2F0AbC";
        assert_eq!(held(form), ["client_id=abc&code=4%2F0AbC"]);
        assert_eq!(held(b""), [""]);
        // So the service's own name of a field can be its word for the error, and what the field
        // held cannot.
        let unsaid = held(body);
        let unsaid: Vec<&str> = unsaid.iter().map(String::as_str).collect();
        let says = |summary: &str| {
            let body = json!({ "error_summary": summary });
            said(&answer(409, body), &unsaid)
        };
        assert_eq!(says("path/not_found/..").as_deref(), Some("path/not_found"));
        assert_eq!(says("Games/Sub"), None);
    }

    #[test]
    fn a_sign_ins_permissions_are_said_by_their_names() {
        let google = "https://www.googleapis.com/auth/drive.readonly";
        assert_eq!(allowed(google, NONE), "drive.readonly");
        assert_eq!(allowed("basic netdisk", NONE), "basic netdisk");
        assert_eq!(allowed("basic,netdisk", NONE), "basic netdisk");
        let microsoft = "https://graph.microsoft.com/Files.Read offline_access";
        assert_eq!(allowed(microsoft, NONE), "Files.Read offline_access");
        assert_eq!(allowed("", NONE), "");
        // What is no name of a permission, or is somebody's, is left out.
        let odd = "basic a@b.c ya29.a0-x 1x Secret.Token https://x.test/?q=1";
        assert_eq!(allowed(odd, &["secret.token"]), "basic ? ? ? ? ?");
        let many = "a1 ".repeat(40);
        assert_eq!(allowed(&many, NONE).split(' ').count(), 12);
    }

    #[test]
    fn an_address_is_said_by_its_scheme_and_the_end_of_its_host() {
        let of = |url: &str| host_of(url).unwrap();
        let file = "http://bjbgp01.baidupcs.com/file/abc?sign=S&expires=8h";
        assert_eq!(of(file), "http://*.baidupcs.com");
        assert_eq!(of("https://d.pcs.baidu.com/file/x"), "https://*.baidu.com");
        // A company's name, in the address of its files.
        let company =
            "https://contoso-my.sharepoint.com/personal/someone/_layouts/15/download.aspx";
        assert_eq!(of(company), "https://*.sharepoint.com");
        assert_eq!(of("https://example.com/x"), "https://example.com");
        assert_eq!(
            of("https://a.b.example.com.cn/x"),
            "https://*.example.com.cn"
        );
        assert_eq!(of("https://a.example.co.uk/x"), "https://*.example.co.uk");
        assert_eq!(
            of("https://USER:PW@Files.Example.COM:8443/x"),
            "https://*.example.com"
        );
        assert_eq!(of("http://127.0.0.1:4455/file?sign=S"), "http://127.0.0.1");
        assert_eq!(of("http://[::1]:4455/file"), "http://[::1]");
        assert_eq!(of("http://localhost:1/?sign=S"), "http://localhost");
        assert_eq!(host_of("/only/a/path?sign=S"), None);
        assert_eq!(host_of("not an address"), None);
    }

    #[test]
    fn a_connection_is_marked_by_the_random_end_of_its_id() {
        assert_eq!(mark("dads-google-drive-1a2b"), Some("1a2b"));
        assert_eq!(mark("server-00ff"), Some("00ff"));
        // Not made by this program: nothing of it is shown.
        for other in [
            "dads-google-drive",
            "drive-name",
            "1a2b",
            "x-1a2",
            "x-1a2bc",
            "",
        ] {
            assert_eq!(mark(other), None, "{other}");
        }
    }

    #[test]
    fn the_same_failure_again_is_counted_and_said_with_its_next_line() {
        let seen = Seen::default();
        let (long, none) = (Duration::from_secs(3600), Duration::ZERO);
        assert_eq!(seen.due("read not_served 403", long), Some(0));
        for _ in 0..5 {
            assert_eq!(seen.due("read not_served 403", long), None);
        }
        // Another failure has its own line.
        assert_eq!(seen.due("list refused 403", long), Some(0));
        // Its time is over: the next is written, with how many were not.
        assert_eq!(seen.due("read not_served 403", none), Some(5));
        assert_eq!(seen.due("read not_served 403", none), Some(0));
        // As the line says it.
        let line = |quiet| seen.told("a line", quiet, "read failed".into());
        assert_eq!(line(long).as_deref(), Some("read failed"));
        assert_eq!((line(long), line(long)), (None, None));
        let counted = "read failed (2 more like it were not written)";
        assert_eq!(line(none).as_deref(), Some(counted));
        assert_eq!(line(none).as_deref(), Some("read failed"));
        // A new sign-in starts over.
        assert_eq!(seen.due("list refused 403", long), None);
        seen.again();
        assert_eq!(seen.due("list refused 403", long), Some(0));
        // No more are remembered than a few.
        for n in 0..TOLD_MAX * 3 {
            assert_eq!(seen.due(&format!("failure {n}"), long), Some(0));
            assert!(lock(&seen.told).len() <= TOLD_MAX);
        }
    }

    #[test]
    fn the_last_state_is_what_the_bug_report_shows() {
        let seen = Seen::default();
        let nothing = json!({ "last_error": null, "last_ok_ms": null });
        assert_eq!(seen.view(false), nothing);
        assert_eq!(seen.view(true)["requests_last_hour"], 0);
        let before = crate::now_ms();
        seen.went_well();
        seen.asked();
        seen.asked();
        let failure = Failed::new("list", "outside_app_folder").answered(200, Some("errno -7"));
        assert_eq!(failure.words(), "outside_app_folder, HTTP 200, errno -7");
        seen.failed(&failure);
        let broke = Failed::new("read", "io").because("the connection broke");
        assert_eq!(broke.words(), "io (the connection broke)");
        assert_eq!(seen.failures(), 1);
        let view = seen.view(true);
        assert_eq!(view["requests_last_hour"], 2);
        assert!(view["last_ok_ms"].as_u64().unwrap() >= before);
        let error = &view["last_error"];
        assert_eq!(error["doing"], "list");
        assert_eq!(error["kind"], "outside_app_folder");
        assert_eq!(error["status"], 200);
        assert_eq!(error["said"], "errno -7");
        assert!(error["at_ms"].as_u64().unwrap() >= before);
        // A service that does not count is not counted for.
        assert!(seen.view(false).get("requests_last_hour").is_none());
        // What is said once, and no more than a few things.
        assert!(seen.first("https://*.example.com"));
        assert!(!seen.first("https://*.example.com"));
        for n in 0..ONCE_MAX {
            seen.first(&format!("host {n}"));
        }
        assert!(!seen.first("one more"));
    }

    #[test]
    fn a_line_goes_to_the_engines_log_and_to_where_a_test_reads_it() {
        let seen = Seen::default();
        let line = format!("a warning of the test in {}", std::process::id());
        seen.say(true, line.clone());
        let logged = crate::engine_log::tail_since(0);
        assert!(logged.iter().any(|e| e.msg == line && e.level == "warn"));
        seen.say(false, "and a note".into());
        assert_eq!(
            seen.lines(),
            [format!("warn {line}"), "info and a note".into()]
        );
    }
}
