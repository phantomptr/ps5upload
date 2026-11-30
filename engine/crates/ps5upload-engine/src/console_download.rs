//! "Download to PS5": the console helper downloads a link itself, straight into a console folder
//! (`JOB_OP_CONSOLE_DOWNLOAD`, payload/src/console_download.c). The engine checks the request,
//! starts the operation and follows it as an ordinary engine job (progress, cancel).
//!
//! The helper speaks plain HTTP, and HTTPS WITHOUT certificate checks (it carries no certificate
//! store). So an `https://` link is refused here unless the caller set `insecure_tls`: the app
//! shows "not verified" and asks first. A verified HTTPS download is the other path,
//! `/api/link/download`, where this computer fetches the link and checks the certificate.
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
    /// The user accepted that HTTPS on this path is encrypted but not verified. Required for an
    /// `https://` link, and for a redirect from HTTPS to plain HTTP.
    #[serde(default)]
    insecure_tls: bool,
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
pub(crate) fn check(
    url: &str,
    dest_dir: &str,
    file_name: Option<&str>,
    insecure_tls: bool,
) -> Result<Checked, String> {
    let url = url.trim();
    if !valid_link_url(url) {
        return Err("Use an http:// or https:// link with no #fragment".into());
    }
    let lower = url.to_ascii_lowercase();
    if lower.starts_with("https://") && !insecure_tls {
        return Err(
            "The PS5 cannot verify HTTPS certificates. Allow an unverified download \
             (insecure_tls), or download it through this computer instead"
                .into(),
        );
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
pub(crate) fn request_body(c: &Checked, overwrite: bool, insecure: bool) -> Vec<u8> {
    serde_json::to_vec(&serde_json::json!({
        "url": c.url,
        "path": c.path,
        "overwrite": overwrite,
        "insecure": insecure,
    }))
    .unwrap_or_default()
}

#[derive(Deserialize)]
struct DownloadResult {
    bytes: u64,
}

/// POST /api/ps5/fs/download-url — the console downloads a link into a folder. 202 with
/// `{job_id}`; follow it with `/api/job/{id}`, stop it with the job cancel.
pub(crate) async fn handler(
    State(state): State<AppState>,
    Json(req): Json<ConsoleDownloadReq>,
) -> Response {
    let checked = match check(
        &req.url,
        &req.dest_dir,
        req.file_name.as_deref(),
        req.insecure_tls,
    ) {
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
    let body = request_body(&checked, req.overwrite, req.insecure_tls);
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
        other => other?,
    };
    Ok(serde_json::from_slice(&bytes).unwrap_or(DownloadResult { bytes: 0 }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn plain_http_is_accepted_and_named_from_the_link() {
        let c = check(
            "http://files.test/a/My%20Game.pkg?x=1",
            "/data/dl/",
            None,
            false,
        )
        .unwrap();
        assert_eq!(c.path, "/data/dl/My Game.pkg");
        assert_eq!(c.name, "My Game.pkg");
        assert_eq!(c.url, "http://files.test/a/My%20Game.pkg?x=1");
    }

    #[test]
    fn https_needs_the_not_verified_choice() {
        let err = check("https://files.test/a.bin", "/data", None, false).unwrap_err();
        assert!(err.contains("cannot verify"), "{err}");
        assert!(check("HTTPS://files.test/a.bin", "/data", None, false).is_err());
        assert!(check("https://files.test/a.bin", "/data", None, true).is_ok());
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
            assert!(check(url, "/data", Some("x"), true).is_err(), "{url}");
        }
    }

    #[test]
    fn the_destination_is_checked() {
        assert!(check("http://f.test/a", "relative", None, false).is_err());
        assert!(check("http://f.test/a", "/data/../etc", None, false).is_err());
        assert!(check("http://f.test/a", "/", None, false).is_err());
        // A name made only of path parts is refused; a given name is cleaned to one component.
        assert!(check("http://f.test/", "/data", None, false).is_err());
        let c = check("http://f.test/a", "/data", Some("../../x/evil.bin"), false).unwrap();
        assert_eq!(c.path, "/data/evil.bin");
        assert!(check("http://f.test/a", "/data", Some(".."), false).is_err());
        let long = "n".repeat(190);
        let deep = format!("/data/{}", "d/".repeat(450));
        assert!(check("http://f.test/a", &deep, Some(&long), false).is_err());
    }

    #[test]
    fn the_request_carries_the_choices() {
        let c = check("https://f.test/a.bin", "/data", None, true).unwrap();
        let v: serde_json::Value = serde_json::from_slice(&request_body(&c, true, true)).unwrap();
        assert_eq!(
            v,
            serde_json::json!({
                "url": "https://f.test/a.bin",
                "path": "/data/a.bin",
                "overwrite": true,
                "insecure": true,
            })
        );
    }
}
