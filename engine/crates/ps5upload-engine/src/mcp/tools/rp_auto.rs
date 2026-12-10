//! Remote Play in fewer calls: `rp_sequence` (a list of presses, waits and pictures in one call)
//! and `rp_wait` (wait until the picture changes, or holds still). Both are built on the same
//! routes as `rp_input` and `rp_frame` (`POST /api/ps5/rp/input`, `GET /api/ps5/rp/frame`), so the
//! same guards hold: this computer only, and a session named or the running one.
//!
//! Comparing pictures is cheap on purpose: each one is turned grey and shrunk to [`THUMB_W`] x
//! [`THUMB_H`], cut into a grid of [`CELL`] x [`CELL`] squares, and the difference is the share of
//! squares where any point's brightness moved by more than [`CELL_DELTA`]. Measured on a PS5's
//! home screen (FW 13.60, 1280 wide): the focus ring moving from a game to the Games tab, a thin
//! outline, changed 1.1% of the squares; a still screen 0.2% and the animated background 0.3%
//! between pictures. A plain shrink to a small grid averaged the ring away (0%), hence the squares.
//! The default threshold, [`DEFAULT_THRESHOLD`], sits between. The last few pictures any of these
//! tools returned are kept that small ([`RECENT_MAX`] of them), so `rp_wait` can compare with a
//! `frame_id` an earlier call gave.

use std::collections::VecDeque;
use std::sync::Mutex;
use std::time::{Duration, Instant};

use base64::Engine as _;
use serde_json::{json, Value};

use super::{object, without_nulls, Args, Kind, ToolCtx, ToolDef, ToolOutput, ToolResult};

/// The size a picture is compared at, and the squares counted (64 x 36 of them).
const THUMB_W: u32 = 320;
const THUMB_H: u32 = 180;
const CELL: u32 = 5;
/// A square counts as changed when a point in it moved past this much brightness (0-255).
const CELL_DELTA: u8 = 32;
/// Shrunk pictures kept for `frame_id` lookups (56 KiB each).
const RECENT_MAX: usize = 32;
/// Steps in one sequence, pictures it may return, and the longest it may take.
const MAX_STEPS: usize = 60;
const MAX_FRAMES: usize = 10;
const MAX_TOTAL_MS: u64 = 120_000;
/// A press's hold and the pause after it, when a step does not say.
const DEFAULT_HOLD_MS: u64 = 100;
const DEFAULT_GAP_MS: u64 = 150;
const MAX_HOLD_MS: u64 = 5_000;
const MAX_STEP_WAIT_MS: u64 = 30_000;
/// rp_wait's defaults and limits.
const DEFAULT_THRESHOLD: f64 = 0.5;
const DEFAULT_STABLE_MS: u64 = 1_000;
const DEFAULT_TIMEOUT_MS: u64 = 10_000;
const MAX_TIMEOUT_MS: u64 = 60_000;
/// Between two pictures while waiting (the route takes five a second from a page, one from the
/// stream).
const POLL_EVERY: Duration = Duration::from_millis(250);
const DEFAULT_MAX_WIDTH: u64 = 1280;

const BUTTONS: [&str; 16] = [
    "cross", "circle", "square", "triangle", "up", "down", "left", "right", "l1", "r1", "l3", "r3",
    "options", "create", "touchpad", "ps",
];

