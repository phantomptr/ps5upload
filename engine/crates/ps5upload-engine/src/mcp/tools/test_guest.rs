//! A test guest for Play Together: `room_test_guest`, `room_test_guest_status`,
//! `room_test_guest_stop`, over `/api/join/test-guest` (join_test_guest.rs). With them an agent
//! hosts a room on one console and tests joining, watching, the seat ask and a player's pad
//! alone.

use std::time::Duration;

use serde_json::{json, Value};

use super::route::{flag, text, whole};
use super::{object, without_nulls, Args, Kind, ToolCtx, ToolDef, ToolOutput, ToolResult};

/// The test guest's name on the host's list, so `let_in` lets only it in.
const DEFAULT_NAME: &str = "Test guest";
/// How long `let_in` looks for the ask.
const LET_IN_WAIT: Duration = Duration::from_secs(8);

fn presses() -> Value {
    json!({
        "type": "array",
        "maxItems": 40,
        "items": { "type": "object" },
        "description": "For a player: presses in order, each `{\"buttons\": [names as rp_input \
                        takes them], \"hold_ms\": 100}`. A guest's ✕ counts only after a move \
                        while the console asks who is using the controller (`status.move_first`).",
    })
}

pub(super) fn tools() -> Vec<ToolDef> {
    vec![
        ToolDef {
            name: "room_test_guest",
            title: "Join a room as a test guest",
            description: "Joins a Play Together room as a guest run by this engine, the way a \
                          friend's page or app does, to test rooms without anyone else: as a \
                          `player` or a `viewer`. Give `link` (from together_invite: the home \
                          network's link goes straight there; the internet one goes peer to peer \
                          through this engine's bridge, the hub only introducing them), or \
                          `own_room`, a console, for this engine's own room on it (its invite is \
                          made, and `let_in: true` answers the ask as the host). It reports `stage`, `role`, \
                          `player`, frames and keyframes received, `fps`, `rtt_ms`, the \
                          `seat_ask` answers and the host's last `status`. Optionally it asks for \
                          a seat (`seat_ask`) or presses on its pad (`pad`). With `id` of a \
                          running one, it does those now instead. It leaves by itself after \
                          `stay_s`; room_test_guest_stop leaves at once.",
            kind: Kind::Write { idempotent: false },
            schema: object(
                json!({
                    "id": whole("A running test guest's id: act on it instead of joining."),
                    "link": text("The invite link (together_invite's `share.url`, `url` or `internet.url`)."),
                    "own_room": text(
                        "A console: join this engine's own room on it (its invite is made for \
                         the call). Instead of `link`.",
                    ),
                    "via": {
                        "type": "string",
                        "enum": ["lan", "internet"],
                        "description": "With `own_room`: the home network's link, or the \
                                        internet one. Default lan.",
                    },
                    "engine": text(
                        "Another engine's address (host:port) with `invite` or `code`, instead \
                         of `link`.",
                    ),
                    "invite": text("The invite's key, with `engine`."),
                    "code": text("The invite's short code, with `engine`."),
                    "role": {
                        "type": "string",
                        "enum": ["player", "viewer"],
                        "description": "Ask to play or to watch. Default player.",
                    },
                    "name": text("The name the host sees. Default \"Test guest\"."),
                    "let_in": flag(
                        "With `own_room`: answer the ask as the host and let it in. Only for a \
                         test the user asked for: a player gets a controller on that console.",
                    ),
                    "seat_ask": flag("Ask the host for a seat once in (as a viewer)."),
                    "pad": presses(),
                    "stay_s": {
                        "type": "integer",
                        "minimum": 5,
                        "maximum": 900,
                        "description": "Leave after this long. Default 120.",
                    },
                    "leave": flag("With `id`: leave now (as room_test_guest_stop)."),
                }),
                &[],
            ),
            run: |ctx, args| Box::pin(start(ctx, args)),
        },
        ToolDef {
            name: "room_test_guest_status",
            title: "What the test guest saw",
            description: "A test guest's report (with `id`), or every one this engine ran \
                          lately: `stage` (connecting, bridging, asking, joined, refused, ended) \
                          and `why`, `role`, `player`, `path`, `frames`, `keyframes`, \
                          `audio_frames`, `first_frame_ms`, `fps`, `max_gap_ms`, `rtt_ms`, the \
                          `seat_ask` answers, `pad_sent`, `bye`, `events` and the host's last \
                          `status`.",
            kind: Kind::Read,
            schema: object(
                json!({ "id": whole("The test guest's id. Left out, all of them.") }),
                &[],
            ),
            run: |ctx, args| Box::pin(status(ctx, args)),
        },
        ToolDef {
            name: "room_test_guest_stop",
            title: "Make the test guest leave",
            description: "The test guest leaves the room cleanly, as a guest pressing Leave does, \
                          and answers its last report.",
            kind: Kind::Write { idempotent: true },
            schema: object(json!({ "id": whole("The test guest's id.") }), &["id"]),
            run: |ctx, args| Box::pin(stop(ctx, args)),
        },
    ]
}

