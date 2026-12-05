//! "Download to PS5": the console helper downloads a link itself, straight into a console folder
//! (`JOB_OP_CONSOLE_DOWNLOAD`, payload/src/console_download.c). The engine checks the request,
//! starts the operation and follows it as an ordinary engine job (progress, cancel).
//!
//! The helper speaks HTTP and HTTPS. HTTPS is checked against Mozilla's root certificates on
//! the PS5; `insecure_tls` turns that check off for a server the user trusts (and allows a
//! redirect from HTTPS to plain HTTP). The helper fetches big files in pieces over several
//! connections when the server allows it, tries again when a connection breaks, and keeps the
//! pieces of a download that stopped on a network problem: the same download started again
//! continues it. Helpers before 13.1.6 refuse `https://` without `insecure_tls`; that answer is
//! turned into "update the helper" here.
//!
//! Based on the first version contributed by @toovoo (#1028).

use std::sync::{atomic::Ordering, Arc};
use std::time::Duration;

use axum::extract::State;
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use axum::Json;
use ps5upload_core::{fs_ops, mgmt};
use serde::Deserialize;
use uuid::Uuid;

use crate::{
    folder_sizes, helper_stop, job_failed_from_err, json_err, link, missing_console_addr, now_ms,
    register_transfer_cancel, required_console_addr, set_job, telemetry, valid_link_url, AppState,
    JobCreated, JobState, PlannedFile,
};

/// `POST /api/ps5/fs/download-url` request.
#[derive(Deserialize)]
pub(crate) struct ConsoleDownloadReq {
    #[serde(alias = "console", alias = "host")]
    addr: Option<String>,
    /// An `http://` or `https://` link.
    url: String,
    /// The console folder the file is saved in (absolute).
    dest_dir: String,
    /// The file's name there. Left out: the last part of the link.
    #[serde(default)]
    file_name: Option<String>,
    /// Replace a file of that name. Off: an existing file is refused.
    #[serde(default)]
    overwrite: bool,
    /// Do not check the HTTPS certificate (a server the user trusts, e.g. with its own
    /// certificate). Also allows a redirect from HTTPS to plain HTTP.
    #[serde(default)]
    insecure_tls: bool,
    /// Connections at once, 1 to 8 (only servers that send byte ranges use more than one).
    /// Left out: the helper's default, 4.
    #[serde(default)]
    connections: Option<u8>,
    /// Ask a public DNS server (1.1.1.1, then 8.8.8.8) when the PS5's own DNS finds no usable
    /// address. Default on.
    #[serde(default = "default_true")]
    dns_fallback: bool,
}

fn default_true() -> bool {
    true
}

/// How the console downloads: passed through to the helper as they are.
#[derive(Debug, Clone, Copy, PartialEq)]
pub(crate) struct Choices {
    pub overwrite: bool,
    pub insecure: bool,
    pub connections: Option<u8>,
    pub dns_fallback: bool,
}

/// A request that passed the checks: what the console is asked to do.
#[derive(Debug, PartialEq)]
pub(crate) struct Checked {
    pub url: String,
    pub path: String,
    pub name: String,
    pub dir: String,
}

/// The checks the engine makes before the console sees the request. The helper checks the
/// same things again (and the path against its write rules).
pub(crate) fn check(url: &str, dest_dir: &str, file_name: Option<&str>) -> Result<Checked, String> {
    let url = url.trim();
    if !valid_link_url(url) {
        return Err("Use an http:// or https:// link with no #fragment".into());
    }
    let authority = url
        .split_once("://")
        .map(|(_, rest)| rest.split(['/', '?']).next().unwrap_or(""))
        .unwrap_or("");
    if authority.contains('@') || authority.starts_with('[') {
        return Err("The PS5 cannot use a link with a user name or an IPv6 address".into());
    }
    let dir = link::valid_console_dir(dest_dir)?;
    let name = match file_name.map(str::trim).filter(|n| !n.is_empty()) {
        Some(n) => link::sanitize_name(n),
        None => link::name_from_response(None, url),
    };
    if name.is_empty() {
        return Err("Enter a file name for the download".into());
    }
    let path = format!("{dir}/{name}");
    if path.len() >= 1000 {
        return Err("The destination path is too long".into());
    }
    Ok(Checked {
        url: url.to_string(),
        path,
        name,
        dir,
    })
}