pub(super) fn tools() -> Vec<ToolDef> {
    vec![
        ToolDef {
            name: "rp_sequence",
            title: "Press, wait and look, in one call",
            description: "Runs a list of steps on a Remote Play stream in one call, in order: a \
                          step holds buttons, sticks or triggers for `hold_ms` and lets go, then \
                          waits `wait_ms`; `frame: true` takes a picture there; `until: change` or \
                          `stable` waits for the picture to change or hold still (as rp_wait). \
                          Example: [{\"buttons\":[\"down\"]},{\"buttons\":[\"cross\"],\"wait_ms\":800},\
                          {\"frame\":true}]. It answers with the pictures asked for, in order, \
                          each with its `frame_id`, and stops at the first step that fails or when \
                          the stream ends (`stopped` says where and why). At most 60 steps, 10 \
                          pictures and 120 s.",
            // Destructive: its steps are rp_input's presses.
            kind: Kind::Destructive { idempotent: false },
            schema: object(
                json!({
                    "console": {
                        "type": "string",
                        "description": "The console, as rp_session shows it.",
                    },
                    "session": {
                        "type": "integer",
                        "minimum": 0,
                        "description": "The session id from rp_session. Another session running \
                                        now refuses the first press, and nothing is sent.",
                    },
                    "steps": {
                        "type": "array",
                        "minItems": 1,
                        "maxItems": MAX_STEPS,
                        "items": { "type": "object" },
                        "description": "The steps. Each may have `buttons` (names as rp_input \
                                        takes them), `left` and `right` ([x, y], -1 to 1), `l2` \
                                        and `r2` (0 to 1), `hold_ms` (default 100), `wait_ms` \
                                        (after it; default 150 after a press, else 0), `frame` \
                                        (true: a picture after the wait), `until` (`change` or \
                                        `stable`, with `threshold`, `stable_ms` and `timeout_ms` \
                                        as rp_wait takes them).",
                    },
                    "format": {
                        "type": "string",
                        "enum": ["jpeg", "png"],
                        "description": "The pictures' format. Default jpeg.",
                    },
                    "max_width": max_width(),
                }),
                &["console", "session", "steps"],
            ),
            run: |ctx, args| Box::pin(sequence(ctx, args)),
        },
        ToolDef {
            name: "rp_wait",
            title: "Wait for the picture",
            description: "Waits until the stream's picture changes, or holds still, and answers \
                          with that picture. `until: change` compares with `frame_id` (from \
                          rp_frame, rp_sequence or rp_wait; left out, the picture when the wait \
                          starts) and ends when more than `threshold` percent of it changed. \
                          `until: stable` ends when the picture has not changed by more than \
                          `threshold` for `stable_ms`. Either ends after `timeout_ms` with \
                          `reached: false`. Use it after a press instead of guessing how long a \
                          menu or a load takes.",
            kind: Kind::Read,
            schema: object(
                json!({
                    "console": {
                        "type": "string",
                        "description": "The console, as rp_session shows it. Left out, the one \
                                        streaming.",
                    },
                    "session": {
                        "type": "integer",
                        "minimum": 0,
                        "description": "The session id from rp_session. Left out, the running one.",
                    },
                    "until": {
                        "type": "string",
                        "enum": ["change", "stable"],
                        "description": "What to wait for. Default change.",
                    },
                    "frame_id": {
                        "type": "string",
                        "description": "The picture to compare with, for `until: change`.",
                    },
                    "threshold": {
                        "type": "number",
                        "minimum": 0.1,
                        "maximum": 100,
                        "description": "Percent of the picture that counts as a change. \
                                        Default 1.",
                    },
                    "stable_ms": {
                        "type": "integer",
                        "minimum": 100,
                        "maximum": 30000,
                        "description": "For `until: stable`, how long it must hold still. \
                                        Default 1000.",
                    },
                    "timeout_ms": {
                        "type": "integer",
                        "minimum": 100,
                        "maximum": MAX_TIMEOUT_MS,
                        "description": "The longest to wait. Default 10000.",
                    },
                    "format": {
                        "type": "string",
                        "enum": ["jpeg", "png"],
                        "description": "The picture's format. Default jpeg.",
                    },
                    "max_width": max_width(),
                }),
                &[],
            ),
            run: |ctx, args| Box::pin(wait(ctx, args)),
        },
    ]
}

fn max_width() -> Value {
    json!({
        "type": "integer",
        "minimum": 0,
        "maximum": 7680,
        "description": "Scale pictures down to at most this many pixels wide, 16 or more. \
                        Default 1280; 0 for the stream's own size.",
    })
}

// ── Pictures ────────────────────────────────────────────────────────────────────────────────────

/// A picture from the frame route.
pub(super) struct Frame {
    /// The route's details, without the image.
    pub meta: Value,
    pub image_base64: String,
    pub mime_type: &'static str,
}

impl Frame {
    pub(super) fn id(&self) -> Option<&str> {
        self.meta.get("frame_id").and_then(Value::as_str)
    }
}

/// The error code of a tool error from a route (`no_session`, `rate_limited` …).
fn code_of(out: &ToolOutput) -> Option<&str> {
    out.structured
        .as_ref()
        .and_then(|s| s.get("error"))
        .and_then(Value::as_str)
}

/// The stream is gone, or another one runs: nothing later in a sequence could work.
fn session_over(code: Option<&str>) -> bool {
    matches!(code, Some("no_session" | "stale_session"))
}