fn summary(r: &Value) -> String {
    let stage = r["stage"].as_str().unwrap_or("?");
    let mut s = format!(
        "Test guest {} ({}): {stage}",
        r["id"],
        r["role"]
            .as_str()
            .unwrap_or(r["asked_role"].as_str().unwrap_or("?"))
    );
    if let Some(why) = r["why"].as_str() {
        s.push_str(&format!(", {why}"));
    }
    s.push_str(&format!(
        ". {} pictures, {} keyframes",
        r["frames"], r["keyframes"]
    ));
    if let Some(rtt) = r["rtt_ms"]["last"].as_f64() {
        s.push_str(&format!(", round trip {rtt} ms"));
    }
    s.push('.');
    s
}

/// This engine's invite link for `console`: the home network's or the internet one.
async fn own_link(ctx: &ToolCtx, console: &str, internet: bool) -> Result<String, ToolOutput> {
    let answer = ctx
        .post(
            "/api/join/invite",
            &json!({ "addr": console, "internet": internet }),
        )
        .await?;
    let inv = answer.get("invite").unwrap_or(&answer);
    let link = if internet {
        inv["internet"]["url"].as_str()
    } else {
        inv["url"].as_str()
    };
    link.map(str::to_string).ok_or_else(|| {
        ToolOutput::error(if internet {
            "This engine made no internet invite for that console: together_invite with \
             internet: true says why (the hub, or invites set to the Wi-Fi only)."
        } else {
            "This engine has no home-network invite link for that console."
        })
    })
}

/// Answers this engine's own ask from the test guest, as the host.
async fn let_in(ctx: &ToolCtx, console: &str, name: &str) -> Result<Value, ToolOutput> {
    let deadline = tokio::time::Instant::now() + LET_IN_WAIT;
    loop {
        let state = ctx
            .get("/api/join", &[("addr", console.to_string())])
            .await?;
        let ask = state["pending"].as_array().and_then(|p| {
            p.iter()
                .find(|a| a["client_app"] == "test-guest" && a["name"] == name)
        });
        if let Some(ask) = ask {
            let id = ask["id"].as_u64().unwrap_or(0);
            return ctx
                .post("/api/join/decide", &json!({ "id": id, "allow": true }))
                .await;
        }
        if tokio::time::Instant::now() > deadline {
            return Err(ToolOutput::error(
                "The test guest's ask never showed on this engine's list: \
                 room_test_guest_status says how it stands.",
            ));
        }
        tokio::time::sleep(Duration::from_millis(200)).await;
    }
}

async fn start(ctx: ToolCtx, args: Args) -> ToolResult {
    if let Some(id) = args.number("id") {
        let body = without_nulls(json!({
            "id": id,
            "seat_ask": args.flag("seat_ask"),
            "pad": args.value("pad"),
            "leave": args.flag("leave"),
        }));
        let r = ctx.post("/api/join/test-guest/act", &body).await?;
        return Ok(ToolOutput::ok(summary(&r), r));
    }
    let console = args.text("own_room");
    let internet = args.text("via") == Some("internet");
    let link = match (args.text("link"), console) {
        (Some(link), _) => Some(link.to_string()),
        (None, Some(console)) => Some(own_link(&ctx, console, internet).await?),
        (None, None) => None,
    };
    if args.flag("let_in") == Some(true) && console.is_none() {
        return Err(ToolOutput::error(
            "`let_in` answers this engine's own room: pass `own_room`, not a link to another \
             engine's room.",
        ));
    }
    let name = args.text("name").unwrap_or(DEFAULT_NAME).to_string();
    let body = without_nulls(json!({
        "link": link,
        "engine": args.text("engine"),
        "invite": args.text("invite"),
        "code": args.text("code"),
        "role": args.text("role"),
        "name": name,
        "seat_ask": args.flag("seat_ask"),
        "pad": args.value("pad"),
        "stay_s": args.number("stay_s"),
    }));
    let mut r = ctx.post("/api/join/test-guest", &body).await?;
    if let (Some(console), Some(true)) = (console, args.flag("let_in")) {
        match let_in(&ctx, console, &name).await {
            Ok(_) => {
                tokio::time::sleep(Duration::from_millis(500)).await;
                let id = r["id"].as_u64().unwrap_or(0);
                r = ctx
                    .get("/api/join/test-guest", &[("id", id.to_string())])
                    .await?;
                r["let_in"] = json!(true);
            }
            Err(e) => return Err(e),
        }
    }
    Ok(ToolOutput::ok(summary(&r), r))
}

async fn status(ctx: ToolCtx, args: Args) -> ToolResult {
    match args.number("id") {
        Some(id) => {
            let r = ctx
                .get("/api/join/test-guest", &[("id", id.to_string())])
                .await?;
            Ok(ToolOutput::ok(summary(&r), r))
        }
        None => {
            let r = ctx.get("/api/join/test-guest", &[]).await?;
            let n = r["guests"].as_array().map_or(0, Vec::len);
            Ok(ToolOutput::ok(format!("{n} test guests kept."), r))
        }
    }
}

async fn stop(ctx: ToolCtx, args: Args) -> ToolResult {
    let id = args.number("id").unwrap_or(0);
    let r = ctx
        .post("/api/join/test-guest/stop", &json!({ "id": id }))
        .await?;
    Ok(ToolOutput::ok(summary(&r), r))
}