/// The JOB_OP_CONSOLE_DOWNLOAD request body.
pub(crate) fn request_body(c: &Checked, ch: Choices) -> Vec<u8> {
    let mut v = serde_json::json!({
        "url": c.url,
        "path": c.path,
        "overwrite": ch.overwrite,
        "insecure": ch.insecure,
        "dns_fallback": ch.dns_fallback,
    });
    if let Some(n) = ch.connections {
        v["connections"] = serde_json::json!(n.clamp(1, 8));
    }
    serde_json::to_vec(&v).unwrap_or_default()
}

#[derive(Deserialize)]
struct DownloadResult {
    bytes: u64,
}

/// What a helper before 13.1.6 answers to an `https://` link without `insecure_tls`.
const OLD_HELPER_HTTPS: &str = "HTTPS downloads on the PS5 are not verified";

/// The message for a failed download, in plain words where the helper's is not: an older
/// helper's HTTPS refusal becomes "update", and a helper that restarted mid-download (the job is
/// gone with it; the pieces it had are kept on the PS5) says how to continue.
pub(crate) fn failure_message(msg: &str) -> Option<String> {
    if msg.contains(OLD_HELPER_HTTPS) {
        return Some(
            "The PS5 helper is too old to check HTTPS certificates. Send the current helper \
             (or turn off the certificate check for this server)"
                .to_string(),
        );
    }
    if msg.contains("job_lost") {
        return Some(
            "The PS5 helper restarted during the download. Start the same download again to \
             continue it"
                .to_string(),
        );
    }
    // The helper's own message is already in plain words: shown without the call's name.
    msg.split_once(HELPER_PREFIX)
        .map(|(_, rest)| rest.trim().to_string())
        .filter(|m| !m.is_empty())
}

/// What the engine puts before a message the helper sent back for this operation.
const HELPER_PREFIX: &str = "payload rejected CONSOLE_DOWNLOAD:";