/// One picture, as `rp_frame` asks for it. A `busy` or `rate_limited` answer is waited out (until
/// `deadline`), since this tool's own calls are what made it.
pub(super) async fn fetch_frame(
    ctx: &ToolCtx,
    console: &str,
    session: Option<u64>,
    format: &str,
    max_width: u64,
    deadline: Instant,
) -> Result<Frame, ToolOutput> {
    let mut query = vec![
        ("host", console.to_string()),
        ("json", "1".to_string()),
        ("format", format.to_string()),
        ("max_width", max_width.to_string()),
    ];
    if let Some(session) = session {
        query.push(("session", session.to_string()));
    }
    loop {
        match ctx.get("/api/ps5/rp/frame", &query).await {
            Ok(mut answer) => {
                let image = answer
                    .as_object_mut()
                    .and_then(|fields| fields.remove("image_base64"));
                let Some(Value::String(image)) = image else {
                    return Err(ToolOutput::error_with(
                        "The engine's answer holds no picture.",
                        answer,
                    ));
                };
                let mime_type = if answer["format"] == "png" {
                    "image/png"
                } else {
                    "image/jpeg"
                };
                let frame = Frame {
                    meta: answer,
                    image_base64: image,
                    mime_type,
                };
                remember(session, &frame);
                return Ok(frame);
            }
            Err(out) => {
                let code = code_of(&out);
                if !matches!(code, Some("busy" | "rate_limited")) {
                    return Err(out);
                }
                let retry_ms = out
                    .structured
                    .as_ref()
                    .and_then(|s| s["body"]["retry_ms"].as_u64())
                    .unwrap_or(200)
                    .clamp(20, 1_500);
                let wake = Instant::now() + Duration::from_millis(retry_ms);
                if wake > deadline {
                    return Err(out);
                }
                tokio::time::sleep_until(wake.into()).await;
            }
        }
    }
}

/// A picture, grey and shrunk to the comparison grid.
pub(crate) fn thumbnail(image: &[u8]) -> Option<Vec<u8>> {
    let picture = image::load_from_memory(image).ok()?.into_luma8();
    let small = image::imageops::resize(
        &picture,
        THUMB_W,
        THUMB_H,
        image::imageops::FilterType::Triangle,
    );
    Some(small.into_raw())
}

/// How much of the picture changed between two thumbnails, in percent of the squares.
pub(crate) fn difference(a: &[u8], b: &[u8]) -> f64 {
    let (w, h) = (THUMB_W as usize, THUMB_H as usize);
    if a.len() != w * h || b.len() != w * h {
        return 100.0;
    }
    let cell = CELL as usize;
    let (cols, rows) = (w.div_ceil(cell), h.div_ceil(cell));
    let mut changed = vec![false; cols * rows];
    for y in 0..h {
        for x in 0..w {
            let i = y * w + x;
            if a[i].abs_diff(b[i]) > CELL_DELTA {
                changed[(y / cell) * cols + x / cell] = true;
            }
        }
    }
    changed.iter().filter(|c| **c).count() as f64 * 100.0 / changed.len() as f64
}

fn thumb_of(frame: &Frame) -> Option<Vec<u8>> {
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(&frame.image_base64)
        .ok()?;
    thumbnail(&bytes)
}

/// The last pictures returned, shrunk, by session and frame id.
static RECENT: Mutex<VecDeque<(String, Vec<u8>)>> = Mutex::new(VecDeque::new());

fn recent_key(session: Option<u64>, frame_id: &str) -> String {
    format!(
        "{}:{frame_id}",
        session.map(|s| s.to_string()).unwrap_or_default()
    )
}

/// Keeps a returned picture for a later `frame_id` comparison (rp_frame's too).
pub(super) fn remember(session: Option<u64>, frame: &Frame) {
    let (Some(id), Some(thumb)) = (frame.id(), thumb_of(frame)) else {
        return;
    };
    let session = session.or_else(|| frame.meta.get("session").and_then(Value::as_u64));
    put_recent(recent_key(session, id), thumb);
}

fn put_recent(key: String, thumb: Vec<u8>) {
    if let Ok(mut recent) = RECENT.lock() {
        recent.retain(|(k, _)| *k != key);
        recent.push_back((key, thumb));
        while recent.len() > RECENT_MAX {
            recent.pop_front();
        }
    }
}

fn recalled(session: Option<u64>, frame_id: &str) -> Option<Vec<u8>> {
    let recent = RECENT.lock().ok()?;
    let exact = recent_key(session, frame_id);
    recent
        .iter()
        .rev()
        .find(|(k, _)| *k == exact || (session.is_none() && k.ends_with(&format!(":{frame_id}"))))
        .map(|(_, t)| t.clone())
}

// ── Waiting ─────────────────────────────────────────────────────────────────────────────────────

#[derive(Debug, Clone, Copy, PartialEq)]
pub(crate) enum Until {
    Change,
    Stable,
}

#[derive(Debug, Clone, Copy)]
pub(crate) struct WaitRule {
    pub until: Until,
    pub threshold: f64,
    pub stable: Duration,
    pub timeout: Duration,
}

