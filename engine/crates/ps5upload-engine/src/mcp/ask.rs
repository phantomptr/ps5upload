//! Asking the person before a tool that can lose something runs.
//!
//! The annotations only hint: whether anyone is asked was up to the AI app. A client that says it
//! can put a question to its user (the 2026-07-28 revision's `elicitation` capability, form mode)
//! now gets one from the engine itself: the first call answers `input_required`, and the tool runs
//! when the same call comes back with a yes. A client without that capability works as before.
//!
//! An approval is a random ticket kept here, not signed data the client carries: it holds for one
//! run of exactly the call that was shown (tool and arguments), from the same address, for five
//! minutes.
//!
//! The form's box comes ticked: sending the form is the yes. Unticked and required, it left people
//! stuck in front of an Accept that did nothing. It is still required, and has to come back as true:
//! an app that says "accept" without having shown a form sends no box (#1315). One that fills in the
//! form's defaults by itself would, so a yes counts only when a person had the time to give it.

use std::collections::HashMap;
use std::sync::Mutex;
use std::time::{Duration, Instant};

use serde_json::{json, Map, Value};
use sha2::{Digest, Sha256};

use super::jsonrpc::META_CLIENT_CAPABILITIES;

/// The question's key in `inputRequests` and `inputResponses`.
const KEY: &str = "confirm";
const TTL: Duration = Duration::from_secs(300);
/// Questions open at once; the oldest goes first.
const OPEN_MAX: usize = 64;
/// How much of one argument the question shows; of a longer one its start and its end.
const SHOWN_MAX: usize = 600;
/// What says which call it is comes before what goes with it.
const SHOWN_FIRST: [&str; 6] = ["console", "method", "path", "command", "action", "title_id"];
/// `0` leaves the asking to the AI app, for an agent that runs with nobody there.
const ENV: &str = "PS5UPLOAD_MCP_ASK";

/// The tools worth a question: what they take away does not come back by itself. Not every tool
/// marked destructive: a question per button press would make Remote Play unusable.
const ASKS: [&str; 12] = [
    "cleanup_apply",
    "files_delete",
    "files_write",
    "games_stop",
    "games_unregister",
    "health_fix",
    "payloads_delete",
    "power_control",
    "processes_kill",
    "saves_restore",
    "saves_restore_to_console",
    "shell_run",
];

/// Asked about only with this argument set, and what it takes away then.
const ASKS_WITH: [(&str, &str, &str); 7] = [
    ("files_copy", "overwrite", REPLACES),
    ("files_download_url", "overwrite", REPLACES),
    ("files_extract", "free", "The archive is deleted."),
    ("files_extract", "replace", REPLACES),
    ("files_move", "overwrite", REPLACES),
    (
        "install_pkg",
        "allow_destructive_reinstall",
        "The installed game is removed first.",
    ),
    (
        "install_pkg",
        "delete_source_copy_after",
        "The package on the PS5 is deleted afterwards.",
    ),
];
const REPLACES: &str = "What is already there is replaced.";

struct Ticket {
    digest: [u8; 32],
    at: Instant,
}

pub(crate) struct Asks {
    on: bool,
    yes_after: Duration,
    open: Mutex<HashMap<String, Ticket>>,
}

/// What to do with a tool call.
#[derive(Debug, PartialEq)]
pub(crate) enum Verdict {
    /// Nothing to ask, or the person said yes.
    Run,
    /// The `input_required` result to answer with.
    Ask(Value),
    /// The answer was a no: which kind, and how long after the question.
    Declined(No, Duration),
    /// An answer came back that is neither a yes nor a no, so nobody is known to have decided.
    Unanswered(NoAnswer),
}

/// How a no was said. For the log: an AI app that never shows the question answers in no time, and
/// which of the two it sends tells it apart (#1315).
#[derive(Debug, Clone, Copy, PartialEq)]
pub(crate) enum No {
    /// `decline`.
    Decline,
    /// `accept` with the box off.
    BoxOff,
}

