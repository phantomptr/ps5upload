//! Operating and watching a console without Remote Play: `console_pad`, `console_pad_release`,
//! `console_type_text`, `console_ui_state`, `registry_read`, `registry_snapshot`, `registry_diff`,
//! `registry_snapshots`. The routes are in `console_automation_api.rs` and `console_pad.rs`.

use serde_json::{json, Value};

use super::route::{flag, route, text, whole};
use super::{console_required, object, Args, Kind, ToolCtx, ToolDef, ToolOutput, ToolResult};

const BUTTONS: [&str; 18] = [
    "cross", "circle", "square", "triangle", "up", "down", "left", "right", "l1", "r1", "l2", "r2",
    "l3", "r3", "options", "create", "touchpad", "ps",
];

fn stick(which: &str) -> Value {
    json!({
        "type": "array",
        "items": { "type": "number", "minimum": -1, "maximum": 1 },
        "minItems": 2,
        "maxItems": 2,
        "description": format!("{which} stick as [x, y], each -1 to 1 (right and down are positive)."),
    })
}

fn trigger(which: &str) -> Value {
    json!({
        "type": "number",
        "minimum": 0,
        "maximum": 1,
        "description": format!("The {which} trigger, 0 to 1."),
    })
}

fn step_fields() -> Value {
    json!({
        "buttons": {
            "type": "array",
            "items": { "type": "string", "enum": BUTTONS },
            "description": "The buttons to hold.",
        },
        "left": stick("The left"),
        "right": stick("The right"),
        "l2": trigger("left"),
        "r2": trigger("right"),
        "duration_ms": {
            "type": "integer",
            "minimum": 1,
            "maximum": 5000,
            "description": "How long to hold it, in ms. Default 100.",
        },
    })
}

fn pad_schema() -> Value {
    let mut props = step_fields();
    let extra = json!({
        "console": console_required(),
        "steps": {
            "type": "array",
            "maxItems": 64,
            "items": { "type": "object", "properties": step_fields(), "additionalProperties": false },
            "description": "A press sequence instead of the single press above: each step is held \
                            for its time, then everything is let go for `gap_ms`. At most 64 \
                            steps and 60 s in all.",
        },
        "gap_ms": whole("Between two steps, nothing held, in ms. Default 100."),
        "user": {
            "type": ["string", "integer"],
            "description": "The signed-in user the controller is for: a user id or name. Left \
                            out, the user in front, or the only signed-in user while nobody is.",
        },
        "bind": flag(
            "Seat the controller in that user at once. Without it the console asks who is using \
             the controller at its first press, and that press does nothing else. When the seat \
             cannot be made, the controller is made unseated and `bound` says false.",
        ),
        "keep_s": whole(
            "Keep the controller this many seconds after the last press, so the next one uses the \
             same controller. Default 15, at most 90.",
        ),
    });
    if let (Some(p), Some(e)) = (props.as_object_mut(), extra.as_object()) {
        for (k, v) in e {
            p.insert(k.clone(), v.clone());
        }
    }
    object(props, &["console"])
}

async fn type_text(ctx: ToolCtx, args: Args) -> ToolResult {
    let body = json!({
        "host": args.value("console"),
        "text": args.value("text"),
        "layout": args.value("layout"),
        "enter": args.flag("enter").unwrap_or(false),
        "wait": true,
    });
    let answer = ctx.post("/api/ps5/vinput/text", &body).await?;
    // Typed or not is in the state: a stop or a lost connection is no refusal of the call.
    if answer.get("state").and_then(Value::as_str) != Some("done") {
        return Err(ToolOutput::error_with(
            "Not all of it was typed: look at the screen before typing again.",
            answer,
        ));
    }
    Ok(ToolOutput::ok(
        "Typed. That says the keys were sent, not what the field took.",
        answer,
    ))
}