/// How a wait ended.
struct Waited {
    frame: Frame,
    reached: bool,
    difference: f64,
    compared: u32,
    waited_ms: u64,
    baseline: &'static str,
}

/// Where a wait stands after each picture: pure, so the rule is tested without a stream.
pub(crate) struct WaitState {
    rule: WaitRule,
    /// change: the picture compared with; stable: the first picture of the still stretch.
    anchor: Option<Vec<u8>>,
    still_since: Option<Instant>,
    pub last_difference: f64,
}

impl WaitState {
    pub(crate) fn new(rule: WaitRule, baseline: Option<Vec<u8>>) -> Self {
        Self {
            rule,
            anchor: baseline,
            still_since: None,
            last_difference: 0.0,
        }
    }

    /// Takes the next picture (seen at `now`): true when the wait is over.
    pub(crate) fn see(&mut self, thumb: Vec<u8>, now: Instant) -> bool {
        let Some(anchor) = &self.anchor else {
            self.anchor = Some(thumb);
            self.still_since = Some(now);
            return false;
        };
        let d = difference(anchor, &thumb);
        self.last_difference = d;
        match self.rule.until {
            Until::Change => d > self.rule.threshold,
            Until::Stable => {
                if d > self.rule.threshold {
                    self.anchor = Some(thumb);
                    self.still_since = Some(now);
                    false
                } else {
                    self.still_since
                        .is_some_and(|since| now.duration_since(since) >= self.rule.stable)
                }
            }
        }
    }
}

fn rule_from(v: &Value, default_until: Until) -> Result<WaitRule, String> {
    let until = match v.get("until").and_then(Value::as_str) {
        None => default_until,
        Some("change") => Until::Change,
        Some("stable") => Until::Stable,
        Some(other) => return Err(format!("`until` must be change or stable, not {other}.")),
    };
    let threshold = v
        .get("threshold")
        .and_then(Value::as_f64)
        .unwrap_or(DEFAULT_THRESHOLD);
    if !(0.1..=100.0).contains(&threshold) {
        return Err("`threshold` must be 0.1 to 100.".into());
    }
    let ms = |name: &str, default: u64, min: u64, max: u64| -> Result<u64, String> {
        let n = v.get(name).and_then(Value::as_u64).unwrap_or(default);
        if n < min || n > max {
            return Err(format!("`{name}` must be {min} to {max}."));
        }
        Ok(n)
    };
    Ok(WaitRule {
        until,
        threshold,
        stable: Duration::from_millis(ms("stable_ms", DEFAULT_STABLE_MS, 100, 30_000)?),
        timeout: Duration::from_millis(ms("timeout_ms", DEFAULT_TIMEOUT_MS, 100, MAX_TIMEOUT_MS)?),
    })
}

/// Waits as `rule` says. `baseline`: the picture a change is measured from (None: the first one
/// taken).
async fn wait_for(
    ctx: &ToolCtx,
    console: &str,
    session: Option<u64>,
    format: &str,
    max_width: u64,
    rule: WaitRule,
    baseline: Option<Vec<u8>>,
) -> Result<Waited, ToolOutput> {
    let started = Instant::now();
    let deadline = started + rule.timeout;
    let baseline_word = if baseline.is_some() {
        "frame_id"
    } else {
        "now"
    };
    let mut state = WaitState::new(rule, baseline);
    let mut compared = 0;
    loop {
        let asked = Instant::now();
        // The last picture may come a little after the deadline: one more poll at most.
        let frame = fetch_frame(
            ctx,
            console,
            session,
            format,
            max_width,
            deadline + POLL_EVERY,
        )
        .await?;
        let Some(thumb) = thumb_of(&frame) else {
            return Err(ToolOutput::error_with(
                "The picture could not be read to compare it.",
                frame.meta,
            ));
        };
        let had_anchor = state.anchor.is_some();
        let done = state.see(thumb, Instant::now());
        if had_anchor {
            compared += 1;
        }
        let now = Instant::now();
        if done || now >= deadline {
            return Ok(Waited {
                frame,
                reached: done,
                difference: (state.last_difference * 10.0).round() / 10.0,
                compared,
                waited_ms: now.duration_since(started).as_millis() as u64,
                baseline: baseline_word,
            });
        }
        let next = (asked + POLL_EVERY).min(deadline);
        tokio::time::sleep_until(next.into()).await;
    }
}