/// POST /api/ps5/fs/download-url — the console downloads a link into a folder. 202 with
/// `{job_id}`; follow it with `/api/job/{id}`, stop it with the job cancel.
pub(crate) async fn handler(
    State(state): State<AppState>,
    Json(req): Json<ConsoleDownloadReq>,
) -> Response {
    let checked = match check(&req.url, &req.dest_dir, req.file_name.as_deref()) {
        Ok(c) => c,
        Err(e) => return json_err(StatusCode::BAD_REQUEST, e).into_response(),
    };
    let Some(addr) = required_console_addr(req.addr) else {
        return missing_console_addr();
    };
    let Some(busy) = helper_stop::try_enter(&addr) else {
        return helper_stop::stopping_refusal();
    };
    folder_sizes::changed(&addr, &[&checked.dir]);
    let body = request_body(
        &checked,
        Choices {
            overwrite: req.overwrite,
            insecure: req.insecure_tls,
            connections: req.connections,
            dns_fallback: req.dns_fallback,
        },
    );
    let job_id = Uuid::new_v4();
    let op_id = (job_id.as_u128() as u64).max(1);
    let started_at_ms = now_ms();
    let cancel = register_transfer_cancel(job_id);
    let name = checked.name.clone();
    let running = move |sent, total| JobState::Running {
        started_at_ms,
        bytes_sent: sent,
        total_bytes: total,
        files: Arc::new(vec![PlannedFile {
            rel_path: name.clone(),
            size: total,
        }]),
        skipped_files: 0,
        skipped_bytes: 0,
        files_processing: u64::from(sent > 0),
        files_finalized: 0,
        files_finalizing_total: 0,
        bytes_finalized: 0,
        stage: None,
    };
    telemetry::tag(job_id, "console_download");
    telemetry::set_drive(job_id, &checked.dir);
    crate::mesh_api::note_job(job_id, &addr, "Download", &checked.dir);
    set_job(&state.jobs, &state.events_tx, job_id, running(0, 0));

    let dest = checked.path.clone();
    tokio::spawn(async move {
        let _busy = busy;
        let run_addr = addr.clone();
        let path = dest.clone();
        let was_cancelled = cancel.clone();
        let mut worker = tokio::task::spawn_blocking(move || {
            run_download(&run_addr, &path, op_id, &was_cancelled, &body)
        });
        let mut last = (0, 0);
        let mut interval = tokio::time::interval(Duration::from_millis(500));
        interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        let result = loop {
            tokio::select! {
                result = &mut worker => break result.map_err(anyhow::Error::from).and_then(|r| r),
                _ = interval.tick() => {
                    let poll_addr = addr.clone();
                    let send_cancel = cancel.load(Ordering::Relaxed);
                    if let Ok(Ok(snapshot)) = tokio::task::spawn_blocking(move || {
                        // Sent again on every tick while cancelled: the first may reach the
                        // console before the operation started.
                        if send_cancel {
                            let _ = fs_ops::fs_op_cancel(&poll_addr, op_id);
                        }
                        fs_ops::fs_op_status(&poll_addr, op_id)
                    })
                    .await
                    {
                        let now = (snapshot.bytes_copied, snapshot.total_bytes);
                        if snapshot.found && now != last {
                            last = now;
                            set_job(&state.jobs, &state.events_tx, job_id, running(now.0, now.1));
                        }
                    }
                }
            }
        };
        let completed_at_ms = now_ms();
        let end = match result {
            Ok(result) => JobState::Done {
                started_at_ms,
                completed_at_ms,
                elapsed_ms: completed_at_ms.saturating_sub(started_at_ms),
                tx_id_hex: job_id.simple().to_string(),
                bytes_sent: result.bytes,
                dest,
                files_sent: 1,
                skipped_files: 0,
                skipped_bytes: 0,
                commit_ack: None,
            },
            Err(e) => job_failed_from_err(started_at_ms, completed_at_ms, &e),
        };
        set_job(&state.jobs, &state.events_tx, job_id, end);
    });

    (
        StatusCode::ACCEPTED,
        Json(JobCreated {
            job_id: job_id.to_string(),
        }),
    )
        .into_response()
}