impl No {
    pub(crate) fn for_log(self) -> &'static str {
        match self {
            Self::Decline => "\"decline\"",
            Self::BoxOff => "\"accept\" with \"confirm\" off",
        }
    }
}

/// A yes needs at least this long after the question. Longer than for a no: a yes too few is asked
/// again, a yes too many can't be taken back.
const YES_AFTER: Duration = Duration::from_secs(1);
/// Nobody reads a question and answers it faster than this: the AI app answered by itself.
const TOO_FAST: Duration = Duration::from_millis(250);

pub(crate) fn by_itself(after: Duration) -> bool {
    after < TOO_FAST
}

/// Why an answer decided nothing. The client reports it; whether the form was ever on a screen
/// is not something the engine can see.
#[derive(Debug, Clone, Copy, PartialEq)]
pub(crate) enum NoAnswer {
    /// `cancel`: closed without a choice, or the client gave up by itself.
    Cancelled,
    /// `accept` without the field that says what was allowed.
    Incomplete,
    /// A yes that came back faster than a person can give one.
    TooFast,
    /// No action the standard knows.
    Unreadable,
}

impl NoAnswer {
    pub(crate) fn for_log(self) -> &'static str {
        match self {
            Self::Cancelled => "cancelled",
            Self::Incomplete => "accepted without the \"confirm\" field",
            Self::TooFast => "a yes within a second, too fast for a person",
            Self::Unreadable => "not an answer the standard knows",
        }
    }
}

/// Only a sent form with the box ticked is a yes; everything else keeps the tool from running.
fn verdict_of(answer: &Value, after: Duration, yes_after: Duration) -> Verdict {
    match answer.get("action").and_then(Value::as_str) {
        Some("accept") => match answer.get("content").and_then(|c| c.get(KEY)) {
            Some(Value::Bool(true)) if after < yes_after => Verdict::Unanswered(NoAnswer::TooFast),
            Some(Value::Bool(true)) => Verdict::Run,
            Some(Value::Bool(false)) => Verdict::Declined(No::BoxOff, after),
            _ => Verdict::Unanswered(NoAnswer::Incomplete),
        },
        Some("decline") => Verdict::Declined(No::Decline, after),
        Some("cancel") => Verdict::Unanswered(NoAnswer::Cancelled),
        _ => Verdict::Unanswered(NoAnswer::Unreadable),
    }
}

impl Asks {
    pub(crate) fn from_environment() -> Self {
        Self::new(std::env::var(ENV).map_or(true, |v| v.trim() != "0"))
    }

    pub(crate) fn new(on: bool) -> Self {
        Self {
            on,
            yes_after: YES_AFTER,
            open: Mutex::default(),
        }
    }

    /// Takes a yes at once.
    #[cfg(test)]
    fn quick() -> Self {
        Self {
            yes_after: Duration::ZERO,
            ..Self::new(true)
        }
    }

    /// `who` is the caller's address; `params` the whole `tools/call` parameters.
    pub(crate) fn check(
        &self,
        tool: &str,
        title: &str,
        arguments: &Map<String, Value>,
        who: &str,
        params: &Value,
    ) -> Verdict {
        if !self.on || !worth_asking(tool, arguments) || !can_ask(params) {
            return Verdict::Run;
        }
        let digest = digest_of(tool, arguments, who);
        let answer = params.get("inputResponses").and_then(|r| r.get(KEY));
        let state = params.get("requestState").and_then(Value::as_str);
        if let (Some(answer), Some(state)) = (answer, state) {
            if let Some(after) = self.redeem(state, &digest) {
                return verdict_of(answer, after, self.yes_after);
            }
            // Spent, too old, or for another call: ask again.
        }
        Verdict::Ask(self.question(tool, title, arguments, digest))
    }

    /// Uses the ticket up, whatever the answer was. How long ago it was asked, when it is good.
    fn redeem(&self, state: &str, digest: &[u8; 32]) -> Option<Duration> {
        let mut open = self.open.lock().unwrap_or_else(|e| e.into_inner());
        let ticket = open.remove(state)?;
        let after = ticket.at.elapsed();
        (ticket.digest == *digest && after < TTL).then_some(after)
    }