/// The console and session to use: as given, or the running one (as rp_frame finds them).
async fn target(ctx: &ToolCtx, args: &Args) -> Result<(String, Option<u64>), ToolOutput> {
    let console = args.text("console").map(str::to_string);
    let session = args.number("session");
    if let (Some(console), Some(session)) = (&console, session) {
        return Ok((console.clone(), Some(session)));
    }
    let running = ctx.get("/api/ps5/rp/session", &[]).await?;
    let running_host = running.get("host").and_then(Value::as_str);
    let Some(console) = console.or_else(|| running_host.map(str::to_string)) else {
        return Err(ToolOutput::error(
            "Nothing is streaming, so there is no picture to wait for. rp_start starts a stream \
             if the user asked for one; in the app it is Play › Start.",
        ));
    };
    let same_console = running_host.is_some_and(|host| {
        crate::console_snapshot::host_key(host) == crate::console_snapshot::host_key(&console)
    });
    let running_session = running
        .get("session")
        .and_then(Value::as_u64)
        .filter(|_| same_console);
    Ok((console, session.or(running_session)))
}

async fn wait(ctx: ToolCtx, args: Args) -> ToolResult {
    let all: serde_json::Map<String, Value> = args
        .entries()
        .map(|(k, v)| (k.clone(), v.clone()))
        .collect();
    let rule = rule_from(&Value::Object(all), Until::Change).map_err(ToolOutput::error)?;
    let (console, session) = target(&ctx, &args).await?;
    let format = args.text("format").unwrap_or("jpeg").to_string();
    let max_width = args.number("max_width").unwrap_or(DEFAULT_MAX_WIDTH);
    let baseline = match (rule.until, args.text("frame_id")) {
        (Until::Change, Some(id)) => Some(recalled(session, id).ok_or_else(|| {
            ToolOutput::error(format!(
                "Frame {id} is not one this server returned lately (it keeps the last \
                 {RECENT_MAX}). Leave `frame_id` out to compare with the picture now, or take \
                 one with rp_frame first."
            ))
        })?),
        _ => None,
    };
    let waited = wait_for(&ctx, &console, session, &format, max_width, rule, baseline).await?;
    let what = match rule.until {
        Until::Change => "changed",
        Until::Stable => "held still",
    };
    let summary = if waited.reached {
        format!(
            "The picture {what} after {} ms (frame {}).",
            waited.waited_ms,
            waited.frame.id().unwrap_or("(no id)")
        )
    } else {
        format!(
            "Not {what} within {} ms: the last difference was {}%. This is the last picture.",
            waited.waited_ms, waited.difference
        )
    };
    let mut structured = waited.frame.meta.clone();
    structured["reached"] = json!(waited.reached);
    structured["until"] = json!(if rule.until == Until::Change {
        "change"
    } else {
        "stable"
    });
    structured["difference"] = json!(waited.difference);
    structured["threshold"] = json!(rule.threshold);
    structured["waited_ms"] = json!(waited.waited_ms);
    structured["compared"] = json!(waited.compared);
    structured["baseline"] = json!(waited.baseline);
    Ok(ToolOutput::ok(summary, structured)
        .with_image(waited.frame.image_base64, waited.frame.mime_type))
}

// ── Sequences ───────────────────────────────────────────────────────────────────────────────────

/// One step, checked.
#[derive(Debug, Clone)]
pub(crate) struct Step {
    /// The controller state to hold, as the input route takes it (None: no press).
    pub input: Option<Value>,
    pub hold_ms: u64,
    pub wait_ms: u64,
    pub frame: bool,
    pub until: Option<WaitRule>,
}

const STEP_KEYS: [&str; 12] = [
    "buttons",
    "left",
    "right",
    "l2",
    "r2",
    "hold_ms",
    "wait_ms",
    "frame",
    "until",
    "threshold",
    "stable_ms",
    "timeout_ms",
];

fn stick_ok(v: &Value) -> bool {
    v.as_array().is_some_and(|a| {
        a.len() == 2
            && a.iter()
                .all(|n| n.as_f64().is_some_and(|n| (-1.0..=1.0).contains(&n)))
    })
}