pub(super) fn tools() -> Vec<ToolDef> {
    vec![
        ToolDef {
            name: "console_pad",
            title: "Press buttons on the console",
            description: "Holds buttons, sticks and triggers on a virtual controller on the \
                          console for a short time, then lets go, with no Remote Play session: \
                          it works while Remote Play is busy or streams another console. One \
                          press, or `steps` for a sequence. The controller is one of the guest \
                          places (players 2-4) and is removed `keep_s` after the last press. It \
                          answers when the input is sent: look at the screen to see the result.",
            kind: Kind::Destructive { idempotent: false },
            schema: pad_schema(),
            run: route!(
                method: "POST",
                path: "/api/ps5/pad/press",
                done: "Sent. That says the input was sent, not what the console did with it.",
            ),
        },
        ToolDef {
            name: "console_pad_release",
            title: "Remove the virtual controller",
            description: "Removes the virtual controller console_pad holds on a console now, \
                          instead of after its keep time.",
            kind: Kind::Write { idempotent: true },
            schema: object(json!({ "console": console_required() }), &["console"]),
            run: route!(
                method: "POST",
                path: "/api/ps5/pad/release",
                done: "No virtual controller is held on that console now.",
            ),
        },
        ToolDef {
            name: "console_type_text",
            title: "Type a line on the console",
            description: "Types a line into whatever text field is open on the console's screen, \
                          with a virtual keyboard and no Remote Play session, and answers when it \
                          is typed. ASCII only. `layout` has to be the keyboard type set on the \
                          console, or symbols come out differently: GET \
                          /api/ps5/vinput/text/setup says which one it reads there. Refused while \
                          a Remote Play page or another device uses the console's keyboard.",
            // Destructive, as rp_keyboard is: it goes wherever the cursor is (a message, a
            // purchase form).
            kind: Kind::Destructive { idempotent: false },
            schema: object(
                json!({
                    "console": console_required(),
                    "text": text("The line, at most 500 characters."),
                    "layout": {
                        "type": "string",
                        "enum": ["us", "uk", "de", "fr", "es", "it", "ja"],
                        "description": "The keyboard type set on the console.",
                    },
                    "enter": flag("Press Enter afterwards. Default no."),
                }),
                &["console", "text", "layout"],
            ),
            run: |ctx, args| Box::pin(type_text(ctx, args)),
        },
        ToolDef {
            name: "console_ui_state",
            title: "What the console shows",
            description: "Which app has the screen (title id), whether that is the home screen, \
                          the game running, the signed-in users and the one in front.",
            kind: Kind::Read,
            schema: object(json!({ "console": console_required() }), &["console"]),
            run: route!(path: "/api/ps5/ui/state", done: "What the console shows."),
        },
        ToolDef {
            name: "registry_read",
            title: "Read registry keys",
            description: "Reads settings keys from the console's registry, read only. `keys` \
                          are read as whatever type they are; `ranges` read `count` keys from \
                          `start`, `step` apart. Keys that do not exist are left out. Passwords, \
                          tokens, account ids and network keys come back only as a hash.",
            kind: Kind::Read,
            schema: object(
                json!({
                    "console": console_required(),
                    "keys": {
                        "type": "array",
                        "items": { "type": ["integer", "string"] },
                        "description": "Key ids, as numbers or 0x hex.",
                    },
                    "ranges": {
                        "type": "array",
                        "items": {
                            "type": "object",
                            "properties": {
                                "start": { "type": ["integer", "string"], "description": "The first key." },
                                "count": { "type": "integer", "minimum": 1, "maximum": 8192 },
                                "step": { "type": "integer", "minimum": 1 },
                                "type": { "type": "string", "enum": ["auto", "int", "str", "bin"] },
                                "size": { "type": "integer", "minimum": 0, "maximum": 2048,
                                          "description": "A binary key's exact size, or a string's buffer." },
                            },
                            "required": ["start"],
                            "additionalProperties": false,
                        },
                        "description": "Key ranges. Per-user settings are 0x10000 apart per user \
                                        slot from 0x07800000.",
                    },
                    "misses": flag("Also count what the console answered for keys that do not exist."),
                }),
                &["console"],
            ),
            run: route!(method: "POST", path: "/api/ps5/registry/read", done: "The keys found."),
        },
        ToolDef {
            name: "registry_snapshot",
            title: "Snapshot the registry",
            description: "Reads a bounded set of registry keys and keeps it in the engine under \
                          `name`, to diff later: every known key, plus a sweep of the users' \
                          settings and the system and accessibility settings for keys no list \
                          names. Takes a few seconds. Change something on the console, then call \
                          registry_diff.",
            kind: Kind::Read,
            schema: object(
                json!({
                    "console": console_required(),
                    "name": text("The snapshot's name. Default `default`."),
                    "users": {
                        "type": ["string", "array"],
                        "items": { "type": "integer", "minimum": 1, "maximum": 16 },
                        "description": "Whose settings: `foreground` (default: the user in front, \
                                        or the only signed-in user while nobody is), \
                                        `signed_in`, or registry user slots 1-16.",
                    },
                    "sweep": flag("Sweep for keys no list names. Default true."),
                    "global": flag("Also the keys that are not per user. Default true."),
                }),
                &["console"],
            ),
            run: route!(
                method: "POST",
                path: "/api/ps5/registry/snapshot",
                done: "Kept the snapshot.",
            ),
        },
        ToolDef {
            name: "registry_diff",
            title: "What changed in the registry",
            description: "Reads the same keys as a snapshot again and says which were added, \
                          removed or changed, with the values before and after. `against` \
                          compares two kept snapshots instead; `update` keeps the new read as \
                          the snapshot.",
            kind: Kind::Read,
            schema: object(
                json!({
                    "console": console_required(),
                    "name": text("The snapshot. Default `default`."),
                    "against": text("Another kept snapshot to compare with, instead of reading the console."),
                    "update": flag("Keep the new read as `name`."),
                }),
                &["console"],
            ),
            run: route!(method: "POST", path: "/api/ps5/registry/diff", done: "The differences."),
        },
        ToolDef {
            name: "registry_snapshots",
            title: "Registry snapshots kept",
            description: "The registry snapshots the engine keeps (in memory, at most 16): \
                          console, name, users, keys and when.",
            kind: Kind::Read,
            schema: object(json!({}), &[]),
            run: route!(path: "/api/ps5/registry/snapshots", done: "The snapshots kept."),
        },
    ]
}