    fn question(
        &self,
        tool: &str,
        title: &str,
        arguments: &Map<String, Value>,
        digest: [u8; 32],
    ) -> Value {
        let state = random_id();
        let mut open = self.open.lock().unwrap_or_else(|e| e.into_inner());
        open.retain(|_, t| t.at.elapsed() < TTL);
        if open.len() >= OPEN_MAX {
            if let Some(oldest) = open
                .iter()
                .min_by_key(|(_, t)| t.at)
                .map(|(k, _)| k.clone())
            {
                open.remove(&oldest);
            }
        }
        open.insert(
            state.clone(),
            Ticket {
                digest,
                at: Instant::now(),
            },
        );
        json!({
            "resultType": "input_required",
            "inputRequests": { KEY: {
                "method": "elicitation/create",
                "params": {
                    "mode": "form",
                    "message": message(tool, title, arguments),
                    "requestedSchema": {
                        "type": "object",
                        "properties": { KEY: {
                            "type": "boolean", "title": "Allow it once", "default": true,
                        } },
                        "required": [KEY],
                    },
                },
            }},
            "requestState": state,
        })
    }
}

/// What the person reads. The PS5 and what is lost come first: an app may show only a few lines.
fn message(tool: &str, title: &str, arguments: &Map<String, Value>) -> String {
    let mut rest = arguments.clone();
    let on = match rest.remove("console").as_ref().and_then(Value::as_str) {
        Some(console) => format!(
            "your PS5 ({})",
            shortened(&console.replace(['\n', '\r'], " "))
        ),
        None => "your PS5".to_string(),
    };
    let mut loses: Vec<_> = losses(tool, arguments).collect();
    loses.dedup();
    let loses: String = loses.iter().map(|l| format!(" {l}")).collect();
    format!(
        "An AI agent wants to do this on {on}: {title}.{loses}\n{}",
        shown(&rest)
    )
    .trim_end()
    .to_string()
}

fn losses<'a>(
    tool: &'a str,
    arguments: &'a Map<String, Value>,
) -> impl Iterator<Item = &'static str> + 'a {
    // An install on the queue carries the install's own options in its `request`.
    let queued = (tool == "queue_add"
        && arguments.get("kind").and_then(Value::as_str) == Some("install"))
    .then(|| arguments.get("request")?.get("options")?.as_object())
    .flatten();
    let (tool, arguments) = queued.map_or((tool, arguments), |request| ("install_pkg", request));
    ASKS_WITH
        .iter()
        .filter(move |(name, flag, _)| {
            *name == tool && arguments.get(*flag).and_then(Value::as_bool) == Some(true)
        })
        .map(|(_, _, loses)| *loses)
}

/// `api_request` reaches every route, so anything but a read through it is asked about too.
fn worth_asking(tool: &str, arguments: &Map<String, Value>) -> bool {
    if tool == "api_request" {
        let method = arguments.get("method").and_then(Value::as_str);
        return method.is_some_and(|m| !m.trim().eq_ignore_ascii_case("GET"));
    }
    ASKS.contains(&tool) || losses(tool, arguments).next().is_some()
}

/// Whether this request's client can show a form. An empty `elicitation` object means form mode.
/// Never remembered from an earlier request: the revision forbids it.
fn can_ask(params: &Value) -> bool {
    params
        .get("_meta")
        .and_then(|m| m.get(META_CLIENT_CAPABILITIES))
        .and_then(|c| c.get("elicitation"))
        .and_then(Value::as_object)
        .is_some_and(|e| e.is_empty() || e.contains_key("form"))
}

fn digest_of(tool: &str, arguments: &Map<String, Value>, who: &str) -> [u8; 32] {
    let mut hash = Sha256::new();
    hash.update(json!([who, tool, sorted(&Value::Object(arguments.clone()))]).to_string());
    hash.finalize().into()
}