/// Checks the steps, and how long they would take at most.
pub(crate) fn parse_steps(steps: &[Value]) -> Result<(Vec<Step>, u64), String> {
    if steps.is_empty() || steps.len() > MAX_STEPS {
        return Err(format!("`steps` must have 1 to {MAX_STEPS} steps."));
    }
    let mut out = Vec::with_capacity(steps.len());
    let mut total = 0u64;
    let mut frames = 0usize;
    for (i, step) in steps.iter().enumerate() {
        let n = i + 1;
        let Some(fields) = step.as_object() else {
            return Err(format!("Step {n} must be an object."));
        };
        if let Some(bad) = fields.keys().find(|k| !STEP_KEYS.contains(&k.as_str())) {
            return Err(format!(
                "Step {n}: unknown `{bad}`. A step takes: {}.",
                STEP_KEYS.join(", ")
            ));
        }
        let mut input = serde_json::Map::new();
        if let Some(b) = step.get("buttons") {
            let Some(list) = b.as_array() else {
                return Err(format!("Step {n}: `buttons` must be a list."));
            };
            for name in list {
                if !name.as_str().is_some_and(|s| BUTTONS.contains(&s)) {
                    return Err(format!(
                        "Step {n}: {name} is not a button. Buttons: {}.",
                        BUTTONS.join(", ")
                    ));
                }
            }
            input.insert("buttons".into(), b.clone());
        }
        for stick in ["left", "right"] {
            if let Some(v) = step.get(stick) {
                if !stick_ok(v) {
                    return Err(format!("Step {n}: `{stick}` must be [x, y], each -1 to 1."));
                }
                input.insert(stick.into(), v.clone());
            }
        }
        for trig in ["l2", "r2"] {
            if let Some(v) = step.get(trig) {
                if !v.as_f64().is_some_and(|t| (0.0..=1.0).contains(&t)) {
                    return Err(format!("Step {n}: `{trig}` must be 0 to 1."));
                }
                input.insert(trig.into(), v.clone());
            }
        }
        let number = |name: &str, max: u64| -> Result<Option<u64>, String> {
            match step.get(name) {
                None | Some(Value::Null) => Ok(None),
                Some(v) => match v.as_u64() {
                    Some(n) if n <= max => Ok(Some(n)),
                    _ => Err(format!(
                        "Step {n}: `{name}` must be a whole number, 0 to {max}."
                    )),
                },
            }
        };
        let pressed = !input.is_empty();
        let hold_ms = number("hold_ms", MAX_HOLD_MS)?
            .unwrap_or(DEFAULT_HOLD_MS)
            .max(1);
        let wait_ms = number("wait_ms", MAX_STEP_WAIT_MS)?.unwrap_or(if pressed {
            DEFAULT_GAP_MS
        } else {
            0
        });
        let frame = match step.get("frame") {
            None | Some(Value::Null) => false,
            Some(Value::Bool(b)) => *b,
            Some(_) => return Err(format!("Step {n}: `frame` must be true or false.")),
        };
        let until = if step.get("until").is_some() {
            Some(rule_from(step, Until::Change).map_err(|e| format!("Step {n}: {e}"))?)
        } else {
            for k in ["threshold", "stable_ms", "timeout_ms"] {
                if step.get(k).is_some() {
                    return Err(format!("Step {n}: `{k}` goes with `until`."));
                }
            }
            None
        };
        if !pressed && step.get("hold_ms").is_some() {
            return Err(format!("Step {n}: `hold_ms` goes with a press."));
        }
        if frame || until.is_some() {
            frames += 1;
        }
        total += wait_ms
            + if pressed { hold_ms } else { 0 }
            + until.map_or(0, |u| u.timeout.as_millis() as u64);
        out.push(Step {
            input: pressed.then_some(Value::Object(input)),
            hold_ms,
            wait_ms,
            frame,
            until,
        });
    }
    if frames > MAX_FRAMES {
        return Err(format!(
            "At most {MAX_FRAMES} steps may take a picture (`frame` or `until`); these ask for \
             {frames}."
        ));
    }
    if total > MAX_TOTAL_MS {
        return Err(format!(
            "These steps could take {} s, past the {} s a sequence may take: split them.",
            total / 1000,
            MAX_TOTAL_MS / 1000
        ));
    }
    Ok((out, total))
}

