//! Installing packages: `install_pkg`, `install_status`, `install_wait`, `install_stop`,
//! `install_preflight`, `install_sessions`, `install_history`, `install_watch` (why one failed,
//! without anyone at the TV), and a fake package's name before it is installed:
//! `install_pkg_name`, `install_pkg_rename`.
//!
//! An install is not a job of `/api/jobs`: it has its own status route and states, and the engine
//! allows one per console at a time.

use std::time::Duration;

use axum::http::Method;
use serde_json::{json, Value};
use tokio::time::Instant;

use super::route::{flag, route, text, whole};
use super::{
    console_required, engine_failure, object, success_json, without_nulls, Args, Kind, ToolCtx,
    ToolDef, ToolOutput, ToolResult,
};

const STATUS_ROUTE: &str = "/api/pkg/install/status";
/// How often `install_wait` looks.
const POLL_EVERY: Duration = Duration::from_secs(2);
const MAX_WAIT_S: u64 = 600;
/// A client with a 60 s limit on a tool call must get an answer from a call with no `timeout_s`.
const DEFAULT_WAIT_S: u64 = 30;

fn job_argument() -> Value {
    text("The install's id, from install_pkg.")
}

pub(super) fn tools() -> Vec<ToolDef> {
    vec![
        ToolDef {
            name: "install_pkg",
            title: "Install a package",
            description: "Installs a .pkg on a console, from the console's own storage, from the \
                          computer the engine runs on, from a link, from a saved server, or from \
                          another PS5 (nothing is copied first). Call \
                          consoles_readiness first. It answers at once with a `job`: install_wait \
                          follows it. One install per console at a time; a second is refused and \
                          names the one running.",
            kind: Kind::Write { idempotent: false },
            schema: object(
                json!({
                    "console": console_required(),
                    "source_type": {
                        "type": "string",
                        "enum": ["console_path", "host_file", "url", "remote", "other_console"],
                        "description": "Where the package is: on the console, on the engine's \
                                        computer, at a link, on a saved server \
                                        (sources_list), or on another PS5.",
                    },
                    "source": text(
                        "The package's path, or its link. For `remote`, its path on that server; \
                         for `other_console`, its path on that PS5.",
                    ),
                    "connection": text("For `remote`: the saved server's id, from sources_list."),
                    "from_console": text(
                        "For `other_console`: the address of the PS5 the package is on. It and \
                         the computer the engine runs on have to stay on until the end.",
                    ),
                    "title_id": text("The title's id, when known, like PPSA01234."),
                    "content_id": text("The package's content id, when known."),
                    "category": text("The package's category, when known (`gd` for a game, `gp` \
                                      for an update, `ac` for an add-on)."),
                    "package_app_ver": text("The package's version, when known."),
                    "force_stream": flag(
                        "For `console_path`: have this engine serve the package to the console, \
                         after the console refused it from its own storage.",
                    ),
                    "proxy_link": flag(
                        "For `url`: have this engine download the link and serve it, for a link \
                         only this computer can reach.",
                    ),
                    "insecure_tls": flag(
                        "For `url` with `proxy_link`: skip this engine's certificate checks. Only \
                         when the user asked for it.",
                    ),
                    "console_path_fallback": flag(
                        "For `console_path`: as a last resort, when the console cannot reach this \
                         computer, install by its plain file path.",
                    ),
                    "allow_destructive_reinstall": flag(
                        "Allow a reinstall that first removes what is installed. It can lose \
                         data: only when the user asked for it.",
                    ),
                    "delete_source_copy_after": flag(
                        "Delete the console's copy of the package after a verified install. Only \
                         when the user asked for it.",
                    ),
                }),
                &["console", "source_type", "source"],
            ),
            run: |ctx, args| Box::pin(install(ctx, args)),
        },
        ToolDef {
            name: "install_status",
            title: "Follow an install",
            description: "How an install stands: its `phase` (resolve, deliver, install, verify, \
                          done, failed), `verdict`, and `hint` when it failed. Before the console \
                          has moved a byte, `waiting` says what it waits for (previous_install, \
                          reach_check, console_fetch, or header_only when \
                          it read the header and went quiet; source_console, at any time, while \
                          the other PS5 the package is on doesn't answer). `reason` says why it \
                          failed: \
                          stream_unreachable means the console could not fetch the package from \
                          this computer (most often its firewall), with `reach` saying where it \
                          was sent and how the connect ended; cancelled means it was stopped.",
            kind: Kind::Read,
            schema: object(json!({ "job": job_argument() }), &["job"]),
            run: |ctx, args| Box::pin(status(ctx, args)),
        },
        ToolDef {
            name: "install_wait",
            title: "Wait for an install",
            description: "Waits until an install ends, or for `timeout_s`, and answers with how \
                          it stands. `finished: false` means it still runs: call again. A failed \
                          install is a finished one: `verdict` and `hint` say why.",
            kind: Kind::Read,
            schema: object(
                json!({
                    "job": job_argument(),
                    "timeout_s": {
                        "type": "integer",
                        "minimum": 0,
                        "maximum": MAX_WAIT_S,
                        "description": "Longest to wait, in seconds. Default 30. Keep it under \
                                        your client's limit on a tool call.",
                    },
                }),
                &["job"],
            ),
            run: |ctx, args| Box::pin(wait(ctx, args)),
        },
        ToolDef {
            name: "install_watch",
            title: "Why an install ended as it did",
            description: "Waits for an install to end (as install_wait), then gathers what a \
                          person would read off the TV: the install's status and `hint`, the \
                          console's error `code` in hex with what it is known to mean \
                          (`code_meaning`, null when unknown), the free space on every drive \
                          against the package's size (`space`), and, when a Remote Play stream \
                          runs on that console, the TV's picture now as an image (`screen`), \
                          which shows any error dialog. It starts no stream: without one, \
                          `screen.why` says so.",
            kind: Kind::Read,
            schema: object(
                json!({
                    "job": job_argument(),
                    "timeout_s": {
                        "type": "integer",
                        "minimum": 0,
                        "maximum": MAX_WAIT_S,
                        "description": "Longest to wait for the end, in seconds. Default 30.",
                    },
                    "picture": flag(
                        "Take the TV's picture from a running Remote Play stream. Default true.",
                    ),
                }),
                &["job"],
            ),
            run: |ctx, args| Box::pin(watch(ctx, args)),
        },
        ToolDef {
            name: "install_stop",
            title: "Stop an install",
            description: "Stops a running install within moments. The install ends as cancelled.",
            kind: Kind::Write { idempotent: true },
            schema: object(json!({ "job": job_argument() }), &["job"]),
            run: route!(
                method: "POST",
                path: "/api/pkg/install/stop",
                done: "Asked the install to stop.",
            ),
        },
        ToolDef {
            name: "install_cancel_on_console",
            title: "Cancel an install on the console",
            description: "Once the console has taken an install, install_stop no longer stops it \
                          there. This asks the console to cancel its own download of the package, \
                          as its Downloads list does: it stops, and the PS5 deletes what it \
                          installed so far. Confirm with the user first. Refused, with nothing \
                          changed, when the console's helper cannot (GET /api/ps5/install/cancel \
                          says whether it can) or the console has no download for that content id. \
                          Not tested on a PS5 yet.",
            kind: Kind::Destructive { idempotent: true },
            schema: object(
                json!({
                    "console": console_required(),
                    "content_id": text("The package's content id."),
                    "kind": text("The package's kind: game, app, patch or dlc."),
                }),
                &["console", "content_id", "kind"],
            ),
            run: route!(
                method: "POST",
                path: "/api/ps5/install/cancel",
                done: "The console's answer.",
            ),
        },
        ToolDef {
            name: "install_preflight",
            title: "Check before an install",
            description: "How a package stands against a console before installing it: `state` \
                          is installed, different_version_installed, base_missing, not_installed \
                          or unknown (the console could not be read: never act on that).",
            kind: Kind::Read,
            schema: object(
                json!({
                    "console": console_required(),
                    "content_id": text("The package's content id."),
                    "package_type": text("The package's type, when known."),
                    "expected_size": whole("The package's size in bytes, when known."),
                    "package_fingerprint": text("The package's fingerprint, when known."),
                }),
                &["console", "content_id"],
            ),
            run: route!(path: "/api/pkg/install/preflight", done: "The console's answer."),
        },
        ToolDef {
            name: "install_sessions",
            title: "Package serving sessions",
            description: "The packages this engine is serving to consoles now.",
            kind: Kind::Read,
            schema: object(json!({}), &[]),
            run: route!(path: "/api/pkg/install/sessions", done: "The serving sessions."),
        },
        ToolDef {
            name: "install_history",
            title: "Install history",
            description: "The installs this engine has run on a console, and how each ended.",
            kind: Kind::Read,
            schema: object(json!({ "console": console_required() }), &["console"]),
            run: route!(
                path: "/api/pkg/install/history",
                console: "ps5_addr",
                done: "The install history.",
            ),
        },
        ToolDef {
            name: "install_pkg_name",
            title: "A package's name",
            description: "The names a .pkg on the engine's computer holds (one per language), \
                          and whether it can be renamed: `room` is how long a new name may be, in \
                          UTF-8 bytes (`default_name` for the default name only, `all_languages` \
                          for every language; `shared` for all names together when each \
                          language gets its own, and `languages[]` with each one's `used` and \
                          `max`); `default_language` is the key of the name shown by default; \
                          `refusal` says why not (retail: signed by its publisher, patch, \
                          no_name, unsupported). Reads only.",
            kind: Kind::Read,
            schema: object(
                json!({ "path": text("The package, on the computer the engine runs on.") }),
                &["path"],
            ),
            run: route!(path: "/api/pkg/name", done: "The package's names."),
        },
        ToolDef {
            name: "install_pkg_rename",
            title: "Rename a package",
            description: "Changes the name a fake package (FPKG) on the engine's computer shows on \
                          the PS5, in the package file itself, before it is installed. A game \
                          already installed keeps its name. Check install_pkg_name first: an \
                          official package, a delta patch, a split package or a name longer than \
                          `room` is refused (400), and a package an install, upload or build still uses \
                          is refused (409) with what holds it. On any failure the file is as it \
                          was. Give `name` for one name, or `names` to give each language its \
                          own: only the languages named change, every other keeps its name, \
                          and a language the package has no name for can't be added.",
            kind: Kind::Destructive { idempotent: true },
            schema: object(
                json!({
                    "path": text("The package, on the computer the engine runs on."),
                    "name": text("The new name: no line breaks, at most `room` bytes of UTF-8."),
                    "all_languages": flag(
                        "With `name`: give every language this name. Otherwise only the \
                         entries that hold the current default name change.",
                    ),
                    "names": {
                        "type": "object",
                        "additionalProperties": { "type": "string" },
                        "description": "Instead of `name`: a name per language, by the keys \
                                        install_pkg_name lists, like {\"en-US\": \"Game Title\", \
                                        \"ja-JP\": \"ゲームタイトル\"}. No line breaks; together \
                                        they must fit `room.shared`, each its \
                                        `room.languages[].max`.",
                    },
                }),
                &["path"],
            ),
            run: route!(method: "POST", path: "/api/pkg/name", done: "Renamed the package."),
        },
    ]
}