/// The same arguments in another order are the same call.
fn sorted(value: &Value) -> Value {
    match value {
        Value::Object(map) => {
            let mut pairs: Vec<_> = map.iter().collect();
            pairs.sort_by_key(|(k, _)| k.as_str());
            pairs
                .into_iter()
                .map(|(k, v)| json!([k, sorted(v)]))
                .collect()
        }
        Value::Array(items) => items.iter().map(sorted).collect(),
        other => other.clone(),
    }
}

fn shown(arguments: &Map<String, Value>) -> String {
    let rank = |name: &str| {
        SHOWN_FIRST
            .iter()
            .position(|f| *f == name)
            .unwrap_or(SHOWN_FIRST.len())
    };
    let mut named: Vec<_> = arguments.iter().collect();
    named.sort_by_key(|(name, _)| (rank(name), name.as_str()));
    named
        .into_iter()
        .map(|(name, value)| {
            let value = match value {
                Value::String(s) => s.clone(),
                other => other.to_string(),
            };
            format!("{name}: {}", shortened(&value.replace(['\n', '\r'], " ")))
        })
        .collect::<Vec<_>>()
        .join("\n")
}

/// `text`, or its start and end with how much is left out between: a cut end could hide the part
/// of a command that matters.
fn shortened(text: &str) -> String {
    let chars: Vec<char> = text.chars().collect();
    if chars.len() <= SHOWN_MAX {
        return text.to_string();
    }
    let half = SHOWN_MAX / 2;
    format!(
        "{} … ({} characters not shown) … {}",
        chars[..half].iter().collect::<String>(),
        chars.len() - 2 * half,
        chars[chars.len() - half..].iter().collect::<String>()
    )
}