async fn sequence(ctx: ToolCtx, args: Args) -> ToolResult {
    let console = args.required("console")?.to_string();
    let session = args.number("session");
    let steps = args
        .value("steps")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let (steps, planned_ms) = parse_steps(&steps).map_err(ToolOutput::error)?;
    let format = args.text("format").unwrap_or("jpeg").to_string();
    let max_width = args.number("max_width").unwrap_or(DEFAULT_MAX_WIDTH);
    let started = Instant::now();
    // The plan's own time, plus room for the pictures themselves.
    let deadline = started + Duration::from_millis(planned_ms + 15_000);

    let mut frames: Vec<Frame> = Vec::new();
    let mut done: Vec<Value> = Vec::new();
    let mut stopped: Option<Value> = None;
    let mut pressed_any = false;
    for (i, step) in steps.iter().enumerate() {
        let n = i + 1;
        let mut record = json!({ "step": n });
        if let Some(input) = &step.input {
            let mut body = input.clone();
            body["host"] = json!(console);
            body["session"] = json!(session);
            body["duration_ms"] = json!(step.hold_ms);
            match ctx.post("/api/ps5/rp/input", &without_nulls(body)).await {
                Ok(_) => {
                    pressed_any = true;
                    record["pressed"] = json!(true);
                }
                Err(out) => {
                    stopped = Some(stop_record(n, &out));
                    break;
                }
            }
            // The route lets go by itself after the hold.
            tokio::time::sleep(Duration::from_millis(step.hold_ms)).await;
        }
        if step.wait_ms > 0 {
            tokio::time::sleep(Duration::from_millis(step.wait_ms)).await;
        }
        if Instant::now() > deadline {
            stopped = Some(
                json!({"step": n, "error": "too_long", "reason": "The sequence ran past its time."}),
            );
            break;
        }
        if let Some(rule) = step.until {
            match wait_for(&ctx, &console, session, &format, max_width, rule, None).await {
                Ok(w) => {
                    record["until"] = json!({
                        "reached": w.reached,
                        "difference": w.difference,
                        "waited_ms": w.waited_ms,
                    });
                    record["frame_id"] = json!(w.frame.id());
                    frames.push(w.frame);
                }
                Err(out) => {
                    stopped = Some(stop_record(n, &out));
                    break;
                }
            }
        } else if step.frame {
            match fetch_frame(&ctx, &console, session, &format, max_width, deadline).await {
                Ok(f) => {
                    record["frame_id"] = json!(f.id());
                    frames.push(f);
                }
                Err(out) => {
                    stopped = Some(stop_record(n, &out));
                    break;
                }
            }
        }
        done.push(record);
    }
    // A failure partway could leave a hold running: let go, best effort.
    if stopped.is_some() && pressed_any {
        let body = without_nulls(json!({ "host": console, "session": session }));
        let _ = ctx.post("/api/ps5/rp/input/release", &body).await;
    }
    let pictures: Vec<Value> = frames
        .iter()
        .map(|f| {
            json!({
                "frame_id": f.id(),
                "width": f.meta.get("width"),
                "height": f.meta.get("height"),
                "frame_age_ms": f.meta.get("frame_age_ms"),
            })
        })
        .collect();
    let structured = json!({
        "host": console,
        "session": session,
        "steps_done": done.len(),
        "steps": steps.len(),
        "done": done,
        "frames": pictures,
        "elapsed_ms": started.elapsed().as_millis() as u64,
        "stopped": stopped,
    });
    let mut out = match &stopped {
        None => ToolOutput::ok(
            format!(
                "Ran {} steps in {} ms, {} pictures. Inputs were sent; the pictures show what \
                 happened.",
                steps.len(),
                started.elapsed().as_millis(),
                frames.len()
            ),
            structured,
        ),
        Some(s) => ToolOutput::error_with(
            format!(
                "Stopped at step {}: {}{}",
                s["step"],
                s["error"].as_str().unwrap_or("failed"),
                if session_over(s["error"].as_str()) {
                    ". The stream ended or another one runs: rp_session says which."
                } else {
                    "."
                }
            ),
            structured,
        ),
    };
    // Last first: each goes to the front, so they read in order.
    for f in frames.into_iter().rev() {
        out = out.with_image(f.image_base64, f.mime_type);
    }
    Ok(out)
}