/// The route's `source` field.
fn source_field(
    kind: &str,
    source: &str,
    connection: Option<&str>,
    from_console: Option<&str>,
) -> Result<Value, String> {
    match kind {
        "other_console" => match from_console {
            Some(console) => Ok(json!({ "other_console": { "console": console, "path": source } })),
            None => Err("`other_console` needs `from_console`: the PS5 the package is on.".into()),
        },
        "console_path" | "host_file" | "url" => Ok(json!({ kind: source })),
        "remote" => match connection {
            Some(connection) => {
                Ok(json!({ "remote": { "connection": connection, "path": source } }))
            }
            None => {
                Err("`remote` needs `connection`: sources_list shows the saved servers.".into())
            }
        },
        other => Err(format!("`source_type` cannot be {other}.")),
    }
}

async fn install(ctx: ToolCtx, args: Args) -> ToolResult {
    let console = args.required("console")?;
    let source = source_field(
        args.required("source_type")?,
        args.required("source")?,
        args.text("connection"),
        args.text("from_console"),
    )
    .map_err(ToolOutput::error)?;
    let mut options = serde_json::Map::new();
    for name in [
        "force_stream",
        "proxy_link",
        "insecure_tls",
        "console_path_fallback",
        "allow_destructive_reinstall",
        "delete_source_copy_after",
    ] {
        if let Some(on) = args.flag(name) {
            options.insert(name.to_string(), json!(on));
        }
    }
    let body = without_nulls(json!({
        "ps5_addr": console,
        "source": source,
        "content_id": args.text("content_id"),
        "title_id": args.text("title_id"),
        "category": args.text("category"),
        "package_app_ver": args.text("package_app_ver"),
        "options": options,
    }));
    let label = "POST /api/pkg/install";
    let reply = ctx
        .reply(Method::POST, "/api/pkg/install", &[], Some(&body))
        .await?;
    let answer = reply.json().unwrap_or(Value::Null);
    if answer.get("error").and_then(Value::as_str) == Some("busy") {
        let running = answer.get("job").and_then(Value::as_str).unwrap_or("?");
        return Err(ToolOutput::error_with(
            format!("{console} already runs an install, job {running}: install_wait follows it."),
            json!({ "error": "busy", "job": running }),
        ));
    }
    if !reply.is_success() {
        return Err(engine_failure(label, &reply));
    }
    let answer = success_json(label, &reply)?;
    let job = answer
        .get("job")
        .and_then(Value::as_str)
        .unwrap_or("(no id given)");
    Ok(ToolOutput::ok(
        format!("The install started, job {job}: install_wait follows it."),
        answer,
    ))
}