fn random_id() -> String {
    let mut raw = [0u8; 24];
    // Without randomness there is no safe ticket: the empty-entropy id would be guessable.
    getrandom::fill(&mut raw).expect("the system's random source");
    raw.iter().map(|b| format!("{b:02x}")).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    /// What decides is always on the screen, however long the rest is.
    #[test]
    fn a_long_argument_never_hides_which_call_it_is_or_its_end() {
        let long = json!({
            "body": "x".repeat(5_000),
            "method": "POST",
            "path": "/api/ps5/power/control",
        });
        let text = shown(long.as_object().unwrap());
        assert!(
            text.starts_with("method: POST\npath: /api/ps5/power/control\nbody: xxx"),
            "{text}"
        );
        assert!(text.contains("4400 characters not shown"), "{text}");
        let command = format!("echo {}; rm -rf /data/x", "a".repeat(3_000));
        let text = shown(json!({ "command": command }).as_object().unwrap());
        assert!(text.ends_with("; rm -rf /data/x"), "{text}");
    }

    fn args(path: &str) -> Map<String, Value> {
        json!({"console": "192.168.1.2", "path": path})
            .as_object()
            .unwrap()
            .clone()
    }

    fn params(extra: Value, elicitation: Value) -> Value {
        let mut p = extra;
        p["_meta"] = json!({ META_CLIENT_CAPABILITIES: elicitation });
        p
    }

    fn able() -> Value {
        json!({"elicitation": {"form": {}}})
    }

    fn ask(asks: &Asks, a: &Map<String, Value>) -> Value {
        match asks.check(
            "files_delete",
            "Delete",
            a,
            "me",
            &params(json!({}), able()),
        ) {
            Verdict::Ask(v) => v,
            other => panic!("{other:?}"),
        }
    }

    fn reply(
        asks: &Asks,
        a: &Map<String, Value>,
        who: &str,
        state: &Value,
        answer: Value,
    ) -> Verdict {
        let p = params(
            json!({"requestState": state, "inputResponses": {"confirm": answer}}),
            able(),
        );
        asks.check("files_delete", "Delete", a, who, &p)
    }

    fn yes() -> Value {
        json!({"action": "accept", "content": {"confirm": true}})
    }

    #[test]
    fn a_yes_runs_the_call_that_was_shown_once() {
        let asks = Asks::quick();
        let a = args("/data/a");
        let q = ask(&asks, &a);
        assert_eq!(q["resultType"], "input_required");
        let message = q["inputRequests"]["confirm"]["params"]["message"]
            .as_str()
            .unwrap();
        assert!(
            message.contains("/data/a") && message.contains("192.168.1.2"),
            "{message}"
        );
        // Ticked already: a box that had to be ticked first left Accept dead.
        let form = &q["inputRequests"]["confirm"]["params"]["requestedSchema"];
        assert_eq!(form["properties"]["confirm"]["default"], true);
        assert_eq!(form["required"], json!(["confirm"]));
        assert_eq!(
            reply(&asks, &a, "me", &q["requestState"], yes()),
            Verdict::Run
        );
        // Spent: the same answer again is a new question.
        assert!(matches!(
            reply(&asks, &a, "me", &q["requestState"], yes()),
            Verdict::Ask(_)
        ));
    }

    /// An app that sends the form's defaults back by itself approves nothing, and its yes is spent.
    #[test]
    fn a_yes_in_no_time_is_not_the_persons() {
        let asks = Asks::new(true);
        let a = args("/data/a");
        let q = ask(&asks, &a);
        assert_eq!(
            reply(&asks, &a, "me", &q["requestState"], yes()),
            Verdict::Unanswered(NoAnswer::TooFast)
        );
        assert!(matches!(
            reply(&asks, &a, "me", &q["requestState"], yes()),
            Verdict::Ask(_)
        ));
        let given = |ms| verdict_of(&yes(), Duration::from_millis(ms), YES_AFTER);
        assert_eq!(given(999), Verdict::Unanswered(NoAnswer::TooFast));
        assert_eq!(given(1_000), Verdict::Run);
    }

    #[test]
    fn a_yes_is_not_for_another_path_or_caller() {
        let asks = Asks::new(true);
        let a = args("/data/a");
        for (b, who) in [(args("/data/b"), "me"), (args("/data/a"), "someone else")] {
            let q = ask(&asks, &a);
            assert!(matches!(
                reply(&asks, &b, who, &q["requestState"], yes()),
                Verdict::Ask(_)
            ));
        }
        assert!(matches!(
            reply(&asks, &a, "me", &json!("made up"), yes()),
            Verdict::Ask(_)
        ));
    }

    /// #1315: a form that was closed or never shown was reported as the user's no.
    #[test]
    fn only_a_yes_runs_and_only_a_no_is_called_one() {
        use NoAnswer::{Cancelled, Incomplete, Unreadable};
        let asks = Asks::new(true);
        let a = args("/data/a");
        for (answer, kind) in [
            (json!({"action": "decline"}), No::Decline),
            (
                json!({"action": "accept", "content": {"confirm": false}}),
                No::BoxOff,
            ),
        ] {
            let q = ask(&asks, &a);
            match reply(&asks, &a, "me", &q["requestState"], answer) {
                Verdict::Declined(how, after) => assert!(how == kind && by_itself(after)),
                other => panic!("{other:?}"),
            }
        }
        assert!(!by_itself(Duration::from_millis(400)));
        for (answer, wanted) in [
            (json!({"action": "cancel"}), Verdict::Unanswered(Cancelled)),
            (json!({"action": "accept"}), Verdict::Unanswered(Incomplete)),
            (
                json!({"action": "accept", "content": {}}),
                Verdict::Unanswered(Incomplete),
            ),
            (
                json!({"action": "accept", "content": {"confirm": "true"}}),
                Verdict::Unanswered(Incomplete),
            ),
            (json!({}), Verdict::Unanswered(Unreadable)),
            (json!("yes"), Verdict::Unanswered(Unreadable)),
            (json!({"action": "maybe"}), Verdict::Unanswered(Unreadable)),
        ] {
            let q = ask(&asks, &a);
            let state = &q["requestState"];
            assert_eq!(
                reply(&asks, &a, "me", state, answer.clone()),
                wanted,
                "{answer}"
            );
            // Whatever it was, it used the question up.
            assert!(matches!(
                reply(&asks, &a, "me", state, yes()),
                Verdict::Ask(_)
            ));
        }
    }

    #[test]
    fn clients_that_cannot_ask_and_harmless_tools_run() {
        let asks = Asks::new(true);
        let a = args("/data/a");
        for capability in [json!({}), json!({"elicitation": {"url": {}}})] {
            let p = params(json!({}), capability);
            assert_eq!(
                asks.check("files_delete", "Delete", &a, "me", &p),
                Verdict::Run
            );
        }
        let p = params(json!({}), json!({"elicitation": {}}));
        assert!(matches!(
            asks.check("files_delete", "Delete", &a, "me", &p),
            Verdict::Ask(_)
        ));
        assert_eq!(asks.check("files_list", "List", &a, "me", &p), Verdict::Run);
        assert_eq!(
            Asks::new(false).check("files_delete", "Delete", &a, "me", &p),
            Verdict::Run
        );
        for (method, asked) in [
            ("GET", false),
            ("get", false),
            ("DELETE", true),
            ("POST", true),
        ] {
            let a = json!({"method": method, "path": "/api/x"})
                .as_object()
                .unwrap()
                .clone();
            let v = asks.check("api_request", "Call", &a, "me", &p);
            assert_eq!(matches!(v, Verdict::Ask(_)), asked, "{method}");
        }
    }

    #[test]
    fn argument_order_does_not_matter_and_old_questions_go() {
        let a = json!({"a": {"x": 1, "y": 2}, "b": 1})
            .as_object()
            .unwrap()
            .clone();
        let b = json!({"b": 1, "a": {"y": 2, "x": 1}})
            .as_object()
            .unwrap()
            .clone();
        assert_eq!(digest_of("t", &a, "me"), digest_of("t", &b, "me"));
        let asks = Asks::new(true);
        for i in 0..OPEN_MAX + 5 {
            ask(&asks, &args(&format!("/data/{i}")));
        }
        assert_eq!(asks.open.lock().unwrap().len(), OPEN_MAX);
    }

    #[test]
    fn what_takes_something_away_is_asked_about_only_then_and_says_so() {
        let of = |v: Value| v.as_object().unwrap().clone();
        for (tool, flag, loses) in ASKS_WITH {
            assert!(worth_asking(tool, &of(json!({ flag: true }))), "{tool}");
            assert!(!worth_asking(tool, &of(json!({ flag: false }))), "{tool}");
            assert!(!worth_asking(tool, &of(json!({}))), "{tool}");
            let text = message(
                tool,
                "T",
                &of(json!({"console": "192.168.1.2", flag: true})),
            );
            let first = text.lines().next().unwrap();
            assert!(
                first.contains("192.168.1.2") && first.contains(loses),
                "{text}"
            );
        }
        // The same install through the queue.
        let queued = |on: bool| {
            of(json!({"console": "192.168.1.2", "kind": "install",
                "request": {"source": {}, "options": {"allow_destructive_reinstall": on}}}))
        };
        assert!(worth_asking("queue_add", &queued(true)));
        assert!(!worth_asking("queue_add", &queued(false)));
        assert_eq!(
            message(
                "files_delete",
                "Delete from a console",
                &of(json!({"console": "192.168.1.2", "path": "/data/a"}))
            ),
            "An AI agent wants to do this on your PS5 (192.168.1.2): Delete from a console.\npath: /data/a"
        );
    }

    #[test]
    fn every_tool_named_here_exists_and_is_destructive() {
        for name in ASKS {
            let tool = super::super::tools::find(name).unwrap_or_else(|| panic!("{name}"));
            assert!(tool.is_destructive(), "{name}");
        }
        for (name, flag, _) in ASKS_WITH {
            let tool = super::super::tools::find(name).unwrap_or_else(|| panic!("{name}"));
            assert!(tool.changes_things(), "{name}");
            assert_eq!(
                tool.schema["properties"][flag]["type"], "boolean",
                "{name}.{flag}"
            );
        }
    }
}