fn stop_record(step: usize, out: &ToolOutput) -> Value {
    let code = code_of(out).unwrap_or("failed").to_string();
    let text = out
        .content
        .first()
        .and_then(|b| b.get("text"))
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_string();
    json!({ "step": step, "error": code, "reason": text })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn grey(level: u8) -> Vec<u8> {
        vec![level; (THUMB_W * THUMB_H) as usize]
    }

    #[test]
    fn the_difference_counts_cells_that_moved_past_noise() {
        let a = grey(100);
        let mut b = grey(120); // noise: under CELL_DELTA everywhere
        assert_eq!(difference(&a, &b), 0.0);
        // A band across the top four rows of squares.
        for p in b.iter_mut().take((THUMB_W * CELL * 4) as usize) {
            *p = 200;
        }
        let d = difference(&a, &b);
        assert!((d - 400.0 / 36.0).abs() < 0.01, "{d}");
        // A one-point outline still counts its square: a thin focus ring is a change.
        let mut c = grey(100);
        c[(THUMB_W * 7 + 7) as usize] = 160;
        let d = difference(&a, &c);
        assert!((d - 100.0 / (64.0 * 36.0)).abs() < 0.001, "{d}");
        assert_eq!(difference(&a, &[]), 100.0);
    }

    #[test]
    fn a_picture_shrinks_to_the_grid_whatever_its_size_and_format() {
        let img = image::RgbImage::from_pixel(320, 180, image::Rgb([200, 30, 30]));
        let mut png = Vec::new();
        image::DynamicImage::ImageRgb8(img.clone())
            .write_to(&mut std::io::Cursor::new(&mut png), image::ImageFormat::Png)
            .unwrap();
        let mut jpeg = Vec::new();
        image::DynamicImage::ImageRgb8(img)
            .write_to(
                &mut std::io::Cursor::new(&mut jpeg),
                image::ImageFormat::Jpeg,
            )
            .unwrap();
        let a = thumbnail(&png).unwrap();
        let b = thumbnail(&jpeg).unwrap();
        assert_eq!(a.len(), (THUMB_W * THUMB_H) as usize);
        assert!(difference(&a, &b) < 1.0);
        assert!(thumbnail(b"not a picture").is_none());
    }

    fn rule(until: Until) -> WaitRule {
        WaitRule {
            until,
            threshold: 1.0,
            stable: Duration::from_millis(500),
            timeout: Duration::from_secs(5),
        }
    }

    #[test]
    fn change_ends_on_the_first_picture_past_the_threshold() {
        let t = Instant::now();
        let mut w = WaitState::new(rule(Until::Change), Some(grey(10)));
        assert!(!w.see(grey(12), t));
        assert!(w.see(grey(200), t));
        // No baseline: the first picture is it.
        let mut w = WaitState::new(rule(Until::Change), None);
        assert!(!w.see(grey(10), t));
        assert!(!w.see(grey(10), t));
        assert!(w.see(grey(90), t));
    }

    #[test]
    fn stable_needs_the_picture_still_for_the_whole_stretch() {
        let t = Instant::now();
        let ms = |n| t + Duration::from_millis(n);
        let mut w = WaitState::new(rule(Until::Stable), None);
        assert!(!w.see(grey(10), ms(0)));
        assert!(!w.see(grey(10), ms(300)));
        // It moved: the stretch starts again.
        assert!(!w.see(grey(150), ms(400)));
        assert!(!w.see(grey(150), ms(800)));
        assert!(w.see(grey(152), ms(900)));
    }

    #[test]
    fn steps_are_checked_and_bounded_before_anything_is_sent() {
        let (steps, total) = parse_steps(&[
            json!({"buttons": ["down"]}),
            json!({"buttons": ["cross"], "wait_ms": 800}),
            json!({"frame": true}),
            json!({"until": "stable", "timeout_ms": 2000}),
        ])
        .unwrap();
        assert_eq!(steps.len(), 4);
        assert_eq!(steps[0].hold_ms, DEFAULT_HOLD_MS);
        assert_eq!(steps[0].wait_ms, DEFAULT_GAP_MS);
        assert_eq!(steps[1].wait_ms, 800);
        assert!(steps[2].input.is_none() && steps[2].frame && steps[2].wait_ms == 0);
        assert_eq!(steps[3].until.unwrap().until, Until::Stable);
        assert_eq!(total, 100 + 150 + 100 + 800 + 2000);

        let bad = |s: Value| parse_steps(&[s]).unwrap_err();
        assert!(bad(json!({"buttons": ["jump"]})).contains("not a button"));
        assert!(bad(json!({"left": [2, 0]})).contains("-1 to 1"));
        assert!(bad(json!({"press": "x"})).contains("unknown `press`"));
        assert!(bad(json!({"hold_ms": 10})).contains("goes with a press"));
        assert!(bad(json!({"threshold": 5})).contains("goes with `until`"));
        assert!(bad(json!({"until": "soon"})).contains("change or stable"));
        assert!(bad(json!("cross")).contains("object"));

        let many = vec![json!({"frame": true}); MAX_FRAMES + 1];
        assert!(parse_steps(&many).unwrap_err().contains("At most"));
        let long = vec![json!({"wait_ms": 30_000}); 5];
        assert!(parse_steps(&long).unwrap_err().contains("split them"));
        assert!(parse_steps(&[]).is_err());
        assert!(parse_steps(&vec![json!({}); MAX_STEPS + 1]).is_err());
    }

    #[test]
    fn a_remembered_picture_is_found_by_its_id() {
        put_recent(recent_key(Some(77), "1.5"), grey(7));
        assert_eq!(recalled(Some(77), "1.5"), Some(grey(7)));
        assert_eq!(recalled(None, "1.5"), Some(grey(7)));
        assert_eq!(recalled(Some(78), "1.5"), None);
        for i in 0..RECENT_MAX {
            put_recent(recent_key(Some(1), &format!("9.{i}")), grey(1));
        }
        assert_eq!(recalled(Some(77), "1.5"), None, "the oldest are let go");
    }
}