fn is_over(state: &Value) -> bool {
    matches!(
        state.get("phase").and_then(Value::as_str),
        Some("done" | "failed")
    )
}

/// One line about an install.
fn describe(job: &str, state: &Value) -> String {
    let field = |name: &str| state.get(name).and_then(Value::as_str);
    let phase = field("phase").unwrap_or("unknown");
    let mut line = format!("Install {job}: {phase}.");
    if let Some(verdict) = field("verdict") {
        line.push_str(&format!(" Verdict: {verdict}."));
    }
    if let Some(hint) = field("hint") {
        line.push(' ');
        line.push_str(hint);
    }
    line
}

async fn read_state(ctx: &ToolCtx, job: &str) -> Result<Value, ToolOutput> {
    ctx.get(STATUS_ROUTE, &[("job", job.to_string())]).await
}

async fn status(ctx: ToolCtx, args: Args) -> ToolResult {
    let job = args.required("job")?;
    let state = read_state(&ctx, job).await?;
    Ok(ToolOutput::ok(describe(job, &state), state))
}

async fn wait(ctx: ToolCtx, args: Args) -> ToolResult {
    let job = args.required("job")?;
    let limit = Duration::from_secs(
        args.number("timeout_s")
            .unwrap_or(DEFAULT_WAIT_S)
            .min(MAX_WAIT_S),
    );
    let started = Instant::now();
    loop {
        let state = read_state(&ctx, job).await?;
        let waited = started.elapsed();
        let finished = is_over(&state);
        if finished || waited >= limit {
            return Ok(ToolOutput::ok(
                describe(job, &state),
                json!({
                    "job": job,
                    "finished": finished,
                    "waited_s": waited.as_secs(),
                    "install": state,
                }),
            ));
        }
        tokio::time::sleep(POLL_EVERY.min(limit - waited)).await;
    }
}

