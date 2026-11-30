//! A link fetched by the console helper, tracked as an engine job for the app.
//!
//! The PS5 resolves, connects to and follows the link itself, with its own DNS settings: the
//! console does the downloading, so its DNS (and any block set there) decides which server it
//! reaches. The engine only starts the job and reports its progress.

use std::sync::{atomic::Ordering, Arc};
use std::time::Duration;

use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use axum::Json;
use ps5upload_core::{fs_ops, mgmt};
use serde::Deserialize;
use uuid::Uuid;

use crate::{
    helper_stop, job_failed_from_err, json_err, link, now_ms, register_transfer_cancel, set_job,
    telemetry, AppState, JobCreated, JobState, PlannedFile,
};

/// The CONSOLE_DOWNLOAD request: the link and the file it is saved as.
fn request_body(url: &str, path: &str) -> anyhow::Result<Vec<u8>> {
    Ok(serde_json::to_vec(
        &serde_json::json!({ "url": url, "path": path }),
    )?)
}

#[derive(Deserialize)]
struct DownloadResult {
    bytes: u64,
}

pub(crate) fn start(
    state: AppState,
    addr: String,
    url: String,
    dir: String,
    file_name: Option<&str>,
    insecure_tls: bool,
) -> Response {
    if insecure_tls {
        return json_err(
            StatusCode::BAD_REQUEST,
            "The PS5 verifies HTTPS certificates for direct downloads",
        )
        .into_response();
    }
    let Some(name) = file_name
        .map(link::sanitize_name)
        .filter(|name| !name.is_empty())
    else {
        return json_err(
            StatusCode::BAD_REQUEST,
            "Enter a file name for the download",
        )
        .into_response();
    };
    let dest = format!("{dir}/{name}");
    if dest.len() >= 1024 {
        return json_err(StatusCode::BAD_REQUEST, "The destination path is too long")
            .into_response();
    }
    let Some(busy) = helper_stop::try_enter(&addr) else {
        return helper_stop::stopping_refusal();
    };
    let job_id = Uuid::new_v4();
    let op_id = (job_id.as_u128() as u64).max(1);
    let started_at_ms = now_ms();
    let cancel = register_transfer_cancel(job_id);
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
        files_processing: if sent > 0 { 1 } else { 0 },
        files_finalized: 0,
        files_finalizing_total: 0,
        bytes_finalized: 0,
        stage: None,
    };
    telemetry::tag(job_id, "link_download");
    telemetry::set_drive(job_id, &dir);
    crate::mesh_api::note_job(job_id, &addr, "Download", &dir);
    set_job(&state.jobs, &state.events_tx, job_id, running(0, 0));

    tokio::spawn(async move {
        let _busy = busy;
        let run_addr = addr.clone();
        let path = dest.clone();
        let was_cancelled = cancel.clone();
        let mut worker = tokio::task::spawn_blocking(move || {
            let body = request_body(&url, &path)?;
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
                        // Retry while waiting. The first cancel may reach the PS5 before the run.
                        if send_cancel {
                            let _ = fs_ops::fs_op_cancel(&poll_addr, op_id);
                        }
                        fs_ops::fs_op_status(&poll_addr, op_id)
                    }).await {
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
    let bytes = match result {
        Err(e)
            if e.downcast_ref::<mgmt::MgmtError>()
                .is_some_and(|m| m.status == ps5upload_ava1::gen::ERR_CANCELLED) =>
        {
            anyhow::bail!("transfer_cancelled");
        }
        Err(e)
            if e.downcast_ref::<mgmt::MgmtError>()
                .is_some_and(|m| m.status == ps5upload_ava1::gen::ERR_PROTOCOL) =>
        {
            return Err(mgmt::helper_not_ava1_because(
                mgmt::ops::CONSOLE_DOWNLOAD.label,
                mgmt::HELPER_TOO_OLD_MESSAGE,
            ));
        }
        other => other?,
    };
    Ok(serde_json::from_slice(&bytes)?)
}

#[cfg(test)]
mod tests {
    use super::request_body;

    #[test]
    fn the_request_is_the_link_and_the_destination_only() {
        let body = request_body("https://example.com/a?b=c", "/data/a.bin").unwrap();
        let value: serde_json::Value = serde_json::from_slice(&body).unwrap();
        assert_eq!(
            value,
            serde_json::json!({ "url": "https://example.com/a?b=c", "path": "/data/a.bin" })
        );
    }
}