fn run_download(
    addr: &str,
    path: &str,
    op_id: u64,
    cancelled: &std::sync::atomic::AtomicBool,
    body: &[u8],
) -> anyhow::Result<DownloadResult> {
    if cancelled.load(Ordering::Relaxed) {
        anyhow::bail!("transfer_cancelled");
    }
    crate::require_console_ready(addr)?;
    if cancelled.load(Ordering::Relaxed) {
        anyhow::bail!("transfer_cancelled");
    }
    let result = mgmt::run_op(
        addr,
        mgmt::ops::CONSOLE_DOWNLOAD,
        mgmt::ops::CONSOLE_DOWNLOAD.label,
        body,
        &mgmt::JobCall {
            op_id,
            subject: path,
            deadline: Duration::from_secs(24 * 60 * 60),
        },
    );
    let status = |e: &anyhow::Error| e.downcast_ref::<mgmt::MgmtError>().map(|m| m.status);
    let bytes = match result {
        Err(e) if status(&e) == Some(ps5upload_ava1::gen::ERR_CANCELLED) => {
            anyhow::bail!("transfer_cancelled")
        }
        // An older helper does not know this operation.
        Err(e) if status(&e) == Some(ps5upload_ava1::gen::ERR_PROTOCOL) => {
            return Err(mgmt::helper_not_ava1_because(
                mgmt::ops::CONSOLE_DOWNLOAD.label,
                mgmt::HELPER_TOO_OLD_MESSAGE,
            ));
        }
        Err(e) => match failure_message(&format!("{e:#}")) {
            Some(m) => anyhow::bail!(m),
            None => return Err(e),
        },
        Ok(b) => b,
    };
    Ok(serde_json::from_slice(&bytes).unwrap_or(DownloadResult { bytes: 0 }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn plain_http_is_accepted_and_named_from_the_link() {
        let c = check("http://files.test/a/My%20Game.pkg?x=1", "/data/dl/", None).unwrap();
        assert_eq!(c.path, "/data/dl/My Game.pkg");
        assert_eq!(c.name, "My Game.pkg");
        assert_eq!(c.url, "http://files.test/a/My%20Game.pkg?x=1");
    }

    #[test]
    fn https_is_accepted_and_checked_on_the_ps5() {
        assert!(check("https://files.test/a.bin", "/data", None).is_ok());
        assert!(check("HTTPS://files.test/a.bin", "/data", None).is_ok());
    }

    #[test]
    fn an_old_helpers_https_refusal_says_update() {
        let m = failure_message(
            "console download: HTTPS downloads on the PS5 are not verified; allow that to use an https:// link",
        )
        .unwrap();
        assert!(m.contains("too old"), "{m}");
        assert!(failure_message("example.test answered HTTP 404 (not found)").is_none());
        assert_eq!(
            failure_message(
                "payload rejected CONSOLE_DOWNLOAD: a.test's HTTPS certificate is for another name"
            )
            .as_deref(),
            Some("a.test's HTTPS certificate is for another name")
        );
        let lost = failure_message("payload rejected CONSOLE_DOWNLOAD: job_lost").unwrap();
        assert!(lost.contains("Start the same download again"), "{lost}");
    }

    #[test]
    fn other_schemes_and_odd_links_are_refused() {
        for url in [
            "ftp://files.test/a.bin",
            "file:///etc/passwd",
            "javascript:alert(1)",
            "http://files.test/a.bin#frag",
            "http://user:pw@files.test/a.bin",
            "http://[::1]/a.bin",
            "http://files.test/a\u{1}b",
            "",
        ] {
            assert!(check(url, "/data", Some("x")).is_err(), "{url}");
        }
    }

    #[test]
    fn the_destination_is_checked() {
        assert!(check("http://f.test/a", "relative", None).is_err());
        assert!(check("http://f.test/a", "/data/../etc", None).is_err());
        assert!(check("http://f.test/a", "/", None).is_err());
        // A name made only of path parts is refused; a given name is cleaned to one component.
        assert!(check("http://f.test/", "/data", None).is_err());
        let c = check("http://f.test/a", "/data", Some("../../x/evil.bin")).unwrap();
        assert_eq!(c.path, "/data/evil.bin");
        assert!(check("http://f.test/a", "/data", Some("..")).is_err());
        let long = "n".repeat(190);
        let deep = format!("/data/{}", "d/".repeat(450));
        assert!(check("http://f.test/a", &deep, Some(&long)).is_err());
    }

    #[test]
    fn the_request_carries_the_choices() {
        let c = check("https://f.test/a.bin", "/data", None).unwrap();
        let ch = Choices {
            overwrite: true,
            insecure: true,
            connections: Some(12),
            dns_fallback: false,
        };
        let v: serde_json::Value = serde_json::from_slice(&request_body(&c, ch)).unwrap();
        assert_eq!(
            v,
            serde_json::json!({
                "url": "https://f.test/a.bin",
                "path": "/data/a.bin",
                "overwrite": true,
                "insecure": true,
                "dns_fallback": false,
                "connections": 8,
            })
        );
        let plain = Choices {
            overwrite: false,
            insecure: false,
            connections: None,
            dns_fallback: true,
        };
        let v: serde_json::Value = serde_json::from_slice(&request_body(&c, plain)).unwrap();
        assert!(v.get("connections").is_none());
    }
}