/// What the console's install error codes are known to mean: only codes this engine has met and
/// measured (install/mod.rs), never a guess.
pub(crate) fn code_meaning(code: u32) -> Option<&'static str> {
    Some(match code {
        0 => return None,
        0x8043_1084 => "The console's own proxy setting stopped it fetching the package.",
        0x8043_1064 | 0x8043_1068 => {
            "The console could not fetch the package from this computer: most often a firewall, \
             a VPN, or another network; or the console's installer is stuck until it restarts."
        }
        0x80B2_116F | 0x80B2_150F => {
            "The console refused the package from its own storage. The same package streamed \
             from a computer installs: retry with Stream."
        }
        0x80A3_0003 => "The install source's path was too long for the console.",
        c if (c & 0xFFFF_0000) == 0x8043_0000 => {
            "The console's download of the package failed (an HTTP error on the console's side)."
        }
        _ => return None,
    })
}

/// Free space on each drive against the package's size.
fn space_report(volumes: &Value, package_bytes: u64) -> Value {
    let list: Vec<Value> = volumes["volumes"]
        .as_array()
        .into_iter()
        .flatten()
        .filter(|v| v["writable"] == true && v["is_placeholder"] != true)
        .map(|v| {
            let fits = v["likely_fits_bytes"]
                .as_u64()
                .or_else(|| v["free_bytes"].as_u64())
                .unwrap_or(0);
            json!({
                "path": v["path"],
                "fs_type": v["fs_type"],
                "free_bytes": v["free_bytes"],
                "likely_fits_bytes": fits,
                "fits_package": package_bytes == 0 || fits >= package_bytes,
            })
        })
        .collect();
    let any_fits = list.iter().any(|v| v["fits_package"] == true);
    json!({
        "package_bytes": package_bytes,
        "volumes": list,
        "any_drive_fits": any_fits,
    })
}

/// The console's address without the port an install status may carry (`192.168.0.100:9120`).
fn bare_host(addr: &str) -> String {
    match addr.rsplit_once(':') {
        Some((host, port)) if !host.contains(':') && port.parse::<u16>().is_ok() => {
            host.to_string()
        }
        _ => addr.to_string(),
    }
}

async fn watch(ctx: ToolCtx, args: Args) -> ToolResult {
    let job = args.required("job")?;
    let limit = Duration::from_secs(
        args.number("timeout_s")
            .unwrap_or(DEFAULT_WAIT_S)
            .min(MAX_WAIT_S),
    );
    let started = Instant::now();
    let state = loop {
        let state = read_state(&ctx, job).await?;
        let waited = started.elapsed();
        if is_over(&state) || waited >= limit {
            break state;
        }
        tokio::time::sleep(POLL_EVERY.min(limit - waited)).await;
    };
    let finished = is_over(&state);
    let addr = bare_host(state["ps5_addr"].as_str().unwrap_or_default());
    let code = state["code"]
        .as_u64()
        .filter(|c| *c != 0)
        .or_else(|| state["metrics"]["sony_rc"].as_u64())
        .unwrap_or(0) as u32;
    let package_bytes = state["metrics"]["total_bytes"].as_u64().unwrap_or(0);
    let mut answer = json!({
        "job": job,
        "finished": finished,
        "waited_s": started.elapsed().as_secs(),
        "install": state,
        "code_hex": (code != 0).then(|| format!("0x{code:08X}")),
        "code_meaning": code_meaning(code),
    });
    // The drives and the picture are extras: when one cannot be had, it says why.
    answer["space"] = if addr.is_empty() {
        json!({ "why": "The install's status names no console." })
    } else {
        match ctx.get("/api/ps5/volumes", &[("addr", addr.clone())]).await {
            Ok(volumes) => space_report(&volumes, package_bytes),
            Err(_) => json!({ "why": "The console's drives could not be read." }),
        }
    };
    let mut image = None;
    answer["screen"] = if args.flag("picture") == Some(false) {
        json!({ "why": "Not asked for." })
    } else {
        let running = ctx
            .get("/api/ps5/rp/session", &[])
            .await
            .unwrap_or_default();
        let streaming_here = !addr.is_empty()
            && running["host"].as_str().is_some_and(|h| {
                crate::console_snapshot::host_key(h) == crate::console_snapshot::host_key(&addr)
            });
        if !streaming_here {
            json!({ "why": "No Remote Play stream runs on this console, so the TV cannot be \
                            seen from here. rp_start, then rp_frame, shows it, if the user \
                            wants a stream." })
        } else {
            let deadline = std::time::Instant::now() + Duration::from_secs(5);
            let session = running["session"].as_u64();
            match super::rp_auto::fetch_frame(&ctx, &addr, session, "jpeg", 1280, deadline).await {
                Ok(frame) => {
                    let meta = &frame.meta;
                    let seen = json!({
                        "frame_id": meta["frame_id"],
                        "width": meta["width"],
                        "height": meta["height"],
                        "frame_age_ms": meta["frame_age_ms"],
                    });
                    image = Some((frame.image_base64, frame.mime_type));
                    seen
                }
                Err(_) => json!({ "why": "The stream gave no picture just now: try rp_frame." }),
            }
        }
    };
    let mut summary = describe(job, &answer["install"]);
    if !finished {
        summary.push_str(" Still running: call again.");
    }
    if let (Some(hex), Some(meaning)) = (answer["code_hex"].as_str(), code_meaning(code)) {
        summary.push_str(&format!(" {hex}: {meaning}"));
    }
    if answer["space"]["any_drive_fits"] == false {
        summary.push_str(" No drive has room for the package.");
    }
    let out = ToolOutput::ok(summary, answer);
    Ok(match image {
        Some((data, mime)) => out.with_image(data, mime),
        None => out,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn each_source_goes_as_the_route_reads_it() {
        use crate::install::deliver::Source;
        let parse = |value: Value| serde_json::from_value::<Source>(value).unwrap();
        assert_eq!(
            parse(source_field("console_path", "/data/a.pkg", None, None).unwrap()),
            Source::ConsolePath("/data/a.pkg".into())
        );
        assert_eq!(
            parse(source_field("host_file", "/tmp/a.pkg", None, None).unwrap()),
            Source::HostFile("/tmp/a.pkg".into())
        );
        assert_eq!(
            parse(source_field("url", "http://x/a.pkg", None, None).unwrap()),
            Source::Url("http://x/a.pkg".into())
        );
        assert_eq!(
            parse(source_field("remote", "/a.pkg", Some("nas"), None).unwrap()),
            Source::Remote {
                connection: "nas".into(),
                path: "/a.pkg".into()
            }
        );
        assert!(source_field("remote", "/a.pkg", None, None)
            .unwrap_err()
            .contains("sources_list"));
        assert_eq!(
            parse(source_field("other_console", "/data/a.pkg", None, Some("10.0.0.2")).unwrap()),
            Source::OtherConsole {
                console: "10.0.0.2".into(),
                path: "/data/a.pkg".into()
            }
        );
        assert!(source_field("other_console", "/data/a.pkg", None, None)
            .unwrap_err()
            .contains("from_console"));
        assert!(source_field("carrier_pigeon", "/a.pkg", None, None).is_err());
    }

    #[test]
    fn an_install_reads_in_one_line() {
        assert!(!is_over(&json!({"phase": "deliver"})));
        assert!(is_over(&json!({"phase": "done"})));
        assert!(is_over(&json!({"phase": "failed"})));
        assert_eq!(
            describe(
                "j",
                &json!({"phase": "failed", "verdict": "failed", "hint": "Try again."})
            ),
            "Install j: failed. Verdict: failed. Try again."
        );
    }
    #[test]
    fn known_codes_have_their_meaning_and_others_none() {
        assert!(code_meaning(0x80B2_116F).unwrap().contains("Stream"));
        assert!(code_meaning(0x8043_1084).unwrap().contains("proxy"));
        assert!(code_meaning(0x8043_1064).unwrap().contains("firewall"));
        assert!(code_meaning(0x8043_10FF).unwrap().contains("download"));
        assert_eq!(code_meaning(0), None);
        assert_eq!(code_meaning(0x8001_0001), None);
    }

    #[test]
    fn the_space_report_weighs_each_writable_drive_against_the_package() {
        let volumes = json!({"volumes": [
            {"path": "/data", "writable": true, "free_bytes": 100, "likely_fits_bytes": 80},
            {"path": "/mnt/ext1", "writable": true, "free_bytes": 500},
            {"path": "/mnt/ro", "writable": false, "free_bytes": 9000},
            {"path": "/mnt/img", "writable": true, "is_placeholder": true, "free_bytes": 9000},
        ]});
        let r = space_report(&volumes, 90);
        let list = r["volumes"].as_array().unwrap();
        assert_eq!(list.len(), 2);
        assert_eq!(list[0]["fits_package"], false);
        assert_eq!(list[1]["fits_package"], true);
        assert_eq!(r["any_drive_fits"], true);
        assert_eq!(space_report(&volumes, 1000)["any_drive_fits"], false);
    }

    #[test]
    fn the_status_address_loses_its_port() {
        assert_eq!(bare_host("192.168.0.100:9120"), "192.168.0.100");
        assert_eq!(bare_host("192.168.0.100"), "192.168.0.100");
        assert_eq!(bare_host("fe80::1"), "fe80::1");
        assert_eq!(bare_host(""), "");
    }
}
