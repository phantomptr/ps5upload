//! ps5upload-engine — local HTTP service that drives AVA1 transfers.
//!
//! This is a library crate so the engine can be consumed two ways: the
//! desktop sidecar binary (`src/main.rs`) calls `run_cli()`, while the
//! Tauri mobile build links the crate and calls `serve_in_process()` on
//! a background task (Android/iOS have no sidecar-binary spawn model, so
//! the server runs inside the app process). The `windows_subsystem`
//! console suppression lives on the binary (`main.rs`), not here.
//!
//! Listens on 0.0.0.0:19113 by default (set PS5UPLOAD_ENGINE_PORT env var to override, and
//! PS5UPLOAD_BIND_LOOPBACK=1 for 127.0.0.1 only, as tests that start the binary do). Peers
//! are gated by the `loopback_guard` middleware: loopback and the IPs in PS5UPLOAD_ALLOW_IP
//! (comma-separated, for remote clients) reach everything; any other peer only the few routes
//! `loopback_allows` names. PS5 address defaults to 192.168.137.2 (set PS5_ADDR to override).
//!
//! The API is the route table in `build_app`, plus the sub-routers it merges.

mod activity;
mod alerts;
mod automations;
// Thanks & Support for PS5Upload Play and Minion: GET /api/support (public, from the client's data).
mod addon_uninstall_api;
mod ampr_emu_api;
mod ampr_index_api;
mod ampr_trace;
mod api_errors;
mod api_types;
mod app_dump_api;
mod app_dump_runs;
mod app_icon;
#[cfg(test)]
mod archive_build_tests;
mod archive_choose;
mod archive_free;
mod archive_links;
#[cfg(test)]
mod archive_links_tests;
mod archive_passwords;
mod archive_slices;
mod archive_tree;
mod aria2_rpc;
mod ava1_api;
mod browser_payload;
mod builtin_hub;
mod bundled_payload;
mod c2c_api;
mod capture_thumbs;
mod collection;
mod collection_api;
mod collection_check_api;
mod collection_tidy_api;
mod console_automation_api;
mod console_backup;
mod console_cleanup_api;
mod console_download;
mod console_file_get;
mod console_files_api;
mod console_move;
mod console_pad;
mod console_payload;
mod console_read;
mod console_shares_api;
mod console_snapshot;
mod console_sync_api;
mod console_tasks_api;
mod console_tools_api;
mod consoles_api;
mod convert_cli;
mod convert_runtime;
mod convert_source;
mod diag_api;
mod disk_usage;
mod download_relay;
mod drive_names;
mod elfldr_guard;
mod emulator_saves;
mod engine_log;
mod engine_update;
mod event_bus;
mod event_journal;
mod fakelibs_api;
mod falls_asleep;
mod fan_boost;
mod ffmpeg_tool;
mod folder_build;
mod folder_sizes;
mod fpkg_api;
mod fpkg_firmware;
mod frame_decode;
mod game_doctor;
mod game_fps_api;
mod games_api;
mod golive_dest;
mod golive_ffmpeg;
mod helper_copies_api;
mod helper_mirror;
mod helper_send;
mod helper_silence;
mod helper_stop;
mod home_assistant;
mod home_restart_api;
mod homebrew_catalog;
mod host_guard;
mod host_helper;
mod https_serve;
mod hub_status;
mod icon_cache;
mod image_browse;
mod image_build;
mod image_edit_in_place;
mod inspect;
mod install;
mod install_cancel_api;
mod install_help;
mod installed_addon_ids;
mod join;
mod join_chat;
mod join_comms;
mod join_friends;
mod join_history;
mod join_lang;
mod join_names;
mod join_net;
mod join_room;
mod join_route;
mod join_test_guest;
mod join_voice;
mod link;
mod link_drops;
mod link_lz4;
mod local_access;
mod local_fs;
mod log_dedup;
mod log_levels;
mod mcp;
mod mesh_api;
mod mesh_drive;
mod mesh_drive_plan;
mod mgmt_route;
mod migrate_6;
mod net_doctor;
mod net_health;
mod openapi;
mod ops;
mod own_library_api;
mod pad_link;
mod payload_updates_api;
mod payload_wait;
mod payloads_api;
#[cfg(test)]
mod perf_probe;
mod pkg_install;
mod pkg_name_api;
mod pkg_sidecar;
mod play_app;
mod play_app_install;
mod play_art;
mod play_discovery;
mod play_history;
mod play_sessions;
mod play_totals;
mod pldmgr_api;
mod profile_image;
mod ps2_saves;
mod ps5_page_relay;
mod public_limit;
mod queue_api;
mod remote;
mod remote_download;
mod remote_pkg;
mod remove_backport;
mod room_art;
mod room_seal;
mod rp_dev_replay;
mod rp_diag;
mod rp_golive;
mod rp_keyboard;
mod rp_live_ts;
mod rp_replay;
mod rp_stream_api;
mod rp_user_watch;
mod save_about;
mod save_backup;
mod save_backup_console;
mod save_backup_later;
mod save_backup_pass;
mod save_backup_run;
mod save_backup_server;
mod save_copy;
mod save_folders;
mod save_layout;
mod save_loose;
mod save_moments;
mod save_openable;
mod save_reset_check;
mod save_sync;
mod save_sync_auto;
mod save_sync_console;
mod self_host;
mod server_out;
mod settings_api;
mod settings_backup;
mod settings_store;
mod share;
mod shared_state;
mod source_removal;
mod space_check;
mod state_io;
mod support_api;
mod tailnet_api;
mod tailnet_discover;
pub(crate) mod tailnet_engine;
mod tailnet_guest;
pub(crate) mod tailnet_system;
mod telemetry;
mod title_meta_api;
mod title_records_api;
mod title_restore_api;
mod tls_provider;
mod together_guard;
mod trophies_api;
mod trophy_fix_routes;
mod unfinished_api;
mod uninstall_source;
mod unpack_packs;
mod usbnet_api;
pub(crate) mod usbnet_engine;
mod vinput_api;
mod vinput_text;
mod wake_login_api;
mod web_pages;
mod webui;
mod win_net;
mod work_dir;
mod workshop_api;
mod zstd_packs;
mod zstd_runtime;

mod standalone_notice;
pub use standalone_notice::double_click_notice;

#[cfg(test)]
mod api_surface_tests;
#[cfg(test)]
mod ava1_only_tests;
#[cfg(test)]
mod event_hooks_tests;
#[cfg(test)]
mod queue_api_tests;
#[cfg(test)]
mod together_guard_tests;

use axum::http::HeaderMap;
use axum::{
    extract::{ConnectInfo, Path, Query, Request, State},
    http::{header, StatusCode},
    middleware::{self, Next},
    response::{
        sse::{Event, KeepAlive, Sse},
        IntoResponse,
    },
    routing::{get, post},
    Json, Router,
};
use ps5upload_core::{
    app_lifecycle::{app_lifecycle, AppAction},
    cleanup::{cleanup_path, CleanupResult},
    diagnostics::appdb_query,
    diagnostics::{klog_read, net_interfaces},
    download::DownloadKind,
    focus::{focus_probe, FocusProbe},
    fs_ops::{
        app_launch, app_list_registered, app_register, app_unregister_scoped, fs_delete_with_op_id,
        fs_mkdir, fs_mount, fs_op_cancel, fs_op_status, fs_read, fs_read_with_timeout, fs_unmount,
        list_dir, reconcile, DirListing, ListDirOptions, MountResult, ReconcileMode,
        RegisterResult,
    },
    game_meta::{parse_param_json_bytes, parse_param_sfo_bytes},
    hw::{
        drive_sensors, hw_info, hw_power, hw_set_fan_threshold_ex, hw_storage,
        hw_temps_with_clocks, proc_list, DriveSensorList, HwInfo, HwPower, HwStorage, HwTemps,
        ProcList,
    },
    process_mgr::{process_kill, process_list, ProcessKillAck, ProcessListResult},
    saves::{list_saves, list_screenshots, list_videos, SaveList, ScreenshotList},
    smp::{collect_status as smp_collect_status, SmpStatus},
    sys_time::{
        humanize_err as sys_time_humanize, ps5_time_get, ps5_time_set, PsTime, PsTimeSetResult,
    },
    system_control::{
        power_telemetry, system_control, PowerAction, PowerTelemetry, SystemControlAck,
    },
    transfer::{
        inspect_7z, inspect_zip, sevenz_plan_preview, zip_plan_preview, FileListEntry,
        TransferConfig,
    },
    volumes::{list_volumes, VolumeList},
};
use tower_http::cors::{AllowOrigin, Any, CorsLayer};

/// The renames a game folder upload needs so each module carries the letter case its
/// `eboot.bin` loads it by. The console's /data is case-sensitive where the exFAT image a
/// folder often came from is not: a Unity dump with `Il2cppUserAssemblies.prx`, loaded as
/// `Il2CppUserAssemblies.prx`, played from the image and crashed a second in from the folder
/// (PPSA22999, PPSA31909). Empty for anything that is not a game folder; never fails an upload.
fn module_case_renames(
    fs: Option<&dyn ps5upload_core::source_fs::SourceFs>,
    root: &std::path::Path,
    requested: &str,
) -> Vec<(String, String)> {
    let eboot = root.join("eboot.bin");
    let is_game = match fs {
        Some(fs) => fs.metadata(&eboot).is_ok_and(|m| !m.is_dir),
        None => eboot.is_file(),
    };
    if !is_game {
        return Vec::new();
    }
    let opened = match fs {
        Some(_) => ps5upload_fpkg::source::open(std::path::Path::new(requested)),
        None => ps5upload_fpkg::source::open(root),
    };
    let Ok(mut tree) = opened else {
        return Vec::new();
    };
    let fixes = ps5upload_fpkg::module_case::tree_fixes(tree.as_mut());
    if !fixes.is_empty() {
        crate::log_info!(
            "transfer_dir: uploading under the eboot's spelling: {}",
            ps5upload_fpkg::module_case::describe(&fixes)
        );
    }
    fixes.into_iter().map(|c| (c.from, c.to)).collect()
}

/// Build a `TransferConfig` for the given address. The transport's own knobs (in-flight
/// window, pack sizes) belong to AVA1's governor, so the retired shard-tuning environment
/// variables are not read. The outbound cap (`PS5UPLOAD_BANDWIDTH_MBPS`) is the one that stays.
fn make_transfer_config(addr: &str) -> TransferConfig {
    let mut cfg = TransferConfig::new(addr);
    cfg.bandwidth_cap_bps = bandwidth_cap_from_env(&|k| std::env::var(k).ok(), process_warned());
    // "Check files on the console after writing" (#783), from the app's shared settings, so
    // every way an upload starts (the app, the queue, a script, an agent) honours it.
    cfg.verify_writes = settings_api::flag("verify_writes");
    cfg
}

/// The environment's outbound cap in bytes per second: `PS5UPLOAD_BANDWIDTH_MBPS` (the old
/// name is still read, with a deprecation line). Zero, negative or unparseable = no cap.
fn bandwidth_cap_from_env(
    get: &dyn Fn(&str) -> Option<String>,
    warned: &Mutex<std::collections::HashSet<String>>,
) -> Option<u64> {
    let (v, _) = renamed_env_with(BANDWIDTH_ENV.0, BANDWIDTH_ENV.1, get, warned);
    let mbps = v?.trim().parse::<f64>().ok().filter(|n| *n > 0.0)?;
    // At least 1 B/s: a tiny cap must not round to 0, which reads as "no cap".
    Some(((mbps * 1024.0 * 1024.0) as u64).max(1))
}

/// Apply a per-request bandwidth cap to the config. None / 0 / negative
/// = leave the existing cap in place; positive values override.
/// Centralised so all transfer entry points apply the same precedence rule.
fn apply_per_request_bandwidth(cfg: &mut TransferConfig, cap_mbps: Option<f64>) {
    if let Some(n) = cap_mbps {
        if n > 0.0 {
            cfg.bandwidth_cap_bps = Some(((n * 1024.0 * 1024.0) as u64).max(1));
        } else if n == 0.0 {
            // Explicit 0 = "unlimited".
            cfg.bandwidth_cap_bps = None;
        }
    }
}
use serde::{Deserialize, Serialize};
use std::{
    collections::HashMap,
    sync::{
        atomic::{AtomicBool, AtomicU64, Ordering},
        Arc, Mutex, OnceLock, Weak,
    },
    time::{Duration, SystemTime, UNIX_EPOCH},
};
use tokio::sync::{broadcast, mpsc};
use tokio_stream::{wrappers::ReceiverStream, StreamExt as _};
use uuid::Uuid;

// ─── Shared state ─────────────────────────────────────────────────────────────

/// One entry in a job's planned file list. Path is relative to
/// the upload's dest_root; size is source-side bytes (what will be
/// sent). For single-file uploads `rel_path` is just the basename.
#[derive(Debug, Clone, Serialize)]
struct PlannedFile {
    rel_path: String,
    size: u64,
}

/// Where a staged job stands: the stage's id and place in the sequence, and its own bytes.
#[derive(Debug, Clone, serde::Serialize, serde::Deserialize, PartialEq, Eq)]
pub(crate) struct JobStage {
    pub id: String,
    pub index: u32,
    pub count: u32,
    pub done: u64,
    pub total: u64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(tag = "status", rename_all = "snake_case")]
pub(crate) enum JobState {
    Running {
        started_at_ms: u64,
        /// Bytes sent so far. Updated on a timer (200 ms) that reads the
        /// shared AtomicU64 the shard loop increments in
        /// `ps5upload_core::TransferConfig::progress_bytes`. Lets the UI
        /// render a real progress bar + speed + ETA during a running
        /// transfer, instead of guessing from elapsed time alone.
        #[serde(default)]
        bytes_sent: u64,
        /// Total bytes expected for this job (source size). 0 if
        /// unknown at job start (should only happen for transfers that
        /// fail to stat the source, which would error before Running).
        #[serde(default)]
        total_bytes: u64,
        /// Ordered list of files this job will send. For folder uploads
        /// this is the planned delta (reconcile) or the full tree walk
        /// (plain dir); for single files / file-list uploads, the
        /// requested file(s). The job snapshot (poll, list, events) carries
        /// only its length as `files_count`: a big folder's list is
        /// megabytes and was re-sent on every 500 ms poll. The list itself
        /// is served once by `GET /api/jobs/{id}/files`.
        #[serde(
            rename = "files_count",
            serialize_with = "serialize_len",
            skip_serializing_if = "files_is_empty"
        )]
        files: Arc<Vec<PlannedFile>>,
        /// Files already present on the PS5 that were skipped this run
        /// (reconcile mode only). 0 for non-reconcile uploads.
        #[serde(default)]
        skipped_files: u64,
        /// Bytes those skipped files represent. 0 for non-reconcile.
        #[serde(default)]
        skipped_bytes: u64,
        /// Per-file progress — climbs as each source file is read into a
        /// pack frame or as its first chunk goes out. The shard-ACK-based
        /// `bytes_sent` looks like "start → finished" on 46 k-file game
        /// folders (each packed ACK completes ~200 files at once); this
        /// counter ticks smoothly through the read-many-tiny-files phase
        /// so the user sees the upload is alive. 0 means "not provided
        /// by this transfer path" (e.g. single-file uploads), in which
        /// case the UI falls back to its size-derived estimate.
        #[serde(default)]
        files_processing: u64,
        /// P3 / v2.18.0 — files the PS5 has fully written to their
        /// destination paths during the post-100% COMMIT_TX apply
        /// loop. Only ticks once `bytes_sent == total_bytes`; until
        /// then this stays at 0. The payload emits APPLY_PROGRESS
        /// frames every ~1 sec or 1024 files during apply when the
        /// engine sent `TX_FLAG_APPLY_PROGRESS_REQUESTED` on
        /// BEGIN_TX (default for multi-file uploads). UI surfaces
        /// this as "Finalized N of M files" during the finalize
        /// phase so users see real motion through what used to be
        /// a silent 10-30 min wait.
        ///
        /// 0 for single-file uploads (apply is one fsync, no
        /// progress reporting), for old payloads that don't emit
        /// APPLY_PROGRESS (graceful degradation — UI shows the
        /// plain "Finalizing on PS5…" pill from v2.17.3), and
        /// during the pre-finalize bytes-on-wire phase.
        #[serde(default)]
        files_finalized: u64,
        /// Total files the payload will commit. Same value as
        /// `files.len()` on the planned manifest, surfaced here as
        /// a u64 so the UI doesn't have to count `files`. 0 means
        /// "unknown" — single-file uploads or pre-FIRST-frame
        /// (we set this on the first APPLY_PROGRESS arrival).
        #[serde(default)]
        files_finalizing_total: u64,
        /// Cumulative bytes the payload has finalized so far during
        /// apply. Lets the UI show a second progress dimension
        /// (bytes-finalized / total-bytes) for cases where file
        /// sizes vary wildly. 0 outside the finalize phase.
        #[serde(default)]
        bytes_finalized: u64,
        /// The stage a staged job (an FPKG build) is in; `None` for jobs without stages.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        stage: Option<JobStage>,
    },
    Done {
        started_at_ms: u64,
        completed_at_ms: u64,
        elapsed_ms: u64,
        tx_id_hex: String,
        bytes_sent: u64,
        dest: String,
        /// File count + skipped count for the summary card. `files_sent`
        /// excludes skipped files; `skipped_files` counts what reconcile
        /// mode found already-present on the PS5.
        #[serde(default)]
        files_sent: u64,
        #[serde(default)]
        skipped_files: u64,
        #[serde(default)]
        skipped_bytes: u64,
        /// Full COMMIT_TX_ACK body as a parsed JSON value — surfaces PS5-side
        /// timing (timing_us) and pool counters (pack_records etc.) in the
        /// engine job record so bench sweeps can persist them without an
        /// extra round-trip.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        commit_ack: Option<serde_json::Value>,
    },
    Failed {
        started_at_ms: u64,
        completed_at_ms: u64,
        elapsed_ms: u64,
        /// Raw stringified error chain. Kept for debuggability and as
        /// the fallback rendering when structured fields below are
        /// absent (older payloads, non-payload-origin errors).
        error: String,
        /// Machine-parseable error category lifted from the payload's
        /// error frame body (`{"error":"direct_writer_io_error",…}`).
        /// `None` for errors that didn't originate from the payload's
        /// JSON-bodied error frames — e.g. local I/O, connection
        /// refused at TCP-connect time. UI uses this to humanize the
        /// surface text.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        error_reason: Option<String>,
        /// Human-readable detail from the payload's error frame
        /// `"detail"` field. Often pinpoints the on-PS5 path or the
        /// underlying errno. Shown to the user as the secondary line
        /// in the error card.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        error_detail: Option<String>,
        /// The console the failure came from, when it names one (a PS5-to-PS5 relay talks
        /// to two). The client opens the pairing dialog for THIS console, not the one it
        /// happens to be watching the job against.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        error_console: Option<String>,
        /// The figures behind a refusal for lack of room, which the client words in the user's
        /// language (`error` and `error_detail` hold the English, for logs and scripts).
        #[serde(default, skip_serializing_if = "Option::is_none")]
        error_space: Option<ps5upload_ava1::space::SpaceRefusal>,
    },
}

/// Serializes a list as its length (see `JobState::Running::files`).
fn serialize_len<S: serde::Serializer, T>(v: &Arc<Vec<T>>, s: S) -> Result<S::Ok, S::Error> {
    s.serialize_u64(v.len() as u64)
}

fn files_is_empty<T>(v: &Arc<Vec<T>>) -> bool {
    v.is_empty()
}

/// Build a `JobState::Failed` from a transfer error, populating the
/// structured reason/detail fields when the payload's error body is
/// parseable. Single call site for every transfer handler's `Err(e)`
/// branch so the structured-field plumbing stays consistent.
fn job_failed_from_err(started_at_ms: u64, completed_at_ms: u64, err: &anyhow::Error) -> JobState {
    // A typed commit refusal must be matched before `extract_payload_error`:
    // the destination is unavailable, and retrying the same job cannot fix it,
    // whether the refusal arrived before or after the data was sent.
    // (C2). The reason is built from the typed `PostCommitKind` (`as_str()` is
    // the crate's single mapping), never parsed out of the Display (C1/A2).
    if let Some(pce) = err.downcast_ref::<ps5upload_ava1::PostCommitError>() {
        log_error!("the console refused to finish the transfer job: {err:#}");
        return JobState::Failed {
            started_at_ms,
            completed_at_ms,
            elapsed_ms: completed_at_ms.saturating_sub(started_at_ms),
            error: format!("{err:#}"),
            error_reason: Some(pce.kind.as_str().into()),
            error_detail: Some(pce.detail.clone()), // the console's message
            error_console: None,
            error_space: None,
        };
    }
    if let Some(cf) = err.downcast_ref::<ps5upload_ava1::upload::ConsoleFailure>() {
        let mut state = job_failed_from_err(
            started_at_ms,
            completed_at_ms,
            &anyhow::Error::from(cf.failure.clone()),
        );
        if let JobState::Failed { error_console, .. } = &mut state {
            *error_console = Some(cf.console.clone());
        }
        return state;
    }
    if let Some(failure) = err.downcast_ref::<ps5upload_ava1::upload::UploadFailure>() {
        log_error!(
            "transfer job failed: {} (reason={})",
            failure.detail,
            failure.reason
        );
        return JobState::Failed {
            started_at_ms,
            completed_at_ms,
            elapsed_ms: completed_at_ms.saturating_sub(started_at_ms),
            error: failure.detail.clone(),
            error_reason: Some(failure.reason.clone()),
            error_detail: Some(failure.detail.clone()),
            error_console: None,
            error_space: err
                .downcast_ref::<ps5upload_ava1::space::SpaceRefusal>()
                .cloned(),
        };
    }
    let (reason, detail) = extract_payload_error(err);
    // A cancel is a state of its own, said as `error_reason: "cancelled"` however the error that
    // carried it is worded: a transfer's `transfer_cancelled` wrapped in context ("uploading x:
    // transfer_cancelled") ended as a failure, so a paused queue item was held as failed.
    let reason = if err.chain().any(|c| c.to_string() == "transfer_cancelled") {
        Some(CANCELLED_REASON.to_string())
    } else {
        reason
    };
    // Central choke point for ALL async transfer-job failures (file, dir,
    // reconcile, download). Logging here means a mid-transfer death — the
    // "upload failed halfway through" case — shows the engine's full error
    // chain in engine.log, instead of the handler logging only the START.
    //
    // `error`, not `warn`: the user's transfer is over and did not succeed.
    // The engine used to have no `error` call sites at all, so every bug
    // bundle reported `error_logs: 0` however badly a transfer had failed,
    // and a maintainer filtering for errors saw an empty list. Advisory
    // warnings ("capacity preflight unavailable", which only skips a check)
    // stay at `warn` — the distinction is whether the user lost work.
    log_error!(
        "transfer job failed: {err:#}{}",
        reason
            .as_deref()
            .map(|r| format!(" (reason={r})"))
            .unwrap_or_default()
    );
    JobState::Failed {
        started_at_ms,
        completed_at_ms,
        elapsed_ms: completed_at_ms.saturating_sub(started_at_ms),
        // Every browser reads it, and an error of the network library can quote a link.
        error: ps5upload_core::secret_text::log_line(&format!("{err:#}")).into_owned(),
        error_reason: reason,
        error_detail: detail,
        error_console: None,
        error_space: None,
    }
}

/// Walk an `anyhow::Error` chain looking for a JSON object body of the
/// form `{"error":"…","detail":"…"}` — the shape payload error frames
/// (and the engine's pass-through of them) carry. Returns the parsed
/// `(reason, detail)` if a match is found anywhere in the chain. Both
/// fields are independently optional so a body with only `"error"` is
/// still useful.
///
/// The payload emits two body shapes today:
///
///   1. Bare token, e.g. `"fs_delete_path_not_allowed"` (no JSON).
///   2. JSON with `"error"` + optional `"detail"` + tx-context.
///
/// This parser ignores (1) — the raw error string already carries the
/// token verbatim, and there's nothing further to humanize. (2) is
/// where the value comes from.
fn extract_payload_error(err: &anyhow::Error) -> (Option<String>, Option<String>) {
    // Each cause in the chain has a Display impl. We look for an
    // embedded `{...}` substring with our shape inside.
    for cause in err.chain() {
        let s = cause.to_string();
        // Cheap pre-filter: skip causes that obviously don't contain a
        // JSON object so we don't pay the regex/parser cost.
        let Some(open) = s.find('{') else { continue };
        let close = match s.rfind('}') {
            Some(c) if c > open => c,
            _ => continue,
        };
        let candidate = &s[open..=close];
        let parsed: Result<serde_json::Value, _> = serde_json::from_str(candidate);
        if let Ok(v) = parsed {
            let reason = v
                .get("error")
                .and_then(|x| x.as_str())
                .map(|s| s.to_string());
            let detail = v
                .get("detail")
                .and_then(|x| x.as_str())
                .map(|s| s.to_string());
            if reason.is_some() || detail.is_some() {
                return (reason, detail);
            }
        }
    }
    (None, None)
}

pub(crate) use ps5upload_convert_core::lz4_packs;
pub(crate) use ps5upload_convert_core::plain_emulator;
/// Sum file sizes recursively under `root`. Used by transfer_dir_handler
/// to pre-compute `total_bytes` for progress rendering — transfer_dir
/// itself walks too but doesn't expose the total before sending starts,
/// and we want the progress bar to have a denominator on the first tick.
/// Errors are silently skipped (unreadable entries contribute 0); this
/// matches the permissive walk behavior elsewhere in core.
/// The console's address as the engine uses it: the host only, brackets kept so the pool can add
/// the AVA1 port. One implementation, in core.
pub(crate) use ps5upload_core::events::console_addr;

/// The console a destructive request (delete, move, unregister, power, ...) acts on. It must
/// name one: falling back to the engine's default console could delete files on, or power off,
/// a console the user was not looking at. `None`: answer with [`missing_console_addr`].
fn required_console_addr(addr: Option<String>) -> Option<String> {
    // Map first, then refuse an empty host: ":1234" names no console either.
    let addr = addr
        .as_deref()
        .map(|a| console_addr(&consoles_api::resolve(a)))
        .filter(|a| !a.is_empty())?;
    note_request_console(&addr);
    Some(addr)
}

/// The 400 for a destructive request that names no console.
fn missing_console_addr() -> axum::response::Response {
    json_err(
        StatusCode::BAD_REQUEST,
        "addr is required: say which console this acts on",
    )
    .into_response()
}

fn console_addr_or_default(addr: Option<String>, default_addr: &str) -> String {
    let fallback;
    let chosen = match addr.as_deref() {
        Some(a) => a,
        None => {
            fallback = default_console_for(default_addr);
            &fallback
        }
    };
    let addr = console_addr(&consoles_api::resolve(chosen));
    note_request_console(&addr);
    addr
}

/// `PS5_ADDR`, when it names a console: set but empty (`PS5_ADDR=` in a compose file) is not set.
fn configured_console() -> Option<String> {
    std::env::var("PS5_ADDR")
        .ok()
        .map(|v| v.trim().to_string())
        .filter(|v| !v.is_empty())
}

/// The console a request that names none goes to: `PS5_ADDR` when it is set (the engine's
/// configured default, as given), else the one console on the saved list, else the built-in
/// default (#1272: with one console saved and answering, a call without an address went to the
/// built-in 192.168.137.2 and failed as if the console were asleep).
pub(crate) fn default_console_for(default_addr: &str) -> String {
    if configured_console().is_some() {
        return default_addr.to_string();
    }
    consoles_api::sole_saved_host().unwrap_or_else(|| default_addr.to_string())
}

tokio::task_local! {
    /// The console the request being handled is about, once its handler has worked that out.
    /// `log_requests` sets the slot up: most calls name their console in a JSON body it never
    /// reads.
    static REQUEST_CONSOLE: std::cell::RefCell<Option<String>>;
}

fn note_request_console(addr: &str) {
    let _ = REQUEST_CONSOLE.try_with(|c| *c.borrow_mut() = Some(addr.to_string()));
}

/// The console a query string names, decoded, under any of the names the API accepts for it.
fn console_from_query(uri: &axum::http::Uri) -> Option<String> {
    let q = Query::<HashMap<String, String>>::try_from_uri(uri).ok()?;
    ["addr", "console", "host", "ps5_addr", "ip"]
        .iter()
        .find_map(|k| q.0.get(*k).filter(|v| !v.is_empty()).cloned())
}

/// The engine's one startup line about the transport.
fn ava1_startup_line(dir: &str, identity: &str, paired: usize) -> String {
    format!("ava1: dir={dir} identity={identity} paired={paired}")
}

/// A renamed environment variable: the new name wins; the old name is still read, and the first
/// time it is the one that answers, a deprecation line is logged (`true` in the second field).
/// `warned` remembers which old names were already reported.
fn renamed_env_with(
    new: &str,
    old: &str,
    get: &dyn Fn(&str) -> Option<String>,
    warned: &Mutex<std::collections::HashSet<String>>,
) -> (Option<String>, bool) {
    if let Some(v) = get(new) {
        return (Some(v), false);
    }
    let Some(v) = get(old) else {
        return (None, false);
    };
    let first = warned
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .insert(old.to_string());
    if first {
        crate::log_warn!(
            "{old} is deprecated and will stop working in a later release; set {new} instead"
        );
    }
    (Some(v), first)
}

/// Which deprecated names this process has already warned about.
fn process_warned() -> &'static Mutex<std::collections::HashSet<String>> {
    static WARNED: OnceLock<Mutex<std::collections::HashSet<String>>> = OnceLock::new();
    WARNED.get_or_init(Default::default)
}

/// [`renamed_env_with`] on the process environment.
fn renamed_env(new: &str, old: &str) -> Option<String> {
    renamed_env_with(new, old, &|k| std::env::var(k).ok(), process_warned()).0
}

const ZIP_RAM_THRESHOLD_ENV: (&str, &str) = (
    "PS5UPLOAD_ZIP_RAM_THRESHOLD_MB",
    concat!("FT", "X2_ZIP_RAM_THRESHOLD_MB"),
);
const BANDWIDTH_ENV: (&str, &str) = (
    "PS5UPLOAD_BANDWIDTH_MBPS",
    concat!("FT", "X2_BANDWIDTH_MBPS"),
);
const ARCHIVE_STAGE_ENV: (&str, &str) = (
    "PS5UPLOAD_ARCHIVE_STAGE_MB",
    concat!("FT", "X2_ARCHIVE_STAGE_MB"),
);

/// Loopback guard for the API surface. Pre-2.2.52 the engine bound
/// `127.0.0.1` only, which kept the API safe from the LAN by accident
/// — but also broke `.pkg` install because the PS5 couldn't reach
/// `/pkg-host/*` either. We now bind `0.0.0.0` and gate routes by the
/// peer's source address: the Tauri webview, CLI tools, and our own
/// integration tests all connect from `127.0.0.0/8` (or `::1`). Anything
/// off-loopback hitting an `/api/*` route is a third party that has no
/// business calling our engine and gets a 403.
///
/// Off-loopback peers reach exactly what `loopback_allows` names. `/pkg-host/*` is PS5-facing, so
/// the console can fetch installable bytes; it uses a UUIDv4 token in the URL as the auth gate
/// (~122 bits of entropy, rotated per install — the trust boundary is the local LAN, same as any
/// other on-LAN homebrew installer). `/pad` + `/api/pad/ws` and `/join` + `/api/join/ws` are a
/// phone's and a friend's way in; their sockets check a key themselves.
/// What repeated failures are collapsed by: the route AND the console it was about, so one
/// switched-off console's failures do not hide (or get "recovered" by) another's.
fn failure_key(method: &str, path: &str, console: Option<&str>) -> String {
    match console {
        Some(c) if !c.is_empty() => format!("{method} {path} @{c}"),
        _ => format!("{method} {path}"),
    }
}

/// A route polled about once a second whatever the app is doing, not worth a debug line each.
/// The lists of links are looked at every two seconds while one is worked on; what changes a
/// list (a POST) is still written down.
fn is_constant_poll(method: &axum::http::Method, path: &str) -> bool {
    matches!(path, "/api/engine-logs" | "/api/activity")
        || (method == axum::http::Method::GET && path == "/api/archive-links")
}

/// The largest body [`take_small_body`] takes in. Every ordinary call of the app is far below.
const SMALL_BODY: usize = 64 * 1024;

/// Takes a small body in before the route runs. A route that has no use for a body never reads one:
/// the connection is then closed with the body still waiting, the system answers with a reset, and
/// what was not yet delivered of a long answer is lost (`POST /api/collection/organize/plan` with
/// `{}`, 3 of 84 cut off). A larger body, or one of unknown length, is left to its route.
async fn take_small_body(req: Request, next: Next) -> axum::response::Response {
    let small = req
        .headers()
        .get(header::CONTENT_LENGTH)
        .and_then(|v| v.to_str().ok()?.parse::<usize>().ok())
        .is_some_and(|n| (1..=SMALL_BODY).contains(&n));
    if !small {
        return next.run(req).await;
    }
    let (parts, body) = req.into_parts();
    match axum::body::to_bytes(body, SMALL_BODY).await {
        Ok(b) => {
            next.run(Request::from_parts(parts, axum::body::Body::from(b)))
                .await
        }
        // The client went away in the middle of it.
        Err(_) => StatusCode::BAD_REQUEST.into_response(),
    }
}

/// Log every (allowed) request: method, path, status, duration. Recorded at
/// `debug` so it always lands in engine.log (rotated, crash-survivable) for a
/// complete "what was the engine doing when it hung" trace, but only reaches
/// the renderer's windowed app.jsonl when the user lowers the level to
/// debug/trace. 5xx is bumped to `warn` so failures show at the default level.
async fn log_requests(req: Request, next: Next) -> axum::response::Response {
    let method = req.method().clone();
    let path = api_errors::request_path(&req);
    let query_console = console_from_query(req.uri());
    let start = std::time::Instant::now();
    // The console a call was about, for the event journal: what the handler worked out (a POST
    // names it in its body), else what the query says.
    let (resp, console) = REQUEST_CONSOLE
        .scope(std::cell::RefCell::new(None), async {
            let resp = next.run(req).await;
            (resp, REQUEST_CONSOLE.with(|c| c.borrow().clone()))
        })
        .await;
    let console = console.or(query_console);
    let ms = start.elapsed().as_millis();
    let status = resp.status().as_u16();
    // The full per-request trace always goes to the debug log, which is
    // what the crash trace relies on. What varies is whether this also
    // reaches the user at the default level.
    //
    // The log-tail endpoint is the one exception: the log viewer polls it
    // about once a second, so logging it makes the log grow purely from
    // being watched — a self-feeding stream of `GET /api/engine-logs -> 200`
    // that crowds out real traffic and never stops. Reading the log is not
    // an event worth recording. The app's activity poll is the same, once a
    // second for its whole life: it wore through a busy log in a few hours, and
    // a failure from that morning was gone from a report filed that evening. A
    // failure still gets through: only this debug line is skipped, and the 5xx
    // path below is untouched.
    if !is_constant_poll(&method, &path) {
        // The access log: always kept (engine.log is the crash trace), whatever the level says,
        // in a ring of its own so requests never push other debug lines out of the tail.
        engine_log::record_access(format!("{method} {path} -> {status} ({ms}ms)"));
    }

    // A console that is switched off answers every status poll with 502,
    // once a second, indefinitely. Reported plainly that buries every
    // other line in the log and tells the reader nothing they did not
    // learn from the first one. So repeats collapse: first failure,
    // then quiet, then an occasional reminder, then a recovery line.
    let key = failure_key(method.as_str(), &path, console.as_deref());
    let action = match log_dedup::failure_log().lock() {
        Ok(mut log) => log.observe(&key, status >= 500, std::time::Instant::now()),
        // A poisoned lock must not silence real failures.
        Err(_) => {
            if status >= 500 {
                log_dedup::LogAction::Warn { suppressed: 0 }
            } else {
                log_dedup::LogAction::Quiet
            }
        }
    };
    {
        use ps5upload_core::events::{emit, Cat, Level};
        match &action {
            log_dedup::LogAction::Warn { .. } => emit(
                Cat::Api,
                Level::Warn,
                "api_failing",
                console.as_deref(),
                format!("{method} {path} -> {status} ({ms}ms)"),
            ),
            log_dedup::LogAction::Recovered { failures } => emit(
                Cat::Api,
                Level::Info,
                "api_recovered",
                console.as_deref(),
                format!("{method} {path} recovered after {failures} failure(s)"),
            ),
            log_dedup::LogAction::Quiet => {}
        }
    }
    match action {
        log_dedup::LogAction::Warn { suppressed: 0 } => {
            log_warn!("{method} {path} -> {status} ({ms}ms)");
        }
        log_dedup::LogAction::Warn { suppressed } => {
            log_warn!(
                "{method} {path} -> {status} ({ms}ms) — still failing, \
                 {suppressed} identical repeat(s) not logged"
            );
        }
        log_dedup::LogAction::Recovered { failures } => {
            log_warn!("{method} {path} -> {status} — recovered after {failures} failure(s)");
        }
        log_dedup::LogAction::Quiet => {}
    }
    resp
}

/// Config for `loopback_guard`: extra peers allowed besides loopback.
/// `Arc<[..]>` so the per-request middleware-state clone is a refcount bump,
/// not a Vec copy.
#[derive(Clone)]
struct LoopbackGuardConfig {
    allowed_ips: std::sync::Arc<[AllowRule]>,
}

/// One `PS5UPLOAD_ALLOW_IP` entry: a single address (`192.168.1.20`) or a
/// CIDR range (`192.168.1.0/24`). Ranges exist for self-hosters: a homelab
/// engine is driven from phones and laptops whose DHCP addresses change, and
/// an exact-IP list meant a fresh `403` every time a lease renewed.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct AllowRule {
    addr: std::net::IpAddr,
    prefix: u8,
}

impl AllowRule {
    fn parse(raw: &str) -> Option<Self> {
        let raw = raw.trim();
        let (addr, prefix) = match raw.split_once('/') {
            Some((a, p)) => (
                a.trim().parse::<std::net::IpAddr>().ok()?,
                Some(p.trim().parse::<u8>().ok()?),
            ),
            None => (raw.parse::<std::net::IpAddr>().ok()?, None),
        };
        let max = if addr.is_ipv4() { 32 } else { 128 };
        let prefix = prefix.unwrap_or(max);
        (prefix <= max).then_some(Self { addr, prefix })
    }

    fn contains(&self, ip: std::net::IpAddr) -> bool {
        use std::net::IpAddr;
        // A v4 peer reaching a dual-stack socket shows up as ::ffff:a.b.c.d.
        let ip = match ip {
            IpAddr::V6(v6) => v6.to_ipv4_mapped().map(IpAddr::V4).unwrap_or(ip),
            v4 => v4,
        };
        match (self.addr, ip) {
            (IpAddr::V4(net), IpAddr::V4(ip)) => {
                let mask = u32::MAX
                    .checked_shl(32 - u32::from(self.prefix))
                    .unwrap_or(0);
                u32::from(net) & mask == u32::from(ip) & mask
            }
            (IpAddr::V6(net), IpAddr::V6(ip)) => {
                let mask = u128::MAX
                    .checked_shl(128 - u32::from(self.prefix))
                    .unwrap_or(0);
                u128::from(net) & mask == u128::from(ip) & mask
            }
            _ => false,
        }
    }
}

impl std::fmt::Display for AllowRule {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        let max = if self.addr.is_ipv4() { 32 } else { 128 };
        if self.prefix == max {
            write!(f, "{}", self.addr)
        } else {
            write!(f, "{}/{}", self.addr, self.prefix)
        }
    }
}

/// True when `peer` matches any `PS5UPLOAD_ALLOW_IP` rule.
pub(crate) fn allow_rules_contain(rules: &[AllowRule], peer: std::net::IpAddr) -> bool {
    rules.iter().any(|r| r.contains(peer))
}

/// Pure allow/deny decision so it can be unit-tested without a live server.
/// Allow when the path is the PS5-facing `/pkg-host/*`, the peer is on
/// loopback, or the peer matches one of the configured rules.
fn loopback_allows(cfg: &LoopbackGuardConfig, peer: std::net::IpAddr, path: &str) -> bool {
    // `/app-icon/`: the Home Screen icons and manifests the pages below link (app_icon.rs).
    const OFF_LOOPBACK_ALLOWED: &[&str] = &["/pkg-host/", "/app-icon/"];
    OFF_LOOPBACK_ALLOWED.iter().any(|p| path.starts_with(p))
        // A phone as a controller (pad_link.rs): its page and its socket, which checks the
        // QR code's key or waits for the computer to allow it.
        || path == "/pad"
        || path == "/api/pad/ws"
        // A friend joining Play Together (join.rs): the guest page and its socket, which checks
        // the invite or the resume token itself. The rest of /api/join is the host's.
        || path == "/join"
        // …and its other languages, one small file each (join_lang.rs): exactly those names.
        || join_lang::is_lang_path(path)
        || path == "/api/join/ws"
        // PS5Upload Play on the host's PS5 (play_app.rs): its socket, which checks the app's
        // token itself and tells an app without one only that the engine is there.
        || path == "/api/play/app"
        // …and an internet invite's signalling straight to this engine (join_net/local_signal),
        // for this engine's own rooms only: the guest still checks the certificate and the key.
        || path == "/api/join/signal"
        // …and the checks socket a guest's app measures each way to this engine with before it
        // joins and, gently, while it plays (join_route.rs): echoes only, no guest state.
        || path == "/api/join/probe"
        // …and a Play Room's preview (Details before joining, join_room_api.rs): what the host
        // chose to show, never an address; rate-limited per address.
        || path == "/api/join/preview"
        // …and PS5Upload Play on a PS5 joining a friend's internet room through this engine
        // (join_net/bridge.rs): it must be reachable from LAN peers (the PS5). It reaches only
        // the hub in the settings and the engine answering there, checked against the link's
        // fingerprint; a few at once per address.
        || path == "/api/join/bridge"
        // A friend receiving a Share (share/mod.rs) on the home network: the page and its
        // socket, which serves only what the sender allowed. The rest of /api/share is the
        // sender's.
        || path == "/share"
        || path == "/api/share/ws"
        // Thanks & Support (support_api.rs): public names and links for PS5Upload Play on the PS5.
        || path == "/api/support"
        || peer.is_loopback()
        || allow_rules_contain(&cfg.allowed_ips, peer)
}

/// Parse a comma-separated `PS5UPLOAD_ALLOW_IP` value into rules, trimming
/// whitespace and dropping blank/unparseable entries.
fn parse_allow_ips(raw: &str) -> Vec<AllowRule> {
    raw.split(',').filter_map(AllowRule::parse).collect()
}

/// The `PS5UPLOAD_ALLOW_IP` entries that are not blank and do not parse. They
/// used to vanish silently, so a typo looked exactly like "the allowlist is
/// ignored".
fn invalid_allow_ip_entries(raw: &str) -> Vec<String> {
    raw.split(',')
        .map(str::trim)
        .filter(|s| !s.is_empty() && AllowRule::parse(s).is_none())
        .map(str::to_string)
        .collect()
}

async fn loopback_guard(
    ConnectInfo(peer): ConnectInfo<std::net::SocketAddr>,
    State(cfg): State<LoopbackGuardConfig>,
    req: Request,
    next: Next,
) -> impl IntoResponse {
    let path = api_errors::request_path(&req);
    if loopback_allows(&cfg, peer.ip(), &path) {
        return next.run(req).await.into_response();
    }
    stderr_quiet(&format!(
        "[ps5upload-engine] refusing request to {path} from {peer}: not loopback and not in \
         PS5UPLOAD_ALLOW_IP — to allow it, set PS5UPLOAD_ALLOW_IP={} (or its subnet, e.g. \
         192.168.1.0/24)",
        peer.ip()
    ));
    // Say who was refused and what to set. The bare "loopback only" gave a
    // self-hoster nothing to act on, and behind Docker the address the engine
    // sees is often not the one they would guess.
    (
        StatusCode::FORBIDDEN,
        format!(
            "loopback only: this engine refused {ip}. To allow it, restart the engine with \
             PS5UPLOAD_ALLOW_IP={ip} (or a range such as 192.168.1.0/24). Only do this on a \
             trusted LAN — the API has no password.",
            ip = peer.ip()
        ),
    )
        .into_response()
}

/// Reject browser-initiated cross-site access even when the peer itself is
/// loopback. Without this, a malicious web page can target localhost and use
/// permissive CORS (or a state-changing GET embedded as an image) to control
/// the console through the engine. Native/Tauri proxies and CLI clients do not
/// send browser fetch metadata and remain supported.
fn browser_origin_allows(origin: &str, host: &str) -> bool {
    browser_origin_allows_with(origin, host, loopback_cross_origin_trusted())
}

/// Whether a browser request from one loopback origin to a *different* loopback
/// port is trusted. Only the Vite dev server needs this (it serves the renderer
/// on another localhost port), so it is on in debug builds only. In a release
/// build it is off, so a page the engine relays from the PS5 — its Minion UI,
/// served at another loopback port (`ps5_page_relay`) — cannot use its loopback
/// origin to reach the unauthenticated engine API. An operator who genuinely
/// needs cross-port loopback access can opt back in.
fn loopback_cross_origin_trusted() -> bool {
    cfg!(debug_assertions) || std::env::var("PS5UPLOAD_TRUST_LOOPBACK_ORIGIN").as_deref() == Ok("1")
}

fn browser_origin_allows_with(origin: &str, host: &str, trust_loopback_cross: bool) -> bool {
    let Some((origin_scheme, origin_rest)) = origin.split_once("://") else {
        return false;
    };
    let origin_authority = origin_rest.split('/').next().unwrap_or("");
    if host_guard::same_server(origin_scheme, origin_authority, host) {
        return true;
    }
    // Vite development serves the renderer on a different port, but both
    // sides are still loopback. Production web UI is same-origin.
    fn authority_name(authority: &str) -> &str {
        let name = if let Some(bracketed) = authority.strip_prefix('[') {
            bracketed.split(']').next().unwrap_or("")
        } else {
            authority.split(':').next().unwrap_or("")
        };
        name
    }
    fn loopback_name(authority: &str) -> bool {
        let name = authority_name(authority);
        name.eq_ignore_ascii_case("localhost") || name == "127.0.0.1" || name == "::1"
    }
    let origin_name = authority_name(origin_authority);
    let tauri_renderer = origin_name.eq_ignore_ascii_case("tauri.localhost")
        || ((origin_scheme.eq_ignore_ascii_case("tauri")
            || origin_scheme.eq_ignore_ascii_case("asset"))
            && origin_name.eq_ignore_ascii_case("localhost"));

    // Tauri's renderer is intentionally cross-origin from its localhost
    // sidecar (`http://tauri.localhost` / `tauri://localhost`). Browsers do
    // not let arbitrary pages forge Origin, so this preserves the native app
    // while foreign web origins remain denied. The loopback cross-port branch
    // (Vite dev) is gated by `trust_loopback_cross`: off in release, so a
    // relayed PS5 page cannot turn its loopback origin into engine-API access.
    tauri_renderer
        || (trust_loopback_cross && loopback_name(origin_authority) && loopback_name(host))
}

/// `/api/collection/games/<id>/cover`, one id segment: the Collection's read-only cover image.
fn is_collection_cover_path(path: &str) -> bool {
    path.strip_prefix("/api/collection/games/")
        .and_then(|rest| rest.strip_suffix("/cover"))
        .is_some_and(|id| !id.is_empty() && !id.contains('/'))
}

fn browser_request_allows(headers: &axum::http::HeaderMap, path: &str) -> bool {
    if path.starts_with("/pkg-host/") {
        return true;
    }
    let path = host_guard::strip_base(path);
    let cross_site = headers
        .get("sec-fetch-site")
        .and_then(|v| v.to_str().ok())
        .is_some_and(|v| v.eq_ignore_ascii_case("cross-site"));
    let Some(host) = headers.get("host").and_then(|v| v.to_str().ok()) else {
        return false;
    };
    let Some(origin) = headers.get("origin").and_then(|v| v.to_str().ok()) else {
        // Browser image subresources do not normally send Origin. Tauri's
        // renderer therefore reaches the loopback sidecar with
        // `Sec-Fetch-Site: cross-site`, `Sec-Fetch-Dest: image`, and a trusted
        // Referer. Permit that shape only for the two read-only cover routes;
        // keeping the path + destination checks narrow prevents a foreign
        // page from turning an embedded GET into access to another API route.
        // The Collection's covers are the same kind of read-only image.
        if cross_site
            && (matches!(path, "/api/ps5/app-icon" | "/api/ps5/game-icon")
                || is_collection_cover_path(path))
            && headers
                .get("sec-fetch-dest")
                .and_then(|v| v.to_str().ok())
                .is_some_and(|v| v.eq_ignore_ascii_case("image"))
        {
            return headers
                .get("referer")
                .and_then(|v| v.to_str().ok())
                .is_some_and(|referer| browser_origin_allows(referer, host));
        }
        // Other cross-site navigations and embedded GETs may also omit Origin
        // but still carry Fetch Metadata. Native/CLI clients carry neither.
        return !cross_site;
    };
    // A proxy that rewrites `Host` says what the browser asked for here. A cross-site page cannot
    // set this header without a preflight, and the preflight (without it) is refused above.
    browser_origin_allows(origin, host)
        || host_guard::first_forwarded(headers, "x-forwarded-host")
            .is_some_and(|forwarded| browser_origin_allows(origin, forwarded))
}

/// What to say to a refused browser request: both sides of the comparison, because the usual
/// cause is a reverse proxy that rewrites `Host` (nginx does by default), and nothing else in the
/// answer would point there.
fn cross_site_refusal(headers: &axum::http::HeaderMap) -> String {
    let shown = |name: &str| {
        headers.get(name).map(|v| {
            let text = v.to_str().unwrap_or("(unreadable)");
            text.chars().take(200).collect::<String>()
        })
    };
    let host = shown("host").unwrap_or_else(|| "(none)".to_string());
    match shown("origin") {
        Some(origin) => format!(
            "cross-site browser requests are not allowed: Origin {origin} does not match Host \
             {host}. Behind a reverse proxy, forward the Host header (nginx: proxy_set_header \
             Host $http_host)."
        ),
        None => format!(
            "cross-site browser requests are not allowed: the browser marked this request as \
             cross-site (Host {host})."
        ),
    }
}

async fn browser_origin_guard(req: Request, next: Next) -> impl IntoResponse {
    let path = api_errors::request_path(&req);
    if let Some(refused) = host_guard::refuse_host(req.headers(), &path) {
        return refused;
    }
    if host_guard::is_page_navigation(req.method(), req.headers(), &path)
        || browser_request_allows(req.headers(), &path)
    {
        return next.run(req).await.into_response();
    }
    stderr_quiet(&format!(
        "[ps5upload-engine] refusing cross-site browser request to {path}"
    ));
    (StatusCode::FORBIDDEN, cross_site_refusal(req.headers())).into_response()
}

/// Walk a directory and return `(total_bytes, planned_files)` — collects
/// rel_path + size
/// for each regular file so the UI can render per-file progress.
/// Errors silently skipped (matches the permissive walk elsewhere).
fn walk_plan(root: &std::path::Path, excludes: &[String]) -> (u64, Vec<PlannedFile>) {
    walk_plan_until(root, excludes, &AtomicBool::new(false))
}

/// [`walk_plan`] that ends at the next folder once `stop` is set (the job was stopped): what it
/// returns then is a part of the plan, for a caller that checks `stop` and goes no further. A
/// folder upload used to go on walking a large source to its end after Stop.
fn walk_plan_until(
    root: &std::path::Path,
    excludes: &[String],
    stop: &AtomicBool,
) -> (u64, Vec<PlannedFile>) {
    let mut stack = vec![root.to_path_buf()];
    let mut total = 0u64;
    let mut out = Vec::new();
    while let Some(dir) = stack.pop() {
        if stop.load(Ordering::Relaxed) {
            break;
        }
        let Ok(rd) = std::fs::read_dir(&dir) else {
            continue;
        };
        for entry in rd.flatten() {
            let Ok(ft) = entry.file_type() else { continue };
            let path = entry.path();
            if ft.is_dir() {
                stack.push(path);
            } else if ft.is_file() {
                // Relative to the source, as the transfer matches: a pattern naming a folder that
                // also occurs above it (`data`, `Games`) must not empty the plan.
                let rel = path.strip_prefix(root).unwrap_or(&path);
                if ps5upload_core::excludes::is_excluded_strings(rel, excludes) {
                    continue;
                }
                if let Ok(m) = entry.metadata() {
                    let size = m.len();
                    total += size;
                    let rel_str = rel
                        .to_string_lossy()
                        .replace(std::path::MAIN_SEPARATOR, "/");
                    out.push(PlannedFile {
                        rel_path: rel_str,
                        size,
                    });
                }
            }
        }
    }
    // Alphabetical order → stable rendering in the UI.
    out.sort_by(|a, b| a.rel_path.cmp(&b.rel_path));
    (total, out)
}

/// Whether `path` on a saved server is a folder. Only "not there" is no; a server that is off, refuses
/// the sign-in or shows another key says so, with what to do about it.
fn server_folder(
    fs: &dyn ps5upload_core::source_fs::SourceFs,
    path: &std::path::Path,
) -> Result<bool, String> {
    match fs.metadata(path) {
        Ok(m) => Ok(m.is_dir),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(false),
        Err(e) => Err(remote::api::with_hint(e.to_string())),
    }
}

/// `walk_plan` over any source (a saved server): one listing per folder, sizes from the listing.
/// A folder that cannot be listed fails the plan — over a network that is a dropped connection
/// or a permission problem, and skipping it would upload an incomplete game and call it done.
#[cfg(test)]
fn walk_plan_with(
    fs: &dyn ps5upload_core::source_fs::SourceFs,
    root: &std::path::Path,
    excludes: &[String],
) -> Result<(u64, Vec<PlannedFile>), String> {
    walk_plan_with_until(fs, root, excludes, &AtomicBool::new(false))
}

/// [`walk_plan_with`] that ends at the next folder once `stop` is set (see [`walk_plan_until`]).
fn walk_plan_with_until(
    fs: &dyn ps5upload_core::source_fs::SourceFs,
    root: &std::path::Path,
    excludes: &[String],
    stop: &AtomicBool,
) -> Result<(u64, Vec<PlannedFile>), String> {
    let mut stack = vec![root.to_path_buf()];
    let mut total = 0u64;
    let mut out = Vec::new();
    while let Some(dir) = stack.pop() {
        if stop.load(Ordering::Relaxed) {
            break;
        }
        let children = fs
            .read_dir(&dir)
            .map_err(|e| format!("could not list {}: {e}", dir.display()))?;
        for (path, is_dir) in children {
            if is_dir {
                stack.push(path);
                continue;
            }
            let rel = path.strip_prefix(root).unwrap_or(&path);
            if ps5upload_core::excludes::is_excluded_strings(rel, excludes) {
                continue;
            }
            let m = fs
                .metadata(&path)
                .map_err(|e| format!("could not read {}: {e}", path.display()))?;
            {
                total += m.len;
                out.push(PlannedFile {
                    rel_path: rel.to_string_lossy().replace('\\', "/"),
                    size: m.len,
                });
            }
        }
    }
    out.sort_by(|a, b| a.rel_path.cmp(&b.rel_path));
    Ok((total, out))
}

/// Spawn a 200 ms timer that republishes the Running job state with the
/// latest `bytes_sent` pulled from the shared progress counter the
/// transfer loop is incrementing. Returns the stop flag — caller sets
/// it to `true` **before** writing Done/Failed so a stale Running
/// update can't race past the terminal state. The timer exits promptly
/// once it sees the flag.
/// Sidecar data the ticker republishes each tick so Running state is
/// stable across polls — UI only has to read the latest snapshot.
///
/// Intentionally does NOT carry `files: Vec<PlannedFile>`. The handler
/// writes the files list once on the initial Running set_job; the
/// ticker then only updates the scalar counters, preserving whatever
/// files list the handler stored. The snapshot it broadcasts carries
/// only the list's length (`files_count`), and is serialized under the
/// lock instead of cloning the job, so a tick stays O(1) in the file
/// count.
#[derive(Clone)]
struct TickerContext {
    started_at_ms: u64,
    total_bytes: u64,
    /// Transfers such as SMB staging discover their total only after an
    /// asynchronous preparation phase. When present, this atomic becomes the
    /// authoritative denominator and prevents a ticker created with total=0
    /// from overwriting the later real total.
    dynamic_total_bytes: Option<Arc<AtomicU64>>,
    skipped_files: u64,
    skipped_bytes: u64,
}

// Eight parameters reflects the actual lifecycle data this ticker
// needs to broadcast and the four progress sinks it reads. Bundling
// them into a struct would just move the surface area without
// reducing it. Allow rather than restructure.
#[allow(clippy::too_many_arguments)]
fn spawn_progress_ticker(
    jobs: Arc<Mutex<HashMap<Uuid, JobState>>>,
    events_tx: broadcast::Sender<String>,
    job_id: Uuid,
    ctx: TickerContext,
    progress: Arc<AtomicU64>,
    progress_files: Arc<AtomicU64>,
    // P3 / v2.18.0: apply-phase counters fed by the engine's
    // commit-wait loop reading APPLY_PROGRESS frames from the
    // payload. Same Arc<AtomicU64> pattern as the existing pre-
    // commit counters so the ticker can read both with one
    // Relaxed load each. Optional because single-file paths
    // don't allocate these.
    progress_files_finalized: Arc<AtomicU64>,
    progress_bytes_finalized: Arc<AtomicU64>,
) -> Arc<AtomicBool> {
    let stop = Arc::new(AtomicBool::new(false));
    let stop_for_tick = Arc::clone(&stop);
    tokio::spawn(async move {
        let mut interval = tokio::time::interval(Duration::from_millis(200));
        interval.tick().await; // consume the immediate first tick
        let mut last_bytes = u64::MAX; // forces a broadcast on the first real tick
        let mut last_files = u64::MAX;
        let mut last_ff = u64::MAX;
        let mut last_bf = u64::MAX;
        let mut last_total = u64::MAX;
        loop {
            interval.tick().await;
            // `Acquire` pairs with the `Release` store in
            // `TickerStopGuard::drop` (which fires when the
            // spawn_blocking closure ends, success or panic). On ARM
            // (Apple Silicon dev, AArch64 Linux CI), a plain `Relaxed`
            // store isn't guaranteed to be observed by this load
            // before the handler's subsequent `set_job(Done/Failed)`
            // completes. Without the pair, the ticker could wake
            // after the store but read stop=false from its own cache
            // and race past the guard into a Running write that
            // clobbers Done. On x86 TSO this never manifests; on
            // Apple Silicon single-file uploads completing in < 200
            // ms can trip it.
            if stop_for_tick.load(Ordering::Acquire) {
                break;
            }
            // Clamp to the known total: the progress counter is CUMULATIVE
            // bytes pushed, so a resume-on-drop (which re-sends from the last
            // durable offset) makes it climb PAST the file size — the UI then
            // showed "36 GiB / 24.6 GiB". A progress counter can't meaningfully
            // exceed the target, so cap it (when the total is known); the bar
            // pins at 100% instead of overshooting. Dedup below then also sees
            // a steady value once capped, so it stops emitting noise ticks.
            let total_bytes = ctx
                .dynamic_total_bytes
                .as_ref()
                .map_or(ctx.total_bytes, |total| total.load(Ordering::Acquire));
            let raw_bytes = progress.load(Ordering::Relaxed);
            let bytes_sent = if total_bytes > 0 {
                raw_bytes.min(total_bytes)
            } else {
                raw_bytes
            };
            let files_processing = progress_files.load(Ordering::Relaxed);
            let files_finalized = progress_files_finalized.load(Ordering::Relaxed);
            let bytes_finalized = progress_bytes_finalized.load(Ordering::Relaxed);
            // Skip the HashMap mutation + SSE broadcast when NONE
            // of the counters have moved. Same rationale as the
            // pre-2.18 path: avoid per-tick allocation + SSE
            // serialization when nothing changed. Apply-phase
            // counters added here keep us broadcasting during the
            // post-100% finalize window where bytes_sent and
            // files_processing have stopped but files_finalized is
            // ticking up — exactly the case that motivated P3.
            if bytes_sent == last_bytes
                && files_processing == last_files
                && files_finalized == last_ff
                && bytes_finalized == last_bf
                && total_bytes == last_total
            {
                continue;
            }
            last_bytes = bytes_sent;
            last_files = files_processing;
            last_ff = files_finalized;
            last_bf = bytes_finalized;
            last_total = total_bytes;
            // Mutate in place so the handler's initial `files` list is
            // preserved across ticks — we no longer carry it in the ctx.
            let still_running = {
                // Poison-safe: a panic in any other lock holder must not
                // cascade through every subsequent ticker spawn. Same
                // pattern as engine_log.rs::record — the contained
                // HashMap is safe to read/mutate even after a partial
                // mutation.
                let mut g = jobs.lock().unwrap_or_else(|e| e.into_inner());
                match g.get_mut(&job_id) {
                    Some(JobState::Running {
                        bytes_sent: b,
                        total_bytes: t,
                        started_at_ms: s,
                        skipped_files: sf,
                        skipped_bytes: sb,
                        files_processing: fp,
                        files_finalized: ff,
                        bytes_finalized: bf,
                        ..
                    }) => {
                        *b = bytes_sent;
                        *t = total_bytes;
                        *s = ctx.started_at_ms;
                        *sf = ctx.skipped_files;
                        *sb = ctx.skipped_bytes;
                        *fp = files_processing;
                        *ff = files_finalized;
                        *bf = bytes_finalized;
                        // Nobody listening: skip building the event.
                        // Serialize from the reference (no clone of the
                        // job); `files` serializes as a count. Sent while
                        // the lock is held, so it can never follow the
                        // terminal event `set_job` sends under the same lock.
                        if event_bus::tick_wanted(&events_tx) {
                            if let Some(state) = g.get(&job_id).map(|st| serde_json::json!(st)) {
                                let msg = serde_json::json!({ "job_id": job_id.to_string(), "job": with_live_notes(job_id, state) });
                                let _ = events_tx.send(msg.to_string());
                            }
                        }
                        true
                    }
                    // Job moved to terminal state (Done/Failed) — stop
                    // ticking to avoid writing over the terminal record.
                    _ => false,
                }
            };
            if !still_running {
                break;
            }
        }
    });
    stop
}

/// `(skipped files, skipped bytes, files sent)` from an AVA1 commit ack, when it has them.
fn ava1_skip_counts(ack: &str) -> Option<(u64, u64, u64)> {
    let v: serde_json::Value = serde_json::from_str(ack).ok()?;
    Some((
        v["skipped_files"].as_u64()?,
        v["skipped_bytes"].as_u64()?,
        v["files_sent"].as_u64()?,
    ))
}

/// While an AVA1 skip-existing job reads the whole source up front (the `verify` policy),
/// shows it as a "verify" stage with the bytes hashed so far. The upload bar itself stays
/// at 0 meanwhile; the existing Upload screen does not render `stage`, so this is carried
/// in the job snapshot for any client that wants it. Ends when hashing completes or `stop`.
fn spawn_verify_stage(
    jobs: Arc<Mutex<HashMap<Uuid, JobState>>>,
    events_tx: broadcast::Sender<String>,
    job_id: Uuid,
    hashed: Arc<AtomicU64>,
    total: u64,
    stop: Arc<AtomicBool>,
) {
    tokio::spawn(async move {
        let mut last = u64::MAX;
        loop {
            tokio::time::sleep(Duration::from_millis(200)).await;
            if stop.load(Ordering::Acquire) {
                break;
            }
            let done = hashed.load(Ordering::Relaxed).min(total);
            if done == last {
                continue;
            }
            last = done;
            let finished = done >= total;
            let snapshot = {
                let mut g = jobs.lock().unwrap_or_else(|e| e.into_inner());
                match g.get_mut(&job_id) {
                    Some(JobState::Running { stage, .. }) => {
                        *stage = (!finished).then(|| JobStage {
                            id: "verify".into(),
                            index: 1,
                            count: 2,
                            done,
                            total,
                        });
                        g.get(&job_id).map(|st| serde_json::json!(st))
                    }
                    _ => None,
                }
            };
            let Some(state) = snapshot else { break };
            if event_bus::tick_wanted(&events_tx) {
                let msg = serde_json::json!({ "job_id": job_id.to_string(), "job": with_live_notes(job_id, state) });
                let _ = events_tx.send(msg.to_string());
            }
            if finished {
                break;
            }
        }
    });
}

/// RAII guard that flips the ticker's stop flag when dropped, so a
/// panic between `spawn_progress_ticker` and the handler's manual
/// `stop_ticker.store(true)` doesn't leak the spawned tokio task
/// forever (the ticker would otherwise loop every 200 ms forever,
/// dirtying job state for a job that's gone).
///
/// Usage:
///   let stop = spawn_progress_ticker(...);
///   let _stop_guard = TickerStopGuard::new(stop);
///   // ... transfer work that may panic ...
///   // _stop_guard's Drop fires regardless of success/panic path.
struct TickerStopGuard(Arc<AtomicBool>);

impl TickerStopGuard {
    fn new(stop: Arc<AtomicBool>) -> Self {
        TickerStopGuard(stop)
    }
}

impl Drop for TickerStopGuard {
    fn drop(&mut self) {
        // Release ordering matches the Acquire in the ticker's stop
        // check (see comment at the load site). On Apple Silicon
        // a Relaxed store here would not be guaranteed to be
        // observed before the panic-unwind unmounts subsequent
        // shared state.
        self.0.store(true, Ordering::Release);
    }
}

/// RAII guard that transitions a job to Failed on Drop unless the
/// caller explicitly calls `mark_succeeded()` first.
///
/// Without this, a panic inside a `spawn_blocking` transfer closure
/// (e.g. an unwrap on a None deep inside the path-resumable core)
/// would leave the job map record stuck on `Running` forever — the
/// Tauri client would poll the job status and see Running with a
/// frozen `bytes_sent` counter, with no terminal transition to give
/// the UI a clear failure to surface. The TickerStopGuard handles
/// the *ticker* leak; this guard handles the *job state* leak.
///
/// Lock acquisition uses the same poison-safe pattern as elsewhere
/// (set_job → jobs.lock().unwrap_or_else(...)) so a Drop running
/// during panic-unwind doesn't double-panic on a poisoned mutex.
///
/// Usage:
///   let mut fail_guard = JobFailOnDropGuard::new(...);
///   let _stop_guard = TickerStopGuard::new(stop_ticker);
///   // ... work that may panic ...
///   match result { ... set_job(Done|Failed) ... };
///   fail_guard.mark_succeeded();   // <-- only after explicit set_job
struct JobFailOnDropGuard {
    jobs: Arc<Mutex<HashMap<Uuid, JobState>>>,
    events_tx: broadcast::Sender<String>,
    job_id: Uuid,
    started_at_ms: u64,
    succeeded: bool,
}

impl JobFailOnDropGuard {
    fn new(
        jobs: Arc<Mutex<HashMap<Uuid, JobState>>>,
        events_tx: broadcast::Sender<String>,
        job_id: Uuid,
        started_at_ms: u64,
    ) -> Self {
        JobFailOnDropGuard {
            jobs,
            events_tx,
            job_id,
            started_at_ms,
            succeeded: false,
        }
    }

    fn mark_succeeded(&mut self) {
        self.succeeded = true;
    }
}

impl Drop for JobFailOnDropGuard {
    fn drop(&mut self) {
        if self.succeeded {
            return;
        }
        let completed_at_ms = now_ms();
        set_job(
            &self.jobs,
            &self.events_tx,
            self.job_id,
            JobState::Failed {
                started_at_ms: self.started_at_ms,
                completed_at_ms,
                elapsed_ms: completed_at_ms.saturating_sub(self.started_at_ms),
                // Generic message — the actual panic payload is
                // already on stderr via Tokio's default panic
                // handler. Surfacing the full panic message here
                // would require std::panic::catch_unwind around the
                // whole closure, which adds complexity for marginal
                // user-facing benefit.
                error: "engine task panicked (see engine logs)".to_string(),
                error_reason: None,
                error_detail: None,
                error_console: None,
                error_space: None,
            },
        );
    }
}

#[derive(Clone)]
pub(crate) struct AppState {
    jobs: Arc<Mutex<HashMap<Uuid, JobState>>>,
    default_ps5_addr: String,
    events_tx: broadcast::Sender<String>,
}

/// Process-global cancel registry: maps a transfer `job_id` to the
/// `Arc<AtomicBool>` its `TransferConfig::cancel` watches. A transfer registers
/// its flag here (inside the spawn_blocking closure, which has the `job_id`),
/// and `POST /api/jobs/{id}/cancel` flips it — the core then aborts at its next
/// shard boundary with `transfer_cancelled`, leaving the partial tx resumable
/// (same as a dropped connection). A static avoids threading `AppState` into
/// the blocking transfer closures (which only capture `job_id`).
///
/// Self-pruning: the transfer thread holds the only strong `Arc` clone; the
/// registry keeps a `Weak`. When the transfer finishes, the `Arc` drops and
/// the `Weak` upgrades to `None` — so `register` can prune dead entries
/// without the `Arc::strong_count` race (strong_count is not synchronization-
/// safe and could prune a still-running transfer if the count transiently
/// dipped between retain and insert).
fn cancel_registry() -> &'static Mutex<HashMap<Uuid, Weak<AtomicBool>>> {
    static REG: OnceLock<Mutex<HashMap<Uuid, Weak<AtomicBool>>>> = OnceLock::new();
    REG.get_or_init(|| Mutex::new(HashMap::new()))
}

/// Live notes of running AVA1 jobs, weakly held: the transfer's config owns the `Arc`, so the
/// entry dies with the transfer and a finished job never reports stale notes.
fn live_registry() -> &'static Mutex<HashMap<Uuid, Weak<ps5upload_core::transfer::LiveNotes>>> {
    static REG: OnceLock<Mutex<HashMap<Uuid, Weak<ps5upload_core::transfer::LiveNotes>>>> =
        OnceLock::new();
    REG.get_or_init(|| Mutex::new(HashMap::new()))
}

/// The live notes for `job_id` (to thread into `TransferConfig::progress_live`).
pub(crate) fn live_notes_for(job_id: Uuid) -> Arc<ps5upload_core::transfer::LiveNotes> {
    let notes = Arc::new(ps5upload_core::transfer::LiveNotes::default());
    // Held until the job ends: the telemetry record reads them then (review 009 #4).
    telemetry::hold_notes(job_id, notes.clone());
    let mut g = live_registry().lock().unwrap_or_else(|e| e.into_inner());
    g.retain(|_, v| v.strong_count() > 0);
    g.insert(job_id, Arc::downgrade(&notes));
    notes
}

/// Threads `job_id`'s live notes into `cfg`, with the counter the transfer writes the bytes
/// a resume found already on the console into (served as `resumed_bytes`).
fn attach_live_notes(cfg: &mut TransferConfig, job_id: Uuid) {
    let notes = live_notes_for(job_id);
    cfg.progress_bytes_resumed = Some(notes.resumed_bytes.clone());
    cfg.progress_live = Some(notes);
}

/// Adds a running job's live notes to its snapshot JSON: `phase` (`"skipping"` with
/// `skip_done_bytes` / `skip_total_bytes`), `bottleneck` (AVA1's word), `settling`,
/// `reading_folder` (a folder download: the console still goes through the folder),
/// `saving` (a download: this computer makes the files that have arrived permanent, with
/// `save_files_left` of `save_files_total`), `verifying` (the console reads its last large files
/// back, #783), `link` (`usb` with
/// `link_mbps`, or `console`: which of the console's links the job's session went through, only
/// for a console that has reported a USB Ethernet adapter) and, once the console has
/// every byte, `all_sent_ms` / `console_quiet_ms` (#873). Fields
/// that do not apply are absent, so the client shows nothing for them. A snapshot that is not
/// `running` is returned as it is.
pub(crate) fn merge_live_notes(
    notes: Option<&ps5upload_core::transfer::LiveNotes>,
    mut v: serde_json::Value,
) -> serde_json::Value {
    use std::sync::atomic::Ordering::Relaxed;
    let (Some(n), Some(o)) = (notes, v.as_object_mut()) else {
        return v;
    };
    if o.get("status").and_then(|s| s.as_str()) != Some("running") {
        return v;
    }
    if n.phase.load(Relaxed) == ps5upload_core::transfer::LIVE_PHASE_SKIPPING {
        o.insert("phase".into(), "skipping".into());
        o.insert(
            "skip_done_bytes".into(),
            n.skip_done_bytes.load(Relaxed).into(),
        );
        o.insert(
            "skip_total_bytes".into(),
            n.skip_total_bytes.load(Relaxed).into(),
        );
    }
    if n.phase.load(Relaxed) == ps5upload_core::transfer::LIVE_PHASE_MEASURING {
        o.insert("phase".into(), "measuring".into());
        o.insert(
            "measure_done_bytes".into(),
            n.skip_done_bytes.load(Relaxed).into(),
        );
    }
    // A compressed tar is decoded once to list its files before any is sent: how much of the
    // archive file has been read.
    if n.phase.load(Relaxed) == ps5upload_core::transfer::LIVE_PHASE_LISTING {
        o.insert("phase".into(), "listing".into());
        o.insert(
            "listing_done_bytes".into(),
            n.skip_done_bytes.load(Relaxed).into(),
        );
        o.insert(
            "listing_total_bytes".into(),
            n.skip_total_bytes.load(Relaxed).into(),
        );
    }
    // What the console already held when the job first opened (a resume). `bytes_sent`
    // counts it, so a client takes it off for this run's speed and time left.
    let resumed = n.resumed_bytes.load(std::sync::atomic::Ordering::Acquire);
    if resumed > 0 {
        o.insert("resumed_bytes".into(), resumed.into());
    }
    // Data damaged on the way: said while the upload runs, since checking the network or the
    // computer's memory helps the rest of it.
    for (key, count) in [
        ("damaged_blocks", &n.damaged_blocks),
        ("files_restarted", &n.files_restarted),
    ] {
        let count = count.load(Relaxed);
        if count > 0 {
            o.insert(key.into(), count.into());
        }
    }
    let bn = n.bottleneck.load(Relaxed);
    if bn != 0 {
        o.insert(
            "bottleneck".into(),
            ps5upload_ava1::progress::bottleneck_name(bn).into(),
        );
    }
    match n.route.load(Relaxed) {
        ps5upload_core::transfer::LIVE_ROUTE_DIRECT => {
            o.insert("route".into(), "direct".into());
        }
        ps5upload_core::transfer::LIVE_ROUTE_RELAY => {
            o.insert("route".into(), "relay".into());
            if let Some(why) = n
                .route_reason
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .clone()
            {
                o.insert("route_reason".into(), why.into());
            }
        }
        _ => {}
    }
    // Which of the console's links the job's session went through, only for a console that
    // has reported a USB Ethernet adapter: `usb` with its speed, or `console` (its own address).
    match n.link.load(Relaxed) {
        ps5upload_core::transfer::LIVE_LINK_USB => {
            o.insert("link".into(), "usb".into());
            o.insert("link_mbps".into(), n.link_mbps.load(Relaxed).into());
        }
        ps5upload_core::transfer::LIVE_LINK_CONSOLE => {
            o.insert("link".into(), "console".into());
        }
        _ => {}
    }
    if n.reading_folder.load(Relaxed) {
        o.insert("reading_folder".into(), true.into());
    }
    if let Some((left, total)) = n.saving_now() {
        o.insert("saving".into(), true.into());
        o.insert("save_files_left".into(), left.into());
        o.insert("save_files_total".into(), total.into());
    }
    if n.settling.load(Relaxed) {
        o.insert("settling".into(), true.into());
        // How many files the console still has to make permanent, and the most it had: the
        // client turns the fall of the first into "N of M" and a time left.
        let left = n.unswept.load(Relaxed);
        let peak = n.unswept_peak.load(Relaxed).max(left);
        o.insert("settle_files_left".into(), left.into());
        o.insert("settle_files_total".into(), peak.into());
    }
    // Every byte is on the console and it is reading the last large files back (#783).
    if n.verifying.load(Relaxed) && !n.settling.load(Relaxed) {
        o.insert("verifying".into(), true.into());
        // How much it has left to read back, of the most it had (#873): absent from a helper
        // that does not say, so the row shows no figures.
        let total = n.verify_total_bytes.load(Relaxed);
        if total > 0 {
            let left = n.verify_left_bytes.load(Relaxed).min(total);
            o.insert("verify_left_bytes".into(), left.into());
            o.insert("verify_total_bytes".into(), total.into());
        }
    }
    // The stretch after the last byte (#873): how long ago the console acknowledged it, and
    // how long since it last confirmed anything new. A client tells a console that is getting
    // on with it (the second stays small) from one that has gone quiet (it grows).
    let all_sent_ms = n.all_sent_ms.load(Relaxed);
    if all_sent_ms > 0 {
        o.insert("all_sent_ms".into(), all_sent_ms.into());
        o.insert(
            "console_quiet_ms".into(),
            n.console_quiet_ms.load(Relaxed).into(),
        );
    }
    v
}

/// `merge_live_notes` for a job id looked up in the registry.
pub(crate) fn with_live_notes(job_id: Uuid, v: serde_json::Value) -> serde_json::Value {
    let notes = live_registry()
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .get(&job_id)
        .and_then(|w| w.upgrade());
    merge_pause(job_id, merge_live_notes(notes.as_deref(), v))
}

/// A running Workshop job's pause state: `pausable`, `paused` and `paused_ms` (all its paused
/// time so far, so a client leaves it out of speed and time left). Other jobs are unchanged.
fn merge_pause(job_id: Uuid, mut v: serde_json::Value) -> serde_json::Value {
    let running = v.get("status").and_then(|s| s.as_str()) == Some("running");
    let Some(flag) = running.then(|| cancel_flag(job_id)).flatten() else {
        return v;
    };
    if let (Some(st), Some(o)) = (ps5upload_fpkg::workshop::status(&flag), v.as_object_mut()) {
        o.insert("pausable".into(), true.into());
        o.insert("paused".into(), st.paused.into());
        o.insert("paused_ms".into(), st.paused_ms.into());
    }
    v
}

/// [`register_transfer_cancel`] for a Workshop job (a conversion or an extraction on this
/// computer): the same flag, which `POST /api/jobs/{id}/pause` can also hold (#631).
pub(crate) fn register_workshop_job(job_id: Uuid) -> Arc<AtomicBool> {
    let flag = register_transfer_cancel(job_id);
    ps5upload_fpkg::workshop::register(&flag);
    flag
}

fn cancel_flag(job_id: Uuid) -> Option<Arc<AtomicBool>> {
    cancel_registry()
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .get(&job_id)
        .and_then(Weak::upgrade)
}

/// How asking a job to pause or go on ended.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum JobPause {
    Done,
    /// There is no running job by that id.
    NotRunning,
    /// There is, and it is not one that can wait (only a Workshop job's workers can).
    NotPausable,
}

/// Pause or resume a running Workshop job.
pub(crate) fn set_job_paused(job_id: Uuid, paused: bool) -> JobPause {
    match cancel_flag(job_id) {
        None => JobPause::NotRunning,
        Some(f) if ps5upload_fpkg::workshop::set_paused(&f, paused) => JobPause::Done,
        Some(_) => JobPause::NotPausable,
    }
}

/// Register a fresh cancel flag for `job_id` and return it to thread into
/// `TransferConfig::cancel`. Prunes flags whose transfer has finished.
pub(crate) fn register_transfer_cancel(job_id: Uuid) -> Arc<AtomicBool> {
    let flag = Arc::new(AtomicBool::new(false));
    let mut g = cancel_registry().lock().unwrap_or_else(|e| e.into_inner());
    g.retain(|_, v| v.strong_count() > 0);
    g.insert(job_id, Arc::downgrade(&flag));
    flag
}

/// Flip a job's cancel flag if it's registered (i.e. still running). Returns
/// true if a flag was found. Idempotent.
fn signal_transfer_cancel(job_id: Uuid) -> bool {
    let g = cancel_registry().lock().unwrap_or_else(|e| e.into_inner());
    match g.get(&job_id) {
        Some(weak) => match weak.upgrade() {
            Some(flag) => {
                flag.store(true, Ordering::Relaxed);
                // A paused Workshop job wakes to see it.
                ps5upload_fpkg::workshop::wake(&flag);
                stopped_jobs()
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .insert(job_id);
                true
            }
            None => false,
        },
        None => false,
    }
}

/// The `error_reason` of a job that was stopped rather than failed: the one way a job's end says
/// "cancelled" ([`stopped_reason`], [`job_failed_from_err`]). Readers (the queue, Tasks) take it,
/// and the older words beside it ([`is_cancelled_end`]).
pub(crate) const CANCELLED_REASON: &str = "cancelled";

/// Whether a failed job's snapshot fields say it was stopped: its `error_reason` (the typed
/// answer), or, from a job recorded before that was set, its `error` as the transfer words it.
pub(crate) fn is_cancelled_end(error_reason: Option<&str>, error: Option<&str>) -> bool {
    matches!(error_reason, Some(CANCELLED_REASON | "transfer_cancelled"))
        || matches!(error, Some("transfer_cancelled" | "cancelled"))
}

/// Jobs a Stop was sent to and that have not ended yet: their failure is a stop, said on the wire
/// as `error_reason: "cancelled"` ([`stopped_reason`]).
fn stopped_jobs() -> &'static Mutex<std::collections::HashSet<Uuid>> {
    static SET: OnceLock<Mutex<std::collections::HashSet<Uuid>>> = OnceLock::new();
    SET.get_or_init(Default::default)
}

/// A job that ends failed after the user stopped it ends with `error_reason: "cancelled"`, unless
/// it already names a reason (a transfer's own `transfer_cancelled`): there is no "stopped" job
/// state, and a builder's "cancelled; nothing was written" read as a failure in Tasks, the API
/// and MCP. A terminal state takes the job off the stopped list.
fn stopped_reason(job_id: Uuid, state: &mut JobState) {
    if !matches!(state, JobState::Done { .. } | JobState::Failed { .. }) {
        return;
    }
    let stopped = stopped_jobs()
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .remove(&job_id);
    if let JobState::Failed { error_reason, .. } = state {
        if stopped && error_reason.is_none() {
            *error_reason = Some(CANCELLED_REASON.into());
        }
    }
}

#[cfg(test)]
mod stopped_tests {
    use super::*;

    fn failed(reason: Option<&str>) -> JobState {
        JobState::Failed {
            started_at_ms: 1,
            completed_at_ms: 2,
            elapsed_ms: 1,
            error: "cancelled; nothing was written".into(),
            error_reason: reason.map(str::to_string),
            error_detail: None,
            error_console: None,
            error_space: None,
        }
    }

    fn reason(s: &JobState) -> Option<String> {
        match s {
            JobState::Failed { error_reason, .. } => error_reason.clone(),
            _ => None,
        }
    }

    /// A job the user stopped ends with `error_reason: "cancelled"` (Tasks, the API and MCP say
    /// Stopped); one nobody stopped, or one that names its own reason, keeps what it had.
    #[test]
    fn a_stopped_job_says_so_on_the_wire() {
        let id = Uuid::new_v4();
        let flag = register_workshop_job(id);
        assert!(signal_transfer_cancel(id));
        let mut s = failed(None);
        stopped_reason(id, &mut s);
        assert_eq!(reason(&s).as_deref(), Some("cancelled"));
        // Once: the job is off the list after its end.
        let mut again = failed(None);
        stopped_reason(id, &mut again);
        assert_eq!(reason(&again), None);
        drop(flag);

        let other = Uuid::new_v4();
        let _flag = register_transfer_cancel(other);
        let mut s = failed(None);
        stopped_reason(other, &mut s);
        assert_eq!(reason(&s), None, "nobody stopped it");
        assert!(signal_transfer_cancel(other));
        let mut s = failed(Some("transfer_cancelled"));
        stopped_reason(other, &mut s);
        assert_eq!(reason(&s).as_deref(), Some("transfer_cancelled"));
    }
}

/// Cap on the jobs map. Without a bound the engine would accumulate
/// every Done/Failed record forever, leaking ~100 B per completed
/// upload. 256 is enough for any realistic session history while
/// keeping the footprint bounded (~25 KB worst case including the
/// Vec<PlannedFile> children). Running jobs are never evicted — only
/// terminal states (Done/Failed) are dropped to make room.
const JOBS_MAP_CAP: usize = 256;

fn evict_oldest_terminal(jobs: &mut HashMap<Uuid, JobState>) {
    // Find the terminal entry with the smallest started_at_ms. If
    // the map is full of Running jobs (shouldn't normally happen),
    // do nothing — we'd rather briefly exceed the cap than drop a
    // live transfer's status.
    let victim = jobs
        .iter()
        .filter_map(|(id, s)| match s {
            JobState::Done { started_at_ms, .. } | JobState::Failed { started_at_ms, .. } => {
                Some((*id, *started_at_ms))
            }
            _ => None,
        })
        .min_by_key(|(_, t)| *t)
        .map(|(id, _)| id);
    if let Some(id) = victim {
        jobs.remove(&id);
    }
}

impl JobState {
    pub(crate) fn started_at_ms(&self) -> u64 {
        match self {
            JobState::Running { started_at_ms, .. }
            | JobState::Done { started_at_ms, .. }
            | JobState::Failed { started_at_ms, .. } => *started_at_ms,
        }
    }
}

/// Update a job's state and broadcast the change over SSE.
pub(crate) fn set_job(
    jobs: &Arc<Mutex<HashMap<Uuid, JobState>>>,
    events_tx: &broadcast::Sender<String>,
    job_id: Uuid,
    mut state: JobState,
) {
    stopped_reason(job_id, &mut state);
    // Serialized before the move into the map, so the (possibly long) file
    // list is never cloned; it serializes as a count.
    let terminal = matches!(state, JobState::Done { .. } | JobState::Failed { .. });
    let json = serde_json::json!(state);
    {
        let mut g = jobs.lock().unwrap_or_else(|e| e.into_inner());
        if !g.contains_key(&job_id) && g.len() >= JOBS_MAP_CAP {
            evict_oldest_terminal(&mut g);
        }
        g.insert(job_id, state);
        // Sent under the lock, as the progress ticker does: a ticker's "running" can then
        // never reach a client after this "done". Sent whoever listens: `/api/jobs?since_seq=`
        // numbers a job by its changes.
        {
            let msg = serde_json::json!({ "job_id": job_id.to_string(), "job": with_live_notes(job_id, json.clone()) });
            let _ = events_tx.send(msg.to_string());
        }
    }
    // A job's end at info (what a report needs), every other change at trace (a ticker updates a
    // running job often). Only its state, reason and counters: never the file list.
    let field = |k: &str| json.get(k).cloned().unwrap_or(serde_json::Value::Null);
    if terminal {
        log_at!(
            Info,
            "transfer",
            "job {job_id}: {} after {} ms: reason {} error {} bytes {} files {}",
            field("status"),
            field("elapsed_ms"),
            field("error_reason"),
            field("error"),
            field("bytes_sent"),
            field("files_sent")
        );
    } else {
        log_at!(
            Trace,
            "transfer",
            "job {job_id}: {} bytes {} of {}",
            field("status"),
            field("bytes_sent"),
            field("total_bytes")
        );
    }
    if terminal {
        activity::transfer_ended(&job_id.to_string(), &json);
        telemetry::on_state(job_id, &json);
        if let Some(e) = job_event(&job_id.to_string(), &json) {
            ps5upload_core::events::emit_event(e);
        }
    }
}

/// The journal event for a job that reached a terminal state (bug-report spec §1.2); `None`
/// for any other state.
pub(crate) fn job_event(
    job_id: &str,
    st: &serde_json::Value,
) -> Option<ps5upload_core::events::Event> {
    use ps5upload_core::events::{Cat, Event, Level};
    let console = st.get("error_console").and_then(|v| v.as_str());
    match st.get("status")?.as_str()? {
        "done" => Some(Event::new(
            Cat::Transfer,
            Level::Info,
            "job_done",
            console,
            format!("job {job_id} done"),
            None,
        )),
        "failed" => {
            let err = st
                .get("error")
                .and_then(|v| v.as_str())
                .unwrap_or("unknown error");
            Some(Event::new(
                Cat::Transfer,
                Level::Error,
                "job_failed",
                console,
                format!("job {job_id} failed: {err}"),
                Some(serde_json::json!({
                    "reason": st.get("error_reason"),
                    "elapsed_ms": st.get("elapsed_ms"),
                })),
            ))
        }
        _ => None,
    }
}

pub(crate) fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_millis() as u64)
        .unwrap_or(0)
}

/// The synchronous form of [`fail_job_unless_console_ready`] for the routes that answer with
/// an error text instead of a job: the same token and message, `helper_not_ava1: <message>` or
/// `not_paired: <message>`, which the client matches on. Blocking.
fn require_console_ready(addr: &str) -> anyhow::Result<()> {
    ps5upload_ava1::console::require_ava1(addr)
        .map_err(|f| anyhow::anyhow!("{}: {}", f.reason, f.detail))
}

/// Fails the job when the console cannot be used over AVA1: nothing listening or an older
/// helper (`helper_not_ava1`), or not paired yet (`not_paired`). There is no other transport to
/// fall back to, so this runs first, before any preflight. Blocking. `true` = the job was failed.
fn fail_job_unless_console_ready(
    jobs: &Arc<Mutex<HashMap<Uuid, JobState>>>,
    events_tx: &broadcast::Sender<String>,
    job_id: Uuid,
    started_at_ms: u64,
    addr: &str,
) -> bool {
    match ps5upload_ava1::console::require_for_job(addr) {
        Ok(()) => false,
        Err(failure) => {
            let completed_at_ms = now_ms();
            set_job(
                jobs,
                events_tx,
                job_id,
                job_failed_from_err(
                    started_at_ms,
                    completed_at_ms,
                    // Names the console: the client opens THAT console's pairing dialog.
                    &anyhow::Error::from(ps5upload_ava1::upload::ConsoleFailure::on(addr, failure)),
                ),
            );
            true
        }
    }
}

/// Both consoles of a PS5-to-PS5 copy must be usable over AVA1 before any work starts;
/// the first one that is not names itself in the failure. `check` is the readiness probe
/// (the real one is `console::require_ava1`).
fn relay_preflight(
    from: &str,
    to: &str,
    check: impl Fn(&str) -> Result<(), ps5upload_ava1::upload::UploadFailure>,
) -> Result<(), ps5upload_ava1::upload::ConsoleFailure> {
    for console in [from, to] {
        check(console).map_err(|f| ps5upload_ava1::upload::ConsoleFailure::on(console, f))?;
    }
    Ok(())
}

// ─── Request / response types ─────────────────────────────────────────────────

#[derive(Deserialize)]
struct TransferFileReq {
    #[serde(alias = "console", alias = "host")]
    addr: Option<String>,
    tx_id: Option<String>,
    dest: String,
    src: String,
    /// Per-job bandwidth cap in MB/s. None = use the engine's
    /// default (env-var-controlled). 0 also = no cap.
    #[serde(default)]
    bandwidth_cap_mbps: Option<f64>,
}

#[derive(Deserialize)]
struct TransferDirReq {
    #[serde(alias = "console", alias = "host")]
    addr: Option<String>,
    tx_id: Option<String>,
    dest_root: String,
    src_dir: String,
    #[serde(default)]
    excludes: Vec<String>,
    #[serde(default)]
    bandwidth_cap_mbps: Option<f64>,
    /// "fast" | "safe": skip files the console already has (the Resume strategy).
    /// Honoured on AVA1 consoles, where the receiver decides; `/api/transfer/dir-reconcile`
    /// sets it when it hands a job to this handler.
    #[serde(default)]
    skip_existing: Option<String>,
    /// The folder was downloaded with `escape_names`: each file goes to the console under the
    /// exact name its kept name stands for (`ps5upload_core::host_names`, #729).
    #[serde(default)]
    unescape_names: bool,
    /// Takes up the console's unfinished upload `tx_id` from `src_dir`, which may be another
    /// folder than the one it started from (#1120, `GET /api/transfer/unfinished`): the files
    /// must have the same paths and sizes, each is hashed here, and the console keeps only what
    /// matches. `dest_root` is ignored: the upload goes where it was going.
    #[serde(default)]
    recover: bool,
}

/// Upload a `.zip`'s contents, decompressing on the host so files land
/// already extracted on the PS5. Same shape as `TransferDirReq` but the
/// source is an archive path instead of a directory.
#[derive(Deserialize)]
struct TransferZipReq {
    #[serde(alias = "console", alias = "host")]
    addr: Option<String>,
    tx_id: Option<String>,
    dest_root: String,
    zip_path: String,
    #[serde(default)]
    excludes: Vec<String>,
    #[serde(default)]
    bandwidth_cap_mbps: Option<f64>,
}

#[derive(Deserialize)]
struct Ps5ToPs5Req {
    from: String,
    src: String,
    to: String,
    dest: String,
    tx_id: Option<String>,
    /// Paces the relay like an upload's cap (the environment's cap otherwise).
    #[serde(default)]
    bandwidth_cap_mbps: Option<f64>,
    /// `auto` (absent), `direct` (never through this computer) or `relay` (never direct); #444.
    #[serde(default)]
    route: Option<String>,
    /// What the sending console dials to reach the receiving one (`host[:port]`, IPv4), in
    /// place of the receiving console's own address: a local forward on the sending console
    /// (ps5-tailscale), or a NAT the consoles see differently from this computer.
    #[serde(default)]
    direct_addr: Option<String>,
    /// #444, a send another device started (its `tx_id`): `take` ends both consoles' halves and
    /// sends again here, resuming from the receiving console's journal; `watch` follows a direct
    /// send still running between the consoles and drives it from here on.
    #[serde(default)]
    adopt: Option<String>,
}

async fn ps5_to_ps5_handler(
    State(state): State<AppState>,
    Json(req): Json<Ps5ToPs5Req>,
) -> impl IntoResponse {
    let adopt = match c2c_api::parse_adopt(req.adopt.as_deref(), req.tx_id.is_some()) {
        Ok(a) => a,
        Err(e) => return json_err(StatusCode::BAD_REQUEST, e).into_response(),
    };
    let tx_id = match parse_or_random_tx_id(req.tx_id.as_deref()) {
        Ok(id) => id,
        Err(e) => return json_err(StatusCode::BAD_REQUEST, e.to_string()).into_response(),
    };
    // Both consoles counted busy from here: a stop or removal of either helper running now
    // refuses this (helper_stop::try_enter).
    let (Some(from_busy), Some(to_busy)) = (
        helper_stop::try_enter(&req.from),
        helper_stop::try_enter(&req.to),
    ) else {
        return helper_stop::stopping_refusal();
    };
    let busy = (from_busy, to_busy);
    folder_sizes::changed(&req.to, &[&req.dest]);
    let route_options = {
        let mode = match ps5upload_ava1::c2c::RouteMode::parse(req.route.as_deref()) {
            Ok(m) => m,
            Err(e) => return json_err(StatusCode::BAD_REQUEST, e).into_response(),
        };
        let dial = req
            .direct_addr
            .as_deref()
            .map(str::trim)
            .filter(|d| !d.is_empty())
            .map(str::to_string);
        if let Some(d) = &dial {
            if let Err(e) = ps5upload_ava1::c2c::parse_dial(d) {
                return json_err(
                    StatusCode::BAD_REQUEST,
                    format!("the direct route address: {e}"),
                )
                .into_response();
            }
        }
        ps5upload_ava1::c2c::RouteOptions {
            mode,
            dial,
            attach: adopt.as_deref() == Some("watch"),
            lease: None,
        }
    };
    let relay_cap = {
        let mut cfg = make_transfer_config(&req.to);
        apply_per_request_bandwidth(&mut cfg, req.bandwidth_cap_mbps);
        cfg.bandwidth_cap_bps
    };
    let job_id = Uuid::new_v4();
    telemetry::tag(job_id, "relay");
    telemetry::set_drive(job_id, &req.dest);
    let started_at_ms = now_ms();
    set_job(
        &state.jobs,
        &state.events_tx,
        job_id,
        JobState::Running {
            stage: None,
            started_at_ms,
            bytes_sent: 0,
            total_bytes: 0,
            files: Default::default(),
            skipped_files: 0,
            skipped_bytes: 0,
            files_processing: 0,
            files_finalized: 0,
            files_finalizing_total: 0,
            bytes_finalized: 0,
        },
    );
    let jobs = Arc::clone(&state.jobs);
    let events_tx = state.events_tx.clone();
    let cancel = register_transfer_cancel(job_id);
    let progress = Arc::new(ava1::send::Progress::default());
    let bytes = Arc::new(AtomicU64::new(0));
    let files = Arc::new(AtomicU64::new(0));
    let durable_bytes = Arc::new(AtomicU64::new(0));
    let total = Arc::new(AtomicU64::new(0));
    let live = live_notes_for(job_id);
    let route_notes = live.clone();
    let stop_ticker = spawn_progress_ticker(
        Arc::clone(&jobs),
        events_tx.clone(),
        job_id,
        TickerContext {
            started_at_ms,
            total_bytes: 0,
            dynamic_total_bytes: Some(total.clone()),
            skipped_files: 0,
            skipped_bytes: 0,
        },
        bytes.clone(),
        files.clone(),
        files.clone(),
        durable_bytes.clone(),
    );
    let mirror_stop = stop_ticker.clone();
    let mirror_progress = progress.clone();
    tokio::spawn(async move {
        while !mirror_stop.load(Ordering::Acquire) {
            bytes.store(
                mirror_progress.bytes_sent.load(Ordering::Relaxed),
                Ordering::Relaxed,
            );
            files.store(
                mirror_progress.files_durable.load(Ordering::Relaxed),
                Ordering::Relaxed,
            );
            durable_bytes.store(
                mirror_progress.bytes_durable.load(Ordering::Relaxed),
                Ordering::Relaxed,
            );
            total.store(
                mirror_progress.bytes_total.load(Ordering::Relaxed),
                Ordering::Relaxed,
            );
            live.bottleneck.store(
                mirror_progress.bottleneck.load(Ordering::Relaxed),
                Ordering::Relaxed,
            );
            tokio::time::sleep(std::time::Duration::from_millis(200)).await;
        }
    });
    // What the shared record says about the send while it runs (#444).
    let record_snapshot: ps5upload_ava1::c2c_record::Snapshot = {
        let (notes, progress) = (route_notes.clone(), progress.clone());
        Arc::new(move |r: &mut ps5upload_ava1::c2c_record::SendRecord| {
            r.live_route = match notes.route.load(Ordering::Relaxed) {
                ps5upload_core::transfer::LIVE_ROUTE_DIRECT => Some("direct".into()),
                ps5upload_core::transfer::LIVE_ROUTE_RELAY => Some("relay".into()),
                _ => None,
            };
            r.bytes_done = progress.bytes_sent.load(Ordering::Relaxed);
            r.bytes_total = progress.bytes_total.load(Ordering::Relaxed);
        })
    };
    tokio::task::spawn_blocking(move || {
        // Marks the console busy for the job: a helper stop is refused meanwhile.
        let _busy = busy;
        let _stop_guard = TickerStopGuard::new(stop_ticker.clone());
        let mut fail_guard =
            JobFailOnDropGuard::new(Arc::clone(&jobs), events_tx.clone(), job_id, started_at_ms);
        // Like every other AVA1 job: no console that cannot be used (not paired, an old
        // helper, nobody listening) starts a relay, and the failure names which one.
        let result = match relay_preflight(&req.from, &req.to, |c| {
            ps5upload_ava1::console::require_for_job(c)
        }) {
            Err(f) => Err(anyhow::Error::from(f)),
            // #433: straight between the consoles when they reach each other, else through
            // this computer; the route (and why) shows on the job while it runs and after.
            // #444: inside the shared record another device finds, watches or takes over.
            Ok(()) => {
                c2c_api::with_record(&req, tx_id, adopt.as_deref(), record_snapshot, |lease| {
                    ps5upload_ava1::c2c::ps5_to_ps5_routed(
                        &req.from,
                        &req.src,
                        &req.to,
                        &req.dest,
                        tx_id,
                        progress.clone(),
                        cancel,
                        relay_cap,
                        &ps5upload_ava1::c2c::RouteOptions {
                            lease,
                            ..route_options.clone()
                        },
                        |route| match route {
                            ps5upload_ava1::c2c::Route::Direct => route_notes.route.store(
                                ps5upload_core::transfer::LIVE_ROUTE_DIRECT,
                                Ordering::Relaxed,
                            ),
                            ps5upload_ava1::c2c::Route::Relay { reason } => {
                                *route_notes
                                    .route_reason
                                    .lock()
                                    .unwrap_or_else(|e| e.into_inner()) = Some(reason.clone());
                                route_notes.route.store(
                                    ps5upload_core::transfer::LIVE_ROUTE_RELAY,
                                    Ordering::Relaxed,
                                );
                            }
                        },
                    )
                })
            }
        };
        let completed_at_ms = now_ms();
        let state = match result {
            Ok((r, route)) => {
                let (route, reason) = match route {
                    ps5upload_ava1::c2c::Route::Direct => ("direct", None),
                    ps5upload_ava1::c2c::Route::Relay { reason } => ("relay", Some(reason)),
                };
                JobState::Done {
                    started_at_ms,
                    completed_at_ms,
                    elapsed_ms: completed_at_ms.saturating_sub(started_at_ms),
                    tx_id_hex: ava1::hex::encode(&tx_id),
                    bytes_sent: progress.bytes_sent.load(Ordering::Relaxed),
                    dest: req.dest,
                    files_sent: r.files as u64,
                    skipped_files: 0,
                    skipped_bytes: 0,
                    commit_ack: Some(serde_json::json!({
                        "protocol": "ava1", "files": r.files, "bytes": r.bytes,
                        "resent": r.resent, "max_lanes": r.max_lanes,
                        "route": route, "route_reason": reason,
                    })),
                }
            }
            Err(e) => job_failed_from_err(started_at_ms, completed_at_ms, &e),
        };
        stop_ticker.store(true, Ordering::Release);
        set_job(&jobs, &events_tx, job_id, state);
        fail_guard.mark_succeeded();
    });
    (
        StatusCode::ACCEPTED,
        Json(JobCreated {
            job_id: job_id.to_string(),
        }),
    )
        .into_response()
}

#[derive(Deserialize)]
struct ZipInspectReq {
    zip_path: String,
}

/// `/api/transfer/7z` request. Mirrors `TransferZipReq` minus the per-entry
/// RAM threshold — 7z streams forward-only with bounded memory, so there's no
/// inflate-to-RAM-vs-temp knob.
#[derive(Deserialize)]
struct Transfer7zReq {
    #[serde(alias = "console", alias = "host")]
    addr: Option<String>,
    tx_id: Option<String>,
    dest_root: String,
    archive_path: String,
    #[serde(default)]
    excludes: Vec<String>,
    #[serde(default)]
    bandwidth_cap_mbps: Option<f64>,
}

/// `/api/7z/inspect[/stream]` request.
#[derive(Deserialize)]
struct SevenzInspectReq {
    archive_path: String,
}

/// `/api/transfer/tar` request: a tar (`.tar`, `.tar.zst`/`.tzst`, `.tar.gz`/`.tgz`,
/// `.tar.xz`/`.txz`, `.tar.bz2`/`.tbz2`/`.tbz`) or a lone `.zst`. The same fields as 7z.
#[derive(Deserialize)]
struct TransferTarReq {
    #[serde(alias = "console", alias = "host")]
    addr: Option<String>,
    tx_id: Option<String>,
    dest_root: String,
    archive_path: String,
    #[serde(default)]
    excludes: Vec<String>,
    #[serde(default)]
    bandwidth_cap_mbps: Option<f64>,
}

/// `/api/tar/inspect[/stream]` request.
#[derive(Deserialize)]
struct TarInspectReq {
    archive_path: String,
}

/// `/api/transfer/rar` request. Like 7z plus an optional `password` for
/// encrypted archives. (RAR is desktop-only — the phone builds cfg out both
/// the real handler and this struct, so it lives behind the same gate.)
#[cfg(not(any(target_os = "android", target_os = "ios")))]
#[derive(Deserialize)]
struct TransferRarReq {
    #[serde(alias = "console", alias = "host")]
    addr: Option<String>,
    tx_id: Option<String>,
    dest_root: String,
    archive_path: String,
    #[serde(default)]
    excludes: Vec<String>,
    #[serde(default)]
    bandwidth_cap_mbps: Option<f64>,
    #[serde(default)]
    password: Option<String>,
}

/// `/api/link/probe` request (R4, #368).
#[derive(Deserialize)]
struct LinkProbeReq {
    url: String,
    #[serde(default)]
    insecure_tls: bool,
}

/// `/api/link/download` request: download a link's file to a console folder.
#[derive(Deserialize)]
struct LinkDownloadReq {
    #[serde(alias = "console", alias = "host")]
    addr: Option<String>,
    tx_id: Option<String>,
    url: String,
    /// Absolute console folder the file lands in.
    dest_dir: String,
    /// Overrides the name the link supplies.
    #[serde(default)]
    file_name: Option<String>,
    #[serde(default)]
    insecure_tls: bool,
    #[serde(default)]
    bandwidth_cap_mbps: Option<f64>,
    /// An `.lz4` link is unpacked on the way (the default); false keeps the `.lz4` as it is.
    #[serde(default = "default_true")]
    unpack: bool,
}

/// `/api/rar/packages` request (every archive kind: the name predates ZIP and 7z).
#[derive(Deserialize)]
struct RarPackagesReq {
    archive_path: String,
    #[serde(default)]
    password: Option<String>,
}

/// `/api/rar/inspect` request. Desktop-only, same gate as the handler.
#[cfg(not(any(target_os = "android", target_os = "ios")))]
#[derive(Deserialize)]
struct RarInspectReq {
    archive_path: String,
    #[serde(default)]
    password: Option<String>,
}

#[derive(Deserialize)]
struct FileListEntryReq {
    src: String,
    dest: String,
}

#[derive(Deserialize)]
struct TransferFileListReq {
    #[serde(alias = "console", alias = "host")]
    addr: Option<String>,
    tx_id: Option<String>,
    dest_root: String,
    files: Vec<FileListEntryReq>,
    #[serde(default)]
    bandwidth_cap_mbps: Option<f64>,
}

#[derive(Deserialize)]
struct TransferDirReconcileReq {
    #[serde(alias = "console", alias = "host")]
    addr: Option<String>,
    tx_id: Option<String>,
    dest_root: String,
    src_dir: String,
    /// "fast" = size and mtime (default), "safe" = content. `dir-diff-preview` is always "fast".
    #[serde(default)]
    mode: Option<String>,
    #[serde(default)]
    excludes: Vec<String>,
    #[serde(default)]
    bandwidth_cap_mbps: Option<f64>,
}

#[derive(Serialize)]
pub(crate) struct JobCreated {
    job_id: String,
}

#[derive(Deserialize)]
struct AddrQuery {
    #[serde(alias = "console", alias = "host")]
    addr: Option<String>,
}

/// Query for the HW_TEMPS endpoint. `extended=1` requests the on-demand
/// telemetry (SoC power / CPU usage / fan duty / product shape); any other
/// value (or absent) is the basic, auto-poll-safe read.
#[derive(Deserialize)]
struct HwTempsQuery {
    #[serde(alias = "console", alias = "host")]
    addr: Option<String>,
    #[serde(default)]
    extended: Option<u8>,
    /// `clocks=1`: also read the GPU and per-core CPU clocks (`/dev/mp1`). Sent only by the
    /// Hardware screen's explicit "Read sensors" click.
    #[serde(default)]
    clocks: Option<u8>,
}

// ─── Helpers ─────────────────────────────────────────────────────────────────

fn parse_or_random_tx_id(hex: Option<&str>) -> anyhow::Result<[u8; 16]> {
    match hex {
        Some(h) => {
            if h.len() != 32 {
                anyhow::bail!("tx_id must be 32 hex chars");
            }
            let mut out = [0u8; 16];
            for (i, chunk) in h.as_bytes().chunks(2).enumerate() {
                let hi = hex_val(chunk[0])?;
                let lo = hex_val(chunk[1])?;
                out[i] = (hi << 4) | lo;
            }
            Ok(out)
        }
        None => Ok(*Uuid::new_v4().as_bytes()),
    }
}

fn hex_val(b: u8) -> anyhow::Result<u8> {
    match b {
        b'0'..=b'9' => Ok(b - b'0'),
        b'a'..=b'f' => Ok(10 + b - b'a'),
        b'A'..=b'F' => Ok(10 + b - b'A'),
        _ => anyhow::bail!("invalid hex char: {}", b as char),
    }
}

pub(crate) fn json_err(code: StatusCode, msg: impl Into<String>) -> impl IntoResponse {
    (code, Json(serde_json::json!({ "error": msg.into() })))
}

// ─── Handlers ─────────────────────────────────────────────────────────────────

/// GET / — the app, when there is a build of it to serve (webui.rs); otherwise
/// the minimal transfer-and-jobs dashboard baked into `static/index.html`.
async fn ui_handler() -> axum::response::Response {
    if let Some(ui) = webui::served() {
        return ui.index().await;
    }
    (
        [(header::CONTENT_TYPE, "text/html; charset=utf-8")],
        include_str!("../static/index.html"),
    )
        .into_response()
}

#[derive(Deserialize)]
struct CleanupReq {
    #[serde(alias = "console", alias = "host")]
    addr: Option<String>,
    path: String,
}

/// Whether the routes that exist only for tests and benches answer: `PS5UPLOAD_ENGINE_DEBUG=1`.
fn debug_routes_on() -> bool {
    debug_routes_allowed(std::env::var("PS5UPLOAD_ENGINE_DEBUG").ok().as_deref())
}

fn debug_routes_allowed(value: Option<&str>) -> bool {
    value == Some("1")
}

/// What a route that is off answers: the same as one that does not exist.
fn no_such_route() -> axum::response::Response {
    json_err(StatusCode::NOT_FOUND, "no such route").into_response()
}

/// POST /api/ps5/cleanup — asks the PS5 payload to rm -rf a path. For tests and benches only:
/// off unless `PS5UPLOAD_ENGINE_DEBUG=1`.
/// Safe: payload refuses paths outside `/data/ps5upload-{bench,sweep,smoke}/`.
async fn ps5_cleanup(
    State(_state): State<AppState>,
    Json(req): Json<CleanupReq>,
) -> impl IntoResponse {
    if !debug_routes_on() {
        return no_such_route();
    }
    let Some(addr) = required_console_addr(req.addr) else {
        return missing_console_addr();
    };
    let path = req.path.clone();
    let started = std::time::Instant::now();
    crate::log_info!("cleanup: addr={addr} path={path}");
    let result: Result<CleanupResult, anyhow::Error> =
        tokio::task::spawn_blocking(move || cleanup_path(&addr, &path))
            .await
            .map_err(anyhow::Error::from)
            .and_then(|inner| inner);
    match result {
        Ok(r) => {
            crate::log_info!(
                "cleanup ok: removed {} files / {} dirs in {} ms",
                r.removed_files,
                r.removed_dirs,
                started.elapsed().as_millis()
            );
            (StatusCode::OK, Json(r)).into_response()
        }
        Err(e) => {
            crate::log_warn!(
                "cleanup failed in {} ms: {e}",
                started.elapsed().as_millis()
            );
            json_err(StatusCode::BAD_GATEWAY, format!("{e:#}")).into_response()
        }
    }
}

#[derive(Deserialize)]
struct ListDirQuery {
    #[serde(alias = "console", alias = "host")]
    addr: Option<String>,
    path: String,
    #[serde(default)]
    offset: Option<u64>,
    #[serde(default)]
    limit: Option<u64>,
}

/// GET /api/ps5/list-dir?path=/data&offset=0&limit=256&addr=IP:PORT
async fn ps5_list_dir(
    State(state): State<AppState>,
    Query(q): Query<ListDirQuery>,
) -> impl IntoResponse {
    let addr = console_addr_or_default(q.addr, &state.default_ps5_addr);
    let path = q.path.clone();
    let opts = ListDirOptions {
        offset: q.offset.unwrap_or(0),
        limit: q.limit.unwrap_or(256),
    };
    let result: Result<DirListing, anyhow::Error> =
        tokio::task::spawn_blocking(move || list_dir(&addr, &path, opts))
            .await
            .map_err(anyhow::Error::from)
            .and_then(|inner| inner);
    match result {
        Ok(v) => (StatusCode::OK, Json(v)).into_response(),
        Err(e) => api_types::payload_error(list_dir_error_status(&format!("{e:#}")), &e),
    }
}

/// A folder that isn't there is a 404, and one the console may not open a 403, not a failing
/// console: the payload answered, and said ENOENT (`…_errno_2`) or EPERM/EACCES (`…_errno_1`,
/// `…_errno_13`). As a 502 each was logged as the engine failing and recovering, once a minute
/// while a screen that walks the drives was open. Everything else stays 502. The body is the same either way, which is
/// what the app reads.
fn list_dir_error_status(msg: &str) -> StatusCode {
    // `ends_with`, so errno 20 (ENOTDIR) and friends aren't read as 2.
    let msg = msg.trim_end();
    if msg.ends_with("_errno_2") {
        StatusCode::NOT_FOUND
    } else if msg.ends_with("_errno_1") || msg.ends_with("_errno_13") {
        StatusCode::FORBIDDEN
    } else {
        StatusCode::BAD_GATEWAY
    }
}

// ─── Local (engine host) filesystem browse ─────────────────────────────────
//
// Browser-mode counterpart to the Tauri desktop app's native file dialog —
// browses the ENGINE's own filesystem (e.g. a Docker container's mounted
// volumes), not the PS5's (see `ps5_list_dir` above) and not the browser's
// own machine (impossible for a remote client). See `local_fs` module doc
// for why this doesn't expand what the engine can already be asked to read
// (the transfer routes already accept any caller-supplied local path).

#[derive(Deserialize)]
struct LocalListDirQuery {
    path: String,
}

/// GET /api/local/list-dir?path=/data/games
async fn local_list_dir_handler(Query(q): Query<LocalListDirQuery>) -> impl IntoResponse {
    let path = q.path;
    let result: Result<Vec<local_fs::LocalEntry>, anyhow::Error> =
        tokio::task::spawn_blocking(move || local_fs::list_dir(&path))
            .await
            .map_err(anyhow::Error::from)
            .and_then(|inner| inner);
    match result {
        Ok(v) => (StatusCode::OK, Json(v)).into_response(),
        Err(e) => json_err(StatusCode::BAD_GATEWAY, format!("{e:#}")).into_response(),
    }
}

/// GET /api/local/storage-roots
async fn local_storage_roots_handler() -> impl IntoResponse {
    // Reads every mounted disk: never on an async worker.
    match tokio::task::spawn_blocking(local_fs::storage_roots).await {
        Ok(roots) => (StatusCode::OK, Json(roots)).into_response(),
        Err(e) => json_err(StatusCode::INTERNAL_SERVER_ERROR, format!("{e}")).into_response(),
    }
}

// ─── Destructive FS ops ─────────────────────────────────────────────────────
//
// All four share shape: take a JSON body, call the core fs_ops
// function in a blocking thread, return empty 200 or 502 with error.

#[derive(Deserialize)]
struct FsPathReq {
    #[serde(alias = "console", alias = "host")]
    addr: Option<String>,
    path: String,
    /// Optional unique 64-bit identifier the client generates so it
    /// can poll progress (`/api/ps5/fs/op-status`) and cancel
    /// (`/api/ps5/fs/op-cancel`) the in-flight delete. Only used by
    /// `ps5_fs_delete`; other handlers that share this struct (e.g.
    /// `ps5_fs_mkdir`) ignore it. Pass 0 (or omit) for ops where
    /// progress/cancel isn't needed; the payload skips its
    /// in-flight-ops slot registration in that case so single-file
    /// unlinks don't burn one of MAX_FS_OPS=4 slots.
    #[serde(default)]
    op_id: u64,
}

#[derive(Deserialize)]
struct FsMoveReq {
    #[serde(alias = "console", alias = "host")]
    addr: Option<String>,
    from: String,
    to: String,
    /// Merge into an existing destination instead of refusing it. Files that
    /// collide are replaced; anything already in the destination that the
    /// source doesn't mention is left alone. Absent = an existing destination
    /// is refused (`fs_move_exists` / `fs_copy_dest_exists`, 409 on a move), so
    /// only a caller that has actually asked the user gets the destructive path.
    #[serde(default)]
    overwrite: bool,
    /// Optional unique 64-bit identifier the client generates so it
    /// can poll progress (`/api/ps5/fs/op-status`) and cancel
    /// (`/api/ps5/fs/op-cancel`) the in-flight copy. The engine
    /// stamps this into the FS_COPY frame's trace_id so the payload's
    /// in-flight ops table is keyed on it. Pass 0 (or omit) when no
    /// progress/cancel is needed; the operation runs the same way
    /// the old endpoint did.
    #[serde(default)]
    op_id: u64,
}

#[derive(Deserialize)]
struct FsChmodReq {
    #[serde(alias = "console", alias = "host")]
    addr: Option<String>,
    path: String,
    /// Octal string like "0777". String (not u32) so JSON parsers
    /// don't coerce to decimal and change the meaning.
    mode: String,
    #[serde(default)]
    recursive: bool,
}

/// The registered game running now whose files are at or under `path`, if any. Asks the console
/// only about what runs first, and more only when something does, so a delete with no game
/// running costs one small call. A check that can't be made refuses nothing: the app's own rows
/// check first, and this is the backstop for everything else that deletes.
fn running_title_from(addr: &str, path: &str) -> Option<String> {
    let running: Vec<String> = process_list(addr)
        .ok()?
        .processes
        .into_iter()
        .filter(|p| p.kind == "app" && !p.title_id.is_empty())
        .map(|p| p.title_id)
        .collect();
    if running.is_empty() {
        return None;
    }
    app_list_registered(addr)
        .ok()?
        .apps
        .into_iter()
        .find(|a| {
            running.iter().any(|t| t.eq_ignore_ascii_case(&a.title_id))
                && removes_source(path, &a.src)
        })
        .map(|a| a.title_id)
}

/// Whether deleting `path` takes away a game registered from `source`.
fn removes_source(path: &str, source: &str) -> bool {
    let path = path.trim_end_matches('/');
    let source = source.trim_end_matches('/');
    !path.is_empty()
        && (source == path
            || source
                .strip_prefix(path)
                .is_some_and(|rest| rest.starts_with('/')))
}

async fn ps5_fs_delete(
    State(_state): State<AppState>,
    Json(req): Json<FsPathReq>,
) -> impl IntoResponse {
    // Destructive: acts only on the console the request names, never the default one.
    let Some(addr) = required_console_addr(req.addr) else {
        return missing_console_addr();
    };
    // Counted busy from here, before any await: a stop or removal of the helper running
    // now refuses this, and one that starts later sees this job (helper_stop::try_enter).
    let Some(busy) = helper_stop::try_enter_at(&addr, &[&req.path]) else {
        return helper_stop::stopping_refusal();
    };
    // Our own write there: the folder sizes it touches are no longer right (#974).
    folder_sizes::changed(&addr, &[&req.path]);
    let path = req.path;
    let op_id = req.op_id;
    let started = std::time::Instant::now();
    crate::log_at!(
        Info,
        "files",
        "fs_delete: addr={addr} path={path} op_id={op_id}"
    );
    let (check_addr, check_path) = (addr.clone(), path.clone());
    if let Ok(Some(title)) =
        tokio::task::spawn_blocking(move || running_title_from(&check_addr, &check_path)).await
    {
        return json_err(
            StatusCode::CONFLICT,
            format!("{title} is running from this path. Close it first."),
        )
        .into_response();
    }
    let path_for_log = path.clone();
    // 1-hour deadline: fs_delete is a single-shot RPC; the payload runs
    // a recursive `rm -rf` and only sends FS_DELETE_ACK at the end. A
    // small-file-heavy game folder (PPSA01342: 223k files / 19k dirs ≈
    // 240k metadata syscalls) takes minutes to delete on PS5 UFS; the
    // default 30 s socket timeout fires mid-walk and the user sees a
    // "read frame header: Resource temporarily unavailable" 502 while
    // the payload keeps deleting in the background. Same long bound as
    // fs_copy / fs_move so behavior across the destructive trio matches.
    let io_timeout = std::time::Duration::from_secs(60 * 60);
    match tokio::task::spawn_blocking(move || {
        // Marks the console busy for the job: a helper stop is refused meanwhile.
        let _busy = busy;
        let done = fs_delete_with_op_id(&addr, &path, op_id, Some(io_timeout));
        if done.is_ok() {
            capture_thumbs::deleted(&addr, &path);
        }
        done
    })
    .await
    .map_err(anyhow::Error::from)
    .and_then(|r| r)
    {
        Ok(()) => {
            crate::log_at!(
                Info,
                "files",
                "fs_delete ok: {path_for_log} in {} ms",
                started.elapsed().as_millis()
            );
            (StatusCode::OK, Json(serde_json::json!({ "ok": true }))).into_response()
        }
        Err(e) => {
            // Cancellation surfaces as `Err("cancelled")` from
            // fs_delete_with_op_id. Mirror fs_copy: 409 Conflict so
            // the client can tell user-initiated stop apart from a
            // real delete failure (different banner, different log).
            let msg = e.to_string();
            if msg == "cancelled" {
                crate::log_at!(
                    Info,
                    "files",
                    "fs_delete cancelled: {path_for_log} in {} ms",
                    started.elapsed().as_millis()
                );
                return json_err(StatusCode::CONFLICT, "cancelled").into_response();
            }
            crate::log_at!(
                Warn,
                "files",
                "fs_delete failed: {path_for_log} in {} ms: {e}",
                started.elapsed().as_millis()
            );
            api_types::payload_error(StatusCode::BAD_GATEWAY, &e)
        }
    }
}

/// POST /api/ps5/fs/unpack `{addr, path, op_id}` — decompress a `.ffpfsc` on the console into
/// the image it holds, beside it (#453). Progress and cancel go through `op-status`/`op-cancel`
/// with the same `op_id`. 200 `{ok, path, size}`; 409 when cancelled; 502 with the helper's
/// cause otherwise (`fs_unpack_no_space: ...`, `fs_unpack_destination_exists`, ...).
async fn ps5_fs_unpack(
    State(_state): State<AppState>,
    Json(req): Json<FsPathReq>,
) -> impl IntoResponse {
    let Some(addr) = required_console_addr(req.addr) else {
        return missing_console_addr();
    };
    // Counted busy from here, before any await: a stop or removal of the helper running
    // now refuses this, and one that starts later sees this job (helper_stop::try_enter).
    let Some(busy) = helper_stop::try_enter_at(&addr, &[&req.path]) else {
        return helper_stop::stopping_refusal();
    };
    // Our own write there: the folder sizes it touches are no longer right (#974).
    folder_sizes::changed(&addr, &[&req.path]);
    let (path, op_id) = (req.path, req.op_id);
    let started = std::time::Instant::now();
    crate::log_at!(
        Info,
        "files",
        "fs_unpack: addr={addr} path={path} op_id={op_id}"
    );
    let path_for_log = path.clone();
    // A 136 GB image inflates for many minutes; the job is followed, not timed out.
    let deadline = std::time::Duration::from_secs(12 * 60 * 60);
    match tokio::task::spawn_blocking(move || {
        // Marks the console busy for the job: a helper stop is refused meanwhile.
        let _busy = busy;
        ps5upload_core::fs_ops::ffpfsc_unpack(&addr, &path, op_id, deadline)
    })
    .await
    .map_err(anyhow::Error::from)
    .and_then(|r| r)
    {
        Ok(done) => {
            crate::log_at!(
                Info,
                "files",
                "fs_unpack ok: {path_for_log} -> {} ({} bytes) in {} ms",
                done.path,
                done.size,
                started.elapsed().as_millis()
            );
            Json(serde_json::json!({ "ok": true, "path": done.path, "size": done.size }))
                .into_response()
        }
        Err(e) if e.to_string() == "cancelled" => {
            json_err(StatusCode::CONFLICT, "cancelled").into_response()
        }
        Err(e) => {
            crate::log_at!(Warn, "files", "fs_unpack failed: {path_for_log}: {e:#}");
            json_err(StatusCode::BAD_GATEWAY, format!("{e:#}")).into_response()
        }
    }
}

#[derive(Deserialize)]
struct FsExtractReq {
    #[serde(alias = "console", alias = "host")]
    addr: Option<String>,
    path: String,
    dest: String,
    #[serde(default)]
    password: Option<String>,
    #[serde(default)]
    merge: bool,
    #[serde(default)]
    replace: bool,
    /// Only list the archive's top-level names (nothing is written): "Extract here" compares
    /// them with the folder before it starts (#891).
    #[serde(default)]
    list: bool,
    /// Top-level entries to rename (`to`) or leave out (`to` empty or absent) while extracting.
    #[serde(default)]
    top: Vec<FsExtractTop>,
    /// Delete the archive as it is unpacked (opt-in; the archive can't be used again). With
    /// `list`, only how that would go (`free` in the answer).
    #[serde(default)]
    free: bool,
    #[serde(default)]
    op_id: u64,
}

#[derive(Deserialize)]
struct FsExtractTop {
    from: String,
    #[serde(default)]
    to: Option<String>,
}

/// POST /api/ps5/fs/extract `{addr, path, dest, password?, merge?, replace?, list?, top?, free?, op_id}`
/// — extract an archive on the console into `dest` there (the helper's extractor payload does the
/// decoding). Progress and cancel go through `op-status`/`op-cancel` with the same `op_id`. 200
/// `{ok, path, files, dirs, bytes, skipped, unsafe, links}`; 409 when cancelled; 502 with the
/// helper's cause otherwise (`fs_extract_password_required`, `fs_extract_no_space: ...`, ...).
/// The password is never logged.
///
/// `free: true` deletes the archive as it is unpacked, so the game needs about its own size of
/// free space: a set of parts (`.part1.rar`, `.7z.001`, ...) is checked whole first, then each part
/// goes once everything in it is out and on the drive; anything else goes once the unpack is done.
/// The answer adds `parts_freed`, `bytes_freed`. A failure after a part went is 502
/// `fs_extract_partly_freed: <freed> <left> <first part left> | <folder kept> | <cause>`: the
/// folder is kept and the parts left are renamed `.partial-deleted`. With `list`, the answer adds
/// `free: {mode: "parts"|"end"|"", parts, archive_bytes, unpacked, peak, same_drive, known, why,
/// saves}` (`saves`: how much less free space it needs than without freeing).
///
/// "Extract here" (#891): `list: true` only reads the archive's top-level names and answers
/// `{ok, path, listed: true, top: [names], top_dirs: [the folders among them], top_more}` (`dest` is the folder, `merge` false: a
/// helper older than this refuses that folder rather than extract, and `listed` stays absent).
/// `top: [{from, to}]` then renames those top-level entries while extracting with `merge`, or
/// leaves them out when `to` is empty.
async fn ps5_fs_extract(
    State(_state): State<AppState>,
    Json(req): Json<FsExtractReq>,
) -> impl IntoResponse {
    let Some(addr) = required_console_addr(req.addr) else {
        return missing_console_addr();
    };
    // Counted busy from here, before any await: a stop or removal of the helper running
    // now refuses this, and one that starts later sees this job (helper_stop::try_enter).
    let Some(busy) = helper_stop::try_enter_at(&addr, &[&req.path, &req.dest]) else {
        return helper_stop::stopping_refusal();
    };
    // Our own write there: the folder sizes it touches are no longer right (#974).
    folder_sizes::changed(&addr, &[&req.dest]);
    let op_id = req.op_id;
    let pairs: Vec<(String, String)> = req
        .top
        .into_iter()
        .map(|t| (t.from, t.to.unwrap_or_default()))
        .collect();
    let top = match ps5upload_core::fs_ops::encode_top_renames(&pairs) {
        Ok(t) => t,
        Err(e) => return json_err(StatusCode::BAD_REQUEST, format!("{e:#}")).into_response(),
    };
    let list = req.list;
    let x = ps5upload_core::fs_ops::ExtractRequest {
        path: req.path,
        dest: req.dest,
        password: req.password.filter(|p| !p.is_empty()),
        // A listing goes without merge: an older helper then refuses the folder that is there.
        merge: req.merge && !list,
        replace: req.replace && !list,
        list,
        top: if list { None } else { top },
        free_archive: req.free,
    };
    let started = std::time::Instant::now();
    crate::log_at!(
        Info,
        "files",
        "fs_extract: addr={addr} path={} dest={} merge={} replace={} list={} renames={} free={} password={} op_id={op_id}",
        x.path,
        x.dest,
        x.merge,
        x.replace,
        x.list,
        pairs.len(),
        x.free_archive,
        x.password.is_some()
    );
    let path_for_log = x.path.clone();
    // A large solid archive decodes for a long time; the job is followed, not timed out.
    let deadline = std::time::Duration::from_secs(12 * 60 * 60);
    match tokio::task::spawn_blocking(move || {
        // Marks the console busy for the job: a helper stop is refused meanwhile.
        let _busy = busy;
        ps5upload_core::fs_ops::archive_extract(&addr, &x, op_id, deadline)
    })
    .await
    .map_err(anyhow::Error::from)
    .and_then(|r| r)
    {
        Ok(done) if list => {
            if !done.listed {
                // An older helper did not list (it refuses the folder that is there instead).
                return json_err(StatusCode::NOT_IMPLEMENTED, "fs_extract_list_unsupported")
                    .into_response();
            }
            let mut out = serde_json::json!({
                "ok": true,
                "path": done.path,
                "listed": true,
                "top": done.top_names(),
                "top_dirs": done.top_dir_names(),
                "top_more": done.top_more,
            });
            if let Some(plan) = &done.free {
                let mut p = serde_json::to_value(plan).unwrap_or_default();
                p["saves"] = plan.saves().into();
                out["free"] = p;
            }
            Json(out).into_response()
        }
        Ok(done) => {
            crate::log_at!(Info, "files",
                "fs_extract ok: {path_for_log} -> {} ({} files, {} bytes, {} skipped, {} unsafe, {} links) in {} ms",
                done.path,
                done.files,
                done.bytes,
                done.skipped,
                done.unsafe_entries,
                done.links,
                started.elapsed().as_millis()
            );
            if done.parts_freed > 0 {
                crate::log_at!(Info, "files",
                    "fs_extract: freed {} part(s), {} bytes, of {path_for_log} ({} could not be deleted)",
                    done.parts_freed, done.bytes_freed, done.free_not_removed);
            }
            Json(serde_json::json!({
                "ok": true,
                "path": done.path,
                "files": done.files,
                "dirs": done.dirs,
                "bytes": done.bytes,
                "skipped": done.skipped,
                "unsafe": done.unsafe_entries,
                "links": done.links,
                "parts_freed": done.parts_freed,
                "bytes_freed": done.bytes_freed,
                "free_not_removed": done.free_not_removed,
            }))
            .into_response()
        }
        Err(e) if e.to_string() == "cancelled" => {
            json_err(StatusCode::CONFLICT, "cancelled").into_response()
        }
        Err(e) => {
            crate::log_at!(Warn, "files", "fs_extract failed: {path_for_log}: {e:#}");
            json_err(StatusCode::BAD_GATEWAY, format!("{e:#}")).into_response()
        }
    }
}

#[derive(Deserialize)]
struct InstallPartsReq {
    #[serde(alias = "console", alias = "host")]
    addr: Option<String>,
    /// The first part on the PS5: `Game_0.pkg`, or the `Game.pkg` that `Game.pkg.0` follows.
    path: String,
    /// Install over the game when it is installed already (the PS5 removes that copy first).
    #[serde(default)]
    replace: bool,
    #[serde(default)]
    op_id: u64,
}

/// POST /api/pkg/install-parts `{addr, path, replace?, op_id}`: install a package that is on the PS5
/// in parts, without joining them first (#1317). The helper serves the set to the PS5's installer as
/// one file, on the PS5 itself; the parts are only read and are never deleted. Answers when the
/// install ends: 200 `{ok, verdict, title_id, content_id, kind}` (`verdict`: `installed`, or
/// `delivered` for an update or add-on, which can't be confirmed). Progress goes through
/// `op-status` with the same `op_id`; once the PS5 has taken the install it can only be cancelled
/// on the PS5. 409 `pkg_install_already_installed` (ask, then send `replace`); 501
/// `pkg_install_parts_unsupported` (update the helper); 502 with the helper's cause otherwise:
/// `pkg_part_missing: <file>`, `pkg_part_size: <file>`, `pkg_part_foreign: <file>`,
/// `pkg_install_parts_stopped` (the helper stopped or a part went away part way), ...
async fn pkg_install_parts(
    State(_state): State<AppState>,
    Json(req): Json<InstallPartsReq>,
) -> impl IntoResponse {
    // Installs only on the console the request names, never the default one.
    let Some(addr) = required_console_addr(req.addr) else {
        return missing_console_addr();
    };
    // Counted busy from here, before any await: a stop or removal of the helper would end the install.
    let Some(busy) = helper_stop::try_enter_installing(&addr) else {
        return helper_stop::stopping_refusal();
    };
    let (path, replace, op_id) = (req.path, req.replace, req.op_id);
    crate::log_at!(
        Info,
        "install",
        "install_parts: addr={addr} path={path} replace={replace} op_id={op_id}"
    );
    let path_for_log = path.clone();
    let started = std::time::Instant::now();
    // Hundreds of GB off a slow drive: followed, not timed out.
    let deadline = std::time::Duration::from_secs(24 * 60 * 60);
    match tokio::task::spawn_blocking(move || {
        let _busy = busy;
        ps5upload_core::fs_ops::install_parts(&addr, &path, replace, op_id, deadline)
    })
    .await
    .map_err(anyhow::Error::from)
    .and_then(|r| r)
    {
        Ok(done) => {
            crate::log_at!(
                Info,
                "install",
                "install_parts ok: {path_for_log} {} ({}) in {} s",
                done.verdict,
                done.title_id,
                started.elapsed().as_secs()
            );
            Json(serde_json::json!({
                "ok": true,
                "verdict": done.verdict,
                "title_id": done.title_id,
                "content_id": done.content_id,
                "kind": done.kind,
            }))
            .into_response()
        }
        Err(e) => {
            let text = format!("{e:#}");
            crate::log_at!(
                Warn,
                "install",
                "install_parts failed: {path_for_log}: {text}"
            );
            let status = if text == "cancelled" || text.contains("pkg_install_already_installed") {
                StatusCode::CONFLICT
            } else if text == ps5upload_core::fs_ops::PARTS_UNSUPPORTED {
                StatusCode::NOT_IMPLEMENTED
            } else {
                StatusCode::BAD_GATEWAY
            };
            json_err(status, text).into_response()
        }
    }
}

async fn ps5_fs_move(
    State(_state): State<AppState>,
    Json(req): Json<FsMoveReq>,
) -> impl IntoResponse {
    // Destructive: acts only on the console the request names, never the default one.
    let Some(addr) = required_console_addr(req.addr) else {
        return missing_console_addr();
    };
    // Counted busy from here, before any await: a stop or removal of the helper running
    // now refuses this, and one that starts later sees this job (helper_stop::try_enter).
    let Some(busy) = helper_stop::try_enter_at(&addr, &[&req.from, &req.to]) else {
        return helper_stop::stopping_refusal();
    };
    // Our own write there: the folder sizes it touches are no longer right (#974).
    folder_sizes::changed(&addr, &[&req.from, &req.to]);
    let from = req.from;
    let to = req.to;
    let started = std::time::Instant::now();
    crate::log_at!(Info, "files", "fs_move: addr={addr} from={from} to={to}");
    let from_for_log = from.clone();
    let to_for_log = to.clone();
    // 1-hour deadline: an intra-volume fs_move returns in milliseconds
    // (rename(2) is metadata-only). A CROSS-volume move can't rename (the
    // payload refuses it — a cross-device rename panics this kernel) and
    // returns `fs_move_cross_mount`; the engine then completes it as a console-side
    // copy-then-delete, which can run for minutes on a multi-GiB file. Keep the
    // generous bound so a socket timeout can't fire mid-op.
    let io_timeout = std::time::Duration::from_secs(60 * 60);
    let overwrite = req.overwrite;
    let op_id = if req.op_id != 0 {
        req.op_id
    } else {
        next_fs_op_id()
    };
    // One blocking closure for the whole decision (`console_move::run`): the rename is still
    // tried first (a same-drive move is metadata-only). `overwrite` travels with it, so a move
    // that was not allowed to clobber refuses on one drive and across drives alike.
    match tokio::task::spawn_blocking(move || {
        // Marks the console busy for the job: a helper stop is refused meanwhile.
        let _busy = busy;
        let console = console_move::Console {
            addr: &addr,
            op_id,
            rename_timeout: io_timeout,
        };
        console_move::run(&console, &from, &to, overwrite)
    })
    .await
    .map_err(anyhow::Error::from)
    .and_then(|r| r)
    {
        Ok(()) => {
            crate::log_at!(
                Info,
                "files",
                "fs_move ok: {from_for_log} -> {to_for_log} in {} ms",
                started.elapsed().as_millis()
            );
            (StatusCode::OK, Json(serde_json::json!({ "ok": true }))).into_response()
        }
        Err(e) => {
            if e.to_string() == "cancelled" {
                crate::log_at!(
                    Info,
                    "files",
                    "fs_move cancelled: {from_for_log} -> {to_for_log} in {} ms",
                    started.elapsed().as_millis()
                );
                return json_err(StatusCode::CONFLICT, "cancelled").into_response();
            }
            crate::log_at!(
                Warn,
                "files",
                "fs_move failed: {from_for_log} -> {to_for_log} in {} ms: {e}",
                started.elapsed().as_millis()
            );
            let msg = format!("{e:#}");
            let status = if console_move::is_exists_refusal(&msg) {
                StatusCode::CONFLICT
            } else {
                StatusCode::BAD_GATEWAY
            };
            json_err(status, msg).into_response()
        }
    }
}

/// Monotonic op-id source for an fs op the caller didn't tag with its own id,
/// so the robust copy is always trackable. Starts high (and steps by 1) to keep
/// clear of client-generated ids (random 64-bit) within a session.
fn next_fs_op_id() -> u64 {
    use std::sync::atomic::{AtomicU64, Ordering};
    static COUNTER: AtomicU64 = AtomicU64::new(0xE000_0000_0000_0001);
    COUNTER.fetch_add(1, Ordering::Relaxed)
}

async fn ps5_fs_copy(
    State(_state): State<AppState>,
    Json(req): Json<FsMoveReq>,
) -> impl IntoResponse {
    let Some(addr) = required_console_addr(req.addr) else {
        return missing_console_addr();
    };
    // Counted busy from here, before any await: a stop or removal of the helper running
    // now refuses this, and one that starts later sees this job (helper_stop::try_enter).
    let Some(busy) = helper_stop::try_enter_at(&addr, &[&req.from, &req.to]) else {
        return helper_stop::stopping_refusal();
    };
    // Our own write there: the folder sizes it touches are no longer right (#974).
    folder_sizes::changed(&addr, &[&req.to]);
    let from = req.from;
    let to = req.to;
    let started = std::time::Instant::now();
    crate::log_at!(Info, "files", "fs_copy: addr={addr} from={from} to={to}");
    let from_for_log = from.clone();
    let to_for_log = to.clone();
    // The copy runs on the console as a job (`job.copy`): the engine polls it, so a connection
    // blip does not abort a healthy copy. A non-zero op_id is required for tracking; generate
    // one when the caller didn't supply theirs (they just won't get a % bar).
    let op_id = if req.op_id != 0 {
        req.op_id
    } else {
        next_fs_op_id()
    };
    let overwrite = req.overwrite;
    match tokio::task::spawn_blocking(move || {
        // Marks the console busy for the job: a helper stop is refused meanwhile.
        let _busy = busy;
        require_console_ready(&addr)?;
        ps5upload_ava1::copy::console_copy(&addr, &from, &to, op_id, false, overwrite)
    })
    .await
    .map_err(anyhow::Error::from)
    .and_then(|r| r)
    {
        Ok(()) => {
            crate::log_at!(
                Info,
                "files",
                "fs_copy ok: {from_for_log} -> {to_for_log} in {} ms",
                started.elapsed().as_millis()
            );
            (StatusCode::OK, Json(serde_json::json!({ "ok": true }))).into_response()
        }
        Err(e) => {
            // Cancellation surfaces as `Err("cancelled")` from
            // fs_copy_with_op_id. Translate to a distinct 499-style
            // response so the client can tell it apart from a real
            // FS_COPY failure (different banner, different log).
            let msg = e.to_string();
            if msg == "cancelled" {
                crate::log_at!(
                    Info,
                    "files",
                    "fs_copy cancelled: {from_for_log} -> {to_for_log} in {} ms",
                    started.elapsed().as_millis()
                );
                return json_err(StatusCode::CONFLICT, "cancelled").into_response();
            }
            crate::log_at!(
                Warn,
                "files",
                "fs_copy failed: {from_for_log} -> {to_for_log} in {} ms: {e}",
                started.elapsed().as_millis()
            );
            json_err(StatusCode::BAD_GATEWAY, msg).into_response()
        }
    }
}

#[derive(Debug, serde::Deserialize)]
struct FsMountReq {
    #[serde(alias = "console", alias = "host")]
    addr: Option<String>,
    image_path: String,
    #[serde(default)]
    mount_name: Option<String>,
    /// Optional full mount path. New in 2.2.25 — when provided, the
    /// payload mounts at this exact path instead of the legacy
    /// `/mnt/ps5upload/<name>/` location. Mutually exclusive with
    /// `mount_name`; payload prefers `mount_point` if both arrive.
    #[serde(default)]
    mount_point: Option<String>,
    /// Mount the image read-only. New in 2.2.26. Default false (RW).
    #[serde(default)]
    read_only: Option<bool>,
}

async fn ps5_fs_mount(Json(req): Json<FsMountReq>) -> impl IntoResponse {
    let Some(addr) = required_console_addr(req.addr) else {
        return missing_console_addr();
    };
    // Counted busy from here, before any await: a stop or removal of the helper running
    // now refuses this, and one that starts later sees this job (helper_stop::try_enter).
    let Some(busy) = helper_stop::try_enter(&addr) else {
        return helper_stop::stopping_refusal();
    };
    let image_path = req.image_path;
    let mount_name = req.mount_name;
    let mount_point = req.mount_point;
    let read_only = req.read_only.unwrap_or(false);
    let started = std::time::Instant::now();
    crate::log_at!(Info, "files", 
        "fs_mount: addr={addr} image_path={image_path} mount_name={:?} mount_point={:?} read_only={read_only}",
        mount_name,
        mount_point,
    );
    let image_for_log = image_path.clone();
    let result: Result<MountResult, anyhow::Error> = tokio::task::spawn_blocking(move || {
        let _busy = busy;
        fs_mount(
            &addr,
            &image_path,
            mount_name.as_deref(),
            mount_point.as_deref(),
            read_only,
        )
    })
    .await
    .map_err(anyhow::Error::from)
    .and_then(|r| r);
    match result {
        Ok(r) => {
            crate::log_at!(
                Info,
                "files",
                "fs_mount ok: {image_for_log} -> {} ({}, {}) in {} ms",
                r.mount_point,
                r.dev_node,
                r.fstype,
                started.elapsed().as_millis()
            );
            (StatusCode::OK, Json(r)).into_response()
        }
        Err(e) => {
            crate::log_at!(
                Warn,
                "files",
                "fs_mount failed: {image_for_log} in {} ms: {e}",
                started.elapsed().as_millis()
            );
            json_err(StatusCode::BAD_GATEWAY, format!("{e:#}")).into_response()
        }
    }
}

#[derive(Debug, serde::Deserialize)]
struct FsUnmountReq {
    #[serde(alias = "console", alias = "host")]
    addr: Option<String>,
    mount_point: String,
}

/// Launch a registered title via the payload's triple-strategy
/// `sceLncUtilLaunchApp` → `sceSystemServiceLaunchApp` flow. Title
/// must already be registered in app.db (we surface the existing
/// `register_title_*` flow elsewhere). Re-exposed in 2.2.26 after
/// previously being gated out of the UI.
#[derive(Debug, serde::Deserialize)]
struct AppLaunchReq {
    #[serde(alias = "console", alias = "host")]
    addr: Option<String>,
    title_id: String,
    /// Go ahead even though friends are playing through Play Together (together_guard.rs).
    #[serde(default, deserialize_with = "together_guard::de_confirm")]
    confirm_friends: bool,
}

/// Launch an installed title on the console.
///
/// A launch replaces the game running now: with friends playing through Play Together, 409
/// `friends_playing` unless confirmed (together_guard.rs).
async fn ps5_app_launch(
    headers: HeaderMap,
    Query(confirm): Query<together_guard::ConfirmQuery>,
    Json(req): Json<AppLaunchReq>,
) -> axum::response::Response {
    let Some(addr) = required_console_addr(req.addr) else {
        return missing_console_addr();
    };
    if let Some(r) =
        together_guard::check(Some(&addr), &headers, req.confirm_friends || confirm.yes())
    {
        return r;
    }
    let title_id = req.title_id;
    let started = std::time::Instant::now();
    crate::log_at!(Info, "files", "app_launch: addr={addr} title_id={title_id}");
    let title_for_log = title_id.clone();
    match tokio::task::spawn_blocking(move || app_launch(&addr, &title_id))
        .await
        .map_err(anyhow::Error::from)
        .and_then(|r| r)
    {
        Ok(()) => {
            crate::log_at!(
                Info,
                "files",
                "app_launch ok: {title_for_log} in {} ms",
                started.elapsed().as_millis()
            );
            (StatusCode::OK, Json(serde_json::json!({ "ok": true }))).into_response()
        }
        Err(e) => {
            crate::log_at!(
                Warn,
                "files",
                "app_launch failed: {title_for_log} in {} ms: {e}",
                started.elapsed().as_millis()
            );
            json_err(StatusCode::BAD_GATEWAY, format!("{e:#}")).into_response()
        }
    }
}

/// Opens a game's Game Hub page on the console's screen (the helper's `app.link`, a console link
/// handed to the system UI). Like a launch it takes the screen: with friends playing through Play
/// Together, 409 `friends_playing` unless confirmed. 501 `unsupported` from a helper too old to
/// know console links; 502 with the reason when the console refuses or its firmware cannot.
async fn ps5_app_hub(
    headers: HeaderMap,
    Query(confirm): Query<together_guard::ConfirmQuery>,
    Json(req): Json<AppLaunchReq>,
) -> axum::response::Response {
    let Some(addr) = required_console_addr(req.addr) else {
        return missing_console_addr();
    };
    if let Some(r) =
        together_guard::check(Some(&addr), &headers, req.confirm_friends || confirm.yes())
    {
        return r;
    }
    let title_id = req.title_id;
    if !ps5upload_core::app_lifecycle::link_title_id_ok(&title_id) {
        return json_err(StatusCode::BAD_REQUEST, "bad_title_id").into_response();
    }
    crate::log_at!(Info, "files", "app_hub: addr={addr} title_id={title_id}");
    let t = title_id.clone();
    match tokio::task::spawn_blocking(move || {
        ps5upload_core::app_lifecycle::app_open_hub(&addr, &t)
    })
    .await
    .map_err(anyhow::Error::from)
    .and_then(|r| r)
    {
        Ok(true) => (StatusCode::OK, Json(serde_json::json!({ "ok": true }))).into_response(),
        Ok(false) => json_err(StatusCode::NOT_IMPLEMENTED, "unsupported").into_response(),
        Err(e) => {
            crate::log_at!(Warn, "files", "app_hub failed: {title_id}: {e}");
            json_err(StatusCode::BAD_GATEWAY, format!("{e:#}")).into_response()
        }
    }
}

/// Stage + register a PS5 game folder so Sony's launcher picks it up
/// in the XMB. `src_path` may live on /data, /mnt/ext*, /mnt/usb*, or
/// inside a mounted /mnt/ps5upload/ image. Idempotent: re-registering
/// the same path is a no-op (Sony's installer returns 0x80990002,
/// which the payload normalises). Re-exposed in 2.2.26 — engine core
/// and payload were already wired but the HTTP/Tauri layer hadn't
/// been opened up.
#[derive(Debug, serde::Deserialize)]
struct AppRegisterReq {
    #[serde(alias = "console", alias = "host")]
    addr: Option<String>,
    src_path: String,
    /// 2.2.26 opt-in: rewrite `<src>/sce_sys/param.json`'s
    /// `applicationDrmType` to `"standard"` before staging. Default
    /// false (don't touch the user's source).
    #[serde(default)]
    patch_drm_type: Option<bool>,
}

async fn ps5_app_register(
    State(_state): State<AppState>,
    Json(req): Json<AppRegisterReq>,
) -> impl IntoResponse {
    let Some(addr) = required_console_addr(req.addr) else {
        return missing_console_addr();
    };
    // Counted busy from here, before any await: a stop or removal of the helper running
    // now refuses this, and one that starts later sees this job (helper_stop::try_enter).
    let Some(busy) = helper_stop::try_enter(&addr) else {
        return helper_stop::stopping_refusal();
    };
    let src_path = req.src_path;
    let patch_drm_type = req.patch_drm_type.unwrap_or(false);
    let started = std::time::Instant::now();
    crate::log_at!(
        Info,
        "files",
        "app_register: addr={addr} src_path={src_path} patch_drm_type={patch_drm_type}"
    );
    let path_for_log = src_path.clone();
    match tokio::task::spawn_blocking(move || {
        let _busy = busy;
        app_register(&addr, &src_path, patch_drm_type)
    })
    .await
    .map_err(anyhow::Error::from)
    .and_then(|r| r)
    {
        Ok(result) => {
            crate::log_at!(
                Info,
                "files",
                "app_register ok: {path_for_log} -> {} ({}) in {} ms",
                result.title_id,
                result.title_name,
                started.elapsed().as_millis()
            );
            (StatusCode::OK, Json::<RegisterResult>(result)).into_response()
        }
        Err(e) => {
            crate::log_at!(
                Warn,
                "files",
                "app_register failed: {path_for_log} in {} ms: {e}",
                started.elapsed().as_millis()
            );
            json_err(StatusCode::BAD_GATEWAY, format!("{e:#}")).into_response()
        }
    }
}

/// Reverse of `app_register`, and the uninstall of a package install. A
/// Sony refusal is an error (502) from a 7.1.6 helper; from an older one it is
/// `sony_uninstall_refused` in an `ok` reply, which the client must check
/// (#476). `still_present` says the title was still listed, or still on the
/// home screen, after Sony accepted (`null` from an older helper);
/// `unverified` that app.db could not be read to check the home screen; and
/// `managed_by: "shadowmount"` + `image` that ShadowMount+ registers it from
/// that image and puts it back on its next scan while the image is in a scan
/// folder (#879).
#[derive(Debug, serde::Deserialize)]
struct AppUnregisterReq {
    #[serde(alias = "console", alias = "host")]
    addr: Option<String>,
    title_id: String,
    /// Only take off a folder or image registration (#884): a helper from 12.6.16 on then
    /// refuses, before touching anything, a title the console's own installer has installed
    /// (`unregister_title_installed:<where>`), instead of uninstalling that game. Older helpers
    /// ignore it. Default false: the game page's Uninstall of a package install.
    #[serde(default)]
    registration_only: bool,
    /// Also delete what the title plays from: the `path` `GET /api/ps5/app/uninstall-source`
    /// named (a folder, or a disk image whose mount is taken down first). Refused with 409
    /// before anything is touched when that is no longer what the title plays from
    /// (`source_changed`), or when a walk of the whole folder, made again here, finds another
    /// game in it, a folder it can't read or no end (`source_not_deletable: <reason>`). The
    /// uninstall is then registration-only, and the path is deleted only once it succeeded:
    /// `source_deleted`, and `source_error` when it was kept.
    #[serde(default)]
    delete_source: Option<String>,
}

/// What became of the source `delete_source` named.
#[derive(Debug, Default)]
struct SourceDelete {
    deleted: bool,
    error: Option<String>,
}

/// Delete the source an uninstall just freed: unmount an image first, then delete it. Nothing
/// when the uninstall did not finish (Sony refused, or the title is still listed).
fn delete_uninstalled_source(
    addr: &str,
    src: &uninstall_source::UninstallSource,
    outcome: &ps5upload_core::fs_ops::UnregisterOutcome,
) -> SourceDelete {
    let mut out = SourceDelete::default();
    if outcome.refusal_stands() || outcome.still_present == Some(true) {
        out.error = Some("uninstall_not_finished".into());
        return out;
    }
    if let Some(mount) = src.mount_point.as_deref() {
        // The title's own bind went with the uninstall; let that settle before the unmount.
        std::thread::sleep(std::time::Duration::from_millis(400));
        if let Err(e) = ps5upload_core::fs_ops::fs_unmount(addr, mount) {
            out.error = Some(format!("unmount_failed: {e:#}"));
            return out;
        }
    }
    let timeout = std::time::Duration::from_secs(60 * 60);
    match fs_delete_with_op_id(addr, &src.path, 0, Some(timeout)) {
        Ok(()) => out.deleted = true,
        Err(e) => out.error = Some(format!("{e:#}")),
    }
    out
}

/// How long an uninstall may still be deleting the game's package before it is reported as still
/// there.
const PACKAGE_GONE_WAIT: std::time::Duration = std::time::Duration::from_secs(20);

/// Whether the game's package is still on a drive `wait` after an uninstall the helper called done
/// (#1319): the helper asks what the lists show, and a package with no app.db row is in none of
/// them, yet takes the game's whole size. `on_disk`: None when the drives could not be read, which
/// changes nothing.
fn package_outlives_uninstall(
    wait: std::time::Duration,
    on_disk: impl Fn() -> Option<bool>,
) -> bool {
    let until = std::time::Instant::now() + wait;
    while on_disk() == Some(true) {
        let left = until.saturating_duration_since(std::time::Instant::now());
        if left.is_zero() {
            return true;
        }
        std::thread::sleep(left.min(std::time::Duration::from_secs(1)));
    }
    false
}

async fn ps5_app_unregister(
    State(_state): State<AppState>,
    Json(req): Json<AppUnregisterReq>,
) -> impl IntoResponse {
    // Destructive: acts only on the console the request names, never the default one.
    let Some(addr) = required_console_addr(req.addr) else {
        return missing_console_addr();
    };
    let title_id = req.title_id;
    let delete_source = req
        .delete_source
        .map(|p| p.trim().trim_end_matches('/').to_string())
        .filter(|p| !p.is_empty());
    // Deleting a game's folder never comes with the uninstall of the console's own install of
    // the same title id (#884): registration-only then.
    let registration_only = req.registration_only || delete_source.is_some();
    let started = std::time::Instant::now();
    crate::log_at!(
        Info,
        "files",
        "app_unregister: addr={addr} title_id={title_id} registration_only={registration_only} \
         delete_source={delete_source:?}"
    );
    // The source is resolved BEFORE the uninstall: the registration it is read from goes with it.
    let mut source: Option<uninstall_source::UninstallSource> = None;
    let mut busy = None;
    if let Some(want) = delete_source {
        let Some(b) = helper_stop::try_enter(&addr) else {
            return helper_stop::stopping_refusal();
        };
        busy = Some(b);
        folder_sizes::changed(&addr, &[&want]);
        let (a, t) = (addr.clone(), title_id.clone());
        // A folder is walked again, whole (it may hold another game the answer of
        // uninstall-source did not see, or that answer may be old).
        let refusal = match tokio::task::spawn_blocking(move || {
            uninstall_source::checked_for_delete(&a, &t, &want)
        })
        .await
        {
            Ok(Ok(src)) => {
                source = Some(src);
                None
            }
            Ok(Err(refusal)) => Some(refusal),
            Err(e) => Some(e.to_string()),
        };
        if let Some(r) = refusal {
            crate::log_at!(
                Warn,
                "files",
                "app_unregister: {title_id} refused before anything was touched: {r}"
            );
            return json_err(StatusCode::CONFLICT, r).into_response();
        }
    }
    let title_for_log = title_id.clone();
    let addr_for_note = addr.clone();
    // Sony's uninstall removes the title's own folder (#974).
    if looks_like_title_id(&title_id) {
        folder_sizes::changed(&addr, &[format!("/user/app/{title_id}")]);
    }
    // Uninstalling changes which artwork exists, so drop this console's
    // cached images now rather than letting them age out — the user would
    // otherwise see a cover for a title they just removed.
    match tokio::task::spawn_blocking(move || {
        let _busy = busy;
        icon_cache::invalidate_console(&addr);
        let mut outcome = app_unregister_scoped(&addr, &title_id, registration_only)?;
        if !registration_only && !outcome.sony_refused() && outcome.still_present == Some(false) {
            outcome.still_present = Some(package_outlives_uninstall(PACKAGE_GONE_WAIT, || {
                pkg_install::base_package_on_disk(&addr, &title_id)
            }));
        }
        let deleted = source.as_ref().map(|src| {
            (
                src.path.clone(),
                delete_uninstalled_source(&addr, src, &outcome),
            )
        });
        Ok::<_, anyhow::Error>((outcome, deleted))
    })
    .await
    .map_err(anyhow::Error::from)
    .and_then(|r| r)
    {
        Ok((outcome, deleted)) => {
            if let Some((path, d)) = &deleted {
                if d.deleted {
                    crate::log_at!(Info, "files", "app_unregister: deleted its source {path}");
                } else {
                    crate::log_at!(
                        Warn,
                        "files",
                        "app_unregister: kept its source {path}: {}",
                        d.error.as_deref().unwrap_or("?")
                    );
                }
            }
            if let Some(by) = outcome.managed_by.as_deref() {
                // #879: ShadowMount+ registers the title again while its image is in a scan
                // folder; a bug report has to show that, whatever the result below.
                crate::log_at!(
                    Warn,
                    "files",
                    "app_unregister: {title_for_log} is registered by {by} from {}: it \
                     comes back on its next scan while that image is in a scan folder",
                    outcome.image.as_deref().unwrap_or("its image")
                );
            }
            // Our teardown succeeded. Sony's own uninstall is a SEPARATE
            // result and may have been refused — report it instead of
            // flattening both into a bare `ok: true`, which is what let a
            // 0x80B21B02 refusal masquerade as a successful uninstall while
            // the title stayed in Settings → Storage.
            if outcome.sony_refused() && !outcome.refusal_stands() {
                crate::log_at!(
                    Warn,
                    "files",
                    "app_unregister: {title_for_log} — sceAppInstUtilAppUninstall refused with \
                     rc=0x{:08X}, but our registration is gone and the title is no longer listed \
                     ({} ms)",
                    outcome.sony_uninstall_rc,
                    started.elapsed().as_millis()
                );
            } else if outcome.sony_refused() {
                crate::log_at!(
                    Warn,
                    "files",
                    "app_unregister: {title_for_log} — our teardown ok in {} ms, but \
                     sceAppInstUtilAppUninstall REFUSED with rc=0x{:08X}; the title may \
                     remain in Settings → Storage",
                    started.elapsed().as_millis(),
                    outcome.sony_uninstall_rc
                );
            } else if outcome.unverified {
                // #879: app.db could not be read, so the helper could not confirm it is gone.
                crate::log_at!(
                    Warn,
                    "files",
                    "app_unregister: {title_for_log} — Sony accepted in {} ms, but the \
                     helper could not read app.db to confirm the title is off the home screen",
                    started.elapsed().as_millis()
                );
            } else if outcome.still_present == Some(true) {
                // WARN so a bug report carries it: the game is still listed (#476).
                crate::log_at!(
                    Warn,
                    "files",
                    "app_unregister: {title_for_log} — Sony accepted in {} ms, but the \
                     title's folders are still on the console",
                    started.elapsed().as_millis()
                );
            } else {
                crate::log_at!(
                    Info,
                    "files",
                    "app_unregister ok: {title_for_log} in {} ms",
                    started.elapsed().as_millis()
                );
            }
            let failed = if outcome.refusal_stands() {
                Some("refused")
            } else if outcome.unverified {
                Some("unverified")
            } else if outcome.still_present == Some(true) {
                Some("still_present")
            } else {
                None
            };
            title_records_api::note(
                &addr_for_note,
                &title_for_log,
                failed.map(|f| (Some(outcome.sony_uninstall_rc), f.to_string())),
            );
            let mut body = serde_json::json!({
                "ok": true,
                "sony_uninstall_refused": outcome.refusal_stands(),
                "sony_uninstall_rc": format!("0x{:08X}", outcome.sony_uninstall_rc),
                "still_present": outcome.still_present,
                "unverified": outcome.unverified,
                "managed_by": outcome.managed_by,
                "image": outcome.image,
            });
            if let Some((path, d)) = deleted {
                body["source_path"] = path.into();
                body["source_deleted"] = d.deleted.into();
                body["source_error"] = d.error.into();
            }
            (StatusCode::OK, Json(body)).into_response()
        }
        Err(e) => {
            crate::log_at!(
                Warn,
                "files",
                "app_unregister failed: {title_for_log} in {} ms: {e}",
                started.elapsed().as_millis()
            );
            title_records_api::note(
                &addr_for_note,
                &title_for_log,
                Some((None, format!("{e:#}"))),
            );
            json_err(StatusCode::BAD_GATEWAY, format!("{e:#}")).into_response()
        }
    }
}

async fn ps5_fs_unmount(
    State(_state): State<AppState>,
    Json(req): Json<FsUnmountReq>,
) -> impl IntoResponse {
    let Some(addr) = required_console_addr(req.addr) else {
        return missing_console_addr();
    };
    let mount_point = req.mount_point;
    let started = std::time::Instant::now();
    crate::log_at!(
        Info,
        "files",
        "fs_unmount: addr={addr} mount_point={mount_point}"
    );
    let mp_for_log = mount_point.clone();
    match tokio::task::spawn_blocking(move || fs_unmount(&addr, &mount_point))
        .await
        .map_err(anyhow::Error::from)
        .and_then(|r| r)
    {
        Ok(()) => {
            crate::log_at!(
                Info,
                "files",
                "fs_unmount ok: {mp_for_log} in {} ms",
                started.elapsed().as_millis()
            );
            (StatusCode::OK, Json(serde_json::json!({ "ok": true }))).into_response()
        }
        Err(e) => {
            crate::log_at!(
                Warn,
                "files",
                "fs_unmount failed: {mp_for_log} in {} ms: {e}",
                started.elapsed().as_millis()
            );
            json_err(StatusCode::BAD_GATEWAY, format!("{e:#}")).into_response()
        }
    }
}

async fn ps5_fs_chmod(
    State(_state): State<AppState>,
    Json(req): Json<FsChmodReq>,
) -> impl IntoResponse {
    let Some(addr) = required_console_addr(req.addr) else {
        return missing_console_addr();
    };
    // Counted busy from here, before any await: a stop or removal of the helper running
    // now refuses this, and one that starts later sees this job (helper_stop::try_enter).
    let Some(busy) = helper_stop::try_enter(&addr) else {
        return helper_stop::stopping_refusal();
    };
    let path = req.path;
    let mode = req.mode;
    let recursive = req.recursive;
    let started = std::time::Instant::now();
    crate::log_at!(
        Info,
        "files",
        "fs_chmod: addr={addr} path={path} mode={mode} recursive={recursive}"
    );
    let path_for_log = path.clone();
    // Recursive chmod on a 20k-file game folder routinely runs past the
    // default 30 s socket timeout — the payload walks the tree serially
    // and ack-acks per directory. The Library "Fix permissions" button is
    // the main caller and would silently fail with a "PS5 stopped
    // responding" toast on a big folder. 600 s caps it at "user-noticeable
    // but won't infinite-hang."
    let io_timeout = if recursive {
        Some(std::time::Duration::from_secs(600))
    } else {
        None
    };
    match tokio::task::spawn_blocking(move || {
        // Marks the console busy for the job: a helper stop is refused meanwhile.
        let _busy = busy;
        ps5upload_core::fs_ops::fs_chmod_with_timeout(&addr, &path, &mode, recursive, io_timeout)
    })
    .await
    .map_err(anyhow::Error::from)
    .and_then(|r| r)
    {
        Ok(()) => {
            crate::log_at!(
                Info,
                "files",
                "fs_chmod ok: {path_for_log} in {} ms",
                started.elapsed().as_millis()
            );
            (StatusCode::OK, Json(serde_json::json!({ "ok": true }))).into_response()
        }
        Err(e) => {
            crate::log_at!(
                Warn,
                "files",
                "fs_chmod failed: {path_for_log} in {} ms: {e}",
                started.elapsed().as_millis()
            );
            api_types::payload_error(StatusCode::BAD_GATEWAY, &e)
        }
    }
}

/// GET /api/ps5/fs/op-status?op_id=N&addr=...
///
/// Snapshot the in-flight FS op identified by `op_id` (a 64-bit
/// value the client generated and passed to fs/copy). Used by the
/// client to drive a per-byte progress bar + speed indicator while
/// the FS_COPY HTTP call is still blocked. `silent_ms` is how long nothing has come from the
/// console: a few seconds are normal, more may mean that it is off. `saving` (a dump to this
/// computer): everything has arrived and this computer still makes the files permanent,
/// `save_files_left` of `save_files_total`. Returns 404 if the op
/// isn't currently registered (already finished or never started).
#[derive(Deserialize)]
struct FsOpStatusQuery {
    op_id: u64,
    #[serde(alias = "console", alias = "host")]
    addr: Option<String>,
}

async fn ps5_fs_op_status(
    State(state): State<AppState>,
    Query(q): Query<FsOpStatusQuery>,
) -> impl IntoResponse {
    let addr = console_addr_or_default(q.addr, &state.default_ps5_addr);
    let op_id = q.op_id;
    // An op this engine runs over AVA1 answers from its own registry; any other id falls
    // through to the console.
    let snap = match ps5upload_ava1::copy::op_snapshot(op_id) {
        Some(snap) => snap,
        None => match tokio::task::spawn_blocking(move || fs_op_status(&addr, op_id))
            .await
            .map_err(anyhow::Error::from)
            .and_then(|r| r)
        {
            Ok(snap) if snap.found => snap,
            Ok(_) => {
                return json_err(StatusCode::NOT_FOUND, "op_id not in flight").into_response();
            }
            Err(e) => return json_err(StatusCode::BAD_GATEWAY, format!("{e:#}")).into_response(),
        },
    };
    (
        StatusCode::OK,
        Json(serde_json::json!({
            "op_id": snap.op_id,
            "kind": snap.kind,
            "from": snap.from,
            "to": snap.to,
            "total_bytes": snap.total_bytes,
            "bytes_copied": snap.bytes_copied,
            "cancel_requested": snap.cancel_requested,
            "silent_ms": snap.silent_ms,
            "saving": snap.saving.is_some(),
            "save_files_left": snap.saving.map(|s| s.0),
            "save_files_total": snap.saving.map(|s| s.1),
        })),
    )
        .into_response()
}

/// POST /api/ps5/fs/op-cancel — body `{"op_id": N, "addr": "..."}`.
///
/// Asks the payload to set the cancel flag on op N. The actual
/// cp_rf loop checks the flag every 4 MiB, so a multi-GiB copy
/// stops within ~one disk-IO worth of bytes (sub-second on PS5
/// NVMe). Returns `{"cancelled": true}` on success, `{"cancelled":
/// false}` if the op_id wasn't recognized (already finished or
/// never registered — both treated as success from the client's
/// perspective: "the op you wanted to cancel isn't running").
#[derive(Deserialize)]
struct FsOpCancelReq {
    op_id: u64,
    #[serde(alias = "console", alias = "host")]
    addr: Option<String>,
}

/// Stops a console file operation: this engine's own job if it runs one with that id, else the
/// helper's. False when nothing with that id is running.
async fn cancel_fs_op(addr: String, op_id: u64) -> anyhow::Result<bool> {
    crate::log_at!(Info, "files", "fs_op_cancel: op_id={op_id}");
    if ps5upload_ava1::copy::op_cancel(op_id) {
        return Ok(true);
    }
    tokio::task::spawn_blocking(move || fs_op_cancel(&addr, op_id))
        .await
        .map_err(anyhow::Error::from)
        .and_then(|r| r)
}

async fn ps5_fs_op_cancel(Json(req): Json<FsOpCancelReq>) -> impl IntoResponse {
    let Some(addr) = required_console_addr(req.addr) else {
        return missing_console_addr();
    };
    match cancel_fs_op(addr, req.op_id).await {
        Ok(found) => (
            StatusCode::OK,
            Json(serde_json::json!({ "cancelled": found })),
        )
            .into_response(),
        Err(e) => json_err(StatusCode::BAD_GATEWAY, format!("{e:#}")).into_response(),
    }
}

async fn ps5_fs_mkdir(Json(req): Json<FsPathReq>) -> impl IntoResponse {
    let Some(addr) = required_console_addr(req.addr) else {
        return missing_console_addr();
    };
    let path = req.path;
    let started = std::time::Instant::now();
    crate::log_at!(Info, "files", "fs_mkdir: addr={addr} path={path}");
    let path_for_log = path.clone();
    match tokio::task::spawn_blocking(move || fs_mkdir(&addr, &path))
        .await
        .map_err(anyhow::Error::from)
        .and_then(|r| r)
    {
        Ok(()) => {
            crate::log_at!(
                Info,
                "files",
                "fs_mkdir ok: {path_for_log} in {} ms",
                started.elapsed().as_millis()
            );
            (StatusCode::OK, Json(serde_json::json!({ "ok": true }))).into_response()
        }
        Err(e) => {
            crate::log_at!(
                Warn,
                "files",
                "fs_mkdir failed: {path_for_log} in {} ms: {e}",
                started.elapsed().as_millis()
            );
            api_types::payload_error(StatusCode::BAD_GATEWAY, &e)
        }
    }
}

// ─── Hardware monitoring ─────────────────────────────────────────────

async fn ps5_hw_info(
    State(state): State<AppState>,
    Query(q): Query<AddrQuery>,
) -> impl IntoResponse {
    let addr = console_addr_or_default(q.addr, &state.default_ps5_addr);
    let console = addr.clone();
    let r: Result<HwInfo, anyhow::Error> = tokio::task::spawn_blocking(move || hw_info(&addr))
        .await
        .map_err(anyhow::Error::from)
        .and_then(|r| r);
    match r {
        Ok(v) => {
            // Firmware and model, for a helper_send_silence record (helper_silence.rs).
            helper_silence::note_hw(&console, &v);
            (StatusCode::OK, Json(v)).into_response()
        }
        Err(e) => json_err(StatusCode::BAD_GATEWAY, format!("{e:#}")).into_response(),
    }
}

/// The fallback read's deadline: with the full read's 30 s, it stays inside the app's 60 s.
const HW_TEMPS_FALLBACK_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(10);

/// The full read, or when it fails or stalls the basic temperatures with `extended_error` saying
/// why the rest is missing. The helper answers one reply for a read: a single getter that fails or
/// hangs (seen while a game runs) would otherwise hide the temperatures it read fine.
fn hw_temps_with_fallback(
    full: impl FnOnce() -> anyhow::Result<HwTemps>,
    basic: impl FnOnce() -> anyhow::Result<HwTemps>,
    has_more_than_basic: bool,
) -> anyhow::Result<HwTemps> {
    let e = match full() {
        Ok(t) => return Ok(t),
        Err(e) if !has_more_than_basic => return Err(e),
        Err(e) => e,
    };
    let why = format!("{e:#}");
    crate::log_warn!("hw_temps: the full read failed, trying the basic one: {why}");
    match basic() {
        Ok(mut t) => {
            t.extended_error = Some(why);
            Ok(t)
        }
        // The helper is not answering at all: the first error says so best.
        Err(_) => Err(e),
    }
}

async fn ps5_hw_temps(
    State(state): State<AppState>,
    Query(q): Query<HwTempsQuery>,
) -> impl IntoResponse {
    let addr = console_addr_or_default(q.addr, &state.default_ps5_addr);
    let extended = q.extended.unwrap_or(0) != 0;
    let clocks = q.clocks.unwrap_or(0) != 0;
    let r: Result<HwTemps, anyhow::Error> = tokio::task::spawn_blocking(move || {
        hw_temps_with_fallback(
            || hw_temps_with_clocks(&addr, extended, clocks),
            || ps5upload_core::hw::hw_temps_basic_within(&addr, HW_TEMPS_FALLBACK_TIMEOUT),
            extended || clocks,
        )
    })
    .await
    .map_err(anyhow::Error::from)
    .and_then(|r| r);
    match r {
        Ok(v) => (StatusCode::OK, Json(v)).into_response(),
        Err(e) => json_err(StatusCode::BAD_GATEWAY, format!("{e:#}")).into_response(),
    }
}

/// Recent PS5 kernel log (`sysctl kern.msgbuf`). Surfaces "why didn't
/// the payload load / what silently failed" directly in the desktop's
/// diagnostics panel — no need to FTP/ssh into the console. Body is
/// raw text (kernel printf output); UI just shows it in a scrollable
/// monospace area.
async fn ps5_syslog_tail(
    State(state): State<AppState>,
    Query(q): Query<AddrQuery>,
) -> impl IntoResponse {
    let addr = console_addr_or_default(q.addr, &state.default_ps5_addr);
    let r: Result<String, anyhow::Error> =
        tokio::task::spawn_blocking(move || ps5upload_core::hw::syslog_tail(&addr))
            .await
            .map_err(anyhow::Error::from)
            .and_then(|r| r);
    match r {
        Ok(v) => (StatusCode::OK, Json(console_log_reply(&v))).into_response(),
        Err(e) => json_err(StatusCode::BAD_GATEWAY, format!("{e:#}")).into_response(),
    }
}

async fn ps5_hw_power(
    State(state): State<AppState>,
    Query(q): Query<AddrQuery>,
) -> impl IntoResponse {
    let addr = console_addr_or_default(q.addr, &state.default_ps5_addr);
    let r: Result<HwPower, anyhow::Error> = tokio::task::spawn_blocking(move || hw_power(&addr))
        .await
        .map_err(anyhow::Error::from)
        .and_then(|r| r);
    match r {
        Ok(v) => (StatusCode::OK, Json(v)).into_response(),
        Err(e) => json_err(StatusCode::BAD_GATEWAY, format!("{e:#}")).into_response(),
    }
}

// ── System clock (TIME_GET / TIME_SET) ─────────────────────────────

#[derive(Debug, serde::Deserialize)]
struct TimeSyncReq {
    #[serde(alias = "console", alias = "host")]
    addr: Option<String>,
    /// Target wall-clock time as unix seconds (UTC). Required when
    /// `use_ntp` is false (or absent): a missing one is a 400, never a
    /// clock set to 1970. Ignored when `use_ntp` is true, so an NTP sync
    /// may omit it entirely.
    #[serde(default)]
    target_unix_seconds: Option<i64>,
    /// When true, the engine queries an NTP server (Cloudflare/Google/
    /// pool.ntp.org) for the current time instead of using the client-
    /// provided `target_unix_seconds`. This avoids PC-clock drift and
    /// is the recommended mode for accurate time sync.
    #[serde(default)]
    use_ntp: bool,
    /// Optional custom NTP server. Defaults to Cloudflare → Google →
    /// pool.ntp.org → Windows (first success wins).
    ntp_server: Option<String>,
}

#[derive(Debug, serde::Serialize)]
struct TimeSyncResp {
    /// Raw payload-reported `ok` field. Note `ok: true` doesn't mean
    /// the clock moved — see `stub_no_op` for the detection.
    ok: bool,
    err_code: u32,
    /// Short, user-readable reason for the err_code. Empty when ok.
    reason: String,
    prior_unix: i64,
    new_unix: i64,
    /// True when the payload reported `ok` but the post-set unix is
    /// still &gt;5s away from the requested target. Indicates the SDK
    /// stub returned success without actually touching the clock.
    stub_no_op: bool,
    /// True when the payload set the clock via `settimeofday` because
    /// the SCE call was unavailable, rejected, or a no-op. Surfaced
    /// because it has a visible consequence: settimeofday moves the
    /// kernel wall clock underneath ShellCore, so Sony's Settings UI
    /// may keep showing the old time until reopened.
    used_fallback: bool,
    /// The epoch the console was actually asked to adopt.
    target_unix: i64,
    /// Where `target_unix` came from — "ntp" or "client".
    source: String,
    /// Which NTP server answered. None when `source` is "client".
    ntp_server: Option<String>,
}

async fn ps5_time_get_route(
    State(state): State<AppState>,
    Query(q): Query<AddrQuery>,
) -> impl IntoResponse {
    let addr = console_addr_or_default(q.addr, &state.default_ps5_addr);
    let r: Result<PsTime, anyhow::Error> = tokio::task::spawn_blocking(move || ps5_time_get(&addr))
        .await
        .map_err(anyhow::Error::from)
        .and_then(|r| r);
    match r {
        Ok(v) => (StatusCode::OK, Json(v)).into_response(),
        Err(e) => json_err(StatusCode::BAD_GATEWAY, format!("{e:#}")).into_response(),
    }
}

/// A host name or an IP address, nothing else: the engine sends this server a UDP packet.
fn valid_ntp_server(server: &str) -> bool {
    if server.parse::<std::net::IpAddr>().is_ok() {
        return true;
    }
    !server.is_empty()
        && server.len() <= 253
        && server.split('.').all(|label| {
            !label.is_empty()
                && label.len() <= 63
                && !label.starts_with('-')
                && !label.ends_with('-')
                && label
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b == b'-')
        })
}

async fn ps5_time_sync_route(Json(req): Json<TimeSyncReq>) -> impl IntoResponse {
    let Some(addr) = required_console_addr(req.addr) else {
        return missing_console_addr();
    };

    // Resolve the target time: either from NTP or from the client-provided value.
    if let Some(server) = req.ntp_server.as_deref().filter(|_| req.use_ntp) {
        if !valid_ntp_server(server) {
            return json_err(
                StatusCode::BAD_REQUEST,
                "ntp_server must be a host name or an IP address",
            )
            .into_response();
        }
    }
    let (target, source, ntp_server) = if req.use_ntp {
        let custom = req.ntp_server.clone();
        let ntp_result = tokio::task::spawn_blocking(move || {
            let servers: Vec<&str> = match &custom {
                Some(s) => vec![s.as_str()],
                None => ps5upload_core::sys_time::DEFAULT_NTP_SERVERS.to_vec(),
            };
            ps5upload_core::sys_time::ntp_query_unix_seconds_with_server(&servers)
        })
        .await
        .map_err(anyhow::Error::from)
        .and_then(|r| r);
        match ntp_result {
            Ok((server, ts)) => (ts, "ntp", Some(server)),
            Err(e) => {
                return json_err(StatusCode::BAD_GATEWAY, format!("NTP query failed: {e:#}"))
                    .into_response();
            }
        }
    } else {
        match req.target_unix_seconds {
            Some(t) if t > 0 => (t, "client", None),
            _ => {
                return json_err(
                    StatusCode::BAD_REQUEST,
                    "target_unix_seconds is required unless use_ntp is set",
                )
                .into_response();
            }
        }
    };

    let target_final = target;
    let r: Result<PsTimeSetResult, anyhow::Error> =
        tokio::task::spawn_blocking(move || ps5_time_set(&addr, target_final))
            .await
            .map_err(anyhow::Error::from)
            .and_then(|r| r);
    match r {
        Ok(v) => {
            // Stub-no-op heuristic: payload says ok, post-set get
            // succeeded (new_unix != -1), yet the clock is &gt;5s
            // away from what we asked for. Either the SDK stub is a
            // no-op on this firmware, or the underlying syscall is
            // refusing silently. Surface so the UI can warn.
            // i128 subtraction: `target` is request-controlled (i64 from
            // JSON) and `v.new_unix` is payload-derived, so `new_unix -
            // target` in i64 can overflow (e.g. target = i64::MIN) —
            // debug panics, release wraps to a wrong boolean. Widen so the
            // drift comparison is always correct.
            let stub_no_op =
                v.ok && v.new_unix >= 0 && (v.new_unix as i128 - target as i128).abs() > 5;
            let resp = TimeSyncResp {
                ok: v.ok,
                err_code: v.err_code,
                reason: sys_time_humanize(v.err_code),
                prior_unix: v.prior_unix,
                new_unix: v.new_unix,
                stub_no_op,
                used_fallback: v.used_fallback,
                target_unix: target,
                source: source.to_string(),
                ntp_server,
            };
            (StatusCode::OK, Json(resp)).into_response()
        }
        Err(e) => json_err(StatusCode::BAD_GATEWAY, format!("{e:#}")).into_response(),
    }
}

/// SMP-meta worker control. Wraps `smp_meta_control` in spawn_blocking
/// because the underlying Connection is sync TCP. The `addr` field on
/// the request body is optional — falls back to the engine's default
/// PS5 addr — keeping the route shape consistent with the rest of the
/// /api/ps5/* surface.
#[derive(serde::Deserialize)]
struct SmpMetaControlReq {
    #[serde(alias = "console", alias = "host")]
    addr: Option<String>,
    #[serde(flatten)]
    inner: ps5upload_core::smp_meta::SmpMetaControlRequest,
}

async fn ps5_smp_meta_control_route(Json(req): Json<SmpMetaControlReq>) -> impl IntoResponse {
    let Some(addr) = required_console_addr(req.addr) else {
        return missing_console_addr();
    };
    let inner = req.inner;
    let r: Result<ps5upload_core::smp_meta::SmpMetaControlAck, anyhow::Error> =
        tokio::task::spawn_blocking(move || {
            ps5upload_core::smp_meta::smp_meta_control(&addr, &inner)
        })
        .await
        .map_err(anyhow::Error::from)
        .and_then(|r| r);
    match r {
        Ok(v) => (StatusCode::OK, Json(v)).into_response(),
        Err(e) => json_err(StatusCode::BAD_GATEWAY, format!("{e:#}")).into_response(),
    }
}

async fn ps5_smp_meta_stats_route(
    State(state): State<AppState>,
    Query(q): Query<AddrQuery>,
) -> impl IntoResponse {
    let addr = console_addr_or_default(q.addr, &state.default_ps5_addr);
    let r: Result<ps5upload_core::smp_meta::SmpMetaStats, anyhow::Error> =
        tokio::task::spawn_blocking(move || ps5upload_core::smp_meta::smp_meta_stats(&addr))
            .await
            .map_err(anyhow::Error::from)
            .and_then(|r| r);
    match r {
        Ok(v) => (StatusCode::OK, Json(v)).into_response(),
        Err(e) => json_err(StatusCode::BAD_GATEWAY, format!("{e:#}")).into_response(),
    }
}

/// The internal drive as its filesystem counts it (`statfs` on `/user`, `/system_data` and
/// `/system_ex`), with each partition. Not the PS5's Settings > Storage figures: that screen
/// can show less free space (see `HwStorage`).
async fn ps5_hw_storage(
    State(state): State<AppState>,
    Query(q): Query<AddrQuery>,
) -> impl IntoResponse {
    let addr = console_addr_or_default(q.addr, &state.default_ps5_addr);
    let r: Result<HwStorage, anyhow::Error> =
        tokio::task::spawn_blocking(move || hw_storage(&addr))
            .await
            .map_err(anyhow::Error::from)
            .and_then(|r| r);
    match r {
        Ok(v) => (StatusCode::OK, Json(v)).into_response(),
        Err(e) => json_err(StatusCode::BAD_GATEWAY, format!("{e:#}")).into_response(),
    }
}

/// Drive SMART / temperature sensors. Enumerates `/dev/daN` disks via
/// CAM pass-through (SCSI LOG SENSE page 0x0D) and returns per-drive
/// temp, capacity, ident, and filesystem usage. Also includes fixed-
/// storage summaries (internal SSD + M.2 expansion).
async fn ps5_hw_drive_sensors(
    State(state): State<AppState>,
    Query(q): Query<AddrQuery>,
) -> impl IntoResponse {
    let addr = console_addr_or_default(q.addr, &state.default_ps5_addr);
    let r: Result<DriveSensorList, anyhow::Error> =
        tokio::task::spawn_blocking(move || drive_sensors(&addr))
            .await
            .map_err(anyhow::Error::from)
            .and_then(|r| r);
    match r {
        Ok(v) => (StatusCode::OK, Json(v)).into_response(),
        Err(e) => json_err(StatusCode::BAD_GATEWAY, format!("{e:#}")).into_response(),
    }
}

/// GET /api/ps5/proc/list — a light snapshot of running PS5 processes. The payload walks `allproc`
/// via kernel R/W and returns JSON directly; we pass it through largely untouched after a small
/// reshape into the typed `ProcList` shape. `/api/ps5/process/list` is the detailed one (title ids,
/// memory, kill support).
async fn ps5_proc_list(
    State(state): State<AppState>,
    Query(q): Query<AddrQuery>,
) -> impl IntoResponse {
    let addr = console_addr_or_default(q.addr, &state.default_ps5_addr);
    let r: Result<ProcList, anyhow::Error> = tokio::task::spawn_blocking(move || proc_list(&addr))
        .await
        .map_err(anyhow::Error::from)
        .and_then(|r| r);
    match r {
        Ok(v) => (StatusCode::OK, Json(v)).into_response(),
        Err(e) => json_err(StatusCode::BAD_GATEWAY, format!("{e:#}")).into_response(),
    }
}

// ── Process manager (Processes screen — distinct from PROC_LIST above:
// this is process_mgr's detailed pid/name/title_id/memory/kind view with
// kill support, not hw's lightweight snapshot) ──────────────────────────

/// GET /api/ps5/process/list — detailed process enumeration + kill support.
async fn ps5_process_list(
    State(state): State<AppState>,
    Query(q): Query<AddrQuery>,
) -> impl IntoResponse {
    let addr = console_addr_or_default(q.addr, &state.default_ps5_addr);
    let console = addr.clone();
    let r: Result<ProcessListResult, anyhow::Error> =
        tokio::task::spawn_blocking(move || process_list(&addr))
            .await
            .map_err(anyhow::Error::from)
            .and_then(|r| r);
    match r {
        Ok(v) => {
            // The other payloads running, for a helper_send_silence record (helper_silence.rs).
            helper_silence::note_processes(&console, &v);
            (StatusCode::OK, Json(v)).into_response()
        }
        Err(e) => json_err(StatusCode::BAD_GATEWAY, format!("{e:#}")).into_response(),
    }
}

#[derive(Debug, serde::Deserialize)]
struct ElfldrHealthQuery {
    #[serde(alias = "console", alias = "addr")]
    host: String,
    /// Also ask the helper on the PS5 how the port looks there.
    #[serde(default)]
    detail: bool,
}

/// GET /api/ps5/elfldr/health?host= — whether the loader on :9021 answers (`healthy`), took
/// the connection and never answered (`stuck`), or isn't there (`absent`).
///
/// Read `probed` first. When it is false the loader was NOT asked, and `health` is only assumed
/// (`healthy` does not mean that it answered): treat it as "not checked yet" and ask again in a few
/// minutes. `reason` says why: `helper_send_settling` (a helper is being sent, or was less than a
/// minute ago) or `console_booting` (the PS5 started moments ago and may still be loading its own
/// payloads).
///
/// `not_a_ps5` is true when a `stuck` one's address takes a connection on every port: a VPN's own
/// server or the like. With `detail=true`, an `absent` one also says how the port looks on the PS5
/// itself, asked of the helper there (`on_ps5`): `closed` (nothing listens, whatever the process
/// list says), `console_only` (held at 127.0.0.1 only: a loader open to the PS5 itself, or an old
/// connection of a payload with no loader left), `open` (something between here and the PS5 blocks
/// it), or null when no helper told.
async fn ps5_elfldr_health(Query(q): Query<ElfldrHealthQuery>) -> impl IntoResponse {
    let health = tokio::task::spawn_blocking(move || {
        if q.detail {
            elfldr_guard::health_answer_seen_there(q.host.trim(), 9021)
        } else {
            elfldr_guard::health_answer(q.host.trim(), 9021)
        }
    })
    .await;
    match health {
        Ok(a) => {
            let health: elfldr_guard::Health = a.health;
            let probed: bool = a.probed;
            let reason: Option<&str> = a.reason;
            let not_a_ps5: bool = a.not_a_ps5;
            let on_ps5: Option<ps5upload_core::diagnostics::LoaderPort> = a.on_ps5;
            (
                StatusCode::OK,
                Json(serde_json::json!({
                    "health": health, "probed": probed, "reason": reason, "not_a_ps5": not_a_ps5,
                    "on_ps5": on_ps5
                })),
            )
                .into_response()
        }
        Err(e) => json_err(StatusCode::INTERNAL_SERVER_ERROR, format!("{e}")).into_response(),
    }
}

#[derive(Debug, serde::Deserialize)]
struct ElfldrSwap {
    #[serde(alias = "console", alias = "addr")]
    host: String,
    /// A person chose this. Without it nothing is swapped (`skipped`, reason `not_asked`).
    #[serde(default)]
    asked: bool,
}

/// POST /api/ps5/elfldr/ensure {host, asked} — put the patched elfldr in place of the console's
/// stock one (see `elfldr_guard`), when a person asked for it (`asked: true`). One that already drops
/// a silent connection is the patched build and is kept (`current`, reason `already_patched`);
/// telling them apart takes about 15 s. Needs the helper up.
async fn ps5_elfldr_ensure(Json(q): Json<ElfldrSwap>) -> impl IntoResponse {
    let r = tokio::task::spawn_blocking(move || elfldr_guard::ensure(q.host.trim(), q.asked)).await;
    match r {
        Ok(Ok(outcome)) => (StatusCode::OK, Json(outcome)).into_response(),
        Ok(Err(e)) => json_err(StatusCode::BAD_GATEWAY, e).into_response(),
        Err(e) => json_err(StatusCode::INTERNAL_SERVER_ERROR, format!("{e}")).into_response(),
    }
}

/// The first time a console answers with the 6.0 helper, delete the pre-6.0 helper's folders (once per
/// console, remembered on disk; a failed attempt is retried on a later answer). Background and
/// best-effort: it never delays or fails the status answer.
fn spawn_console_upgrade_cleanup(console: String) {
    static RUNNING: std::sync::Mutex<Vec<String>> = std::sync::Mutex::new(Vec::new());
    let Some(dir) = ps5upload_core::state_dir::state_dir() else {
        return;
    };
    let host = console_addr(&console);
    if !migrate_6::console_pending(&dir, &host) {
        return;
    }
    {
        let mut running = RUNNING.lock().unwrap_or_else(|e| e.into_inner());
        if running.contains(&host) {
            return;
        }
        running.push(host.clone());
    }
    tokio::task::spawn_blocking(move || {
        let done = migrate_6::clean_console(|path| {
            fs_delete_with_op_id(&host, path, 0, Some(std::time::Duration::from_secs(300)))
                .map_err(|e| format!("{e:#}"))
        });
        if done {
            migrate_6::mark_console_done(&dir, &host);
            crate::log_info!("6.0 upgrade: removed the old transfer folders on {host}");
        }
        RUNNING
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .retain(|h| h != &host);
    });
}

#[derive(Debug, serde::Deserialize)]
struct KlogQuery {
    #[serde(alias = "console", alias = "host")]
    addr: Option<String>,
    max_bytes: Option<u32>,
}

/// GET /api/ps5/klog — read buffered kernel log.
///
/// Needed by the browser build's bug report: without it a web-generated
/// report carries no kernel log at all, and the collector treats the missing
/// command as "nothing to collect" rather than an error.
async fn ps5_klog(State(state): State<AppState>, Query(q): Query<KlogQuery>) -> impl IntoResponse {
    let addr = console_addr_or_default(q.addr, &state.default_ps5_addr);
    // Same 256 KiB ceiling the desktop command uses.
    let cap = q.max_bytes.unwrap_or(64 * 1024).min(256 * 1024);
    let r = tokio::task::spawn_blocking(move || klog_read(&addr, cap))
        .await
        .map_err(anyhow::Error::from)
        .and_then(|r| r);
    match r {
        Ok(text) => (StatusCode::OK, Json(console_log_reply(&text))).into_response(),
        Err(e) => json_err(StatusCode::BAD_GATEWAY, format!("{e:#}")).into_response(),
    }
}

/// A console's kernel log or syslog as a reply: nothing of ours writes a secret there, but
/// everything on the console can, and these go to whoever asks.
fn console_log_reply(text: &str) -> serde_json::Value {
    serde_json::json!({ "text": ps5upload_core::secret_text::without_secrets(text) })
}

/// GET /api/cache/artwork — how much disk the cached covers and capture previews take.
///
/// Exposed because cached artwork outlives the game it came from: the
/// files stay after a title is uninstalled. Small, and on the user's own
/// machine, but it is data that persists past its subject, so it should be
/// visible and removable rather than silently accumulating.
async fn cache_artwork_stats() -> impl IntoResponse {
    // Walks the cache folder: off the async workers.
    let (files, bytes) = tokio::task::spawn_blocking(|| {
        let (covers, previews) = (icon_cache::stats(), capture_thumbs::stats());
        (covers.0 + previews.0, covers.1 + previews.1)
    })
    .await
    .unwrap_or((0, 0));
    (
        StatusCode::OK,
        Json(api_types::ArtworkCacheStats { bytes, files }),
    )
}

/// DELETE /api/cache/artwork — remove every cached image.
///
/// Safe at any time: the cache is an optimisation, so the next render
/// simply reads from the console again.
async fn cache_artwork_clear() -> impl IntoResponse {
    let freed = tokio::task::spawn_blocking(|| icon_cache::clear() + capture_thumbs::clear())
        .await
        .unwrap_or(0);
    (
        StatusCode::OK,
        Json(api_types::ArtworkCacheCleared {
            freed_bytes: freed,
            ok: true,
        }),
    )
}

#[derive(Deserialize)]
struct AppInfoQueryParams {
    #[serde(alias = "console", alias = "host")]
    addr: Option<String>,
    title_id: String,
    /// Comma-separated key filter; omit for every key.
    keys: Option<String>,
}

/// GET /api/ps5/appinfo — per-title rows from appinfo.db.
///
/// appinfo.db is the database behind Settings → Storage, and it can
/// disagree with app.db and with what is actually on disk. Reading it is
/// how you tell those three apart when a title misbehaves.
async fn ps5_appinfo_query(
    State(state): State<AppState>,
    Query(q): Query<AppInfoQueryParams>,
) -> impl IntoResponse {
    let addr = console_addr_or_default(q.addr, &state.default_ps5_addr);
    let title_id = q.title_id;
    let keys = q.keys;
    let r = tokio::task::spawn_blocking(move || {
        ps5upload_core::diagnostics::appinfo_query(&addr, &title_id, keys.as_deref())
    })
    .await
    .map_err(anyhow::Error::from)
    .and_then(|r| r);
    match r {
        Ok(v) => (StatusCode::OK, Json(v)).into_response(),
        Err(e) => json_err(StatusCode::BAD_GATEWAY, format!("{e:#}")).into_response(),
    }
}

#[derive(Deserialize)]
struct HiddenIconsParams {
    #[serde(alias = "console", alias = "host")]
    addr: Option<String>,
}

/// GET /api/ps5/apps/hidden — the titles whose home-screen icon is hidden (#407), read live
/// from app.db so the list never drifts from the console.
async fn ps5_hidden_icons(
    State(state): State<AppState>,
    Query(q): Query<HiddenIconsParams>,
) -> impl IntoResponse {
    let addr = console_addr_or_default(q.addr, &state.default_ps5_addr);
    let r = tokio::task::spawn_blocking(move || ps5upload_core::diagnostics::hidden_icons(&addr))
        .await
        .map_err(anyhow::Error::from)
        .and_then(|r| r);
    match r {
        Ok(v) => (StatusCode::OK, Json(v)).into_response(),
        Err(e) => json_err(StatusCode::BAD_GATEWAY, format!("{e:#}")).into_response(),
    }
}

/// GET /api/ps5/net/ports — the ports held on the console (Discord ask). The helper binds
/// each port and closes it, so nothing on the console sees a connection. About a second.
async fn ps5_net_ports(
    State(state): State<AppState>,
    Query(q): Query<HiddenIconsParams>,
) -> impl IntoResponse {
    let addr = console_addr_or_default(q.addr, &state.default_ps5_addr);
    let r = tokio::task::spawn_blocking(move || ps5upload_core::diagnostics::console_ports(&addr))
        .await
        .map_err(anyhow::Error::from)
        .and_then(|r| r);
    match r {
        Ok(v) => (StatusCode::OK, Json(v)).into_response(),
        Err(e) => json_err(StatusCode::BAD_GATEWAY, format!("{e:#}")).into_response(),
    }
}

#[derive(Deserialize)]
struct UsbEjectReq {
    #[serde(alias = "console", alias = "host")]
    addr: Option<String>,
    mount_point: String,
    #[serde(default)]
    force: bool,
}

/// POST /api/ps5/usb/eject `{addr, mount_point, force}` — unmount a USB drive (`/mnt/usbN`)
/// so it can be pulled. Without `force`, `usb_eject_busy` means something on the console
/// holds it open; `force` unmounts anyway after a sync.
async fn ps5_usb_eject(
    installs: pkg_install::PkgInstallStateHandle,
    req: UsbEjectReq,
) -> axum::response::Response {
    let Some(addr) = required_console_addr(req.addr) else {
        return missing_console_addr();
    };
    let mp = req.mount_point;
    let force = req.force;
    crate::log_info!("usb_eject: addr={addr} mount_point={mp} force={force}");
    if our_work_uses(&installs, &addr, &mp) {
        return eject_refused(EJECT_REFUSED_JOBS);
    }
    let r = tokio::task::spawn_blocking(move || {
        // A forced unmount also takes a drive from a game playing from it. The helper can't say
        // which drive a game reads, so any game holds a force. Not being able to ask is no
        // reason to refuse: the helper is what answers the eject as well.
        if force && eject_game_running(&addr) {
            anyhow::bail!(EJECT_REFUSED_GAME);
        }
        ps5upload_core::fs_ops::usb_eject(&addr, &mp, force)
    })
    .await
    .map_err(anyhow::Error::from)
    .and_then(|r| r);
    match r {
        Ok(()) => (StatusCode::OK, Json(serde_json::json!({ "ok": true }))).into_response(),
        Err(e) if e.to_string() == EJECT_REFUSED_GAME => eject_refused(EJECT_REFUSED_GAME),
        // The console answered: the drive is in use. Not a failed connection.
        Err(e) if format!("{e:#}").contains(EJECT_BUSY) => eject_refused(EJECT_BUSY),
        Err(e) => json_err(StatusCode::BAD_GATEWAY, format!("{e:#}")).into_response(),
    }
}

/// Whether a job of this engine uses the drive at `mount`, or may. It holds the drive open, and a
/// forced unmount would cut it off: truncated files, and possibly a damaged exFAT volume. A job that
/// uses other drives only (an upload to the internal one) holds nothing here (#1371), forced or not:
/// the PS5's own services keep nearly every drive open, so the plain unmount is refused with
/// `usb_eject_busy` and the forced one is what ejects it.
fn our_work_uses(installs: &pkg_install::PkgInstallStateHandle, addr: &str, mount: &str) -> bool {
    helper_stop::is_busy_on(addr, mount) || installs.jobs.reads_the_console(addr)
}

/// An eject refused because this engine runs a transfer, file operation or install there.
const EJECT_REFUSED_JOBS: &str = "usb_eject_refused_jobs";
/// A forced eject refused because a game is running.
const EJECT_REFUSED_GAME: &str = "usb_eject_refused_game";
/// The helper's answer for a drive something on the console holds open.
const EJECT_BUSY: &str = "usb_eject_busy";

fn eject_refused(code: &str) -> axum::response::Response {
    (
        StatusCode::CONFLICT,
        Json(serde_json::json!({ "error": code })),
    )
        .into_response()
}

fn eject_game_running(addr: &str) -> bool {
    process_list(addr)
        .map(|list| list.processes.iter().any(|p| p.kind == "app"))
        .unwrap_or(false)
}

#[derive(Deserialize)]
struct SaveOpenReq {
    #[serde(alias = "console", alias = "host")]
    addr: Option<String>,
    /// The save image under /user/home; empty or absent only reports what is open.
    #[serde(default)]
    image: String,
}

/// POST /api/ps5/saves/open `{addr, image}` — the helper mounts the save decrypted (copied
/// under /data first) and says where; the Files screen then reads and writes it. One save
/// open at a time; another one closes the first. Empty `image` reports what is open.
async fn ps5_save_open(Json(req): Json<SaveOpenReq>) -> impl IntoResponse {
    let Some(addr) = required_console_addr(req.addr) else {
        return missing_console_addr();
    };
    // Counted busy from here, before any await: a stop or removal of the helper running
    // now refuses this, and one that starts later sees this job (helper_stop::try_enter).
    let Some(busy) = helper_stop::try_enter(&addr) else {
        return helper_stop::stopping_refusal();
    };
    let image = req.image;
    crate::log_info!("save_open: addr={addr} image={image}");
    let r = tokio::task::spawn_blocking(move || {
        let _busy = busy;
        // Opening one save closes the one open, so never while a copy, sync or backup has this
        // console's save: that closed its save half filled, and its next files went into the
        // save opened here. Held until the helper answered, so one starting meanwhile waits and
        // then finds this save open. An empty image only reports what is open.
        let _op = if image.is_empty() {
            None
        } else {
            Some(save_backup::try_save_op(&addr).ok_or(SaveJobRunning)?)
        };
        // Save Data's Open: the person may edit the files, so the close writes them back.
        save_open_now(&addr, &image, false)
    })
    .await
    .map_err(anyhow::Error::from)
    .and_then(|r| r);
    save_route_reply(r)
}

/// A copy, sync or backup holds the console's save (`save_backup::try_save_op`).
#[derive(Debug)]
struct SaveJobRunning;

impl std::fmt::Display for SaveJobRunning {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(save_backup::SAVE_JOB_RUNNING)
    }
}

impl std::error::Error for SaveJobRunning {}

fn save_route_reply(
    r: anyhow::Result<ps5upload_core::saves::OpenSave>,
) -> axum::response::Response {
    match r {
        Ok(v) => (StatusCode::OK, Json(v)).into_response(),
        Err(e) if e.is::<SaveJobRunning>() => {
            json_err(StatusCode::CONFLICT, save_backup::SAVE_JOB_RUNNING).into_response()
        }
        Err(e) => json_err(StatusCode::BAD_GATEWAY, format!("{e:#}")).into_response(),
    }
}

/// Opens the save image `image` on the helper (an empty one only reports what is open), refused
/// while its game runs: the open copy is written back over the real image on close, so a game
/// writing the save meanwhile would lose what it wrote. For the route above and for the engine's
/// own save operations, which hold the console's save themselves. `read_only`: the save is only
/// read, and the helper's close writes nothing back (#1186).
pub(crate) fn save_open_now(
    addr: &str,
    image: &str,
    read_only: bool,
) -> anyhow::Result<ps5upload_core::saves::OpenSave> {
    if let Some(title) = save_backup::title_of_save_image(image) {
        if save_backup::title_running(addr, title).map_err(anyhow::Error::msg)? {
            anyhow::bail!("{title} is running on the PS5. Close the game, then open its save.");
        }
    }
    if read_only {
        ps5upload_core::saves::save_open_read_only(addr, image)
    } else {
        ps5upload_core::saves::save_open(addr, image)
    }
}

#[derive(serde::Deserialize)]
struct SaveOwnerReq {
    #[serde(alias = "console", alias = "host")]
    addr: Option<String>,
    /// "info", "set" or "forget".
    #[serde(default)]
    op: String,
    /// A PS5 save image in a user's savedata_prospero folder.
    #[serde(default)]
    image: String,
    /// With "info": also open the save for the param.sfo inside it and its usage.
    #[serde(default)]
    deep: bool,
    /// With "set": another account (16 hex digits) than the folder's user's own.
    #[serde(default)]
    account: Option<String>,
}

/// POST /api/ps5/saves/owner `{addr, op, image, deep?, account?}` — whose save it is (#809).
/// `info` says what the image, the folder's user and that user's save database hold; `set` makes
/// the save belong to the user whose folder it is in (the account and user in the save, and its
/// row in their save database); `forget` removes that row. A save's game must not be running.
async fn ps5_save_owner(Json(req): Json<SaveOwnerReq>) -> impl IntoResponse {
    let Some(addr) = required_console_addr(req.addr) else {
        return missing_console_addr();
    };
    // Counted busy from here, before any await: a stop or removal of the helper running
    // now refuses this, and one that starts later sees this job (helper_stop::try_enter).
    let Some(busy) = helper_stop::try_enter(&addr) else {
        return helper_stop::stopping_refusal();
    };
    let (op, image, deep, account) = (req.op, req.image, req.deep, req.account);
    if !matches!(op.as_str(), "info" | "set" | "forget") {
        return json_err(StatusCode::BAD_REQUEST, "op is info, set or forget").into_response();
    }
    crate::log_info!("save_owner: addr={addr} op={op} image={image}");
    let r = tokio::task::spawn_blocking(move || {
        let _busy = busy;
        if op != "info" || deep {
            if let Some(title) = save_backup::title_of_save_image(&image) {
                if save_backup::title_running(&addr, title).map_err(anyhow::Error::msg)? {
                    anyhow::bail!("{title} is running on the PS5. Close the game first.");
                }
            }
        }
        ps5upload_core::saves::save_owner(&addr, &op, &image, deep, account.as_deref())
    })
    .await
    .map_err(anyhow::Error::from)
    .and_then(|r| r);
    match r {
        Ok(v) => (StatusCode::OK, Json(v)).into_response(),
        Err(e) => json_err(StatusCode::BAD_GATEWAY, format!("{e:#}")).into_response(),
    }
}

/// POST /api/ps5/saves/close `{addr}` — unmounts the open save and writes it back.
async fn ps5_save_close(Json(req): Json<SaveOpenReq>) -> impl IntoResponse {
    let Some(addr) = required_console_addr(req.addr) else {
        return missing_console_addr();
    };
    // Counted busy from here, before any await: a stop or removal of the helper running
    // now refuses this, and one that starts later sees this job (helper_stop::try_enter).
    let Some(busy) = helper_stop::try_enter(&addr) else {
        return helper_stop::stopping_refusal();
    };
    crate::log_info!("save_close: addr={addr}");
    let r = tokio::task::spawn_blocking(move || {
        let _busy = busy;
        // The save open may be a copy's, sync's or backup's, part way through: not closed here.
        let _op = save_backup::try_save_op(&addr).ok_or(SaveJobRunning)?;
        ps5upload_core::saves::save_close(&addr)
    })
    .await
    .map_err(anyhow::Error::from)
    .and_then(|r| r);
    save_route_reply(r)
}

#[derive(Deserialize)]
struct SetIconHiddenReq {
    #[serde(alias = "console", alias = "host")]
    addr: Option<String>,
    title_id: String,
    hidden: bool,
}

/// POST /api/ps5/apps/hidden `{addr, title_id, hidden}` — hide or show a title's home-screen
/// icon (#407). Only app.db's `visible` flag changes; the title stays installed. A refusal
/// (a system app, a title with no icon, app.db locked) is a 200 with `ok: false` and the
/// helper's reason, so the app can show it.
async fn ps5_set_icon_hidden(Json(req): Json<SetIconHiddenReq>) -> impl IntoResponse {
    let Some(addr) = required_console_addr(req.addr) else {
        return missing_console_addr();
    };
    let r = tokio::task::spawn_blocking(move || {
        ps5upload_core::diagnostics::set_icon_hidden(&addr, &req.title_id, req.hidden)
    })
    .await
    .map_err(anyhow::Error::from)
    .and_then(|r| r);
    match r {
        Ok(v) => (StatusCode::OK, Json(v)).into_response(),
        Err(e) => json_err(StatusCode::BAD_GATEWAY, format!("{e:#}")).into_response(),
    }
}

/// GET /api/ps5/net/interfaces — enumerate console network interfaces.
///
/// Same reason as `ps5_klog`: the browser bug report was silently missing it.
async fn ps5_net_interfaces(
    State(state): State<AppState>,
    Query(q): Query<AddrQuery>,
) -> impl IntoResponse {
    let addr = console_addr_or_default(q.addr, &state.default_ps5_addr);
    let r = tokio::task::spawn_blocking(move || net_interfaces(&addr))
        .await
        .map_err(anyhow::Error::from)
        .and_then(|r| r);
    match r {
        Ok(v) => (StatusCode::OK, Json(v)).into_response(),
        Err(e) => json_err(StatusCode::BAD_GATEWAY, format!("{e:#}")).into_response(),
    }
}

#[derive(Debug, serde::Deserialize)]
struct AppLifecycleReq {
    #[serde(alias = "console", alias = "host")]
    addr: Option<String>,
    action: String,
    app_id: u32,
    /// Go ahead even though friends are playing through Play Together (together_guard.rs).
    #[serde(default, deserialize_with = "together_guard::de_confirm")]
    confirm_friends: bool,
}

/// POST /api/ps5/app/lifecycle — suspend / resume / kill a running app.
///
/// Added because the BROWSER build had no way to close a game at all: the
/// desktop app reaches this through a Tauri command that calls core
/// directly, with no HTTP route behind it, so "Close game" simply did not
/// exist on the web UI. Same missing-half class as fs_read_preview.
///
/// `kill` and `suspend` with friends playing through Play Together: 409 `friends_playing` unless
/// confirmed (together_guard.rs).
async fn ps5_app_lifecycle(
    State(_state): State<AppState>,
    headers: HeaderMap,
    Query(confirm): Query<together_guard::ConfirmQuery>,
    Json(req): Json<AppLifecycleReq>,
) -> axum::response::Response {
    let action = match req.action.as_str() {
        "suspend" => AppAction::Suspend,
        "resume" => AppAction::Resume,
        "kill" => AppAction::Kill,
        "list" => AppAction::List,
        other => {
            return json_err(
                StatusCode::BAD_REQUEST,
                format!("unknown app lifecycle action: {other}"),
            )
            .into_response()
        }
    };
    let Some(addr) = required_console_addr(req.addr) else {
        return missing_console_addr();
    };
    if matches!(action, AppAction::Kill | AppAction::Suspend) {
        if let Some(r) =
            together_guard::check(Some(&addr), &headers, req.confirm_friends || confirm.yes())
        {
            return r;
        }
    }
    let app_id = req.app_id;
    let r = tokio::task::spawn_blocking(move || app_lifecycle(&addr, action, app_id))
        .await
        .map_err(anyhow::Error::from)
        .and_then(|r| r);
    match r {
        Ok(v) => (StatusCode::OK, Json(v)).into_response(),
        Err(e) => json_err(StatusCode::BAD_GATEWAY, format!("{e:#}")).into_response(),
    }
}

#[derive(Debug, serde::Deserialize)]
struct FsReadPreviewReq {
    #[serde(alias = "console", alias = "host")]
    addr: Option<String>,
    path: String,
    max_bytes: Option<u64>,
    /// Where to start reading (default 0). A bug report reads the TAIL of a log that has
    /// outgrown the 256 KiB preview cap: the newest lines are the ones that explain a crash.
    #[serde(default)]
    offset: Option<u64>,
}

/// POST /api/ps5/fs/read-preview — read up to `max_bytes` of a console file,
/// returned base64.
///
/// Exists so the BROWSER build can collect the helper's on-console logs for a
/// bug report. The desktop app reads these through a Tauri command that calls
/// core directly, with no HTTP route — which meant web users' reports silently
/// contained no console logs at all, because the per-file fetch failures are
/// (correctly) swallowed as "file absent" by the collector. Same missing-half
/// bug as fs_write_bytes.
async fn ps5_fs_read_preview(
    State(state): State<AppState>,
    Json(req): Json<FsReadPreviewReq>,
) -> impl IntoResponse {
    // Same 256 KiB ceiling the desktop command enforces, so a caller cannot
    // pull an unbounded file through the engine.
    let cap = req.max_bytes.unwrap_or(256 * 1024).min(256 * 1024);
    let addr = console_addr_or_default(req.addr, &state.default_ps5_addr);
    let path = req.path.clone();
    let offset = req.offset.unwrap_or(0);
    let r = tokio::task::spawn_blocking(move || {
        fs_read_with_timeout(
            &addr,
            &path,
            offset,
            cap,
            Some(Duration::from_secs(10)),
            false,
        )
    })
    .await
    .map_err(anyhow::Error::from)
    .and_then(|r| r);
    match r {
        Ok(bytes) => {
            use base64::Engine as _;
            let b64 = base64::engine::general_purpose::STANDARD.encode(&bytes);
            (
                StatusCode::OK,
                Json(serde_json::json!({ "size": bytes.len(), "base64": b64 })),
            )
                .into_response()
        }
        Err(e) => {
            // A file that isn't there is an answer, not a failing console (list_dir_error_status).
            let msg = format!("{e:#}");
            let code = if ps5upload_core::fs_ops::is_not_found(&msg) {
                StatusCode::NOT_FOUND
            } else {
                StatusCode::BAD_GATEWAY
            };
            json_err(code, msg).into_response()
        }
    }
}

/// GET /api/ps5/focus — which app currently owns the screen.
///
/// Read-only and cheap enough to poll at 1 Hz. The payload answers via
/// dlsym'd `sceSystemServiceGetAppIdOfBigApp` and never ptraces ShellUI.
async fn ps5_focus(State(state): State<AppState>, Query(q): Query<AddrQuery>) -> impl IntoResponse {
    let addr = console_addr_or_default(q.addr, &state.default_ps5_addr);
    let r: Result<FocusProbe, anyhow::Error> =
        tokio::task::spawn_blocking(move || focus_probe(&addr))
            .await
            .map_err(anyhow::Error::from)
            .and_then(|r| r);
    match r {
        Ok(v) => (StatusCode::OK, Json(v)).into_response(),
        Err(e) => json_err(StatusCode::BAD_GATEWAY, format!("{e:#}")).into_response(),
    }
}

#[derive(Debug, serde::Deserialize)]
struct ProcessKillReq {
    #[serde(alias = "console", alias = "host")]
    addr: Option<String>,
    pid: i32,
    /// Go ahead even though friends are playing through Play Together (together_guard.rs).
    #[serde(default, deserialize_with = "together_guard::de_confirm")]
    confirm_friends: bool,
}

/// POST /api/ps5/process/kill — SIGKILL a pid. Body: `{ addr, pid }`. With friends playing through
/// Play Together: 409 `friends_playing` unless confirmed (together_guard.rs).
async fn ps5_process_kill(
    State(_state): State<AppState>,
    headers: HeaderMap,
    Query(confirm): Query<together_guard::ConfirmQuery>,
    Json(req): Json<ProcessKillReq>,
) -> axum::response::Response {
    // Destructive: acts only on the console the request names, never the default one.
    let Some(addr) = required_console_addr(req.addr) else {
        return missing_console_addr();
    };
    if let Some(r) =
        together_guard::check(Some(&addr), &headers, req.confirm_friends || confirm.yes())
    {
        return r;
    }
    let pid = req.pid;
    let r: Result<ProcessKillAck, anyhow::Error> =
        tokio::task::spawn_blocking(move || process_kill(&addr, pid))
            .await
            .map_err(anyhow::Error::from)
            .and_then(|r| r);
    match r {
        Ok(v) => (StatusCode::OK, Json(v)).into_response(),
        Err(e) => json_err(StatusCode::BAD_GATEWAY, format!("{e:#}")).into_response(),
    }
}

// ── Helper stop (#471) ──────────────────────────────────────────────────

#[derive(Debug, serde::Deserialize)]
struct HelperStopReq {
    #[serde(alias = "console", alias = "host")]
    addr: Option<String>,
    /// Go ahead even though friends are playing through Play Together (together_guard.rs).
    #[serde(default, deserialize_with = "together_guard::de_confirm")]
    confirm_friends: bool,
}

/// POST /api/ps5/helper/stop — Body: `{ addr }`. Asks the console's helper to exit
/// (`node.shutdown`), refused while this engine runs a job against that console.
///
/// 200 `{ "state": "stopped" }` once the helper's port went quiet, or `{ "state": "not_running" }`
/// when nothing answered. 409 `{ "error", "reason": "busy" }` while a job runs; 502
/// `{ "error", "reason": "refused" (not paired) | "failed" (the real error) | "still_running" }`
/// otherwise. 409 `reason: "stopping"` while another stop or removal of that console runs.
/// With friends playing through Play Together (the helper runs their controllers): 409
/// `friends_playing` unless confirmed (together_guard.rs).
async fn ps5_helper_stop(
    installs: pkg_install::PkgInstallStateHandle,
    headers: HeaderMap,
    confirm: together_guard::ConfirmQuery,
    req: HelperStopReq,
) -> axum::response::Response {
    // Disruptive: acts only on the console the request names, never the default one.
    let Some(addr) = required_console_addr(req.addr) else {
        return missing_console_addr();
    };
    if let Some(r) =
        together_guard::check(Some(&addr), &headers, req.confirm_friends || confirm.yes())
    {
        return r;
    }
    // Marked first, then the jobs read: from here until the stop ends the queue starts nothing
    // on this console (it can take seconds), and no request starts a job there
    // (helper_stop::try_enter). A second stop or removal of it meanwhile is told one runs.
    let Some(stopping) = helper_stop::begin_stopping(&addr) else {
        let e = helper_stop::StopError::AlreadyStopping;
        return (
            StatusCode::CONFLICT,
            Json(serde_json::json!({ "error": e.message(), "reason": e.reason() })),
        )
            .into_response();
    };
    let busy = helper_stop::jobs_running(&addr) || installs.jobs.active_for(&addr);
    let r = tokio::task::spawn_blocking(move || {
        let _stopping = stopping;
        helper_stop::stop(&addr, busy)
    })
    .await;
    match r {
        Ok(Ok(helper_stop::Stopped::Stopped)) => {
            Json(serde_json::json!({ "state": "stopped" })).into_response()
        }
        Ok(Ok(helper_stop::Stopped::NotRunning)) => {
            Json(serde_json::json!({ "state": "not_running" })).into_response()
        }
        Ok(Err(e)) => {
            let code = if matches!(
                e,
                helper_stop::StopError::Busy | helper_stop::StopError::AlreadyStopping
            ) {
                StatusCode::CONFLICT
            } else {
                StatusCode::BAD_GATEWAY
            };
            (
                code,
                Json(serde_json::json!({ "error": e.message(), "reason": e.reason() })),
            )
                .into_response()
        }
        Err(e) => json_err(StatusCode::INTERNAL_SERVER_ERROR, format!("{e}")).into_response(),
    }
}

#[derive(Debug, serde::Deserialize)]
struct HelperUninstallReq {
    #[serde(alias = "console", alias = "host")]
    addr: Option<String>,
    /// Keep the save backups made on the console (/data/ps5upload/backups). Default: kept.
    #[serde(default = "default_true")]
    keep_backups: bool,
    /// Only ask whether the helper would go ahead (nothing mounted in its folders); nothing
    /// changes and the helper keeps running. Answers `state: "ready"`.
    #[serde(default)]
    check: bool,
    /// Go ahead even though friends are playing through Play Together (together_guard.rs).
    #[serde(default, deserialize_with = "together_guard::de_confirm")]
    confirm_friends: bool,
}

/// POST /api/ps5/helper/uninstall — Body: `{ addr, keep_backups, check }`. "Remove PS5Upload from this
/// PS5": the helper turns Minion off and removes its tile, shows the icons it hid, exits and
/// deletes its own folders on the console (`node.uninstall`). Refused (409) while this engine
/// has a job running against the console (`reason: busy`) or while something is mounted in
/// those folders (`reason: in_use`, `paths`) or while the console itself installs a package,
/// converts a game or extracts an archive (`reason: console_installing` | `console_converting` |
/// `console_extracting`); an older helper answers `reason: old_helper` (501).
/// Copies of the helper stored in loaders are not touched here: the app removes them first.
/// After a removal the key pinned for the console is forgotten (`key_forgotten`): its identity
/// went with the folders.
async fn ps5_helper_uninstall(
    installs: pkg_install::PkgInstallStateHandle,
    headers: HeaderMap,
    confirm: together_guard::ConfirmQuery,
    req: HelperUninstallReq,
) -> axum::response::Response {
    let Some(addr) = required_console_addr(req.addr) else {
        return missing_console_addr();
    };
    // The helper runs friends' controllers; a check alone changes nothing.
    if !req.check {
        if let Some(r) =
            together_guard::check(Some(&addr), &headers, req.confirm_friends || confirm.yes())
        {
            return r;
        }
    }
    // As for a stop: marked before the jobs are read, held for the whole call (up to 240 s).
    let Some(stopping) = helper_stop::begin_stopping(&addr) else {
        let e = helper_stop::UninstallError::AlreadyStopping;
        return (
            StatusCode::CONFLICT,
            Json(serde_json::json!({ "error": e.message(), "reason": e.reason(), "paths": [] })),
        )
            .into_response();
    };
    let busy = helper_stop::jobs_running(&addr) || installs.jobs.active_for(&addr);
    let (keep, check) = (req.keep_backups, req.check);
    let console = addr.clone();
    let r = tokio::task::spawn_blocking(move || {
        let _stopping = stopping;
        helper_stop::uninstall(&addr, busy, keep, check)
    })
    .await;
    match r {
        Ok(Ok(mut v)) => {
            v["state"] = if check { "ready" } else { "removed" }.into();
            if !check {
                // The helper deleted its identity with its folders: the next one sent there is
                // a new key, which the pin would refuse as "a different device". Forget it, as
                // for a fresh console (the helper sent next is stamped with this engine's key).
                v["key_forgotten"] = ps5upload_ava1::pool()
                    .forget_console_key(&console)
                    .await
                    .into();
                // The zstd runtime went with the folders: put it again with the next helper.
                convert_runtime::forget(&console);
            }
            Json(v).into_response()
        }
        Ok(Err(e)) => {
            let code = match e {
                helper_stop::UninstallError::Busy
                | helper_stop::UninstallError::AlreadyStopping
                | helper_stop::UninstallError::InUse(_)
                | helper_stop::UninstallError::ConsoleBusy(_) => StatusCode::CONFLICT,
                helper_stop::UninstallError::OldHelper => StatusCode::NOT_IMPLEMENTED,
                _ => StatusCode::BAD_GATEWAY,
            };
            let paths = match &e {
                helper_stop::UninstallError::InUse(p) => p.clone(),
                _ => Vec::new(),
            };
            (
                code,
                Json(serde_json::json!({
                    "error": e.message(),
                    "reason": e.reason(),
                    "paths": paths,
                })),
            )
                .into_response()
        }
        Err(e) => json_err(StatusCode::INTERNAL_SERVER_ERROR, format!("{e}")).into_response(),
    }
}

// ── Power control + telemetry ───────────────────────────────────────────

#[derive(Debug, serde::Deserialize)]
struct PowerControlReq {
    #[serde(alias = "console", alias = "host")]
    addr: Option<String>,
    /// One of "reboot" | "shutdown" | "standby" | "tick".
    action: String,
    /// Go ahead even though friends are playing through Play Together (together_guard.rs).
    #[serde(default, deserialize_with = "together_guard::de_confirm")]
    confirm_friends: bool,
}

/// POST /api/ps5/power/control — Body: `{ addr, action }`. Reboot, shutdown and standby with
/// friends playing through Play Together: 409 `friends_playing` unless confirmed
/// (together_guard.rs).
async fn ps5_power_control(
    State(_state): State<AppState>,
    headers: HeaderMap,
    Query(confirm): Query<together_guard::ConfirmQuery>,
    Json(req): Json<PowerControlReq>,
) -> axum::response::Response {
    // Destructive: acts only on the console the request names, never the default one.
    let Some(addr) = required_console_addr(req.addr) else {
        return missing_console_addr();
    };
    let action = match req.action.as_str() {
        "reboot" => PowerAction::Reboot,
        "shutdown" => PowerAction::Shutdown,
        "standby" => PowerAction::Standby,
        "tick" => PowerAction::Tick,
        other => {
            return json_err(
                StatusCode::BAD_REQUEST,
                format!("unknown power action: {other}"),
            )
            .into_response()
        }
    };
    if !matches!(action, PowerAction::Tick) {
        if let Some(r) =
            together_guard::check(Some(&addr), &headers, req.confirm_friends || confirm.yes())
        {
            return r;
        }
    }
    if matches!(action, PowerAction::Standby) {
        // Before it is asked: its helper may answer on while it goes down.
        falls_asleep::sent_to_rest(&addr);
    }
    let r: Result<SystemControlAck, anyhow::Error> =
        tokio::task::spawn_blocking(move || system_control(&addr, action))
            .await
            .map_err(anyhow::Error::from)
            .and_then(|r| r);
    match r {
        Ok(v) => (StatusCode::OK, Json(v)).into_response(),
        Err(e) => json_err(StatusCode::BAD_GATEWAY, format!("{e:#}")).into_response(),
    }
}

/// GET /api/ps5/power/telemetry — lifetime ICC telemetry (operating
/// seconds, boot cycles, thermal alerts, power-up cause).
#[derive(Debug, serde::Deserialize)]
struct PowerWakeReq {
    /// The console's address. DDP is spoken to the console directly.
    #[serde(alias = "console", alias = "addr")]
    host: String,
    /// `user-credential` captured from the PS Remote Play app. Without it the
    /// console silently ignores the request.
    #[serde(default)]
    credential: String,
}

/// POST /api/ps5/power/wake — wake a console in standby over Sony's DDP.
///
/// Not Wake-on-LAN: a PS5 does not wake from a magic packet (measured — nine
/// datagrams across every plausible port and address did nothing to a sleeping
/// console). This speaks the protocol the Remote Play app uses.
///
/// Fire-and-forget: the console never acknowledges a WAKEUP, so a 200 here
/// means the datagram was sent and nothing more. It also requires "Enable
/// Remote Play" on the console; with that off nothing is listening at all.
#[derive(Debug, serde::Deserialize)]
struct PowerWakeLoginReq {
    #[serde(alias = "console", alias = "addr")]
    host: String,
    #[serde(default)]
    credential: String,
    /// Both hex, harvested from a pairing. Signing in needs the full session keys, not just the
    /// wake credential; left out, the ones the engine keeps for this console are used.
    #[serde(default)]
    regist_key: String,
    #[serde(default)]
    rp_key: String,
    /// Which of the console's paired PS5 users to sign in (an account id, a name as
    /// `GET /api/consoles` lists it under `rp_users`, or its number there), when the keys are left
    /// out. Left out, the chosen user (the one Play starts as).
    #[serde(default)]
    user: Option<String>,
    /// Someone is there to type the user's login passcode if the console asks: the sign-in is
    /// held and the passcode asked for (wake_login_api). Otherwise (an automatic wake) a
    /// passcode request ends it with the console awake at its sign-in screen.
    #[serde(default)]
    ask_passcode: bool,
}

/// POST /api/ps5/power/wake-login — wake the console AND sign its user in.
///
/// A bare wake lands at user-select; this follows the wake with a Remote
/// Play control session so the console comes up on the user's home screen,
/// the way the official app does. Long-running: it waits for the console to
/// boot before signing in.
async fn ps5_power_wake_login(Json(mut req): Json<PowerWakeLoginReq>) -> impl IntoResponse {
    req.host = consoles_api::resolve(&req.host);
    falls_asleep::woken(&req.host);
    if req.regist_key.trim().is_empty() && req.rp_key.trim().is_empty() {
        match consoles_api::rp_keys_for(&req.host, req.user.as_deref()) {
            Ok((regist_key, rp_key)) => {
                req.regist_key = regist_key;
                req.rp_key = rp_key;
                // The wake credential goes with the user signed in.
                if req.user.is_some() {
                    req.credential.clear();
                }
            }
            Err(consoles_api::NoKeys::NoSuchUser(names)) => {
                return json_err(
                    StatusCode::BAD_REQUEST,
                    format!(
                        "no paired user of this console is {:?}; paired: {}",
                        req.user.as_deref().unwrap_or_default(),
                        names.join(", ")
                    ),
                )
                .into_response();
            }
            Err(consoles_api::NoKeys::NotPaired) => {
                return json_err(
                    StatusCode::BAD_REQUEST,
                    "this PS5 isn't paired for Remote Play here, so it can't be woken and signed \
                     in. Pair it once on the Play page",
                )
                .into_response();
            }
        }
    }
    let host = req.host.clone();
    let cred = req.credential.clone();
    let creds =
        match ps5upload_core::rp_session::SessionCreds::from_hex(&req.regist_key, &req.rp_key) {
            Ok(c) => c,
            Err(e) => return json_err(StatusCode::BAD_REQUEST, format!("{e:#}")).into_response(),
        };
    let regist_key = req.regist_key.clone();
    let job: wake_login_api::SignInJob = Box::new(move |prompt| {
        // The wake credential is the registration key as a number, so derive
        // it from the regist key when the client did not send one — a console
        // with sign-in keys can then always be woken, not just signed in.
        let credential = if cred.trim().is_empty() {
            ps5upload_core::rp_regist::credential_from_regist_key(&regist_key)
                .map(|n| n.to_string())
                .unwrap_or_default()
        } else {
            cred
        };
        // Wake first (harmless if already awake), then wait for the session
        // port and sign in.
        if !credential.trim().is_empty() {
            ps5upload_core::ddp::wake(&host, &credential)?;
        }
        log_at!(
            Debug,
            "wake",
            "wake-login {host}: {} then waiting for the session port to sign in",
            if credential.trim().is_empty() {
                "no wake credential, not woken,"
            } else {
                "woken,"
            }
        );

        ps5upload_core::rp_session::login_session_when_ready(
            &host,
            &creds,
            std::time::Duration::from_secs(
                std::env::var("PS5UPLOAD_SIGNIN_BUDGET_S")
                    .ok()
                    .and_then(|v| v.parse().ok())
                    .unwrap_or(90),
            ),
            prompt,
        )
    });
    wake_login_api::start(job, req.ask_passcode).await
}

async fn ps5_power_wake(Json(req): Json<PowerWakeReq>) -> impl IntoResponse {
    let host = consoles_api::resolve(&req.host);
    falls_asleep::woken(&host);
    let from_request = !req.credential.trim().is_empty();
    let cred = if from_request {
        req.credential.clone()
    } else {
        consoles_api::wake_credential(&host).unwrap_or_default()
    };
    // Where the key came from, never the key.
    log_at!(
        Debug,
        "wake",
        "power/wake {host}: credential {}",
        if from_request {
            "from the request"
        } else if cred.is_empty() {
            "missing (none saved for this console)"
        } else {
            "from the saved console"
        }
    );
    // A PS5 on Tailscale whose home address is silent may be asleep at home (wake works) or
    // away from this device's network (it cannot: a resting PS5 is off Tailscale, and a wake is
    // a home-network broadcast). The wake goes out either way; the note says the second plainly.
    let away_note = tailnet_engine::engine()
        .home_silent(&host)
        .then_some(tailnet_engine::WAKE_AWAY_NOTE);
    match tokio::task::spawn_blocking(move || ps5upload_core::ddp::wake_tries(&host, &cred)).await {
        // `ways`: where it left from and what the system said (#1386). It goes out a few times more
        // after this answer.
        Ok(Ok(ways)) => (
            StatusCode::OK,
            Json(serde_json::json!({
                "ok": true, "sent": true, "ways": ways, "tailnet_note": away_note
            })),
        )
            .into_response(),
        Ok(Err(e)) => json_err(StatusCode::BAD_REQUEST, format!("{e:#}")).into_response(),
        Err(e) => json_err(StatusCode::INTERNAL_SERVER_ERROR, format!("{e}")).into_response(),
    }
}

// No Debug: the PIN must not reach a log line by accident.
#[derive(serde::Deserialize)]
struct PowerPairReq {
    /// The payload's management address. Optional — falls back to the
    /// engine's configured console, like every other payload call.
    #[serde(alias = "console")]
    addr: Option<String>,
    /// The console's address. Registration and wake use their own ports,
    /// so this is the bare host, not the management address.
    host: String,
    /// The 8-digit PIN the PS5 shows under Settings › System › Remote Play › Link Device. With
    /// it the engine registers on its own (no helper, any firmware); never logged.
    #[serde(default)]
    pin: Option<String>,
    /// The PSN account id (base64 of its 8 bytes) to pair, with `pin`.
    #[serde(default)]
    account_id: Option<String>,
    /// The paired user's name, for telling a console's paired users apart. Left out, the helper's
    /// name for the user is used when it can be read. Pairing another user adds to the console's
    /// paired users; pairing one again replaces that user's keys.
    #[serde(default)]
    user_name: Option<String>,
    /// The user agreed to switch Remote Play on for this pairing. Without it, a console with
    /// Remote Play off is left as it is and the answer is 409 `remote_play_off`, so the app can
    /// ask first. Only the helper's pairing changes the setting; a `pin` pairing never does.
    #[serde(default)]
    turn_on_remote_play: bool,
}

/// POST /api/ps5/power/pair — pair with a console so it can be woken.
///
/// One call, nothing asked of the user: the payload supplies the PSN
/// account id and mints the PIN, and the engine runs the registration
/// handshake. Returns the wake credential for the client to store.
/// With `pin` (and `account_id`), the PIN the PS5 shows on its Link Device
/// screen is used instead, and the helper is not needed.
///
/// The console has to be awake with the payload running. That is not a
/// limitation worth working around — pairing happens once, and what it
/// buys is the ability to wake the console later, when it is not.
async fn ps5_power_pair(Json(req): Json<PowerPairReq>) -> impl IntoResponse {
    // `host` is the console being paired: it names one even without `addr`.
    let host = consoles_api::resolve(&req.host);
    let Some(addr) = required_console_addr(req.addr.or_else(|| Some(host.clone()))) else {
        return missing_console_addr();
    };
    let manual = req.pin.filter(|p| !p.trim().is_empty());
    let with = if manual.is_some() { "pin" } else { "helper" };
    let tried_host = host.clone();
    crate::log_info!(
        "power_pair: addr={addr} host={host} with={}",
        if manual.is_some() {
            "the PS5's PIN"
        } else {
            "the helper"
        }
    );
    let account_id = req.account_id.unwrap_or_default();
    let turn_on = req.turn_on_remote_play;
    let user_name = req
        .user_name
        .map(|n| n.trim().chars().take(64).collect::<String>())
        .filter(|n| !n.is_empty());
    let r = tokio::task::spawn_blocking(move || {
        let mut p = match manual {
            Some(pin) => ps5upload_core::rp_regist::pair_with_pin(&host, &account_id, &pin),
            None => ps5upload_core::rp_regist::pair_with_console(&addr, &host, turn_on),
        }?;
        if let Some(name) = user_name {
            p.user_name = name;
        }
        // The engine keeps the keys too, so a script can start a stream by address alone.
        consoles_api::remember_pairing(&host, &p);
        Ok::<_, anyhow::Error>(p)
    })
    .await
    .map_err(anyhow::Error::from)
    .and_then(|r| r);
    // Kept for GET /api/ps5/rp/pair/attempts and the log, scrubbed of anything like a PIN or key.
    rp_diag::pair_attempt(
        &tried_host,
        with,
        r.as_ref().err().map(|e| format!("{e:#}")).as_deref(),
    );
    match r {
        Ok(p) => (StatusCode::OK, Json(p)).into_response(),
        Err(e) => power_pair_error(&e),
    }
}

/// A failed pairing's answer. Remote Play being off is not a failure of the console but a
/// question for the user: 409 with `code: "remote_play_off"` and what is off, so the app asks
/// "Turn on Remote Play on the PS5?" and pairs again with `turn_on_remote_play`.
fn power_pair_error(e: &anyhow::Error) -> axum::response::Response {
    if let Some(off) = e.downcast_ref::<ps5upload_core::rp_regist::RemotePlayOff>() {
        return (
            StatusCode::CONFLICT,
            Json(serde_json::json!({
                "error": off.to_string(),
                "code": "remote_play_off",
                "service_off": off.service_off,
                "user_off": off.user_off,
            })),
        )
            .into_response();
    }
    json_err(StatusCode::BAD_GATEWAY, format!("{e:#}")).into_response()
}

#[derive(Debug, serde::Deserialize)]
struct DdpStatusQuery {
    #[serde(alias = "console", alias = "addr")]
    host: String,
}

/// GET /api/ps5/power/ddp-status — is the console awake, in standby, or gone?
///
/// Needs no credential and no payload: it answers whether the console is
/// reachable at all, which is exactly the question the app cannot otherwise
/// tell apart from "the helper is not running".
///
/// `code`: 200 awake, 620 rest mode, 0 no answer, 1 the PS5 is on but seems to wait on its "The
/// PS5 was not turned off properly" screen.
async fn ps5_power_ddp_status(Query(q): Query<DdpStatusQuery>) -> impl IntoResponse {
    let host = q.host.clone();
    let r = tokio::task::spawn_blocking(move || {
        ps5upload_core::ddp::probe(&host, std::time::Duration::from_secs(3))
    })
    .await;
    match r {
        Ok(Ok(status)) => (StatusCode::OK, Json(status)).into_response(),
        // Not an error the user can act on beyond the hint in the message:
        // a console that is off, or has Remote Play disabled, is silent.
        Ok(Err(e)) => (
            StatusCode::OK,
            Json(serde_json::json!({ "code": 0, "status_text": "", "error": format!("{e:#}") })),
        )
            .into_response(),
        Err(e) => json_err(StatusCode::INTERNAL_SERVER_ERROR, format!("{e}")).into_response(),
    }
}

async fn ps5_power_telemetry(
    State(state): State<AppState>,
    Query(q): Query<AddrQuery>,
) -> impl IntoResponse {
    let addr = console_addr_or_default(q.addr, &state.default_ps5_addr);
    let r: Result<PowerTelemetry, anyhow::Error> =
        tokio::task::spawn_blocking(move || power_telemetry(&addr))
            .await
            .map_err(anyhow::Error::from)
            .and_then(|r| r);
    match r {
        Ok(v) => (StatusCode::OK, Json(v)).into_response(),
        Err(e) => json_err(StatusCode::BAD_GATEWAY, format!("{e:#}")).into_response(),
    }
}

// ── Saves / screenshots / videos ────────────────────────────────────────

#[derive(Debug, serde::Deserialize)]
struct SavesListQuery {
    #[serde(alias = "console", alias = "host")]
    addr: Option<String>,
    #[serde(default)]
    user_id: Option<i32>,
}

/// GET /api/ps5/saves/list?addr=&user_id= — user_id=0 (or absent) lists
/// every user's saves.
async fn ps5_saves_list(
    State(state): State<AppState>,
    Query(q): Query<SavesListQuery>,
) -> impl IntoResponse {
    let addr = console_addr_or_default(q.addr, &state.default_ps5_addr);
    let uid = q.user_id.unwrap_or(0);
    let r: Result<SaveList, anyhow::Error> = tokio::task::spawn_blocking(move || {
        // A PS4 save shows the time of its newest file, as the automatic backup judges it:
        // the console lists the folder's time, which a game's save written into the image
        // does not change (Discord, Portal Knights: "changed Nov 25" after a save today).
        list_saves(&addr, uid).map(|mut l| {
            save_backup::ps4_save_times(&mut l.saves, &|p| save_backup::folder_entries(&addr, p));
            l
        })
    })
    .await
    .map_err(anyhow::Error::from)
    .and_then(|r| r);
    match r {
        Ok(v) => (StatusCode::OK, Json(v)).into_response(),
        Err(e) => json_err(StatusCode::BAD_GATEWAY, format!("{e:#}")).into_response(),
    }
}

/// GET /api/ps5/screenshots/list?addr=
async fn ps5_screenshots_list(
    State(state): State<AppState>,
    Query(q): Query<AddrQuery>,
) -> impl IntoResponse {
    let addr = console_addr_or_default(q.addr, &state.default_ps5_addr);
    let r: Result<ScreenshotList, anyhow::Error> =
        tokio::task::spawn_blocking(move || list_screenshots(&addr))
            .await
            .map_err(anyhow::Error::from)
            .and_then(|r| r);
    match r {
        Ok(v) => (StatusCode::OK, Json(v)).into_response(),
        Err(e) => json_err(StatusCode::BAD_GATEWAY, format!("{e:#}")).into_response(),
    }
}

/// GET /api/ps5/videos/list?addr= — same `{path,size,mtime}` shape as
/// screenshots (payload walks `/user/av_contents/video` instead).
async fn ps5_videos_list(
    State(state): State<AppState>,
    Query(q): Query<AddrQuery>,
) -> impl IntoResponse {
    let addr = console_addr_or_default(q.addr, &state.default_ps5_addr);
    let r: Result<ScreenshotList, anyhow::Error> =
        tokio::task::spawn_blocking(move || list_videos(&addr))
            .await
            .map_err(anyhow::Error::from)
            .and_then(|r| r);
    match r {
        Ok(v) => (StatusCode::OK, Json(v)).into_response(),
        Err(e) => json_err(StatusCode::BAD_GATEWAY, format!("{e:#}")).into_response(),
    }
}

// ── ShadowMount+ status ──────────────────────────────────────────────────

/// GET /api/ps5/smp/status?addr= — read-only ShadowMount+ snapshot
/// (installed/running + config/autotune/debug.log + mounted images).
async fn ps5_smp_status(
    State(state): State<AppState>,
    Query(q): Query<AddrQuery>,
) -> impl IntoResponse {
    let addr = console_addr_or_default(q.addr, &state.default_ps5_addr);
    let r: Result<SmpStatus, anyhow::Error> =
        tokio::task::spawn_blocking(move || smp_collect_status(&addr))
            .await
            .map_err(anyhow::Error::from)
            .and_then(|r| r);
    match r {
        Ok(v) => (StatusCode::OK, Json(v)).into_response(),
        Err(e) => json_err(StatusCode::BAD_GATEWAY, format!("{e:#}")).into_response(),
    }
}

/// POST /api/ps5/smp/rescan?addr= — ask the console's mounter to scan again now: ShadowMount+ with
/// its retry counters cleared, so a new image of a game is picked up without deleting the game
/// from the home screen, or Kraken Mount. Answers `{ok, mounter}` with the one asked
/// (`shadowmount` or `kraken`).
async fn ps5_smp_rescan(
    State(state): State<AppState>,
    Query(q): Query<AddrQuery>,
) -> impl IntoResponse {
    let addr = console_addr_or_default(q.addr, &state.default_ps5_addr);
    let done = tokio::task::spawn_blocking(move || ps5upload_core::kraken::rescan(&addr))
        .await
        .map_err(anyhow::Error::from)
        .and_then(|r| r);
    match done {
        Ok(m) => Json(serde_json::json!({ "ok": true, "mounter": m })).into_response(),
        Err(e) => json_err(StatusCode::BAD_GATEWAY, format!("{e:#}")).into_response(),
    }
}

#[derive(Debug, serde::Deserialize)]
struct KrakenRemoveReq {
    #[serde(alias = "console", alias = "host")]
    addr: Option<String>,
    title_id: String,
    /// The source Kraken Mount lists for the title (its `.pkg` or game folder), as shown to the
    /// user when they confirmed: it refuses when its library has another source for it by now.
    path: String,
}

/// POST /api/ps5/kraken/remove `{addr, title_id, path}` — remove a game Kraken Mount mounts, the
/// way its own page does: off the home screen, and its SOURCE DELETED (the `.pkg` or the game
/// folder at `path`), then its cache. Answers `{ok: true}`; 409 when Kraken Mount's library,
/// read just before, no longer lists `title_id` at `path`. Kraken Mount answers once the source
/// is deleted: the call waits up to 10 minutes, then judges by its library.
async fn ps5_kraken_remove(
    State(_state): State<AppState>,
    Json(req): Json<KrakenRemoveReq>,
) -> impl IntoResponse {
    // Deletes the game's source: only on the console the request names.
    let Some(addr) = required_console_addr(req.addr.clone()) else {
        return missing_console_addr();
    };
    let done = tokio::task::spawn_blocking(move || {
        let (api, now) = ps5upload_core::kraken::KrakenApi::probe(&addr).ok_or_else(|| {
            anyhow::anyhow!(
                "Kraken Mount doesn't answer from this computer: it needs to be running on the \
                 PS5 (its page is on port {})",
                ps5upload_core::kraken::API_PORT
            )
        })?;
        // The delete takes the whole source: only the one the user confirmed, as listed now.
        if let Some(why) = kraken_remove_refusal(&now, &req.title_id, &req.path) {
            return Ok(Err(why));
        }
        api.remove(&req.title_id, &req.path).map(Ok)
    })
    .await
    .map_err(anyhow::Error::from)
    .and_then(|r| r);
    match done {
        Ok(Ok(())) => Json(serde_json::json!({ "ok": true })).into_response(),
        Ok(Err(why)) => json_err(StatusCode::CONFLICT, why).into_response(),
        Err(e) => json_err(StatusCode::BAD_GATEWAY, format!("{e:#}")).into_response(),
    }
}

/// Why a Kraken Mount remove of `title_id` at `path` is refused before it is sent: its library
/// (`state`, just read) no longer lists that title at that source. `None` when it does.
fn kraken_remove_refusal(
    state: &ps5upload_core::kraken::KrakenState,
    title_id: &str,
    path: &str,
) -> Option<String> {
    if state
        .games
        .iter()
        .any(|g| g.title_id == title_id && g.path == path)
    {
        return None;
    }
    Some(format!(
        "Kraken Mount no longer lists {title_id} at {path}: its library changed. Refresh and \
         check the game before removing it"
    ))
}

/// GET /api/ps5/smp/checkout — what, if anything, is checked out for editing.
///
/// Returns `{"checkout": null}` when nothing is. The renderer polls this on
/// connect so an edit session interrupted by a crash, a reboot, or just
/// closing the window can be finished rather than silently stranding the
/// image outside ShadowMount+'s scan folders.
async fn ps5_smp_checkout_status(
    State(state): State<AppState>,
    Query(q): Query<AddrQuery>,
) -> impl IntoResponse {
    let addr = console_addr_or_default(q.addr, &state.default_ps5_addr);
    let r = tokio::task::spawn_blocking(move || ps5upload_core::smp_checkout::read_state(&addr))
        .await
        .map_err(anyhow::Error::from)
        .and_then(|r| r);
    match r {
        Ok(v) => (StatusCode::OK, Json(serde_json::json!({ "checkout": v }))).into_response(),
        Err(e) => json_err(StatusCode::BAD_GATEWAY, format!("{e:#}")).into_response(),
    }
}

#[derive(Debug, serde::Deserialize)]
struct SmpCheckoutBeginReq {
    #[serde(alias = "console", alias = "host")]
    addr: Option<String>,
    image_path: String,
    mount_point: String,
    #[serde(default)]
    title_id: String,
}

/// POST /api/ps5/smp/checkout/begin — take an image out of ShadowMount+'s
/// scan folders and mount it read-write so its contents can be edited.
///
/// Slow by design: it waits for ShadowMount+'s scan sweep (15 s by default)
/// to notice the source has gone and release its read-only mount. See
/// `ps5upload_core::smp_checkout` for why the image has to be moved rather
/// than simply unmounted.
async fn ps5_smp_checkout_begin(Json(req): Json<SmpCheckoutBeginReq>) -> impl IntoResponse {
    let Some(addr) = required_console_addr(req.addr) else {
        return missing_console_addr();
    };
    let r = tokio::task::spawn_blocking(move || {
        ps5upload_core::smp_checkout::begin(&addr, &req.image_path, &req.mount_point, &req.title_id)
    })
    .await
    .map_err(anyhow::Error::from)
    .and_then(|r| r);
    match r {
        Ok((checkout, mount)) => (
            StatusCode::OK,
            Json(serde_json::json!({ "checkout": checkout, "mount": mount })),
        )
            .into_response(),
        Err(e) => json_err(StatusCode::BAD_GATEWAY, format!("{e:#}")).into_response(),
    }
}

/// POST /api/ps5/smp/checkout/finish — unmount the edited image, put it back
/// where ShadowMount+ will find it, and clear the journal.
async fn ps5_smp_checkout_finish(Json(q): Json<AddrQuery>) -> impl IntoResponse {
    let Some(addr) = required_console_addr(q.addr) else {
        return missing_console_addr();
    };
    let r = tokio::task::spawn_blocking(move || ps5upload_core::smp_checkout::finish(&addr))
        .await
        .map_err(anyhow::Error::from)
        .and_then(|r| r);
    match r {
        Ok(v) => (StatusCode::OK, Json(serde_json::json!({ "checkout": v }))).into_response(),
        Err(e) => json_err(StatusCode::BAD_GATEWAY, format!("{e:#}")).into_response(),
    }
}

async fn ps5_smp_image_rw_status(
    State(state): State<AppState>,
    Query(q): Query<AddrQuery>,
) -> impl IntoResponse {
    let addr = console_addr_or_default(q.addr, &state.default_ps5_addr);
    let r = tokio::task::spawn_blocking(move || ps5upload_core::smp_image_rw::read_state(&addr))
        .await
        .map_err(anyhow::Error::from)
        .and_then(|r| r);
    match r {
        Ok(v) => (StatusCode::OK, Json(serde_json::json!({ "session": v }))).into_response(),
        Err(e) => json_err(StatusCode::BAD_GATEWAY, format!("{e:#}")).into_response(),
    }
}

#[derive(Debug, serde::Deserialize)]
struct SmpImageRwBeginReq {
    #[serde(alias = "console", alias = "host")]
    addr: Option<String>,
    title_id: String,
}

async fn ps5_smp_image_rw_begin(
    State(_state): State<AppState>,
    Json(req): Json<SmpImageRwBeginReq>,
) -> impl IntoResponse {
    let Some(addr) = required_console_addr(req.addr) else {
        return missing_console_addr();
    };
    let r = tokio::task::spawn_blocking(move || {
        ps5upload_core::smp_image_rw::begin(&addr, &req.title_id)
    })
    .await
    .map_err(anyhow::Error::from)
    .and_then(|r| r);
    match r {
        Ok(v) => (StatusCode::OK, Json(v)).into_response(),
        Err(e) => json_err(StatusCode::BAD_GATEWAY, format!("{e:#}")).into_response(),
    }
}

async fn ps5_smp_image_rw_finish(Json(q): Json<AddrQuery>) -> impl IntoResponse {
    let Some(addr) = required_console_addr(q.addr) else {
        return missing_console_addr();
    };
    let r = tokio::task::spawn_blocking(move || ps5upload_core::smp_image_rw::finish(&addr))
        .await
        .map_err(anyhow::Error::from)
        .and_then(|r| r);
    match r {
        Ok(v) => (StatusCode::OK, Json(v)).into_response(),
        Err(e) => json_err(StatusCode::BAD_GATEWAY, format!("{e:#}")).into_response(),
    }
}

#[derive(Debug, serde::Deserialize)]
struct FsWriteBytesReq {
    #[serde(alias = "console", alias = "host")]
    addr: Option<String>,
    path: String,
    /// Base64 of the file contents. Base64 because this is a JSON body and the
    /// payload's FS_WRITE_BYTES frame takes base64 anyway.
    bytes_b64: String,
    /// Refuse if the path already exists. Default false (overwrite).
    #[serde(default)]
    create_only: bool,
}

/// POST /api/ps5/fs/write-bytes — atomic small-file write (≤256 KB).
///
/// Exists so the engine's browser UI can do what the desktop app already
/// does through the `fs_write_bytes_run` Tauri command. Without it, anything
/// that writes a small config file to the console — notably handing a game to
/// ShadowMount+ by appending to its `manual.lst` — simply failed in the web
/// UI.
///
/// This grants the browser no capability the engine did not already expose:
/// `/api/transfer/file` writes arbitrary bytes to an arbitrary console path,
/// and fs/mkdir, fs/move, fs/copy and fs/delete are all already routed. The
/// payload applies the same `is_path_allowed` check regardless of caller, and
/// the loopback + cross-site guards cover this route like every other one.
async fn ps5_fs_write_bytes(
    State(_state): State<AppState>,
    Json(req): Json<FsWriteBytesReq>,
) -> impl IntoResponse {
    use base64::Engine as _;
    let Some(addr) = required_console_addr(req.addr) else {
        return missing_console_addr();
    };
    let raw = match base64::engine::general_purpose::STANDARD.decode(req.bytes_b64.as_bytes()) {
        Ok(v) => v,
        Err(e) => {
            return json_err(StatusCode::BAD_REQUEST, format!("base64 decode: {e}")).into_response()
        }
    };
    let path = req.path;
    let create_only = req.create_only;
    crate::folder_sizes::changed(&addr, &[&path]);
    let r = tokio::task::spawn_blocking(move || {
        ps5upload_core::diagnostics::fs_write_bytes(&addr, &path, &raw, create_only)
    })
    .await
    .map_err(anyhow::Error::from)
    .and_then(|inner| inner);
    match r {
        Ok(v) => (StatusCode::OK, Json(v)).into_response(),
        Err(e) => json_err(StatusCode::BAD_GATEWAY, format!("{e:#}")).into_response(),
    }
}

#[derive(Debug, serde::Deserialize)]
struct PeripheralReq {
    #[serde(alias = "console", alias = "host")]
    addr: Option<String>,
    /// `bd_power_off`, `bd_power_on`, `eject_disc`, `usb_port_off`, `usb_port_on`, `beep`,
    /// or the front light's `led_off` and `led_dim`. `led_on` is refused: it muted the beeper.
    action: String,
    /// The USB port, beep pattern or brightness level the action takes; 0 otherwise.
    #[serde(default)]
    port: i32,
}

/// The action a peripheral request names, or why it is refused.
fn peripheral_action(name: &str) -> Result<ps5upload_core::diagnostics::PeripheralAction, String> {
    // The call behind it sets the console's "beep off" setting, and that stays until someone
    // changes it on the PS5. Helpers before 14.0.9 still do it, so it is refused here.
    if name == "led_on" {
        return Err(
            "led_on is no longer offered: it turned the PS5's beep off instead of its light on"
                .to_string(),
        );
    }
    serde_json::from_value(serde_json::Value::String(name.to_string()))
        .map_err(|_| format!("unknown peripheral action: {name}"))
}

/// POST /api/ps5/peripheral
/// Body: `{ "addr": "IP", "action": "beep", "port": 1 }`
///
/// The disc drive, the USB ports, the beeper and the front light. Replies with the helper's own
/// ack (`ok`, `action`, `code`); a transport failure is a 502, an unknown action a 400. The
/// front light's calls are accepted on every firmware tried, but did not change the light on
/// a launch PS5 on FW 13.60 (#840).
async fn ps5_peripheral(Json(q): Json<PeripheralReq>) -> impl IntoResponse {
    let action = match peripheral_action(q.action.trim()) {
        Ok(a) => a,
        Err(e) => return json_err(StatusCode::BAD_REQUEST, e).into_response(),
    };
    let Some(addr) = required_console_addr(q.addr) else {
        return missing_console_addr();
    };
    let port = q.port;
    match tokio::task::spawn_blocking(move || {
        ps5upload_core::diagnostics::peripheral_control(&addr, action, port)
    })
    .await
    {
        Ok(Ok(ack)) => Json(serde_json::to_value(ack).unwrap_or_default()).into_response(),
        // The helper refused: not a transport failure, so it says so in `reason`.
        Ok(Err(e)) if format!("{e:#}").contains("PERIPHERAL_CONTROL failed") => (
            StatusCode::BAD_GATEWAY,
            Json(serde_json::json!({ "error": format!("{e:#}"), "reason": "helper_refused" })),
        )
            .into_response(),
        Ok(Err(e)) => json_err(StatusCode::BAD_GATEWAY, format!("{e:#}")).into_response(),
        Err(e) => json_err(StatusCode::BAD_GATEWAY, format!("{e}")).into_response(),
    }
}

#[derive(Debug, serde::Deserialize)]
struct FanThresholdReq {
    #[serde(alias = "console", alias = "host")]
    addr: Option<String>,
    threshold_c: u8,
    /// Optional fan reapply interval in seconds (1–300). When present,
    /// the payload updates the watcher thread's tick interval AND
    /// persists it to fan_reapply.conf. Absent = leave interval unchanged.
    reapply_sec: Option<u32>,
}

/// POST /api/ps5/hw/fan-threshold
/// Body: `{ "addr": "IP:MGMT_PORT", "threshold_c": 60 }`
///
/// Out-of-range inputs return 400 with the specific range error —
/// BAD_GATEWAY is reserved for payload/transport failures.
async fn ps5_hw_set_fan_threshold(Json(q): Json<FanThresholdReq>) -> impl IntoResponse {
    let Some(addr) = required_console_addr(q.addr) else {
        return missing_console_addr();
    };
    let threshold = q.threshold_c;
    let reapply = q.reapply_sec;
    crate::log_info!(
        "hw_set_fan_threshold: addr={addr} threshold_c={threshold} reapply_sec={reapply:?}"
    );
    match tokio::task::spawn_blocking(move || hw_set_fan_threshold_ex(&addr, threshold, reapply))
        .await
        .map_err(anyhow::Error::from)
        .and_then(|r| r)
    {
        Ok(()) => {
            crate::log_info!(
                "hw_set_fan_threshold ok: threshold_c={threshold} reapply_sec={reapply:?}"
            );
            (
                StatusCode::OK,
                Json(serde_json::json!({ "ok": true, "threshold_c": threshold, "reapply_sec": reapply })),
            )
                .into_response()
        }
        Err(e) => {
            let msg = e.to_string();
            crate::log_warn!("hw_set_fan_threshold failed (threshold_c={threshold}): {msg}");
            // Client-side validation failures (range check) → 400 so
            // the UI can distinguish them from true payload/network errors.
            let code = if msg.contains("safe range") {
                StatusCode::BAD_REQUEST
            } else {
                StatusCode::BAD_GATEWAY
            };
            json_err(code, msg).into_response()
        }
    }
}

// ─── Game metadata (title + cover) ───────────────────────────────────────────

/// GET /api/ps5/game-meta?addr=IP:MGMT_PORT&path=/mnt/ext1/homebrew/FooBar
///
/// Reads `sce_sys/param.json` (PS5) or `sce_sys/param.sfo` (PS4 / legacy)
/// via FS_READ on the PS5 and returns the localized title, title-id,
/// content-id, and version fields. Used by the Library screen to upgrade
/// plain folder names into "My Title · PPSA00000" style labels without
/// needing a local copy of the game. Failures (no metadata, bad format,
/// path denied) return 404 so the UI can fall back to the folder name.
#[derive(Debug, serde::Deserialize)]
struct GameMetaQuery {
    #[serde(alias = "console", alias = "host")]
    addr: Option<String>,
    path: String,
    /// game-icon only: 128, 256 or 384 for a scaled copy (see `icon_thumb_px`).
    #[serde(default)]
    size: Option<u32>,
}

#[derive(Debug, serde::Serialize)]
struct GameMetaResponse {
    title: Option<String>,
    title_id: Option<String>,
    content_id: Option<String>,
    content_version: Option<String>,
    application_category_type: Option<i64>,
    /// True iff `sce_sys/icon0.png` exists and is non-empty on the PS5.
    /// The UI uses this to decide whether to render an <img> pointing at
    /// /api/ps5/game-icon — skipping the request for folders without an
    /// icon avoids a pointless 404 round-trip.
    has_icon: bool,
}

/// Reject `path` inputs that can't sanely resolve to a game folder on
/// the PS5: non-absolute, containing `..`, or empty. The payload's
/// `is_path_allowed` catches these too, but failing fast here means a
/// tighter error message and no wasted round-trip.
fn validate_meta_path(path: &str) -> Result<(), (StatusCode, String)> {
    if path.is_empty() {
        return Err((StatusCode::BAD_REQUEST, "path is required".into()));
    }
    if !path.starts_with('/') {
        return Err((
            StatusCode::BAD_REQUEST,
            "path must be absolute (start with /)".into(),
        ));
    }
    // Reject `..` as a path *component* only — a substring check would
    // also reject legitimate names that merely contain ".." (e.g. a folder
    // literally named `my..game`). Traversal is what we're guarding
    // against, and that's always a standalone `..` segment.
    if path.split('/').any(|seg| seg == "..") {
        return Err((
            StatusCode::BAD_REQUEST,
            "path must not contain a '..' segment".into(),
        ));
    }
    Ok(())
}

async fn ps5_game_meta(
    State(state): State<AppState>,
    Query(q): Query<GameMetaQuery>,
) -> impl IntoResponse {
    if let Err((code, msg)) = validate_meta_path(&q.path) {
        return json_err(code, msg).into_response();
    }
    let addr = console_addr_or_default(q.addr, &state.default_ps5_addr);
    let path = q.path;
    let result: Result<GameMetaResponse, anyhow::Error> = tokio::task::spawn_blocking(move || {
        // param.json — tiny (~1 KiB for real PS5 titles), just pull the
        // whole thing in one FS_READ. If the file isn't there, return
        // a default response; the UI will still show the folder name.
        // Cap at the payload's single-read max (2 MiB), not 256 KiB: a
        // param.json with many localizedParameters locales can exceed
        // 256 KiB, and a truncated read fails to parse → silent "no
        // metadata". 2 MiB covers any realistic param.json in one call.
        let param_path = format!("{}/sce_sys/param.json", path.trim_end_matches('/'));
        let (title, title_id, content_id, content_version, application_category_type) =
            match fs_read(&addr, &param_path, 0, 2 * 1024 * 1024) {
                Ok(bytes) if !bytes.is_empty() => match parse_param_json_bytes(&bytes) {
                    Ok(r) => (
                        r.title,
                        r.title_id,
                        r.content_id,
                        r.content_version,
                        r.application_category_type,
                    ),
                    Err(_) => (None, None, None, None, None),
                },
                _ => (None, None, None, None, None),
            };
        // If param.json didn't yield a title, try param.sfo (PS4 games and
        // legacy PS5 homebrew ship SFO, not JSON). Falls through cleanly
        // if the SFO file also doesn't exist.
        let (title, title_id, content_id, content_version, application_category_type) =
            if title.is_none() {
                let sfo_path = format!("{}/sce_sys/param.sfo", path.trim_end_matches('/'));
                if let Ok(sfo_bytes) = fs_read(&addr, &sfo_path, 0, 256 * 1024) {
                    if let Ok(r) = parse_param_sfo_bytes(&sfo_bytes) {
                        (
                            r.title,
                            r.title_id,
                            r.content_id,
                            r.content_version,
                            None, // SFO doesn't expose applicationCategoryType
                        )
                    } else {
                        (
                            title,
                            title_id,
                            content_id,
                            content_version,
                            application_category_type,
                        )
                    }
                } else {
                    (
                        title,
                        title_id,
                        content_id,
                        content_version,
                        application_category_type,
                    )
                }
            } else {
                (
                    title,
                    title_id,
                    content_id,
                    content_version,
                    application_category_type,
                )
            };
        // icon0.png probe — `fs.stat` confirms a non-empty regular file without pulling
        // the image. Errors (path denied, not found) treated as "no icon".
        let icon_path = format!("{}/sce_sys/icon0.png", path.trim_end_matches('/'));
        let has_icon = ps5upload_core::fs_ops::fs_stat(&addr, &icon_path)
            .map(|s| s.kind == "file" && s.size > 0)
            .unwrap_or(false);
        Ok(GameMetaResponse {
            title,
            title_id,
            content_id,
            content_version,
            application_category_type,
            has_icon,
        })
    })
    .await
    .map_err(anyhow::Error::from)
    .and_then(|inner| inner);
    match result {
        Ok(r) => (StatusCode::OK, Json(r)).into_response(),
        Err(e) => json_err(StatusCode::BAD_GATEWAY, format!("{e:#}")).into_response(),
    }
}

/// Serve artwork, going to the console only when the cache cannot answer.
///
/// Shared by the two icon routes because the caching rules — revalidation,
/// negative caching, per-console keying — should not be able to drift
/// apart between them.
///
/// `identity` is what distinguishes one image from another *within* a
/// console: a title id, or a folder path.
async fn serve_cached_icon(
    addr: String,
    kind: &'static str,
    identity: String,
    // Tried in order; the first that has bytes wins.
    remote_paths: Vec<String>,
    if_none_match: Option<String>,
    // A grid's size: the cover scaled down once and cached beside the full one (#450).
    thumb: Option<u32>,
) -> axum::response::Response {
    if let Some(px) = thumb {
        return serve_icon_thumbnail(addr, kind, identity, remote_paths, if_none_match, px).await;
    }
    // A revalidation we can answer from cache costs no console round-trip
    // and no body — this is the cheap path once max-age lapses.
    // Disk reads and writes of the cache run on the blocking pool, not the async workers.
    let cached = {
        let (addr, identity) = (addr.clone(), identity.clone());
        tokio::task::spawn_blocking(move || icon_cache::get(&addr, kind, &identity))
            .await
            .unwrap_or(icon_cache::Cached::Unknown)
    };
    match cached {
        icon_cache::Cached::Hit { bytes, etag } => {
            if icon_cache::etag_matches(if_none_match.as_deref(), &etag) {
                return (StatusCode::NOT_MODIFIED, [(header::ETAG, etag.as_str())]).into_response();
            }
            return icon_response(bytes, &etag);
        }
        // The console told us there is no artwork here recently enough to
        // believe. Answering from that saves a round-trip per render for
        // every title that legitimately has none.
        icon_cache::Cached::KnownMissing => {
            return (StatusCode::NOT_FOUND, "no icon").into_response();
        }
        icon_cache::Cached::Unknown => {}
    }

    // Ok(Some) = found; Ok(None) = every path cleanly absent; Err = at least
    // one path failed for another reason (the console may just be busy).
    // The cache is written in the same blocking task.
    //
    // Only a clean "there is nothing there" is remembered. A transport
    // error must NOT be: a console that was briefly unreachable would
    // otherwise be recorded as having no artwork at all, and every
    // cover would vanish for the length of the negative TTL.
    let result = fetch_icon(addr, kind, identity, remote_paths).await;

    match result {
        Ok(Some(bytes)) => {
            let etag = icon_cache::etag_for(&bytes);
            icon_response(bytes, &etag)
        }
        Ok(None) => (StatusCode::NOT_FOUND, "no icon").into_response(),
        Err(_) => console_unreachable_response(),
    }
}

/// `503 {ok:false, error:"console_unreachable"}`: the console or its helper did not answer, so
/// nothing is known. A client must not keep this as a result ("no cover", "no problem"): it is a
/// moment, and the next try may answer.
pub(crate) fn console_unreachable_response() -> axum::response::Response {
    (
        StatusCode::SERVICE_UNAVAILABLE,
        Json(serde_json::json!({
            "ok": false,
            "error": "console_unreachable",
            "message": "The PS5 or its helper did not answer. Check that it is on and the helper runs, then try again.",
        })),
    )
        .into_response()
}

/// The full cover from the console, written to the cache. Ok(Some) = found; Ok(None) = every
/// path cleanly absent; Err = at least one path failed for another reason (the console may just
/// be busy). The cache is written in the same blocking task.
///
/// Only a clean "there is nothing there" is remembered. A transport error must NOT be: a console
/// that was briefly unreachable would otherwise be recorded as having no artwork at all, and every
/// cover would vanish for the length of the negative TTL.
async fn fetch_icon(
    addr: String,
    kind: &'static str,
    identity: String,
    remote_paths: Vec<String>,
) -> Result<Option<Vec<u8>>, anyhow::Error> {
    tokio::task::spawn_blocking(move || fetch_icon_blocking(&addr, kind, &identity, &remote_paths))
        .await
        .map_err(anyhow::Error::from)
        .and_then(|inner| inner)
}

/// The largest picture read from a console: above the largest seen (a cover of 2.7 MB, a 4K
/// background of 14.4 MB), and it is held in memory.
const MAX_PICTURE: u64 = 32 << 20;

/// A whole picture through `read(offset, length)`. The helper answers at most 2 MiB at once, and a
/// larger cover came back cut off there: no program could open it, so the game had none (#1372).
/// An error when it is larger than [`MAX_PICTURE`]: half a picture is none.
fn read_picture(
    mut read: impl FnMut(u64, u64) -> Result<Vec<u8>, anyhow::Error>,
) -> Result<Vec<u8>, anyhow::Error> {
    const PIECE: u64 = 1 << 20;
    let mut out = Vec::new();
    loop {
        let piece = read(out.len() as u64, PIECE)?;
        let last = (piece.len() as u64) < PIECE;
        out.extend_from_slice(&piece);
        if last {
            return Ok(out);
        }
        if out.len() as u64 >= MAX_PICTURE {
            anyhow::bail!("the picture is larger than {MAX_PICTURE} bytes");
        }
    }
}

/// [`fetch_icon`] on the calling (blocking) thread.
fn fetch_icon_blocking(
    addr: &str,
    kind: &str,
    identity: &str,
    remote_paths: &[String],
) -> Result<Option<Vec<u8>>, anyhow::Error> {
    let mut transport_err = None;
    for p in remote_paths {
        match read_picture(|at, len| fs_read(addr, p, at, len)) {
            Ok(bytes) if !bytes.is_empty() => {
                icon_cache::put(addr, kind, identity, &bytes);
                return Ok(Some(bytes));
            }
            Ok(_) => {}
            Err(e) if icon_cache::is_console_said_no(&e) => {}
            Err(e) => transport_err = Some(e),
        }
    }
    match transport_err {
        Some(e) => Err(e),
        None => {
            icon_cache::put_missing(addr, kind, identity);
            Ok(None)
        }
    }
}

/// An installed title's full cover on the console at `console`, the very one
/// `/api/ps5/app-icon` serves: from the artwork cache when it is there, else read from the
/// console the same way (and cached). None: no cover, or the console could not be asked.
/// Blocking (disk, and maybe the console).
#[cfg_attr(test, allow(dead_code))]
pub(crate) fn app_cover_blocking(console: &str, title_id: &str) -> Option<Vec<u8>> {
    app_cover_asked(console, title_id).ok().flatten()
}

/// [`app_cover_blocking`], telling no cover (`None`) from a console that did not answer.
pub(crate) fn app_cover_asked(console: &str, title_id: &str) -> anyhow::Result<Option<Vec<u8>>> {
    let b = title_id.as_bytes();
    if b.len() != 9
        || !b[..4].iter().all(u8::is_ascii_uppercase)
        || !b[4..].iter().all(u8::is_ascii_digit)
    {
        return Ok(None);
    }
    let addr = console_addr(&consoles_api::resolve(console));
    match icon_cache::get(&addr, "app", title_id) {
        icon_cache::Cached::Hit { bytes, .. } => Ok(Some(bytes)),
        icon_cache::Cached::KnownMissing => Ok(None),
        icon_cache::Cached::Unknown => {
            fetch_icon_blocking(&addr, "app", title_id, &app_icon_paths(title_id))
        }
    }
}

/// The sizes a grid may ask an icon route for; any other `size` serves the full cover.
fn icon_thumb_px(size: Option<u32>) -> Option<u32> {
    size.filter(|s| [128, 256, 384].contains(s))
}

/// `bytes` (a cover, usually a 512 px icon0.png of 300-700 KiB) scaled to fit `px`: JPEG when
/// it is opaque, which every PS4/PS5 cover measured was (about 20 KiB at 256 px), PNG when it
/// has transparency. None when it is already that small or does not decode.
fn icon_thumbnail(bytes: &[u8], px: u32) -> Option<Vec<u8>> {
    let img = image::load_from_memory(bytes).ok()?;
    if img.width() <= px && img.height() <= px {
        return None;
    }
    let small = img.resize(px, px, image::imageops::FilterType::Triangle);
    let opaque = !small.color().has_alpha() || small.to_rgba8().pixels().all(|p| p.0[3] == 255);
    let mut out = Vec::new();
    if opaque {
        image::codecs::jpeg::JpegEncoder::new_with_quality(&mut out, 85)
            .encode_image(&small.to_rgb8())
            .ok()?;
    } else {
        small
            .write_to(&mut std::io::Cursor::new(&mut out), image::ImageFormat::Png)
            .ok()?;
    }
    Some(out)
}

/// [`serve_cached_icon`] for a grid: the cover scaled to `px`, cached under its own key so a
/// shelf of covers costs a few KiB each to send and decode instead of the full PNGs (#450:
/// a macOS Games tab with hundreds of 400 KiB covers stuttered, worse through the data-URL
/// fallback). The full cover is fetched (or read from the cache) once to make it.
async fn serve_icon_thumbnail(
    addr: String,
    kind: &'static str,
    identity: String,
    remote_paths: Vec<String>,
    if_none_match: Option<String>,
    px: u32,
) -> axum::response::Response {
    let tkind = format!("{kind}@{px}");
    let cached = {
        let (addr, identity, tkind) = (addr.clone(), identity.clone(), tkind.clone());
        tokio::task::spawn_blocking(move || icon_cache::get(&addr, &tkind, &identity))
            .await
            .unwrap_or(icon_cache::Cached::Unknown)
    };
    match cached {
        icon_cache::Cached::Hit { bytes, etag } => {
            if icon_cache::etag_matches(if_none_match.as_deref(), &etag) {
                return (StatusCode::NOT_MODIFIED, [(header::ETAG, etag.as_str())]).into_response();
            }
            return icon_response(bytes, &etag);
        }
        icon_cache::Cached::KnownMissing => {
            return (StatusCode::NOT_FOUND, "no icon").into_response();
        }
        icon_cache::Cached::Unknown => {}
    }
    let full = {
        let (a, i) = (addr.clone(), identity.clone());
        let hit = tokio::task::spawn_blocking(move || icon_cache::get(&a, kind, &i))
            .await
            .unwrap_or(icon_cache::Cached::Unknown);
        match hit {
            icon_cache::Cached::Hit { bytes, .. } => Ok(Some(bytes)),
            icon_cache::Cached::KnownMissing => Ok(None),
            icon_cache::Cached::Unknown => {
                fetch_icon(addr.clone(), kind, identity.clone(), remote_paths).await
            }
        }
    };
    match full {
        Ok(Some(full)) => {
            let small = tokio::task::spawn_blocking(move || {
                let small = icon_thumbnail(&full, px).unwrap_or(full);
                icon_cache::put(&addr, &tkind, &identity, &small);
                small
            })
            .await;
            match small {
                Ok(small) => {
                    let etag = icon_cache::etag_for(&small);
                    icon_response(small, &etag)
                }
                Err(_) => (StatusCode::NOT_FOUND, "no icon").into_response(),
            }
        }
        Ok(None) => (StatusCode::NOT_FOUND, "no icon").into_response(),
        Err(_) => console_unreachable_response(),
    }
}

fn icon_response(bytes: Vec<u8>, etag: &str) -> axum::response::Response {
    // A thumbnail may be JPEG; a cover from the console is PNG.
    let content_type = if bytes.starts_with(&[0xFF, 0xD8, 0xFF]) {
        "image/jpeg"
    } else {
        "image/png"
    };
    (
        StatusCode::OK,
        [
            (header::CONTENT_TYPE, content_type),
            // Icons rarely change once uploaded — a 5-minute cache keeps
            // scrolling smooth across refreshes without sticking forever
            // on a stale file. Past it the ETag makes revalidation cheap.
            (header::CACHE_CONTROL, "private, max-age=300"),
            (header::ETAG, etag),
        ],
        bytes,
    )
        .into_response()
}

/// GET /api/ps5/game-icon?addr=IP:MGMT_PORT&path=/mnt/ext1/homebrew/FooBar
///
/// Streams the folder's `sce_sys/icon0.png` back as `image/png`. The
/// payload caps FS_READ at 2 MiB, comfortably above the largest icon0
/// we've observed (~700 KiB). Failures return 404 so `<img onerror>`
/// handlers can fall back to a placeholder without parsing a JSON body.
async fn ps5_game_icon(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(q): Query<GameMetaQuery>,
) -> impl IntoResponse {
    if let Err((code, msg)) = validate_meta_path(&q.path) {
        return (code, msg).into_response();
    }
    let addr = console_addr_or_default(q.addr, &state.default_ps5_addr);
    let path = q.path.trim_end_matches('/').to_string();
    let icon_path = format!("{path}/sce_sys/icon0.png");
    let inm = headers
        .get(header::IF_NONE_MATCH)
        .and_then(|v| v.to_str().ok())
        .map(str::to_string);
    serve_cached_icon(
        addr,
        "game",
        path,
        vec![icon_path],
        inm,
        icon_thumb_px(q.size),
    )
    .await
}

// ─── Installed-apps inventory ─────────────────────────────────────────
//
// Lists every title the PS5 has metadata for (enumerated from
// /user/appmeta/<title_id>/ — Sony's per-title metadata cache), tagged by
// HOW it got there so the UI can group them:
//
//   origin="registered" — registered/mounted by ps5upload from a game
//                          folder, .exfat/.ffpkg image, or upload. We
//                          KNOW these: app_list_registered() reports them
//                          (they carry a /user/app/<id>/mount.lnk tracker)
//                          with the source path + whether a disk image
//                          backs them. Uninstalling unmounts our nullfs.
//   origin="pkg"        — installed from a .pkg through Sony's installer
//                          (AppInstUtil), or shipped with the console.
//                          No mount.lnk; Sony owns the app.db row + mount.
//                          NPXS-prefixed titles in this group (e.g. a Store
//                          fakepkg the user installed) carry system=true so
//                          the UI flags them as dangerous to uninstall — but
//                          they still belong to the "installed from package"
//                          group, since that's how they got there.
//
// Why filesystem enumeration and not Sony's app.db: /user/appmeta is where
// the cover art (icon0.png) lives anyway, served by /api/ps5/app-icon below,
// and a directory cannot be locked out from under us the way a database the
// shell holds open can. (The payload *can* read app.db now — it links its
// own SQLite rather than looking for Sony's, which never existed — but the
// filesystem stays the primary source here for that reason.)

#[derive(Debug, serde::Serialize)]
struct InstalledApp {
    title_id: String,
    title_name: String,
    /// "registered" | "pkg" | "system" — see module comment above.
    origin: String,
    /// Only meaningful for origin=="registered": backed by a mounted
    /// disk image (.exfat/.ffpkg) vs a plain folder registration.
    image_backed: bool,
    /// Only meaningful for origin=="registered": the source path we
    /// registered the title from (empty otherwise).
    source: String,
    /// True for NPXS-prefixed system apps — the UI greys these and
    /// requires a stronger confirm before uninstalling.
    system: bool,
    /// The title ID the game keeps its saves under when it is not its own (param.json
    /// `savedata.titleIdForSharing`, #1119): editions of one game share one save folder, so the
    /// Saves screen names that folder after this game. Only when the listing read param.json.
    #[serde(skip_serializing_if = "Option::is_none")]
    save_title_id: Option<String>,
    /// The title says it is an app, not a game (param.json `applicationCategoryType`, PARAM.SFO
    /// `CATEGORY`, #1233). Only when the listing read either.
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    app: bool,
    /// When it was put on the PS5 (Unix seconds, #1377): the date of its folder in an app root,
    /// which the listing gives anyway. Asking the PS5's own records takes a request per title.
    #[serde(skip_serializing_if = "Option::is_none")]
    installed_at: Option<i64>,
}

/// What `/user/appmeta` says about an installed title.
#[derive(Debug, Default)]
struct AppMeta {
    name: Option<String>,
    save_title_id: Option<String>,
    app: bool,
}

#[derive(Debug, serde::Serialize)]
struct InstalledAppsResponse {
    /// Where this list comes from: read from the console now (`/api/games/installed` is what
    /// saved consoles had when last read; `/api/pkg/installed` is one title's package files).
    source: &'static str,
    titles: Vec<InstalledApp>,
    /// True if app_list_registered() failed (e.g. older payload) — the
    /// UI then can't reliably tag the "registered" group, so it shows
    /// everything under "installed" with a soft note rather than erroring.
    registered_unavailable: bool,
    /// True when the list may be missing titles: a directory listing hit its page size,
    /// or app.db could not be read in full (a failed query, or a helper that could not
    /// deliver every row, #473). The titles shown are real; there may be more.
    incomplete: bool,
}

/// app.db, read at most once per request: a paged read is several calls (#473), and the
/// installed list asks it for names title by title.
struct AppDbOnce<'a> {
    addr: &'a str,
    got: Option<Result<ps5upload_core::diagnostics::AppDbList, String>>,
}

impl<'a> AppDbOnce<'a> {
    fn new(addr: &'a str) -> Self {
        Self { addr, got: None }
    }

    fn get(&mut self) -> &Result<ps5upload_core::diagnostics::AppDbList, String> {
        let addr = self.addr;
        self.got
            .get_or_insert_with(|| appdb_query(addr).map_err(|e| format!("{e:#}")))
    }

    /// app.db's display name for `title_id`, when it has one that is not the id itself.
    fn name_of(&mut self, title_id: &str) -> Option<String> {
        let list = self.get().as_ref().ok()?;
        list.apps
            .iter()
            .filter(|a| a.title_id == title_id)
            .map(|a| a.name.trim())
            .find(|n| !n.is_empty() && *n != title_id)
            .map(str::to_string)
    }
}

/// PS5 title-ids are 4 uppercase letters + 5 digits (PPSA01234, NPXS39041,
/// CUSA00123, …). Used to filter stray non-title entries out of the
/// /user/appmeta listing, and the console's own folders out of save backups.
pub(crate) fn looks_like_title_id(name: &str) -> bool {
    let b = name.as_bytes();
    b.len() == 9
        && b[..4].iter().all(|c| c.is_ascii_uppercase())
        && b[4..].iter().all(|c| c.is_ascii_digit())
}

/// The title id of the console web UI's home-screen tile. It is a link to the PS5Upload page, not a
/// game, so no PC library listing may show it. Keep in sync with `WEBUI_TILE_TITLE_ID` in
/// payload/include/config.h (a test below checks they match).
pub(crate) const CONSOLE_WEBUI_TILE_TITLE_ID: &str = "PSUP00001";

/// True for the console page's tile, which the PC library hides.
pub(crate) fn is_console_webui_tile(title_id: &str) -> bool {
    title_id
        .trim()
        .eq_ignore_ascii_case(CONSOLE_WEBUI_TILE_TITLE_ID)
}

/// A game's name on the console at `addr` (see `appmeta_title_name`), for naming its save backup
/// folder (#886); None when the console does not say.
pub(crate) fn title_name(addr: &str, title_id: &str) -> Option<String> {
    appmeta_title_name(addr, title_id, &mut AppDbOnce::new(addr))
        .map(|t| t.trim().to_string())
        .filter(|t| !t.is_empty())
}

/// Best-effort title name from `/user/appmeta/<title_id>/`. Tries PS5
/// `param.json` first, then falls back to PS4 `param.sfo`, then queries
/// `app.db` (raw file scan when sqlite is unavailable). Returns None on
/// any failure (no metadata file — common for system apps — bad JSON,
/// bad SFO, path denied); the caller falls back to the bare title_id.
fn appmeta_title_name(addr: &str, title_id: &str, appdb: &mut AppDbOnce<'_>) -> Option<String> {
    appmeta_title_meta(addr, title_id, appdb).name
}

/// A save folder another title ID names (param.json `savedata.titleIdForSharing`, #1119): Some
/// only when it is a title ID and not the game's own.
fn shared_save_title_id(param_json: &[u8], title_id: &str) -> Option<String> {
    let v: serde_json::Value = serde_json::from_slice(param_json).ok()?;
    let id = v
        .get("savedata")?
        .get("titleIdForSharing")?
        .as_str()?
        .trim()
        .to_ascii_uppercase();
    (looks_like_title_id(&id) && !id.eq_ignore_ascii_case(title_id)).then_some(id)
}

/// A param.json that says its title is an app (#1233).
fn param_says_app(param_json: &[u8]) -> bool {
    serde_json::from_slice::<serde_json::Value>(param_json)
        .ok()
        .and_then(|v| v.get("applicationCategoryType")?.as_u64())
        .is_some_and(crate::inspect::is_app_category)
}

/// [`param_says_app`] for an installed title whose name is already known. Only store title IDs
/// are asked: a homebrew one is told by its ID (the app's lib/collectionView.ts).
fn appmeta_says_app(addr: &str, title_id: &str, system: bool) -> bool {
    !system
        && title_id.starts_with("PP")
        && fs_read(
            addr,
            &format!("/user/appmeta/{title_id}/param.json"),
            0,
            256 * 1024,
        )
        .is_ok_and(|b| param_says_app(&b))
}

/// `appmeta_title_name`, plus the title ID the game shares its saves under, read from the same
/// param.json (#1119).
fn appmeta_title_meta(addr: &str, title_id: &str, appdb: &mut AppDbOnce<'_>) -> AppMeta {
    let mut out = AppMeta::default();
    // /user/appmeta/<id> first; then the app's own sce_sys, which is all a
    // title installed by a homebrew installer has on FW 13.60.
    for dir in [
        format!("/user/appmeta/{title_id}"),
        format!("/user/app/{title_id}/sce_sys"),
    ] {
        // PS5 param.json.
        if let Ok(bytes) = fs_read(addr, &format!("{dir}/param.json"), 0, 256 * 1024) {
            if out.save_title_id.is_none() {
                out.save_title_id = shared_save_title_id(&bytes, title_id);
            }
            out.app |= param_says_app(&bytes);
            if let Ok(meta) = parse_param_json_bytes(&bytes) {
                if let Some(t) = meta.title.filter(|t| !t.trim().is_empty()) {
                    out.name = Some(t);
                    return out;
                }
            }
        }
        // PS4 / legacy param.sfo.
        if let Ok(bytes) = fs_read(addr, &format!("{dir}/param.sfo"), 0, 256 * 1024) {
            if let Ok(meta) = parse_param_sfo_bytes(&bytes) {
                if let Some(t) = meta.title.filter(|t| !t.trim().is_empty()) {
                    out.name = Some(t);
                    return out;
                }
            }
        }
    }
    // Third fallback: query app.db via the payload's AppDbQuery RPC.
    // On FW where sqlite symbols are unavailable via dlsym (5.10, 9.60),
    // the payload falls back to a raw file scan that reads app.db
    // directly and extracts title names by scanning SQLite B-tree pages.
    // This is the only way to resolve PS4 BC titles (CUSA IDs) whose
    // metadata lives solely in app.db — their appmeta dirs have no
    // param.sfo or param.json.
    out.name = appdb.name_of(title_id);
    out
}

/// Titles app.db knows are installed that the /user/appmeta scan missed,
/// with app.db's name when it has a usable one.
///
/// Kept only when the app folder exists (`app_dirs`, from /user/app and the
/// extended-storage equivalents): app.db also carries shell entries (NPXS)
/// and preinstalled tiles whose app was never downloaded.
pub(crate) fn appdb_installed_additions(
    rows: &[(String, String)],
    app_dirs: &std::collections::HashSet<String>,
    seen: &std::collections::HashSet<String>,
) -> Vec<(String, Option<String>)> {
    let mut out = Vec::new();
    let mut taken = std::collections::HashSet::new();
    for (id, name) in rows {
        let tid = id.trim();
        if !looks_like_title_id(tid)
            || tid.starts_with("NPXS")
            || is_console_webui_tile(tid)
            || seen.contains(tid)
            || !app_dirs.contains(tid)
            || !taken.insert(tid.to_string())
        {
            continue;
        }
        let n = name.trim();
        let name = (!n.is_empty() && n != tid).then(|| n.to_string());
        out.push((tid.to_string(), name));
    }
    out
}

/// Candidates for titles whose app folder exists but that neither the /user/appmeta scan
/// nor app.db produced (#473), taken from the helper's registered list.
///
/// Only when app.db could not be read in full (`appdb_whole` false): with a complete app.db, a
/// folder it does not list is not an installed title (a failed install, a partial uninstall),
/// and the helper's list holds every /user/app folder, not only titles we registered. System
/// ids (NPXS) are left out, as in [`appdb_installed_additions`]. The caller still checks each
/// candidate for evidence it is a title (a mount.lnk source or a param file). Sorted, so the
/// list does not reshuffle between refreshes.
pub(crate) fn registered_only_additions<'a>(
    registered: impl IntoIterator<Item = &'a str>,
    app_dirs: &std::collections::HashSet<String>,
    seen: &std::collections::HashSet<String>,
    appdb_whole: bool,
) -> Vec<String> {
    if appdb_whole {
        return Vec::new();
    }
    let mut out: Vec<String> = registered
        .into_iter()
        .map(str::trim)
        .filter(|tid| {
            looks_like_title_id(tid)
                && !tid.starts_with("NPXS")
                && app_dirs.contains(*tid)
                && !seen.contains(*tid)
        })
        .map(str::to_string)
        .collect();
    out.sort();
    out.dedup();
    out
}

/// True when `/user/app/<id>/sce_sys` holds a param.json or param.sfo: the folder is a title,
/// not the leftovers of a failed install.
pub(crate) fn app_folder_has_param(addr: &str, title_id: &str) -> bool {
    ["param.json", "param.sfo"]
        .iter()
        .any(|f| fs_read(addr, &format!("/user/app/{title_id}/sce_sys/{f}"), 0, 16).is_ok())
}

/// GET /api/ps5/apps/installed?addr=IP:MGMT_PORT — what is on the console now, read from it.
async fn ps5_apps_installed(
    State(state): State<AppState>,
    Query(q): Query<AddrQuery>,
) -> impl IntoResponse {
    let addr = console_addr_or_default(q.addr, &state.default_ps5_addr);
    let result: Result<InstalledAppsResponse, anyhow::Error> =
        tokio::task::spawn_blocking(move || {
            // Group B: titles WE registered/mounted (folder / image / upload).
            // Best-effort — if the payload can't report them, we degrade to
            // "everything is a pkg/system install" rather than failing.
            let (reg_map, registered_unavailable) = match app_list_registered(&addr) {
                Ok(r) => {
                    let m: std::collections::HashMap<String, _> = r
                        .apps
                        .into_iter()
                        .map(|a| (a.title_id.clone(), a))
                        .collect();
                    (m, false)
                }
                Err(e) => {
                    crate::log_warn!("apps/installed: app_list_registered failed: {e:#}");
                    (std::collections::HashMap::new(), true)
                }
            };

            let mut appdb = AppDbOnce::new(&addr);
            // Full installed set: every /user/appmeta/<title_id>/ dir, page by page (the
            // helper clamps a page to 256 entries, so one page is not the whole set).
            let (listing, listing_whole) = list_dir_whole(&addr, "/user/appmeta")?;

            let mut titles: Vec<InstalledApp> = Vec::new();
            for e in listing {
                if !looks_like_title_id(&e.name) || is_console_webui_tile(&e.name) {
                    continue;
                }
                let tid = e.name;
                let system = tid.starts_with("NPXS");
                if let Some(reg) = reg_map.get(&tid) {
                    // Prefer the registered title_name; if it's empty or just
                    // the id (older registrations stored id-as-name), try
                    // param.json for a friendlier label.
                    let unnamed = reg.title_name.trim().is_empty() || reg.title_name == tid;
                    let (name, save_title_id, app) = if unnamed {
                        let m = appmeta_title_meta(&addr, &tid, &mut appdb);
                        (
                            m.name.unwrap_or_else(|| tid.clone()),
                            m.save_title_id,
                            m.app,
                        )
                    } else {
                        (
                            reg.title_name.clone(),
                            None,
                            appmeta_says_app(&addr, &tid, system),
                        )
                    };
                    titles.push(InstalledApp {
                        installed_at: None,
                        app,
                        save_title_id,
                        title_id: tid.clone(),
                        title_name: name,
                        origin: "registered".to_string(),
                        image_backed: reg.image_backed,
                        source: reg.src.clone(),
                        system,
                    });
                } else {
                    let m = appmeta_title_meta(&addr, &tid, &mut appdb);
                    let name = m.name.unwrap_or_else(|| tid.clone());
                    titles.push(InstalledApp {
                        installed_at: None,
                        app: m.app,
                        save_title_id: m.save_title_id,
                        title_id: tid.clone(),
                        title_name: name,
                        // Always "pkg" for non-registered titles — including
                        // NPXS system-id fakepkgs the user installed. The
                        // `system` flag (below) is what the UI guards on, not
                        // a separate origin bucket.
                        origin: "pkg".to_string(),
                        image_backed: false,
                        source: String::new(),
                        system,
                    });
                }
            }
            // app.db is the console's own record of what is installed. On FW
            // 13.60 titles put there by homebrew installers (Payload Manager,
            // Shadow Mount+, …) have no /user/appmeta/<id> folder, so the
            // listing above missed every one of them and the Games screen
            // was empty on both test consoles (2026-09-29).
            //
            // app.db alone over-counts, though: it also holds the console's
            // shell entries (NPXS: All Apps, Welcome, Disc Player…) and
            // preinstalled "push resource" tiles like ASTRO's PLAYROOM whose
            // /user/app/<id> was never downloaded. So a title from app.db
            // counts only when its app folder really exists, on internal or
            // extended storage. Best-effort: if app.db or the folders can't
            // be read, the appmeta scan alone is what we had before.
            // Whether the list below is the console's whole installed set.
            let mut complete = listing_whole;
            let mut app_dirs: std::collections::HashSet<String> = std::collections::HashSet::new();
            let mut folder_dates: std::collections::HashMap<String, i64> =
                std::collections::HashMap::new();
            // Whether the internal drive's listing was read whole: None when it could not be
            // read at all.
            let mut internal_whole: Option<bool> = None;
            for root in APP_FOLDER_ROOTS {
                if let Ok((entries, whole)) = list_dir_whole(&addr, root) {
                    if root == "/user/app" {
                        internal_whole = Some(whole);
                    }
                    for e in entries {
                        if e.mtime > 0 {
                            let at = folder_dates.entry(e.name.clone()).or_insert(e.mtime);
                            *at = e.mtime.max(*at);
                        }
                        app_dirs.insert(e.name);
                    }
                }
            }
            complete = complete
                && crate::console_snapshot::app_folders_whole(internal_whole, app_dirs.len());
            if !app_dirs.is_empty() {
                // Whether app.db answered in full: only then is a folder it does not list
                // known not to be an installed title.
                let mut appdb_whole = true;
                let rows: Option<Vec<(String, String)>> = match appdb.get() {
                    Ok(list) => {
                        // `err` with no rows: the helper could not read app.db at all.
                        if list.truncated || list.err.is_some() {
                            // Every row the helper delivered is used; the list just may not be whole.
                            crate::log_warn!(
                                "apps/installed: app.db read incomplete ({} rows{})",
                                list.apps.len(),
                                list.err
                                    .as_deref()
                                    .map(|e| format!(": {e}"))
                                    .unwrap_or_default()
                            );
                            complete = false;
                            appdb_whole = false;
                        }
                        Some(
                            list.apps
                                .iter()
                                .map(|a| (a.title_id.clone(), a.name.clone()))
                                .collect(),
                        )
                    }
                    Err(e) => {
                        crate::log_warn!("apps/installed: app.db query failed: {e}");
                        complete = false;
                        appdb_whole = false;
                        None
                    }
                };
                if let Some(rows) = rows {
                    let seen: std::collections::HashSet<String> =
                        titles.iter().map(|t| t.title_id.clone()).collect();
                    for (tid, db_name) in appdb_installed_additions(&rows, &app_dirs, &seen) {
                        let name = match db_name {
                            Some(n) => n,
                            None => appmeta_title_name(&addr, &tid, &mut appdb)
                                .unwrap_or_else(|| tid.clone()),
                        };
                        let (origin, image_backed, source) = match reg_map.get(&tid) {
                            Some(reg) => ("registered", reg.image_backed, reg.src.clone()),
                            None => ("pkg", false, String::new()),
                        };
                        titles.push(InstalledApp {
                            installed_at: None,
                            app: false,
                            save_title_id: None,
                            title_id: tid,
                            title_name: name,
                            origin: origin.to_string(),
                            image_backed,
                            source,
                            system: false,
                        });
                    }
                }
                // When app.db could not be read in full, a title it did not get to still
                // has its folder and its registration (#473): list it if the folder holds a
                // title (our mount.lnk source, or a param file), never a bare leftover folder.
                let seen: std::collections::HashSet<String> =
                    titles.iter().map(|t| t.title_id.clone()).collect();
                for tid in registered_only_additions(
                    reg_map.keys().map(String::as_str),
                    &app_dirs,
                    &seen,
                    appdb_whole,
                ) {
                    let Some(reg) = reg_map.get(&tid) else {
                        continue;
                    };
                    if reg.src.trim().is_empty() && !app_folder_has_param(&addr, &tid) {
                        continue;
                    }
                    let name = if reg.title_name.trim().is_empty() || reg.title_name == tid {
                        appmeta_title_name(&addr, &tid, &mut appdb).unwrap_or_else(|| tid.clone())
                    } else {
                        reg.title_name.clone()
                    };
                    titles.push(InstalledApp {
                        installed_at: None,
                        app: false,
                        save_title_id: None,
                        system: false,
                        title_id: tid,
                        title_name: name,
                        origin: "registered".to_string(),
                        image_backed: reg.image_backed,
                        source: reg.src.clone(),
                    });
                }
            }
            // Kept for the game page. System apps are not games.
            {
                let list: Vec<(String, String, Option<String>)> = titles
                    .iter()
                    .filter(|t| !t.system)
                    .map(|t| {
                        let from = (t.origin == "registered" && !t.source.is_empty())
                            .then(|| t.source.clone());
                        (t.title_id.clone(), t.title_name.clone(), from)
                    })
                    .collect();
                let now = crate::console_snapshot::now_unix();
                crate::console_snapshot::with(|snaps| {
                    crate::console_snapshot::merge_full_list(snaps, &addr, &list, complete, now)
                });
            }

            for t in &mut titles {
                t.installed_at = folder_dates.get(&t.title_id).copied();
            }
            // Stable order: registered first, then package installs; within
            // packages, system-flagged (dangerous) titles sort last; alpha
            // within each tier so the grid doesn't reshuffle between refreshes.
            titles.sort_by(|a, b| {
                fn rank(t: &InstalledApp) -> u8 {
                    match (t.origin.as_str(), t.system) {
                        ("registered", _) => 0,
                        ("pkg", false) => 1,
                        _ => 2, // pkg + system (e.g. Store fakepkg)
                    }
                }
                rank(a).cmp(&rank(b)).then_with(|| {
                    a.title_name
                        .to_lowercase()
                        .cmp(&b.title_name.to_lowercase())
                })
            });
            Ok(InstalledAppsResponse {
                source: "console",
                titles,
                registered_unavailable,
                incomplete: !complete,
            })
        })
        .await
        .map_err(anyhow::Error::from)
        .and_then(|inner| inner);
    match result {
        Ok(v) => (StatusCode::OK, Json(v)).into_response(),
        Err(e) => json_err(StatusCode::BAD_GATEWAY, format!("{e:#}")).into_response(),
    }
}

#[derive(Debug, serde::Deserialize)]
struct AppIconQuery {
    #[serde(alias = "console", alias = "host")]
    addr: Option<String>,
    title_id: String,
    /// 128, 256 or 384: a scaled copy for a grid. Absent: the full cover.
    #[serde(default)]
    size: Option<u32>,
}

/// Where installed titles' app folders are: the internal drive, extended storage and the M.2
/// drive (the installed list and the cover read both look in each).
pub(crate) const APP_FOLDER_ROOTS: [&str; 3] =
    ["/user/app", "/mnt/ext0/user/app", "/mnt/ext1/user/app"];

/// Where a title's cover may be, in order. /user/appmeta/<id> is the usual home, but on FW 13.60
/// titles installed by homebrew installers have none, only the app's own <root>/<id>/sce_sys
/// (measured on both consoles, 2026-09-29), on whichever drive it went to. The M.2 drive's was
/// missing: such a title had no cover, and the miss was remembered.
fn app_icon_paths(title_id: &str) -> Vec<String> {
    std::iter::once(format!("/user/appmeta/{title_id}/icon0.png"))
        .chain(
            APP_FOLDER_ROOTS
                .iter()
                .map(|root| format!("{root}/{title_id}/sce_sys/icon0.png")),
        )
        .collect()
}

/// GET /api/ps5/app-icon?addr=IP:MGMT_PORT&title_id=PPSA01234
///
/// Streams /user/appmeta/<title_id>/icon0.png as image/png — the cover
/// art for an installed title. Mirrors /api/ps5/game-icon but keyed by
/// title_id instead of folder path. 404 on any miss so `<img onerror>`
/// can fall back to a placeholder.
async fn ps5_app_icon(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(q): Query<AppIconQuery>,
) -> impl IntoResponse {
    // title_id is interpolated into a filesystem path, so validate hard:
    // PS5 title-ids are [A-Za-z0-9_] only. This blocks `..` / `/` traversal
    // outright rather than relying solely on the payload's is_path_allowed.
    if q.title_id.is_empty()
        || q.title_id.len() > 16
        || !q
            .title_id
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || c == b'_')
    {
        return (StatusCode::BAD_REQUEST, "invalid title_id").into_response();
    }
    let addr = console_addr_or_default(q.addr, &state.default_ps5_addr);
    let icon_paths = app_icon_paths(&q.title_id);
    let inm = headers
        .get(header::IF_NONE_MATCH)
        .and_then(|v| v.to_str().ok())
        .map(str::to_string);
    serve_cached_icon(
        addr,
        "app",
        q.title_id,
        icon_paths,
        inm,
        icon_thumb_px(q.size),
    )
    .await
}

/// One `.pkg` found on a connected external/USB drive.
#[derive(Debug, Clone, serde::Serialize)]
pub struct ExternalPkg {
    /// Absolute on-console path, e.g. `/mnt/usb0/games/foo.pkg`. This is a
    /// local PS5 path, so install runs straight through the normal
    /// install-from-path cascade — no upload/staging needed.
    pub path: String,
    /// The drive mount this was found under (`/mnt/usb0`, `/mnt/ext1`).
    pub drive: String,
    /// Basename (`foo.pkg`).
    pub name: String,
    /// File size in bytes.
    pub size: u64,
    /// ContentID from the fast outer-header read (empty for FIH until the
    /// embedded CNT is lazily read, or for otherwise unreadable headers).
    pub content_id: String,
    /// Title id (CUSA…/PPSA…) derived from the content id.
    pub title_id: String,
    /// `"ps4"` | `"ps5"` | `""` — from header magic + title-id prefix.
    pub platform: String,
}

/// Parse a `.pkg`'s first 0xA0 header bytes for the fields the scan needs.
/// Cheap (one `fs_read` of 160 bytes) vs. a full PARAM.SFO walk — enough for
/// the listing's name/size/platform badge.
fn external_pkg_header(head: &[u8]) -> (String, String, String) {
    if head.len() < 0xA0 {
        return (String::new(), String::new(), String::new());
    }
    let magic = u32::from_be_bytes([head[0], head[1], head[2], head[3]]);
    let content_id = if magic == ps5upload_pkg::PKG_MAGIC {
        let raw = &head[0x40..0x40 + 36];
        let end = raw.iter().position(|&b| b == 0).unwrap_or(36);
        String::from_utf8_lossy(&raw[..end]).trim().to_string()
    } else {
        String::new()
    };
    let title_id =
        ps5upload_core::pkg_install::title_id_from_content_id(&content_id).unwrap_or_default();
    let platform = ps5upload_pkg::derive_platform(magic, &content_id, &title_id);
    (content_id, title_id, platform)
}

/// Scan connected external/USB drives for installable `.pkg`/`.fpkg` files.
///
/// Walks every real `/mnt/usb*` and `/mnt/ext*` mount depth-first, reading
/// each package's header for content_id + platform. Bounded on depth,
/// directories visited, and packages returned so a multi-thousand-file game
/// drive can't wedge the scan. Errors on individual dirs/files are skipped
/// (best-effort) rather than failing the whole scan.
/// A drive's top-level `ps5upload/` folder holds the package library staged
/// there by the app; those packages are already in the library, so the
/// external scan leaves them out instead of listing them twice.
///
/// An extended-storage drive (`/mnt/ext*`) also keeps the console's installed
/// games under its top-level `user/` (app/patch/addcont) — `app.pkg` and
/// `patch.pkg` there are installed content, not packages to install. Listing
/// them offered to "install" a game's own update over itself (a user report:
/// DOOM's /mnt/ext0/user/patch/CUSA02092/patch.pkg).
fn skip_in_external_scan(drive: &str, depth: u32, name: &str) -> bool {
    depth == 0
        && (name.eq_ignore_ascii_case("ps5upload")
            || (drive.starts_with("/mnt/ext") && name.eq_ignore_ascii_case("user")))
}

/// Pages a listing is read in: the helper clamps every `fs.list` page to this many entries
/// whatever limit is asked for, so a bigger limit never makes one page the whole folder.
const LIST_DIR_PAGE: u64 = 256;
/// Pages read before a folder is given up as not whole (16k entries).
const LIST_DIR_MAX_PAGES: usize = 64;

/// Every entry of a console folder, page by page, and whether the folder was read whole
/// (`false` when it has more pages than [`LIST_DIR_MAX_PAGES`]). A listing that fails on any
/// page is an error: a busy console must not read as a shorter folder.
pub(crate) fn list_dir_whole(
    addr: &str,
    path: &str,
) -> anyhow::Result<(Vec<ps5upload_core::fs_ops::DirEntry>, bool)> {
    let mut out = Vec::new();
    let mut offset = 0u64;
    for _ in 0..LIST_DIR_MAX_PAGES {
        let page = list_dir(
            addr,
            path,
            ListDirOptions {
                offset,
                limit: LIST_DIR_PAGE,
            },
        )?;
        let n = page.entries.len() as u64;
        out.extend(page.entries);
        if !page.truncated || n == 0 {
            return Ok((out, true));
        }
        offset += n;
    }
    Ok((out, false))
}

/// Which folders the external scan goes into. `Everything` is the scan Upload & Install runs:
/// every folder, game folders too. `ForTitle` is a game page looking for that game's add-ons and
/// updates: it does not go into hidden folders (`.Trashes`, `.Spotlight-V100`, which a Mac leaves
/// on a drive) or into a game folder (one with `eboot.bin` or `sce_sys/`; a dump has thousands of
/// folders and no packages), and it lists only that game's packages.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ExternalScan {
    Everything,
    ForTitle(String),
}

/// The folders of `entries` (one folder's listing, at `depth` under `drive`) that `scan` goes
/// into. Pure: the walk in `scan_external_pkgs_with` and its tests share it.
fn external_scan_subdirs<'a>(
    scan: &ExternalScan,
    drive: &str,
    depth: u32,
    entries: &'a [ps5upload_core::fs_ops::DirEntry],
) -> Vec<&'a str> {
    let focused = matches!(scan, ExternalScan::ForTitle(_));
    if focused
        && entries.iter().any(|e| {
            (e.kind == "file" && e.name.eq_ignore_ascii_case("eboot.bin"))
                || (e.kind == "dir" && e.name.eq_ignore_ascii_case("sce_sys"))
        })
    {
        return Vec::new();
    }
    entries
        .iter()
        .filter(|e| e.kind == "dir")
        .filter(|e| !skip_in_external_scan(drive, depth, &e.name))
        .filter(|e| !(focused && e.name.starts_with('.')))
        .map(|e| e.name.as_str())
        .collect()
}

/// Whether a package with title id `title_id` (from its name or header; empty when neither
/// says) is kept by `scan`. A package with no title id is kept: it may be this game's.
fn external_scan_keeps(scan: &ExternalScan, title_id: &str) -> bool {
    match scan {
        ExternalScan::Everything => true,
        ExternalScan::ForTitle(t) => title_id.is_empty() || title_id.eq_ignore_ascii_case(t),
    }
}

pub fn scan_external_pkgs(addr: &str) -> anyhow::Result<Vec<ExternalPkg>> {
    scan_external_pkgs_with(addr, &ExternalScan::Everything)
}

pub fn scan_external_pkgs_with(
    addr: &str,
    scan: &ExternalScan,
) -> anyhow::Result<Vec<ExternalPkg>> {
    const MAX_DEPTH: u32 = 5;
    const MAX_DIRS: usize = 600;
    const MAX_PKGS: usize = 256;

    let join = |dir: &str, name: &str| format!("{}/{}", dir.trim_end_matches('/'), name);
    let vols = list_volumes(addr)?;
    let mut out: Vec<ExternalPkg> = Vec::new();
    let mut dirs_visited = 0usize;

    for v in vols.volumes.iter() {
        let external = v.path.starts_with("/mnt/usb") || v.path.starts_with("/mnt/ext");
        // Skip placeholder/empty slots (a hot-plug tmpfs left behind). We do
        // NOT require `writable` — a read-only mount can still hold installable
        // .pkg files — only that it's a real, non-empty device.
        if !external || v.is_placeholder || v.total_bytes == 0 {
            continue;
        }
        let mut stack: Vec<(String, u32)> = vec![(v.path.clone(), 0)];
        while let Some((dir, depth)) = stack.pop() {
            if out.len() >= MAX_PKGS || dirs_visited >= MAX_DIRS {
                break;
            }
            dirs_visited += 1;
            // Every page: a folder of more than 256 packages used to stop at the first.
            let entries = match list_dir_whole(addr, &dir) {
                Ok((entries, _)) => entries,
                Err(_) => continue,
            };
            if depth + 1 < MAX_DEPTH {
                for name in external_scan_subdirs(scan, &v.path, depth, &entries) {
                    stack.push((join(&dir, name), depth + 1));
                }
            }
            for e in entries {
                let lower = e.name.to_ascii_lowercase();
                let is_package = lower.ends_with(".pkg") || lower.ends_with(".fpkg");
                if e.kind == "dir" {
                    continue;
                } else if is_package {
                    if out.len() >= MAX_PKGS {
                        break;
                    }
                    let path = join(&dir, &e.name);
                    // Fast path: scene/store names almost always carry the
                    // title id (CUSA#####/PPSA#####), which is enough to badge
                    // the platform. Deriving it from the name avoids a
                    // per-file header read — the dominant cost of the scan was
                    // one blocking ~160-byte console RPC PER package, which on
                    // a drive of dozens of pkgs made the scan crawl. Only fall
                    // back to reading the header when the filename tells us
                    // nothing (content_id stays empty; the install path reads
                    // it from the package itself anyway).
                    let (content_id, title_id, platform) =
                        match ps5upload_pkg::title_id_from_filename(&e.name) {
                            Some(tid) => {
                                let platform = ps5upload_pkg::derive_platform(
                                    ps5upload_pkg::PKG_MAGIC,
                                    "",
                                    &tid,
                                );
                                (String::new(), tid, platform)
                            }
                            None => match fs_read(addr, &path, 0, 0xA0) {
                                Ok(bytes) => external_pkg_header(&bytes),
                                Err(_) => (String::new(), String::new(), String::new()),
                            },
                        };
                    if !external_scan_keeps(scan, &title_id) {
                        continue;
                    }
                    out.push(ExternalPkg {
                        path,
                        drive: v.path.clone(),
                        name: e.name,
                        size: e.size,
                        content_id,
                        title_id,
                        platform,
                    });
                }
            }
        }
    }
    // Stable, human-friendly order: by drive then name.
    out.sort_by(|a, b| a.drive.cmp(&b.drive).then(a.name.cmp(&b.name)));
    Ok(out)
}

#[derive(Deserialize)]
struct ScanExternalQuery {
    #[serde(alias = "console", alias = "host")]
    addr: Option<String>,
    /// A title id (`PPSA01234`): list only that game's packages, and do not go into hidden or
    /// game folders. Absent: every package, every folder.
    for_title: Option<String>,
}

/// GET /api/ps5/pkg/scan-external?addr=IP:PORT[&for_title=PPSA01234] — list `.pkg` files found
/// on connected external/USB drives, parsed for platform + content id. These install in place
/// (no upload) via the normal install-from-path cascade. With `for_title`, only that game's
/// packages, and the scan skips hidden folders and game folders (a game page's Add-ons tab).
async fn ps5_pkg_scan_external(
    State(state): State<AppState>,
    Query(q): Query<ScanExternalQuery>,
) -> impl IntoResponse {
    let addr = console_addr_or_default(q.addr, &state.default_ps5_addr);
    let scan = match q.for_title.map(|t| t.trim().to_string()) {
        Some(t) if !t.is_empty() => ExternalScan::ForTitle(t),
        _ => ExternalScan::Everything,
    };
    let result: Result<Vec<ExternalPkg>, anyhow::Error> =
        tokio::task::spawn_blocking(move || scan_external_pkgs_with(&addr, &scan))
            .await
            .map_err(anyhow::Error::from)
            .and_then(|inner| inner);
    match result {
        Ok(v) => (StatusCode::OK, Json(serde_json::json!({ "packages": v }))).into_response(),
        Err(e) => json_err(StatusCode::BAD_GATEWAY, format!("{e:#}")).into_response(),
    }
}

#[derive(Deserialize)]
struct PkgMetadataQuery {
    #[serde(alias = "console", alias = "host")]
    addr: Option<String>,
    /// Absolute on-console pkg path, e.g. `/mnt/usb0/games/foo.pkg`. Subject to
    /// the same `fs_read` allowlist as every other read (so it can only reach
    /// the readable mounts — `/mnt/usb*`, `/mnt/ext*`, `/user`, `/data`, …).
    path: String,
    /// Optional size from the directory listing. When present, sample the
    /// first/last package blocks and return the full artifact fingerprint too.
    #[serde(default)]
    size: Option<u64>,
}

/// GET /api/ps5/pkg/metadata?addr=IP:PORT&path=/mnt/usb0/foo.pkg
///
/// Parse one on-console pkg's content id + PARAM.SFO fields (title, category,
/// APP_VER) via a few ranged `fs_read`s. This lazily enriches the External
/// Packages listing — the bulk scan stays filename-fast; the client calls this
/// per row, in the background, only for what's on screen. Returns an empty
/// object for a non-`\x7FCNT` / unreadable pkg (the row keeps its scan data).
async fn ps5_pkg_metadata(
    State(state): State<AppState>,
    Query(q): Query<PkgMetadataQuery>,
) -> impl IntoResponse {
    let addr = console_addr_or_default(q.addr, &state.default_ps5_addr);
    let path = q.path;
    let size = q.size.unwrap_or(0);
    let result = tokio::task::spawn_blocking(move || {
        let mut meta = ps5upload_pkg::metadata_from_reader(|off, len| {
            ps5upload_core::fs_ops::fs_read(&addr, &path, off, len).ok()
        })?;
        if size > 0 {
            meta.fingerprint = ps5upload_pkg::package_fingerprint_from_reader(size, |off, len| {
                ps5upload_core::fs_ops::fs_read(&addr, &path, off, len).ok()
            })
            .unwrap_or_default();
        }
        Some(meta)
    })
    .await;
    match result {
        Ok(meta) => (StatusCode::OK, Json(meta.unwrap_or_default())).into_response(),
        Err(e) => json_err(StatusCode::INTERNAL_SERVER_ERROR, format!("{e:#}")).into_response(),
    }
}

/// GET /api/ps5/volumes?addr=IP:PORT — enumerate mounted PS5 storage volumes.
///
/// `total_bytes` and `free_bytes` are the filesystem's own counters (`statfs`), not the figures
/// of the PS5's Settings > Storage screen, which can show less free space. On internal storage
/// `free_bytes` already leaves out what the filesystem holds back (`user_reserved_bytes` in
/// `/api/ps5/hw/storage`). For how much a copy can take, read `allocatable_bytes` and
/// `likely_fits_bytes`.
async fn ps5_volumes(
    State(state): State<AppState>,
    Query(q): Query<AddrQuery>,
) -> impl IntoResponse {
    let addr = console_addr_or_default(q.addr, &state.default_ps5_addr);
    let console = addr.clone();
    let result: Result<VolumeList, anyhow::Error> =
        tokio::task::spawn_blocking(move || list_volumes(&addr))
            .await
            .map_err(anyhow::Error::from)
            .and_then(|inner| inner);
    match result {
        Ok(mut v) => {
            // A USB drive appearing is part of the connection's record (link_drops).
            link_drops::note_volumes(&console, &v);
            // What the app shows as likely to fit: on internal storage less than the free
            // figure, because the console holds back more as data is written.
            for vol in &mut v.volumes {
                vol.likely_fits_bytes = vol.likely_fits_bytes();
            }
            // The names the user gave the drives, found by each drive's own id (#1161).
            drive_names::apply(&console, &mut v.volumes);
            (StatusCode::OK, Json(v)).into_response()
        }
        Err(e) => api_types::payload_error(StatusCode::BAD_GATEWAY, &e),
    }
}

/// GET /api/ps5/status?addr=IP:PORT
async fn ps5_status(
    State(state): State<AppState>,
    Query(q): Query<AddrQuery>,
) -> impl IntoResponse {
    let addr = console_addr_or_default(q.addr, &state.default_ps5_addr);
    let console = addr.clone();
    // `node.status` through the management seam: the typed AVA1 NodeStatus is rebuilt into the
    // legacy JSON (`ucred_elevated` a bool, `prior_instance` only when present). The old
    // transaction fields (runtime_port, shutdown, takeover_requested, active_transactions,
    // last_tx_seq, recovered_transactions) no longer exist; nothing reads them.
    // A short bound per attempt (`STATUS_TIMEOUT`): the helper answers in milliseconds, and a
    // session that went quiet is dropped and replaced rather than waited on (AvaTransport's
    // status path), so a poll answers in seconds even when the console just went away.
    let result = tokio::task::spawn_blocking(move || {
        let body = ps5upload_core::mgmt::call_with(
            &addr,
            ps5upload_core::mgmt::m::NODE_STATUS,
            ps5upload_core::mgmt::m::NODE_STATUS.label,
            b"",
            Some(ps5upload_ava1::mgmt::STATUS_TIMEOUT),
        )?;
        let json: serde_json::Value = serde_json::from_slice(&body)?;
        Ok::<_, anyhow::Error>(json)
    })
    .await;
    // The path the check took, for its connect timings: what its session's handshake dialled
    // tells the console's USB adapter from its own address.
    let usb = match ps5upload_ava1::pool::pool().session_dialed(&console).await {
        Some(dialed) => matches!(
            ps5upload_core::route::link_of(
                &ps5upload_core::events::console_host(&console),
                &dialed
            ),
            Some(ps5upload_core::route::Link::Usb { .. })
        ),
        None => false,
    };
    let path = connect_path(&ps5upload_core::route::via(&console), usb);
    ps5upload_ava1::timings::update(&console, |t| t.path = Some(path.to_string()));

    use ps5upload_core::events::{emit, Cat, Level};
    match result {
        Ok(Ok(json)) => {
            // Collapsed by the journal: one line (with a count) per minute of polling.
            emit(
                Cat::Connection,
                Level::Info,
                "status_ok",
                Some(&console),
                "status ok",
            );
            helper_mirror::note_console(&console);
            // The connection's record (link_drops): a recovery after a drop, a helper that
            // started over, and what to read in the background while it drops.
            link_drops::after_status_ok(&console, &json);
            // After an unattended helper send: whether the console restarted on the way.
            helper_send::after_status_ok(&console, &json);
            // After any helper send: the new helper answered (helper_silence.rs, #1006/#1016).
            helper_silence::after_status_ok(&console, &json);
            // A helper with the converter gets the zstd runtime it needs (background, once).
            convert_runtime::after_status(console_addr(&console), &json);
            // The console's USB adapter (experimental): what the helper says of it, so
            // transfers can use it (usbnet_engine.rs; in the background when it asks).
            usbnet_engine::after_status(&console, &json);
            spawn_console_upgrade_cleanup(console);
            (StatusCode::OK, Json(json)).into_response()
        }
        Ok(Err(e)) => {
            emit(
                Cat::Connection,
                Level::Warn,
                "status_failed",
                Some(&console),
                format!("{e:#}"),
            );
            link_drops::after_status_failed(&console, &e);
            let power = ps5upload_ava1::console::recent_power(&console);
            helper_send::after_status_failed(&console, power);
            // After any helper send: whether the console went silent (helper_silence.rs).
            helper_silence::after_status_failed(&console, power);
            (
                StatusCode::BAD_GATEWAY,
                Json(status_failure_body(&e, power)),
            )
                .into_response()
        }
        Err(e) => json_err(StatusCode::INTERNAL_SERVER_ERROR, format!("{e:#}")).into_response(),
    }
}

/// The connect timings' name for how a console is reached (`usb`: its session went through the
/// console's USB Ethernet adapter, which is the home network too).
fn connect_path(via: &ps5upload_core::route::Via, usb: bool) -> &'static str {
    use ps5upload_core::route::Via;
    match via {
        Via::Lan if usb => "usb",
        Via::Lan => "lan",
        Via::TailnetDirect { .. } => "tailnet_direct",
        Via::TailnetRelayed => "tailnet_relayed",
        Via::System => "tailnet_system",
    }
}

/// GET /api/ps5/connect-timings?addr=IP
///
/// The last status check of each console, phase by phase: whether a pooled session was reused
/// or a new one opened (`handshake_ms`: the TCP connect, the AVA1 handshake and the pairing
/// check), whether a verdict remembered from a moment ago answered (`cached_verdict`), the
/// plain TCP connect that looks past such a verdict or checks a quiet session (`tcp_ms`,
/// `tcp_ok`), the `node.status` call (`status_ms`), the helper's `version`, the `path` (`lan`,
/// `tailnet_direct`, `tailnet_relayed`, `tailnet_system`), and whether a session that had gone
/// quiet was dropped (`stale_session_dropped`). Read on demand; nothing is logged. With `addr`,
/// that console only (`{ timing: null }` before its first check); without, `{ consoles: [...] }`,
/// newest first.
async fn ps5_connect_timings(Query(q): Query<AddrQuery>) -> impl IntoResponse {
    match q.addr.filter(|a| !a.trim().is_empty()) {
        Some(addr) => Json(serde_json::json!({
            "timing": ps5upload_ava1::timings::last(&addr),
        })),
        None => Json(serde_json::json!({
            "consoles": ps5upload_ava1::timings::all(),
        })),
    }
}

#[derive(Deserialize)]
struct LinkHistoryQuery {
    addr: Option<String>,
    /// `1`: ask the console's helper for its link (cable or Wi-Fi) when it is not known yet.
    read_link: Option<String>,
}

/// GET /api/ps5/link-history?addr=IP[&read_link=1]
///
/// How the console's connection has been holding up, kept from the app's own status checks and
/// volume reads (in memory, this engine run, the last day at most): `events` (oldest first)
/// `drop` with `why` (`timeout`: the console stopped answering; `refused`: nothing listened on
/// the helper's port; `other`), `back` (`after_ms`), `helper_restarted` (`prior`: how the new
/// helper says the previous one ended), `drive_added` / `drive_removed` (a drive's mount point,
/// `usb`); `link`: the console's link (`kind` `wired` / `wifi` / `unknown`, `iface`), read only
/// while it drops or when `read_link=1` asks (one helper call); `hint`: `null`, or `kind`
/// `keeps_dropping` (several drops close together, lately) or `usb_wifi` (the same, starting
/// around when a USB drive appeared, on a console on Wi-Fi), with `drops`, `since_ms` (the first
/// drop: key a dismissal on it), `last_ms` and `drive_at_ms`; `up`: the last check answered.
/// Nothing here names an address. Sends nothing to the console without `read_link`.
async fn ps5_link_history(
    State(state): State<AppState>,
    Query(q): Query<LinkHistoryQuery>,
) -> impl IntoResponse {
    let addr = console_addr_or_default(q.addr, &state.default_ps5_addr);
    let read = q
        .read_link
        .as_deref()
        .is_some_and(|v| v == "1" || v == "true");
    match tokio::task::spawn_blocking(move || link_drops::report(&addr, read)).await {
        Ok(r) => (StatusCode::OK, Json(r)).into_response(),
        Err(e) => json_err(StatusCode::INTERNAL_SERVER_ERROR, format!("{e:#}")).into_response(),
    }
}

/// The 502 body of a failed status probe: `{ error, reason?, power?, helper_too_old?, loader? }`.
/// `reason` is the token the error leads with (`console_rest_mode`, `ava1_unreachable`,
/// `helper_not_ava1`, `not_paired`, ...); `power` is what DDP said (`awake` / `rest` /
/// `unreachable`) when the engine asked it, and absent otherwise. `helper_too_old: true` is
/// added (with `reason` still `helper_not_ava1`, which older clients key on) when a helper
/// answered but is too old for this app, rather than nothing listening (#877). `loader` says what
/// this check already knew of the console's payload loader: `up`, `down`, `helper_starting`,
/// `console_starting` or `power_loss_screen` (#1386: the PS5 is on, but seems to wait on its "The
/// PS5 was not turned off properly" screen for someone to continue) ([`ps5upload_ava1::console::loader_word`]).
fn status_failure_body(
    e: &anyhow::Error,
    power: Option<ps5upload_core::ddp::Power>,
) -> serde_json::Value {
    let reason = ps5upload_core::mgmt::error_token(e);
    let power = power.or_else(|| {
        (reason.as_deref() == Some(ps5upload_core::mgmt::CONSOLE_REST_MODE))
            .then_some(ps5upload_core::ddp::Power::Rest)
    });
    let mut body = serde_json::json!({ "error": format!("{e:#}") });
    if let Some(r) = reason.clone() {
        body["reason"] = r.into();
    }
    if let Some(p) = power {
        body["power"] = p.as_str().into();
    }
    let too_old = ps5upload_core::mgmt::helper_too_old(e);
    if too_old {
        body["helper_too_old"] = true.into();
    }
    let loader = e
        .downcast_ref::<ps5upload_core::mgmt::MgmtError>()
        .and_then(|m| m.cause.strip_prefix(ps5upload_core::mgmt::HELPER_NOT_AVA1))
        .and_then(|rest| rest.strip_prefix(": "))
        .and_then(ps5upload_ava1::console::loader_word);
    if let Some(l) = loader {
        body["loader"] = l.into();
    }
    // A helper answered (the handshake got a reply, or the status call was only slow): one is
    // running there, and nothing may replace it unasked (12.6.15). Absent otherwise.
    let answered = too_old
        || reason.as_deref().is_some_and(|r| {
            ps5upload_ava1::console::helper_answered(r) || r == ps5upload_ava1::mgmt::STATUS_SLOW
        });
    if answered {
        body["helper_alive"] = true.into();
    }
    body
}

#[cfg(test)]
mod shared_save_id_tests {
    use super::{param_says_app, shared_save_title_id};

    /// What real titles say (read off a PS5): games 0, YouTube and others 65536, a link 66048.
    #[test]
    fn an_app_says_so_in_its_param_json() {
        let p = |v: u64| format!(r#"{{"applicationCategoryType":{v}}}"#).into_bytes();
        assert!(param_says_app(&p(65536)) && param_says_app(&p(66048)));
        assert!(!param_says_app(&p(0)) && !param_says_app(b"{}") && !param_says_app(b"x"));
        assert!(crate::inspect::is_app_sfo("gde") && !crate::inspect::is_app_sfo("gd"));
    }

    /// #1119: an Asian edition (PPSA27500) keeps its saves under PPSA27499.
    #[test]
    fn a_game_names_the_save_folder_it_shares() {
        let p = br#"{"titleId":"PPSA27500","savedata":{"titleIdForSharing":"ppsa27499","titleIdForTransferringPs4":["CUSA16648"]}}"#;
        assert_eq!(
            shared_save_title_id(p, "PPSA27500").as_deref(),
            Some("PPSA27499")
        );
        // its own ID, none, junk or bad JSON: nothing
        for p in [
            &br#"{"savedata":{"titleIdForSharing":"PPSA27500"}}"#[..],
            br#"{"savedata":{}}"#,
            br#"{"savedata":{"titleIdForSharing":"../x"}}"#,
            br#"{"titleId":"PPSA27500"}"#,
            b"not json",
        ] {
            assert_eq!(shared_save_title_id(p, "PPSA27500"), None);
        }
    }
}

#[cfg(test)]
mod kraken_remove_tests {
    use super::*;

    /// A remove goes out only for the title at the source the user confirmed, as Kraken Mount
    /// lists it now: another source for the title (a duplicate on another drive), another title
    /// at the source, or a library without it is refused.
    #[test]
    fn a_remove_needs_the_title_at_that_source_listed_now() {
        let state: ps5upload_core::kraken::KrakenState = serde_json::from_str(
            r#"{"cache":{"path":"/data/krakenmount/caches"},"games":[
                {"title_id":"PPSA01234","path":"/data/homebrew/Game.pkg"},
                {"title_id":"PPSA05678","path":"/mnt/usb0/Other"}]}"#,
        )
        .unwrap();
        assert_eq!(
            kraken_remove_refusal(&state, "PPSA01234", "/data/homebrew/Game.pkg"),
            None
        );
        for (title, path) in [
            ("PPSA01234", "/mnt/usb0/Game.pkg"),
            ("PPSA05678", "/data/homebrew/Game.pkg"),
            ("PPSA09999", "/data/homebrew/Game.pkg"),
        ] {
            let why = kraken_remove_refusal(&state, title, path).unwrap();
            assert!(why.contains("no longer lists"), "{why}");
        }
        let empty: ps5upload_core::kraken::KrakenState =
            serde_json::from_str(r#"{"games":[]}"#).unwrap();
        assert!(kraken_remove_refusal(&empty, "PPSA01234", "/data/homebrew/Game.pkg").is_some());
    }
}

#[cfg(test)]
mod peripheral_tests {
    use super::*;
    use ps5upload_core::diagnostics::PeripheralAction;

    #[test]
    fn actions_are_parsed_by_name() {
        assert!(matches!(
            peripheral_action("beep"),
            Ok(PeripheralAction::Beep)
        ));
        assert!(matches!(
            peripheral_action("eject_disc"),
            Ok(PeripheralAction::EjectDisc)
        ));
        // The front light is offered again (#840): accepted everywhere, works on some consoles.
        assert!(matches!(
            peripheral_action("led_off"),
            Ok(PeripheralAction::LedOff)
        ));
        // Not "on": that call mutes the console's beeper and never touched the light.
        assert!(peripheral_action("led_on").unwrap_err().contains("beep"));
        assert!(matches!(
            peripheral_action("led_dim"),
            Ok(PeripheralAction::LedDim)
        ));
        assert!(peripheral_action("disco")
            .unwrap_err()
            .contains("unknown peripheral action"));
    }

    #[tokio::test]
    async fn an_unknown_action_gets_a_400() {
        let req: PeripheralReq =
            serde_json::from_value(serde_json::json!({ "addr": "192.0.2.7", "action": "disco" }))
                .unwrap();
        let r = ps5_peripheral(Json(req)).await.into_response();
        assert_eq!(r.status(), StatusCode::BAD_REQUEST);
    }
}

#[cfg(test)]
mod connect_timings_tests {
    use super::*;
    use ps5upload_core::route::Via;

    #[test]
    fn each_way_to_a_console_has_its_name() {
        assert_eq!(connect_path(&Via::Lan, false), "lan");
        // At home through the console's USB adapter.
        assert_eq!(connect_path(&Via::Lan, true), "usb");
        assert_eq!(
            connect_path(
                &Via::TailnetDirect {
                    latency_ms: Some(3.0)
                },
                false
            ),
            "tailnet_direct"
        );
        assert_eq!(connect_path(&Via::TailnetRelayed, false), "tailnet_relayed");
        assert_eq!(connect_path(&Via::System, false), "tailnet_system");
        // The adapter is never in place of a tailnet route.
        assert_eq!(connect_path(&Via::System, true), "tailnet_system");
    }

    #[tokio::test]
    async fn the_route_answers_one_console_or_all_without_asking_any() {
        ps5upload_ava1::timings::record(ps5upload_ava1::timings::ConnectTiming {
            console: "10.9.8.7".into(),
            at_ms: 5,
            ok: true,
            status_ms: Some(4),
            ..Default::default()
        });
        let one = ps5_connect_timings(Query(AddrQuery {
            addr: Some("10.9.8.7:9120".into()),
        }))
        .await
        .into_response();
        assert_eq!(one.status(), StatusCode::OK);
        let body = axum::body::to_bytes(one.into_body(), usize::MAX)
            .await
            .unwrap();
        let v: serde_json::Value = serde_json::from_slice(&body).unwrap();
        assert_eq!(v["timing"]["status_ms"], 4);
        assert_eq!(v["timing"]["ok"], true);
        let none = ps5_connect_timings(Query(AddrQuery {
            addr: Some("10.9.8.6".into()),
        }))
        .await
        .into_response();
        let body = axum::body::to_bytes(none.into_body(), usize::MAX)
            .await
            .unwrap();
        let v: serde_json::Value = serde_json::from_slice(&body).unwrap();
        assert!(v["timing"].is_null(), "{v}");
        let all = ps5_connect_timings(Query(AddrQuery { addr: None }))
            .await
            .into_response();
        let body = axum::body::to_bytes(all.into_body(), usize::MAX)
            .await
            .unwrap();
        let v: serde_json::Value = serde_json::from_slice(&body).unwrap();
        assert!(v["consoles"]
            .as_array()
            .unwrap()
            .iter()
            .any(|t| t["console"] == "10.9.8.7"));
    }
}

#[cfg(test)]
mod status_failure_body_tests {
    use super::status_failure_body;
    use ps5upload_core::ddp::Power;
    use ps5upload_core::mgmt;

    #[test]
    fn a_console_in_rest_mode_carries_its_reason_and_power() {
        let e = mgmt::console_unusable(
            "NODE_STATUS",
            mgmt::CONSOLE_REST_MODE,
            mgmt::CONSOLE_REST_MODE_MESSAGE,
        );
        let b = status_failure_body(&e, Some(Power::Rest));
        assert_eq!(b["reason"], "console_rest_mode");
        assert_eq!(b["power"], "rest");
        assert!(b["error"]
            .as_str()
            .unwrap()
            .contains("The PS5 is in rest mode"));
        // Named by its reason even when the verdict is no longer cached.
        assert_eq!(status_failure_body(&e, None)["power"], "rest");
    }

    #[test]
    fn unreachable_and_helper_down_keep_their_tokens() {
        let e = mgmt::console_unusable(
            "NODE_STATUS",
            mgmt::AVA1_UNREACHABLE,
            mgmt::CONSOLE_NOT_ANSWERING_MESSAGE,
        );
        let b = status_failure_body(&e, Some(Power::Unreachable));
        assert_eq!(b["reason"], "ava1_unreachable");
        assert_eq!(b["power"], "unreachable");
        let b = status_failure_body(&mgmt::helper_not_ava1("NODE_STATUS"), Some(Power::Awake));
        assert_eq!(b["reason"], "helper_not_ava1");
        assert_eq!(b["power"], "awake");
        // Not probed: no power at all, never a guess.
        let b = status_failure_body(&mgmt::helper_not_ava1("NODE_STATUS"), None);
        assert!(b.get("power").is_none(), "{b}");
        let b = status_failure_body(&anyhow::anyhow!("timed out"), None);
        assert!(b.get("reason").is_none(), "{b}");
        assert_eq!(b["error"], "timed out");
    }

    /// A helper that answered but is too old: the same `helper_not_ava1` reason an older client
    /// shows its message for, plus `helper_too_old` for a client that knows it (#877). Nothing
    /// listening never carries it.
    #[test]
    fn a_too_old_helper_adds_helper_too_old_and_keeps_its_reason() {
        let e = mgmt::helper_not_ava1_because("NODE_STATUS", mgmt::HELPER_TOO_OLD_MESSAGE);
        let b = status_failure_body(&e, None);
        assert_eq!(b["reason"], "helper_not_ava1");
        assert_eq!(b["helper_too_old"], true);
        assert!(b.get("power").is_none(), "{b}");
        assert!(b["error"]
            .as_str()
            .unwrap()
            .contains("helper_not_ava1: An older ps5upload helper"));
        for e in [
            mgmt::helper_not_ava1("NODE_STATUS"),
            mgmt::console_unusable(
                "NODE_STATUS",
                mgmt::CONSOLE_REST_MODE,
                mgmt::CONSOLE_REST_MODE_MESSAGE,
            ),
            anyhow::anyhow!("timed out"),
        ] {
            let b = status_failure_body(&e, Some(Power::Awake));
            assert!(b.get("helper_too_old").is_none(), "{b}");
        }
    }

    /// What the check found out about the loader goes with the answer, as a word: the app says
    /// which step is missing instead of the same advice to everyone.
    #[test]
    fn a_missing_helper_says_what_is_known_of_the_loader() {
        use ps5upload_ava1::console as c;
        for (message, word) in [
            (c::HELPER_DOWN_LOADER_UP_MESSAGE, "up"),
            (c::HELPER_DOWN_LOADER_DOWN_MESSAGE, "down"),
            (c::HELPER_STARTING_MESSAGE, "helper_starting"),
            (c::CONSOLE_STARTING_MESSAGE, "console_starting"),
            (c::POWER_LOSS_SCREEN_MESSAGE, "power_loss_screen"),
        ] {
            let e = mgmt::helper_not_ava1_because("NODE_STATUS", message);
            let b = status_failure_body(&e, None);
            assert_eq!(b["loader"], word, "{b}");
            assert_eq!(b["reason"], "helper_not_ava1");
        }
        for e in [
            mgmt::helper_not_ava1_because("NODE_STATUS", mgmt::HELPER_TOO_OLD_MESSAGE),
            mgmt::console_unusable(
                "NODE_STATUS",
                mgmt::AVA1_UNREACHABLE,
                mgmt::CONSOLE_NOT_ANSWERING_MESSAGE,
            ),
            anyhow::anyhow!("timed out"),
        ] {
            let b = status_failure_body(&e, None);
            assert!(b.get("loader").is_none(), "{b}");
        }
    }

    /// A helper that answered in any way (unreadable, too new, too old, wants pairing, slow) is
    /// running: `helper_alive` says so, and nothing replaces it unasked (12.6.15). Nothing
    /// listening, rest mode and silence never carry it.
    #[test]
    fn a_helper_that_answered_is_alive() {
        use ps5upload_ava1::console::{
            HELPER_ALIVE_UNREADABLE, HELPER_ALIVE_UNREADABLE_MESSAGE, HELPER_TOO_NEW,
            HELPER_TOO_NEW_MESSAGE,
        };
        for e in [
            mgmt::console_unusable(
                "NODE_STATUS",
                HELPER_ALIVE_UNREADABLE,
                HELPER_ALIVE_UNREADABLE_MESSAGE,
            ),
            mgmt::console_unusable("NODE_STATUS", HELPER_TOO_NEW, HELPER_TOO_NEW_MESSAGE),
            mgmt::helper_not_ava1_because("NODE_STATUS", mgmt::HELPER_TOO_OLD_MESSAGE),
            mgmt::console_unusable("NODE_STATUS", ps5upload_ava1::mgmt::STATUS_SLOW, "slow"),
            mgmt::MgmtError {
                label: "NODE_STATUS".into(),
                status: 9,
                cause: mgmt::NOT_PAIRED.into(),
            }
            .into(),
        ] {
            let b = status_failure_body(&e, Some(Power::Awake));
            assert_eq!(b["helper_alive"], true, "{b}");
        }
        let b = status_failure_body(
            &mgmt::console_unusable("NODE_STATUS", HELPER_TOO_NEW, HELPER_TOO_NEW_MESSAGE),
            None,
        );
        assert_eq!(b["reason"], "helper_too_new");
        for e in [
            mgmt::helper_not_ava1("NODE_STATUS"),
            mgmt::console_unusable(
                "NODE_STATUS",
                mgmt::CONSOLE_REST_MODE,
                mgmt::CONSOLE_REST_MODE_MESSAGE,
            ),
            mgmt::console_unusable(
                "NODE_STATUS",
                mgmt::AVA1_UNREACHABLE,
                mgmt::CONSOLE_NOT_ANSWERING_MESSAGE,
            ),
            anyhow::anyhow!("timed out"),
        ] {
            let b = status_failure_body(&e, Some(Power::Awake));
            assert!(b.get("helper_alive").is_none(), "{b}");
        }
    }
}

/// GET /api/ps5/health/scan?addr=IP:MGMT_PORT
///
/// Runs every health check and returns the report. Slow by nature --
/// it makes several round trips to the console -- so it is a blocking
/// task, never called on the async runtime thread.
async fn health_scan_handler(
    State(state): State<AppState>,
    Query(q): Query<AddrQuery>,
) -> impl IntoResponse {
    let addr = console_addr_or_default(q.addr, &state.default_ps5_addr);
    let result = tokio::task::spawn_blocking(move || {
        let mut report = ps5upload_core::health::run_health_scan(&addr, env!("CARGO_PKG_VERSION"));
        // The path between this computer and the console, measured from this engine.
        let helper_up = report.checks.iter().any(|c| {
            c.id == "mgmt_reachable" && c.status == ps5upload_core::health::CheckStatus::Pass
        });
        report
            .checks
            .extend(net_health::network_checks(&addr, helper_up));
        if helper_up {
            report.checks.extend(installed_addon_ids::look(&addr));
        }
        report.summary = ps5upload_core::health::summarize(&report.checks);
        report
    })
    .await;
    match result {
        Ok(report) => (StatusCode::OK, Json(report)).into_response(),
        Err(e) => json_err(StatusCode::INTERNAL_SERVER_ERROR, format!("{e:#}")).into_response(),
    }
}

/// GET /api/net/doctor?addr=IP
///
/// The facts behind "Diagnose slow transfers": this computer's link toward the console (wired,
/// Wi-Fi, a VPN; its speed and MTU), the console's link from its helper, whether this engine is
/// in a container, and how long a connection to the console takes to open. The client judges
/// them together with the speed test. Blocking work, so it runs off the async runtime.
async fn net_doctor_handler(
    State(state): State<AppState>,
    Query(q): Query<AddrQuery>,
) -> impl IntoResponse {
    let addr = console_addr_or_default(q.addr, &state.default_ps5_addr);
    match tokio::task::spawn_blocking(move || net_doctor::gather(&addr)).await {
        Ok(facts) => (StatusCode::OK, Json(facts)).into_response(),
        Err(e) => json_err(StatusCode::INTERNAL_SERVER_ERROR, format!("{e:#}")).into_response(),
    }
}

/// GET /api/net/way?addr=IP
///
/// This computer's way to a console that doesn't answer: a VPN the connection would go through,
/// whether the address is on one of this computer's own networks, and its own address on the way.
/// `null` for what can't be known. Sends nothing to the console.
async fn net_way_handler(
    State(state): State<AppState>,
    Query(q): Query<AddrQuery>,
) -> impl IntoResponse {
    let addr = console_addr_or_default(q.addr, &state.default_ps5_addr);
    match tokio::task::spawn_blocking(move || net_doctor::way_to(&addr)).await {
        Ok(facts) => (StatusCode::OK, Json(facts)).into_response(),
        Err(e) => json_err(StatusCode::INTERNAL_SERVER_ERROR, format!("{e:#}")).into_response(),
    }
}

/// GET /api/net/doctor/reply?addr=IP
///
/// Only the connection-open time, so the doctor can time it again while the speed test is
/// sending and see whether the reply time balloons under load.
async fn net_doctor_reply_handler(
    State(state): State<AppState>,
    Query(q): Query<AddrQuery>,
) -> impl IntoResponse {
    let addr = console_addr_or_default(q.addr, &state.default_ps5_addr);
    let host = pkg_install::strip_host_port(&addr);
    match tokio::task::spawn_blocking(move || net_doctor::reply_time(&host, 5)).await {
        Ok((median_ms, samples)) => (
            StatusCode::OK,
            Json(serde_json::json!({ "median_ms": median_ms, "samples": samples })),
        )
            .into_response(),
        Err(e) => json_err(StatusCode::INTERNAL_SERVER_ERROR, format!("{e:#}")).into_response(),
    }
}

/// Where the speed test's file is written on this computer: the data folder, or the system
/// temp folder when there is none.
fn speed_test_dir() -> std::path::PathBuf {
    ps5upload_core::state_dir::state_dir()
        .unwrap_or_else(std::env::temp_dir)
        .join("speedtest")
}

/// Where a copy from a PS5 to a saved server stages each file (download_relay.rs).
fn relay_dir() -> std::path::PathBuf {
    ps5upload_core::state_dir::state_dir()
        .unwrap_or_else(std::env::temp_dir)
        .join("relay")
}

const RELAY_KEEP: std::time::Duration = std::time::Duration::from_secs(24 * 60 * 60);

/// Removes every file and folder in `dir` last changed before `cutoff`; how many went. For the
/// engine's own scratch folders at its start, by age: what this engine or another on the same
/// data folder made lately stays.
pub(crate) fn sweep_older_than(dir: &std::path::Path, cutoff: std::time::SystemTime) -> usize {
    let Ok(entries) = std::fs::read_dir(dir) else {
        return 0;
    };
    let mut removed = 0;
    for e in entries.flatten() {
        // The entry itself, never what a link points at.
        let old = std::fs::symlink_metadata(e.path())
            .and_then(|m| m.modified())
            .is_ok_and(|t| t < cutoff);
        if old && ps5upload_core::archive_extract::remove_path_retrying(&e.path()).is_ok() {
            removed += 1;
        }
    }
    removed
}

/// A speed test whose client never asked for the cleanup (a closed tab, a crash) has its files
/// removed after this long: up to 2 GiB sent and 2 GiB back. Longer than the slowest test.
const SPEED_TEST_KEEP: std::time::Duration = std::time::Duration::from_secs(2 * 60 * 60);

/// Counts the speed tests prepared, so a timer removes only its own test's files.
static SPEED_TEST_RUN: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);

/// Removes the speed test's folder if `run` is still the latest test. Whether it did.
fn expire_speed_test(
    dir: &std::path::Path,
    run: u64,
    latest: &std::sync::atomic::AtomicU64,
) -> bool {
    if latest.load(std::sync::atomic::Ordering::SeqCst) != run {
        return false;
    }
    ps5upload_core::archive_extract::remove_path_retrying(dir).is_ok()
}

/// Smallest and largest speed-test file, in MiB. Small enough to finish quickly on Wi-Fi,
/// large enough at the top that a fast link is measured over seconds, not milliseconds.
const SPEED_TEST_MIN_MIB: u64 = 16;
const SPEED_TEST_MAX_MIB: u64 = 2048;

fn speed_test_size_mib(asked: Option<u64>) -> u64 {
    asked
        .unwrap_or(256)
        .clamp(SPEED_TEST_MIN_MIB, SPEED_TEST_MAX_MIB)
}

/// Writes `mib` MiB that cannot be compressed (a transfer of zeros would measure nothing).
/// A xorshift generator: fast, and no two megabytes alike.
fn write_speed_test_file(path: &std::path::Path, mib: u64) -> std::io::Result<u64> {
    use std::io::Write;
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)?;
    }
    let mut f = std::io::BufWriter::new(std::fs::File::create(path)?);
    let mut x: u64 = 0x9E37_79B9_7F4A_7C15
        ^ std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_nanos() as u64)
            .unwrap_or(1);
    let mut block = vec![0u8; 1024 * 1024];
    for _ in 0..mib {
        for chunk in block.as_chunks_mut::<8>().0 {
            x ^= x << 13;
            x ^= x >> 7;
            x ^= x << 17;
            *chunk = x.to_le_bytes();
        }
        f.write_all(&block)?;
    }
    f.flush()?;
    Ok(mib * 1024 * 1024)
}

#[derive(Deserialize)]
struct SpeedTestPrepareReq {
    #[serde(default)]
    size_mib: Option<u64>,
}

/// POST /api/speed-test/prepare {size_mib?}
///
/// Makes the file the speed test sends: the client then uploads it with the ordinary transfer
/// route and downloads it back, so what is measured is what a real copy gets. Returns where
/// the file is and the folder the download should go to.
async fn speed_test_prepare_handler(Json(req): Json<SpeedTestPrepareReq>) -> impl IntoResponse {
    let mib = speed_test_size_mib(req.size_mib);
    let dir = speed_test_dir();
    let path = dir.join("ps5upload-speedtest.bin");
    let back = dir.join("back");
    let (p, b) = (path.clone(), back.clone());
    let run = SPEED_TEST_RUN.fetch_add(1, std::sync::atomic::Ordering::SeqCst) + 1;
    {
        let dir = dir.clone();
        tokio::spawn(async move {
            tokio::time::sleep(SPEED_TEST_KEEP).await;
            let _ =
                tokio::task::spawn_blocking(move || expire_speed_test(&dir, run, &SPEED_TEST_RUN))
                    .await;
        });
    }
    let r = tokio::task::spawn_blocking(move || {
        // A previous run's files, if it was interrupted.
        let _ = std::fs::remove_dir_all(&b);
        std::fs::create_dir_all(&b)?;
        write_speed_test_file(&p, mib)
    })
    .await;
    match r {
        Ok(Ok(bytes)) => (
            StatusCode::OK,
            Json(serde_json::json!({
                "path": path.to_string_lossy(),
                "download_dir": back.to_string_lossy(),
                "bytes": bytes,
            })),
        )
            .into_response(),
        Ok(Err(e)) => json_err(
            StatusCode::INTERNAL_SERVER_ERROR,
            format!(
                "could not write the speed-test file in {}: {e}",
                dir.display()
            ),
        )
        .into_response(),
        Err(e) => json_err(StatusCode::INTERNAL_SERVER_ERROR, format!("{e:#}")).into_response(),
    }
}

/// POST /api/speed-test/cleanup: removes the speed test's files from this computer.
async fn speed_test_cleanup_handler() -> impl IntoResponse {
    let dir = speed_test_dir();
    let _ = tokio::task::spawn_blocking(move || std::fs::remove_dir_all(dir)).await;
    (StatusCode::OK, Json(serde_json::json!({ "ok": true }))).into_response()
}

#[derive(Deserialize)]
struct HealthFixReq {
    #[serde(alias = "console", alias = "host")]
    addr: Option<String>,
    action: ps5upload_core::health::FixAction,
    /// For `clean_junk`: the files the user was shown. Anything else is left alone, and so is one
    /// of these no longer on the list. Absent: everything on the list at this moment.
    #[serde(default)]
    paths: Option<Vec<String>>,
}

/// POST /api/ps5/health/fix
///
/// Applies one named repair. `action` deserializes into a closed enum,
/// so an unknown or arbitrary value is rejected by serde before any
/// console operation runs.
async fn health_fix_handler(
    installs: pkg_install::PkgInstallStateHandle,
    req: HealthFixReq,
) -> axum::response::Response {
    let Some(addr) = required_console_addr(req.addr) else {
        return missing_console_addr();
    };
    let action = req.action;
    // A staged install reads its package from a folder this cleans, and a queue can be between
    // two of its items' steps with an old file there.
    if matches!(action, ps5upload_core::health::FixAction::CleanJunk)
        && (helper_stop::is_busy(&addr) || installs.jobs.active_for(&addr))
    {
        return (
            StatusCode::CONFLICT,
            Json(serde_json::json!({ "error": "health_fix_busy" })),
        )
            .into_response();
    }
    let paths = req.paths;
    if matches!(action, ps5upload_core::health::FixAction::CleanJunk) {
        // What it deletes: those folders' sizes are no longer right (#974).
        if let Some(p) = &paths {
            folder_sizes::changed(&addr, p);
        }
    }
    let result = tokio::task::spawn_blocking(move || {
        ps5upload_core::health::apply_fix_of(
            &addr,
            &action,
            paths.as_deref(),
            env!("CARGO_PKG_VERSION"),
        )
    })
    .await;
    match result {
        Ok(outcome) => (StatusCode::OK, Json(outcome)).into_response(),
        Err(e) => json_err(StatusCode::INTERNAL_SERVER_ERROR, format!("{e:#}")).into_response(),
    }
}

/// GET /api/ps5/health/junk?addr=IP:MGMT_PORT
///
/// The exact files `CleanJunk` would delete. Shown to the user before
/// anything is removed -- a cleanup button that does not say what it
/// will destroy is not one users should trust.
async fn health_junk_handler(
    State(state): State<AppState>,
    Query(q): Query<AddrQuery>,
) -> impl IntoResponse {
    let addr = console_addr_or_default(q.addr, &state.default_ps5_addr);
    let result =
        tokio::task::spawn_blocking(move || ps5upload_core::health::preview_junk(&addr)).await;
    match result {
        Ok(items) => {
            let total: u64 = items.iter().map(|(_, s)| s).sum();
            let files: Vec<_> = items
                .into_iter()
                .map(|(path, size)| serde_json::json!({ "path": path, "size": size }))
                .collect();
            (
                StatusCode::OK,
                Json(serde_json::json!({ "files": files, "total_bytes": total })),
            )
                .into_response()
        }
        Err(e) => json_err(StatusCode::INTERNAL_SERVER_ERROR, format!("{e:#}")).into_response(),
    }
}

/// GET /api/ps5/readiness?addr=IP:MGMT_PORT
///
/// Lightweight "is the console in a stable state to install a .pkg" probe. It
/// round-trips the AppListRegistered frame — the exact request that goes
/// unanswered ("read frame header: failed to fill whole buffer" / ECONNRESET)
/// while the console is recovering from a prior install (the post-install
/// SceShellUI black-screen blip). A clean response ⇒ the console is settled and
/// ready to take another install; an error ⇒ it's still busy. Always returns
/// 200 with `{ ready, detail }` so the client reads `ready` directly instead of
/// having to treat a transient "busy" as an HTTP failure.
async fn ps5_readiness(
    State(state): State<AppState>,
    Query(q): Query<AddrQuery>,
) -> impl IntoResponse {
    let addr = console_addr_or_default(q.addr, &state.default_ps5_addr);
    let result = tokio::task::spawn_blocking(move || app_list_registered(&addr)).await;
    let (ready, detail) = match result {
        Ok(Ok(_)) => (true, String::new()),
        Ok(Err(e)) => (false, format!("{e:#}")),
        Err(e) => (false, format!("{e:#}")),
    };
    (
        StatusCode::OK,
        Json(serde_json::json!({ "ready": ready, "detail": detail })),
    )
        .into_response()
}

/// How long a link download rides out a host that delivers nothing, over as many console stalls
/// as that takes: the console ends each after 36 s, or 3 minutes with a helper from 14.0.8 on.
const LINK_QUIET_MAX: std::time::Duration = std::time::Duration::from_secs(12 * 60);

#[derive(Debug, PartialEq, Eq)]
enum LinkStall {
    Retry,
    Done,
}

/// What a link download does with one attempt's result: a console stall is retried until nothing
/// was made durable for [`LINK_QUIET_MAX`] (`quiet`: how long that is by now); anything else, a
/// cancel included, is the job's result.
fn link_stall_verdict<T>(
    r: &anyhow::Result<T>,
    cancelled: bool,
    quiet: std::time::Duration,
) -> LinkStall {
    let stalled = r.as_ref().err().is_some_and(|e| {
        e.downcast_ref::<ps5upload_ava1::upload::UploadFailure>()
            .is_some_and(|f| f.reason == "ava1_stalled")
    });
    if !stalled || cancelled || quiet >= LINK_QUIET_MAX {
        LinkStall::Done
    } else {
        LinkStall::Retry
    }
}

/// Refuses a transfer whose source on this computer macOS keeps behind its folder-access
/// dialog, or has refused (#1022, local_access.rs): 403 with the sentence that says which
/// folder and what to do, instead of a transfer that waits with nothing said.
async fn source_access_refusal(paths: Vec<String>) -> Option<axum::response::Response> {
    local_access::check_sources_async(paths)
        .await
        .err()
        .map(|msg| json_err(StatusCode::FORBIDDEN, msg).into_response())
}

/// A transfer's source for the log: of a link the host alone, for its path can be a key too.
fn log_source(src: &str) -> String {
    let link = ["http://", "https://"].iter().any(|s| {
        src.get(..s.len())
            .is_some_and(|p| p.eq_ignore_ascii_case(s))
    });
    match link {
        true => format!("a link to {}", remote_pkg::log_host(src)),
        false => src.to_string(),
    }
}

/// POST /api/transfer/file
async fn transfer_file_handler(
    State(state): State<AppState>,
    Json(req): Json<TransferFileReq>,
) -> impl IntoResponse {
    let Some(addr) = required_console_addr(req.addr) else {
        return missing_console_addr();
    };
    // macOS folder access (#1022): a source waiting on its dialog, or refused, is said now.
    if let Some(refusal) = source_access_refusal(vec![req.src.clone()]).await {
        return refusal;
    }
    // Counted busy from here, before any await: a stop or removal of the helper running
    // now refuses this, and one that starts later sees this job (helper_stop::try_enter).
    let Some(busy) = helper_stop::try_enter_at(&addr, &[&req.dest]) else {
        return helper_stop::stopping_refusal();
    };
    // Our own write there: the folder sizes it touches are no longer right (#974).
    folder_sizes::changed(&addr, &[&req.dest]);
    // A caller-supplied tx_id marks a resume-capable client; the job is reopened by id.
    let caller_supplied_tx_id = req.tx_id.is_some();
    let tx_id = match parse_or_random_tx_id(req.tx_id.as_deref()) {
        Ok(id) => id,
        Err(e) => return json_err(StatusCode::BAD_REQUEST, e.to_string()).into_response(),
    };

    let job_id = Uuid::new_v4();
    mesh_api::note_job(job_id, &addr, "Upload", &req.dest);
    let started_at_ms = now_ms();
    crate::log_info!(
        "transfer_file: job={job_id} addr={addr} src={} dest={} resume={caller_supplied_tx_id}",
        log_source(&req.src),
        req.dest
    );
    // Pre-stat the source — used both for the progress-bar denominator
    // and as a fail-fast check before we accept the job. Previously the
    // metadata error was silently swallowed (`unwrap_or(0)`), so a
    // missing source produced "Running, 0 bytes total" for several
    // seconds before the actual transfer attempt failed. Returning
    // 400 here surfaces the user error immediately at the API level.
    // Stat via spawn_blocking — sources can live on network mounts
    // where a blocking stat would stall the reactor for every console.
    // A `remote://` source reads through the saved server; anything else is local disk.
    let (source_fs, src_path): (
        Option<Arc<dyn ps5upload_core::source_fs::SourceFs>>,
        std::path::PathBuf,
    ) = if remote::path::is_remote(&req.src) {
        match remote::source_fs::RemoteSourceFs::for_path(&req.src).await {
            Ok((fs, p)) => (Some(fs), p),
            Err(e) => {
                return json_err(
                    StatusCode::BAD_REQUEST,
                    format!("cannot read source: {}", remote::api::error_with_hint(&e)),
                )
                .into_response()
            }
        }
    } else {
        (None, std::path::PathBuf::from(&req.src))
    };
    let stat_fs = source_fs.clone();
    let src_for_stat = src_path.clone();
    let total_bytes = match tokio::task::spawn_blocking(move || match stat_fs {
        Some(fs) => fs.metadata(&src_for_stat),
        None => ps5upload_core::source_fs::SourceFs::metadata(
            &ps5upload_core::source_fs::LocalFs,
            &src_for_stat,
        ),
    })
    .await
    {
        Ok(Ok(m)) if m.is_file => m.len,
        Ok(Ok(_)) => {
            return json_err(
                StatusCode::BAD_REQUEST,
                format!("source is not a regular file: {}", req.src),
            )
            .into_response();
        }
        Ok(Err(e)) => {
            return json_err(
                StatusCode::BAD_REQUEST,
                format!(
                    "cannot read source {}: {}",
                    req.src,
                    remote::api::with_hint(e.to_string())
                ),
            )
            .into_response();
        }
        Err(e) => {
            return json_err(StatusCode::INTERNAL_SERVER_ERROR, format!("{e:#}")).into_response()
        }
    };
    // A file on this computer is read until the upload ends: an in-place edit of it is refused
    // meanwhile (and this upload while one runs), and an undo journal an interrupted edit left
    // beside it is settled first, so the console gets the image as it is, not half-edited.
    let reading = if source_fs.is_none() {
        let src = src_path.clone();
        match tokio::task::spawn_blocking(move || {
            crate::image_edit_in_place::open_for_reading(&src)
        })
        .await
        {
            Ok(Ok((_, reading))) => Some(reading),
            Ok(Err(why)) => return json_err(StatusCode::CONFLICT, why).into_response(),
            Err(e) => {
                return json_err(StatusCode::INTERNAL_SERVER_ERROR, format!("{e:#}"))
                    .into_response()
            }
        }
    } else {
        // On a saved server: it can't be deleted from the Collection meanwhile.
        match crate::image_edit_in_place::Reading::take(std::path::Path::new(&req.src)) {
            Ok(reading) => Some(reading),
            Err(why) => return json_err(StatusCode::CONFLICT, why).into_response(),
        }
    };
    let src_basename = src_path
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_else(|| req.src.clone());
    let files = vec![PlannedFile {
        rel_path: src_basename,
        size: total_bytes,
    }];
    let progress = Arc::new(AtomicU64::new(0));
    let progress_files = Arc::new(AtomicU64::new(0));
    // P3 / v2.18.0 — apply-phase counters. The engine's
    // send_commit_and_expect_ack reads APPLY_PROGRESS frames from
    // the payload during the commit wait and stores into these.
    // The ticker (spawn_progress_ticker) reads and writes them to
    // JobState::Running's files_finalized / bytes_finalized fields.
    let progress_files_finalized = Arc::new(AtomicU64::new(0));
    let progress_bytes_finalized = Arc::new(AtomicU64::new(0));
    // Tagged once the job is certain: a request refused above never ends as a job, and its
    // tag would have stayed in the telemetry map for as long as the engine runs.
    telemetry::tag(job_id, "file");
    telemetry::set_drive(job_id, &req.dest);
    let ctx = TickerContext {
        started_at_ms,
        total_bytes,
        dynamic_total_bytes: None,
        skipped_files: 0,
        skipped_bytes: 0,
    };
    set_job(
        &state.jobs,
        &state.events_tx,
        job_id,
        JobState::Running {
            stage: None,
            started_at_ms,
            bytes_sent: 0,
            total_bytes,
            files: files.clone().into(),
            skipped_files: 0,
            skipped_bytes: 0,
            files_processing: 0,
            // P3 / v2.18.0 — apply-phase counters start at 0; the
            // ticker fills them in once APPLY_PROGRESS frames begin
            // arriving from the payload during commit.
            files_finalized: 0,
            files_finalizing_total: 0,
            bytes_finalized: 0,
        },
    );

    let jobs = Arc::clone(&state.jobs);
    let events_tx = state.events_tx.clone();
    let stop_ticker = spawn_progress_ticker(
        Arc::clone(&jobs),
        events_tx.clone(),
        job_id,
        ctx,
        Arc::clone(&progress),
        Arc::clone(&progress_files),
        Arc::clone(&progress_files_finalized),
        Arc::clone(&progress_bytes_finalized),
    );

    let bandwidth_cap = req.bandwidth_cap_mbps;
    // Registered before the task so a cancel that arrives before the transfer starts is kept.
    let cancel = register_transfer_cancel(job_id);
    tokio::task::spawn_blocking(move || {
        // Held for the whole upload (see above).
        let _reading = reading;
        // Marks the console busy for the job: a helper stop is refused meanwhile.
        let _busy = busy;
        // Drops at closure end (success OR panic), stopping the
        // progress ticker. Without this, a panic in
        // upload_file would leak the ticker task
        // forever, dirtying state for a finished job.
        let _stop_guard = TickerStopGuard::new(stop_ticker);
        // Drops on panic-unwind and writes Failed to the job map so a
        // panicked transfer doesn't leave the record stuck on
        // Running. Explicitly mark_succeeded() at the end of the
        // closure once we've written our own terminal state.
        let mut fail_guard =
            JobFailOnDropGuard::new(Arc::clone(&jobs), events_tx.clone(), job_id, started_at_ms);
        let mut cfg = make_transfer_config(&addr);
        // The flag registered before the task: the core checks it at every shard boundary.
        cfg.cancel = Some(cancel);
        cfg.progress_bytes = Some(Arc::clone(&progress));
        cfg.progress_files = Some(Arc::clone(&progress_files));
        cfg.progress_files_finalized = Some(Arc::clone(&progress_files_finalized));
        cfg.progress_bytes_finalized = Some(Arc::clone(&progress_bytes_finalized));
        attach_live_notes(&mut cfg, job_id);
        apply_per_request_bandwidth(&mut cfg, bandwidth_cap);

        if fail_job_unless_console_ready(&jobs, &events_tx, job_id, started_at_ms, &addr) {
            fail_guard.mark_succeeded();
            return;
        }

        // Resume-on-drop for single-file uploads: 1 fresh attempt +
        // DEFAULT_RESUME_RETRIES resumes. WiFi-only PS5s see multi-hour
        // uploads of 50+ GiB images, and a stack of retries with exponential
        // backoff (500 ms → 16 s capped) survives several wifi blips per
        // upload before giving up.
        //
        // The path-based core reads one shard at a time. It avoids both
        // whole-file Vec allocation and mmap address-space/page-cache
        // failure modes that can look like OOM on Windows/Linux with
        // 50-100 GiB game images.
        cfg.source_fs = source_fs;
        crate::log_info!("transfer_file: job={job_id} protocol=ava1");
        // Resume is by job_id (the sender reopens with JobOpen); retries live in the
        // adapter's loop.
        let result = ps5upload_ava1::upload::upload_file(&cfg, tx_id, &req.dest, &src_path);
        publish_transfer_end(&jobs, &events_tx, job_id, started_at_ms, result, 1);
        fail_guard.mark_succeeded();
    });

    (
        StatusCode::ACCEPTED,
        Json(JobCreated {
            job_id: job_id.to_string(),
        }),
    )
        .into_response()
}

/// POST /api/transfer/dir
async fn transfer_dir_handler(
    State(state): State<AppState>,
    Json(req): Json<TransferDirReq>,
) -> impl IntoResponse {
    let Some(addr) = required_console_addr(req.addr) else {
        return missing_console_addr();
    };
    // macOS folder access (#1022): a source waiting on its dialog, or refused, is said now.
    if let Some(refusal) = source_access_refusal(vec![req.src_dir.clone()]).await {
        return refusal;
    }
    // Counted busy from here, before any await: a stop or removal of the helper running
    // now refuses this, and one that starts later sees this job (helper_stop::try_enter).
    let Some(busy) = helper_stop::try_enter_at(&addr, &[&req.dest_root]) else {
        return helper_stop::stopping_refusal();
    };
    // Our own write there: the folder sizes it touches are no longer right (#974).
    folder_sizes::changed(&addr, &[&req.dest_root]);
    // A caller-supplied tx_id signals "reuse if already in the payload's
    // journal" — the cross-session resume flow. Engine-minted tx_ids
    // mean "fresh upload." Encode that into the initial BEGIN_TX flags
    // so the payload's BEGIN_TX branch picks the right outcome (adopt
    // vs fresh-allocate) instead of falling into RESTART on an
    // existing-entry collision.
    let caller_supplied_tx_id = req.tx_id.is_some();
    let tx_id = match parse_or_random_tx_id(req.tx_id.as_deref()) {
        Ok(id) => id,
        Err(e) => return json_err(StatusCode::BAD_REQUEST, e.to_string()).into_response(),
    };

    let skip_existing = match req.skip_existing.as_deref() {
        None => None,
        Some(m) => match ps5upload_ava1::upload::SkipMode::parse(m) {
            Some(m) => Some(m),
            None => {
                return json_err(
                    StatusCode::BAD_REQUEST,
                    format!("unknown skip_existing mode: {m}"),
                )
                .into_response();
            }
        },
    };

    // Read until the upload ends: it can't be deleted from the Collection meanwhile.
    let reading =
        match crate::image_edit_in_place::Reading::take(std::path::Path::new(&req.src_dir)) {
            Ok(reading) => reading,
            Err(why) => return json_err(StatusCode::CONFLICT, why).into_response(),
        };
    let job_id = Uuid::new_v4();
    telemetry::tag(job_id, "dir");
    telemetry::set_drive(job_id, &req.dest_root);
    mesh_api::note_job(job_id, &addr, "Upload", &req.dest_root);
    let started_at_ms = now_ms();
    crate::log_info!(
        "transfer_dir: job={job_id} addr={addr} src_dir={} dest_root={} resume={} excludes={}",
        log_source(&req.src_dir),
        req.dest_root,
        caller_supplied_tx_id,
        req.excludes.len()
    );

    // Hand the client its job_id BEFORE walking the source tree.
    //
    // walk_plan does a recursive read_dir+metadata over the whole source
    // (46k-file games are routine). This handler used to await that walk and
    // only then return the id, so the client — which shows "Starting…" until
    // the id arrives — sat inert for the whole walk with no spinner, no file
    // count, and no way to cancel. On a Docker bind-mount (gRPC-FUSE metadata
    // ops are orders of magnitude slower than a local SSD) that is minutes on
    // a real game folder, and it reads as a hang: issue #275, "upload process
    // stuck at starting…".
    //
    // The reconcile route already seeds `Running` with an unknown plan and
    // fills it in from its blocking task; plain dir upload now does the same,
    // so the two folder paths behave alike. The client's Running-with-no-plan
    // interstitial already covers the gap.
    set_job(
        &state.jobs,
        &state.events_tx,
        job_id,
        JobState::Running {
            stage: None,
            started_at_ms,
            bytes_sent: 0,
            total_bytes: 0, // unknown until the walk below finishes
            files: Default::default(),
            skipped_files: 0,
            skipped_bytes: 0,
            files_processing: 0,
            files_finalized: 0,
            files_finalizing_total: 0,
            bytes_finalized: 0,
        },
    );

    let jobs = Arc::clone(&state.jobs);
    let events_tx = state.events_tx.clone();
    // Registered before the id goes out, not after the walk: the walk is the long part of a
    // big folder, and a cancel that arrives during it used to find no flag (`cancelled:false`)
    // and the whole folder uploaded anyway.
    let cancel = register_transfer_cancel(job_id);

    tokio::task::spawn_blocking(move || {
        // Marks the console busy for the job: a helper stop is refused meanwhile.
        let _reading = reading;
        let _busy = busy;
        // Guard installed first so a panic in the walk can't orphan the job
        // in Running forever (same rationale as the reconcile route).
        let mut fail_guard =
            JobFailOnDropGuard::new(Arc::clone(&jobs), events_tx.clone(), job_id, started_at_ms);

        // Fail fast on a missing / non-directory source. walk_plan swallows
        // read errors (returns empty), so without this a typo'd path or a
        // permissions problem would start a "Running → 0 bytes" job (or a
        // fake "Done, 0 files") instead of a clear error. This used to be a
        // 400 on the POST; now the id is already out, so it lands as a job
        // failure the client surfaces the same way.
        // A `remote://` source reads through the saved server; anything else is local disk.
        let (source_fs, src_path): (
            Option<Arc<dyn ps5upload_core::source_fs::SourceFs>>,
            std::path::PathBuf,
        ) = if remote::path::is_remote(&req.src_dir) {
            match tokio::runtime::Handle::current()
                .block_on(remote::source_fs::RemoteSourceFs::for_path(&req.src_dir))
            {
                Ok((fs, p)) => (Some(fs), p),
                Err(e) => {
                    let completed_at_ms = now_ms();
                    set_job(
                        &jobs,
                        &events_tx,
                        job_id,
                        job_failed_from_err(
                            started_at_ms,
                            completed_at_ms,
                            &anyhow::anyhow!(
                                "cannot read source: {}",
                                remote::api::error_with_hint(&e)
                            ),
                        ),
                    );
                    fail_guard.mark_succeeded();
                    return;
                }
            }
        } else {
            (None, std::path::PathBuf::from(&req.src_dir))
        };
        let is_dir = match &source_fs {
            Some(fs) => server_folder(fs.as_ref(), &src_path),
            None => Ok(src_path.is_dir()),
        };
        let is_dir = match is_dir {
            Ok(is_dir) => is_dir,
            Err(why) => {
                let completed_at_ms = now_ms();
                set_job(
                    &jobs,
                    &events_tx,
                    job_id,
                    job_failed_from_err(
                        started_at_ms,
                        completed_at_ms,
                        &anyhow::anyhow!("cannot read source: {why}"),
                    ),
                );
                fail_guard.mark_succeeded();
                return;
            }
        };
        if !is_dir {
            let completed_at_ms = now_ms();
            set_job(
                &jobs,
                &events_tx,
                job_id,
                job_failed_from_err(
                    started_at_ms,
                    completed_at_ms,
                    &anyhow::Error::from(ps5upload_ava1::upload::UploadFailure {
                        reason: "source_missing".into(),
                        detail: format!(
                            "source directory not found or not a directory: {}",
                            req.src_dir
                        ),
                    }),
                ),
            );
            fail_guard.mark_succeeded();
            return;
        }

        let renames = module_case_renames(source_fs.as_deref(), &src_path, &req.src_dir);
        let walk_started = std::time::Instant::now();
        let planned = match &source_fs {
            // Stop ends the walk at its next folder; the check below then ends the job.
            Some(fs) => walk_plan_with_until(fs.as_ref(), &src_path, &req.excludes, &cancel),
            None => Ok(walk_plan_until(&src_path, &req.excludes, &cancel)),
        };
        let (total_bytes, files) = match planned {
            Ok(p) => p,
            Err(e) => {
                let completed_at_ms = now_ms();
                set_job(
                    &jobs,
                    &events_tx,
                    job_id,
                    job_failed_from_err(started_at_ms, completed_at_ms, &anyhow::anyhow!(e)),
                );
                fail_guard.mark_succeeded();
                return;
            }
        };
        // A NAS share mounted by the OS reads as local disk: its made-up names are caught
        // here, before a game is copied under them (its own SMB connection is checked in
        // RemoteSourceFs::entries).
        if source_fs.is_none() {
            if let Some(msg) = remote::smb_fs::samba_renamed_message(
                files.iter().map(|f| f.rel_path.as_str()),
                &req.src_dir,
            ) {
                let completed_at_ms = now_ms();
                set_job(
                    &jobs,
                    &events_tx,
                    job_id,
                    job_failed_from_err(
                        started_at_ms,
                        completed_at_ms,
                        &anyhow::Error::from(ps5upload_ava1::upload::UploadFailure {
                            reason: "source_names_made_up".into(),
                            detail: msg,
                        }),
                    ),
                );
                fail_guard.mark_succeeded();
                return;
            }
        }
        let files_sent_count = files.len() as u64;
        crate::log_info!(
            "transfer_dir: job={job_id} walk done in {} ms — files={} bytes={}",
            walk_started.elapsed().as_millis(),
            files_sent_count,
            total_bytes
        );
        // A cancel during the walk ends the job here, as the core would at its first check,
        // without the readiness round trip; one that lands later is caught by the core
        // before anything is sent.
        if cancel.load(Ordering::Relaxed) {
            let completed_at_ms = now_ms();
            set_job(
                &jobs,
                &events_tx,
                job_id,
                job_failed_from_err(
                    started_at_ms,
                    completed_at_ms,
                    &anyhow::anyhow!("transfer_cancelled"),
                ),
            );
            fail_guard.mark_succeeded();
            return;
        }
        if fail_job_unless_console_ready(&jobs, &events_tx, job_id, started_at_ms, &addr) {
            fail_guard.mark_succeeded();
            return;
        }

        let progress = Arc::new(AtomicU64::new(0));
        let progress_files = Arc::new(AtomicU64::new(0));
        // P3 / v2.18.0 — apply-phase counters. The engine's
        // send_commit_and_expect_ack reads APPLY_PROGRESS frames from
        // the payload during the commit wait and stores into these.
        let progress_files_finalized = Arc::new(AtomicU64::new(0));
        let progress_bytes_finalized = Arc::new(AtomicU64::new(0));
        let ctx = TickerContext {
            started_at_ms,
            total_bytes,
            dynamic_total_bytes: None,
            skipped_files: 0,
            skipped_bytes: 0,
        };
        // Now that the plan exists, publish it so the UI can switch from the
        // "preparing" interstitial to a real progress bar.
        set_job(
            &jobs,
            &events_tx,
            job_id,
            JobState::Running {
                stage: None,
                started_at_ms,
                bytes_sent: 0,
                total_bytes,
                files: files.into(),
                skipped_files: 0,
                skipped_bytes: 0,
                files_processing: 0,
                files_finalized: 0,
                files_finalizing_total: 0,
                bytes_finalized: 0,
            },
        );

        let stop_ticker = spawn_progress_ticker(
            Arc::clone(&jobs),
            events_tx.clone(),
            job_id,
            ctx,
            Arc::clone(&progress),
            Arc::clone(&progress_files),
            Arc::clone(&progress_files_finalized),
            Arc::clone(&progress_bytes_finalized),
        );
        // See ticker stop-guard rationale at the file-upload spawn site.
        let _stop_guard = TickerStopGuard::new(stop_ticker);
        let mut cfg = make_transfer_config(&addr);
        cfg.source_fs = source_fs;
        // The flag registered above: the core checks it at every shard boundary.
        cfg.cancel = Some(cancel);
        cfg.excludes = req.excludes;
        cfg.renames = renames;
        cfg.unescape_names = req.unescape_names;
        cfg.progress_bytes = Some(Arc::clone(&progress));
        cfg.progress_files = Some(Arc::clone(&progress_files));
        cfg.progress_files_finalized = Some(Arc::clone(&progress_files_finalized));
        cfg.progress_bytes_finalized = Some(Arc::clone(&progress_bytes_finalized));
        attach_live_notes(&mut cfg, job_id);
        apply_per_request_bandwidth(&mut cfg, req.bandwidth_cap_mbps);
        crate::log_info!("transfer_dir: job={job_id} protocol=ava1");
        if skip_existing.is_some() || req.recover {
            let hashed = Arc::new(AtomicU64::new(0));
            cfg.progress_verify = Some(Arc::clone(&hashed));
            spawn_verify_stage(
                Arc::clone(&jobs),
                events_tx.clone(),
                job_id,
                hashed,
                total_bytes,
                Arc::clone(&_stop_guard.0),
            );
        }
        // Resume is by job_id (the sender reopens with JobOpen); retries live in the
        // adapter's loop.
        let result = if req.recover {
            // #1120: only the user's "Resume from" sets this.
            ps5upload_ava1::upload::upload_dir_recover(&cfg, tx_id, &src_path)
        } else {
            match skip_existing {
                // The user's "skip existing" choice: the receiver compares (SPEC §11.4).
                Some(mode) => ps5upload_ava1::upload::upload_dir_skip_existing(
                    &cfg,
                    tx_id,
                    &req.dest_root,
                    &src_path,
                    mode,
                ),
                None => ps5upload_ava1::upload::upload_dir(&cfg, tx_id, &req.dest_root, &src_path),
            }
        };
        publish_transfer_end(
            &jobs,
            &events_tx,
            job_id,
            started_at_ms,
            result,
            files_sent_count,
        );
        fail_guard.mark_succeeded();
    });

    (
        StatusCode::ACCEPTED,
        Json(JobCreated {
            job_id: job_id.to_string(),
        }),
    )
        .into_response()
}

/// POST /api/zip/inspect — central-directory-only preview of a `.zip`
/// (file count, compressed vs uncompressed size, embedded game metadata).
/// Never inflates the bulk of the archive. Used by the Upload screen so the
/// user sees what a compressed dump expands to before sending it.
///
/// Pre-2.18.5 this handler logged nothing: when a user reported "engine
/// request failed: error sending request for url (/api/zip/inspect)" we
/// couldn't tell whether the engine had panicked, was still scanning a
/// cold-cache HDD, or had returned successfully after the client timeout
/// fired. Entry + outcome + duration logs make the next report trivially
/// diagnosable from engine.log alone.
#[derive(Deserialize)]
struct LocalPathQuery {
    path: String,
}

/// GET /api/local/path-kind — classify a path on the engine's machine.
///
/// The desktop app answers this in-process via a Tauri command. The
/// browser UI has no such thing, so the Upload screen's drag-drop router
/// had nothing to call and threw BrowserUnsupportedError (issue #262).
async fn local_path_kind_handler(Query(q): Query<LocalPathQuery>) -> impl IntoResponse {
    // Off the async workers: a stat of a hung network mount parks its thread for the mount's
    // timeout, and every console's requests share these workers.
    let kind = tokio::task::spawn_blocking(move || match std::fs::metadata(&q.path) {
        Ok(md) if md.is_dir() => "folder",
        Ok(md) if md.is_file() => "file",
        Ok(_) => "other",
        Err(_) => "missing",
    })
    .await
    .unwrap_or("missing");
    (StatusCode::OK, Json(serde_json::json!({ "kind": kind }))).into_response()
}

/// GET /api/local/inspect-folder — preview a game folder on the engine's
/// machine, matching the desktop command's response shape exactly so the
/// renderer needs no branch of its own.
async fn local_inspect_folder_handler(Query(q): Query<LocalPathQuery>) -> impl IntoResponse {
    let path = q.path;
    let r = tokio::task::spawn_blocking(move || {
        let p = std::path::Path::new(&path);
        match ps5upload_core::game_meta::inspect_folder(p) {
            Ok(r) => {
                // Only worth hinting when the folder is not itself a game.
                let hint = if r.meta_source == "none" {
                    ps5upload_core::game_meta::wrapped_game_hint(p)
                } else {
                    None
                };
                Ok(serde_json::json!({ "ok": true, "result": r, "wrapped_hint": hint }))
            }
            Err(e) => Err(format!("{e:#}")),
        }
    })
    .await;
    match r {
        Ok(Ok(v)) => (StatusCode::OK, Json(v)).into_response(),
        // A folder it could not read. `ok` stays for the client's shared shape.
        Ok(Err(error)) => (
            StatusCode::UNPROCESSABLE_ENTITY,
            Json(serde_json::json!({ "ok": false, "error": error })),
        )
            .into_response(),
        Err(e) => json_err(StatusCode::INTERNAL_SERVER_ERROR, format!("join: {e}")).into_response(),
    }
}

/// GET /api/local/game-icon — serve a local game's `sce_sys/icon0.png`.
///
/// The desktop app shows this cover through Tauri's asset protocol, which a
/// browser / self-hosted web UI does not have, so without this the Upload
/// screen shows a blank cover for any game folder on the engine's machine.
/// Deliberately narrow: only a file named `icon0.png` directly inside a
/// `sce_sys` directory, size-capped, and it must really be a PNG.
async fn local_game_icon_handler(Query(q): Query<LocalPathQuery>) -> axum::response::Response {
    const MAX_ICON_BYTES: u64 = 8 * 1024 * 1024;
    let path = std::path::PathBuf::from(q.path);
    if !is_game_icon_path(&path) {
        return json_err(StatusCode::BAD_REQUEST, "not a game icon path").into_response();
    }
    let r = tokio::task::spawn_blocking(move || -> std::io::Result<Vec<u8>> {
        use std::io::Read;
        let mut buf = Vec::new();
        std::fs::File::open(&path)?
            .take(MAX_ICON_BYTES + 1)
            .read_to_end(&mut buf)?;
        Ok(buf)
    })
    .await;
    match r {
        Ok(Ok(b)) if b.len() as u64 <= MAX_ICON_BYTES && b.starts_with(b"\x89PNG\r\n\x1a\n") => (
            [
                (header::CONTENT_TYPE, "image/png"),
                (header::CACHE_CONTROL, "private, max-age=300"),
            ],
            b,
        )
            .into_response(),
        Ok(Ok(_)) => json_err(StatusCode::NOT_FOUND, "icon is not a usable PNG").into_response(),
        Ok(Err(e)) => json_err(StatusCode::NOT_FOUND, format!("icon: {e}")).into_response(),
        Err(e) => json_err(StatusCode::INTERNAL_SERVER_ERROR, format!("join: {e}")).into_response(),
    }
}

/// True only for `<anything>/sce_sys/icon0.png`.
fn is_game_icon_path(p: &std::path::Path) -> bool {
    let name = |x: Option<&std::path::Path>| {
        x.and_then(|x| x.file_name())
            .and_then(|n| n.to_str())
            .map(str::to_owned)
    };
    name(Some(p)).as_deref() == Some("icon0.png") && name(p.parent()).as_deref() == Some("sce_sys")
}

#[cfg(test)]
mod game_icon_path_tests {
    /// A title's cover is looked for on every drive the installed list finds titles on, the M.2
    /// drive included, after appmeta.
    #[test]
    fn a_cover_is_looked_for_on_every_drive_with_app_folders() {
        let paths = super::app_icon_paths("PPSA01234");
        assert_eq!(paths[0], "/user/appmeta/PPSA01234/icon0.png");
        for root in super::APP_FOLDER_ROOTS {
            let want = format!("{root}/PPSA01234/sce_sys/icon0.png");
            assert!(paths.contains(&want), "{want} is not looked at");
        }
        assert!(paths.contains(&"/mnt/ext1/user/app/PPSA01234/sce_sys/icon0.png".to_string()));
    }

    #[test]
    fn a_grid_cover_is_a_small_jpeg_and_transparency_stays_png() {
        let png = |img: image::DynamicImage| {
            let mut out = Vec::new();
            img.write_to(&mut std::io::Cursor::new(&mut out), image::ImageFormat::Png)
                .unwrap();
            out
        };
        // A 512 px opaque cover with detail, like icon0.png.
        let opaque = image::RgbImage::from_fn(512, 512, |x, y| {
            image::Rgb([(x ^ y) as u8, x as u8, y as u8])
        });
        let full = png(image::DynamicImage::ImageRgb8(opaque));
        let small = super::icon_thumbnail(&full, 256).unwrap();
        assert!(
            small.starts_with(&[0xFF, 0xD8, 0xFF]),
            "opaque covers become JPEG"
        );
        let back = image::load_from_memory(&small).unwrap();
        assert_eq!((back.width(), back.height()), (256, 256));
        assert!(
            small.len() * 4 < full.len(),
            "{} vs {}",
            small.len(),
            full.len()
        );
        // Transparency survives as PNG.
        let clear = image::RgbaImage::from_pixel(512, 512, image::Rgba([0, 0, 0, 0]));
        let t = super::icon_thumbnail(&png(image::DynamicImage::ImageRgba8(clear)), 128).unwrap();
        assert!(t.starts_with(b"\x89PNG"));
        // Already small, or not an image: the caller keeps what it has.
        let tiny = png(image::DynamicImage::ImageRgb8(image::RgbImage::new(64, 64)));
        assert!(super::icon_thumbnail(&tiny, 128).is_none());
        assert!(super::icon_thumbnail(b"not an image", 128).is_none());
        assert_eq!(super::icon_thumb_px(Some(256)), Some(256));
        assert_eq!(super::icon_thumb_px(Some(4096)), None);
    }

    use super::is_game_icon_path;
    use std::path::Path;

    #[test]
    fn accepts_only_sce_sys_icon0() {
        assert!(is_game_icon_path(Path::new(
            "/data/games/G/sce_sys/icon0.png"
        )));
        assert!(!is_game_icon_path(Path::new("/etc/passwd")));
        assert!(!is_game_icon_path(Path::new("/data/games/G/icon0.png")));
        assert!(!is_game_icon_path(Path::new(
            "/data/games/G/sce_sys/param.json"
        )));
        assert!(!is_game_icon_path(Path::new(
            "/data/games/G/sce_sys/icon0.png.bak"
        )));
        assert!(!is_game_icon_path(Path::new("sce_sys")));
    }
}

async fn zip_inspect_handler(Json(req): Json<ZipInspectReq>) -> impl IntoResponse {
    let zip_path = req.zip_path;
    crate::log_info!("zip_inspect: zip={zip_path}");
    let started = std::time::Instant::now();
    let result = tokio::task::spawn_blocking({
        let zp = zip_path.clone();
        move || inspect_zip(std::path::Path::new(&zp))
    })
    .await;
    let elapsed_ms = started.elapsed().as_millis();
    match result {
        Ok(Ok(inspect)) => {
            crate::log_info!(
                "zip_inspect ok: zip={zip_path} files={} compressed={} elapsed_ms={elapsed_ms}",
                inspect.file_count,
                inspect.compressed_size,
            );
            (StatusCode::OK, Json(inspect)).into_response()
        }
        Ok(Err(e)) => {
            crate::log_warn!(
                "zip_inspect failed: zip={zip_path} elapsed_ms={elapsed_ms} err={e:#}"
            );
            json_err(StatusCode::BAD_REQUEST, e.to_string()).into_response()
        }
        Err(e) => {
            crate::log_warn!(
                "zip_inspect panicked: zip={zip_path} elapsed_ms={elapsed_ms} err={e}"
            );
            json_err(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()).into_response()
        }
    }
}

/// POST /api/zip/inspect/stream — same shape as `/api/zip/inspect` but
/// returns an `Sse` response so the client can render progress and the
/// connection can survive a slow cold-cache central-directory read.
///
/// **Why streaming instead of just the long-deadline `/api/zip/inspect`:**
/// even after Phase 2 (zero-seek CD parser) cut warm inspect to ~35 ms,
/// pathological cases (network mount, spun-down USB HDD, very large
/// zips with 100k+ entries) can still take several seconds. The user
/// reported "engine request failed: error sending request" was the
/// short-deadline (60 s) timer firing on the old per-entry-seek
/// pipeline; with this endpoint the client uses a dead-man-switch
/// watchdog instead — "no chunk for N seconds" — and shows live entry
/// counts during the wait. The handler emits three event types:
///
/// - `progress` — `{"entries_seen": N}` periodically while the central
///   directory is being walked. Drives the UI "Scanning archive… N
///   entries" indicator and resets the client watchdog.
/// - `done` — `{...ZipInspect...}` once. Final event; client closes
///   the connection on receipt.
/// - `error` — `{"error": "..."}` once. Final event on a parse / IO
///   failure. The HTTP status stays 200 because headers ship before
///   the worker knows whether inspect will succeed; this matches
///   `events_stream` (the existing SSE precedent in this engine).
///
/// `KeepAlive::interval(1s)` makes axum send an SSE comment line every
/// second when no real event is in flight, so the client's watchdog
/// sees forward motion even during a CD bulk-read that emits no
/// progress callbacks. The 1 s cadence is short enough to keep the UI
/// "Scanning…" indicator responsive without flooding the channel.
async fn zip_inspect_stream_handler(Json(req): Json<ZipInspectReq>) -> impl IntoResponse {
    let zip_path = req.zip_path;
    crate::log_info!("zip_inspect (stream): zip={zip_path}");
    let started = std::time::Instant::now();

    let (tx, rx) = mpsc::channel::<InspectStreamEvent>(64);

    let zip_path_for_worker = zip_path.clone();
    tokio::task::spawn_blocking(move || {
        let tx_progress = tx.clone();
        let result = ps5upload_core::transfer::inspect_zip_with_progress(
            std::path::Path::new(&zip_path_for_worker),
            move |n| {
                // `blocking_send` is the right primitive from inside
                // `spawn_blocking`: it blocks the worker thread (not a
                // tokio task) until the receiver has room. On client
                // disconnect the receiver drops and `blocking_send`
                // returns `Err` immediately — the send is a no-op and
                // the parse continues to completion (the inspect API
                // doesn't support cancellation). The final `Done`/`Error`
                // event below also fails to send, so the worker exits
                // cleanly after parsing finishes.
                let _ = tx_progress.blocking_send(InspectStreamEvent::Progress(n));
            },
        );
        // Log the outcome from the worker thread so we have engine.log
        // evidence even when the client disconnects mid-stream (curl
        // killed by `head`, renderer-unmount, browser-tab-closed). If
        // we logged in the SSE mapper instead, abandoned inspects would
        // leave no trace and the next user report would again be
        // "engine said nothing".
        let elapsed_ms = started.elapsed().as_millis();
        let final_event = match result {
            Ok(inspect) => {
                crate::log_info!(
                    "zip_inspect (stream) ok: zip={zip_path_for_worker} files={} compressed={} elapsed_ms={elapsed_ms}",
                    inspect.file_count,
                    inspect.compressed_size,
                );
                InspectStreamEvent::Done(Box::new(inspect))
            }
            Err(e) => {
                let err = format!("{e:#}");
                crate::log_warn!(
                    "zip_inspect (stream) failed: zip={zip_path_for_worker} elapsed_ms={elapsed_ms} err={err}"
                );
                InspectStreamEvent::Error(err)
            }
        };
        let _ = tx.blocking_send(final_event);
    });

    let stream = ReceiverStream::new(rx).map(|event| {
        let sse_event = match event {
            InspectStreamEvent::Progress(n) => Event::default()
                .event("progress")
                .data(serde_json::json!({ "entries_seen": n }).to_string()),
            InspectStreamEvent::Done(inspect) => Event::default()
                .event("done")
                .data(serde_json::to_string(&*inspect).unwrap_or_else(|_| "{}".to_string())),
            InspectStreamEvent::Error(err) => Event::default()
                .event("error")
                .data(serde_json::json!({ "error": err }).to_string()),
        };
        Ok::<_, std::convert::Infallible>(sse_event)
    });

    Sse::new(stream).keep_alive(
        KeepAlive::new()
            .interval(std::time::Duration::from_secs(1))
            .text("heartbeat"),
    )
}

enum InspectStreamEvent {
    Progress(u64),
    // Box the inspect result so the variant doesn't bloat to 200+ bytes
    // and trigger clippy::large_enum_variant on the small Progress arm.
    Done(Box<ps5upload_core::transfer::ZipInspect>),
    Error(String),
}

/// POST /api/transfer/zip — start a zip-archive upload job. Mirrors
/// `transfer_dir_handler`: plan (central directory) → BEGIN_TX → stream shards
/// (inflating one entry at a time) → COMMIT_TX, with the same job/progress/SSE
/// plumbing and resume semantics. The progress denominator is the *total
/// uncompressed* size (what actually lands on the PS5).
async fn transfer_zip_handler(
    State(state): State<AppState>,
    Json(req): Json<TransferZipReq>,
) -> impl IntoResponse {
    let Some(addr) = required_console_addr(req.addr) else {
        return missing_console_addr();
    };
    // macOS folder access (#1022): a source waiting on its dialog, or refused, is said now.
    if let Some(refusal) = source_access_refusal(vec![req.zip_path.clone()]).await {
        return refusal;
    }
    // Counted busy from here, before any await: a stop or removal of the helper running
    // now refuses this, and one that starts later sees this job (helper_stop::try_enter).
    let Some(busy) = helper_stop::try_enter_at(&addr, &[&req.dest_root]) else {
        return helper_stop::stopping_refusal();
    };
    // Our own write there: the folder sizes it touches are no longer right (#974).
    folder_sizes::changed(&addr, &[&req.dest_root]);
    // Read until the upload ends: an unpack that frees this archive as it goes
    // (`archive_free`) is refused meanwhile, and this upload while one runs.
    let reading =
        match crate::image_edit_in_place::Reading::take(std::path::Path::new(&req.zip_path)) {
            Ok(r) => r,
            Err(why) => return json_err(StatusCode::CONFLICT, why).into_response(),
        };
    let caller_supplied_tx_id = req.tx_id.is_some();
    let tx_id = match parse_or_random_tx_id(req.tx_id.as_deref()) {
        Ok(id) => id,
        Err(e) => return json_err(StatusCode::BAD_REQUEST, e.to_string()).into_response(),
    };

    // Central-directory-only plan: total uncompressed bytes (progress
    // denominator) + the file list (UI tree). A corrupt/missing zip fails
    // here with a clear message instead of starting a doomed job.
    //
    // Plan duration logged because it's the chunk of work the client
    // blocks on before getting back a job_id: if the user reports
    // "engine request failed: error sending request" against
    // /api/transfer/zip, the elapsed_ms here tells us whether plan
    // legitimately blew the client timeout (yes → bigger zip than the
    // pipeline can plan in time) or completed quickly (no → look at
    // BEGIN_TX / connectivity).
    let plan_started = std::time::Instant::now();
    let (total_bytes, preview) = {
        // Central-directory read OFF the async reactor: a cold-HDD or
        // 100k-entry zip can take seconds, and inline on the bare runtime that
        // parks a reactor worker thread — stalling SSE, /pkg-host serving, and
        // every OTHER console. The client already blocks on this plan for its
        // job_id, so this only moves which thread waits. (zip_inspect_handler
        // already runs the same parser via spawn_blocking — this was the holdout.)
        let zip_path = req.zip_path.clone();
        let excludes = req.excludes.clone();
        let planned = tokio::task::spawn_blocking(move || {
            zip_plan_preview(std::path::Path::new(&zip_path), &excludes)
        })
        .await;
        match planned {
            Ok(Ok(v)) => v,
            Ok(Err(e)) => {
                let elapsed_ms = plan_started.elapsed().as_millis();
                crate::log_warn!(
                    "transfer_zip plan failed: zip={} elapsed_ms={elapsed_ms} err={e:#}",
                    req.zip_path,
                );
                return json_err(StatusCode::BAD_REQUEST, e.to_string()).into_response();
            }
            Err(e) => {
                return json_err(
                    StatusCode::INTERNAL_SERVER_ERROR,
                    format!("zip planning task panicked/cancelled: {e}"),
                )
                .into_response()
            }
        }
    };
    let plan_elapsed_ms = plan_started.elapsed().as_millis();
    crate::log_info!(
        "transfer_zip plan: zip={} entries={} bytes={total_bytes} elapsed_ms={plan_elapsed_ms}",
        req.zip_path,
        preview.len(),
    );
    let files: Vec<PlannedFile> = preview
        .into_iter()
        .map(|(rel_path, size)| PlannedFile { rel_path, size })
        .collect();
    let files_sent_count = files.len() as u64;

    let job_id = Uuid::new_v4();
    telemetry::tag(job_id, "zip");
    telemetry::set_drive(job_id, &req.dest_root);
    mesh_api::note_job(job_id, &addr, "Upload", &req.dest_root);
    let started_at_ms = now_ms();
    crate::log_info!(
        "transfer_zip: job={job_id} addr={addr} zip={} dest_root={} resume={} files={} bytes={total_bytes}",
        req.zip_path,
        req.dest_root,
        caller_supplied_tx_id,
        files_sent_count
    );
    let progress = Arc::new(AtomicU64::new(0));
    let progress_files = Arc::new(AtomicU64::new(0));
    // P3 / v2.18.0 — apply-phase counters. The engine's
    // send_commit_and_expect_ack reads APPLY_PROGRESS frames from
    // the payload during the commit wait and stores into these.
    // The ticker (spawn_progress_ticker) reads and writes them to
    // JobState::Running's files_finalized / bytes_finalized fields.
    let progress_files_finalized = Arc::new(AtomicU64::new(0));
    let progress_bytes_finalized = Arc::new(AtomicU64::new(0));
    let ctx = TickerContext {
        started_at_ms,
        total_bytes,
        dynamic_total_bytes: None,
        skipped_files: 0,
        skipped_bytes: 0,
    };
    set_job(
        &state.jobs,
        &state.events_tx,
        job_id,
        JobState::Running {
            stage: None,
            started_at_ms,
            bytes_sent: 0,
            total_bytes,
            files: files.into(),
            skipped_files: 0,
            skipped_bytes: 0,
            files_processing: 0,
            // P3 / v2.18.0 — apply-phase counters start at 0; the
            // ticker fills them in once APPLY_PROGRESS frames begin
            // arriving from the payload during commit.
            files_finalized: 0,
            files_finalizing_total: 0,
            bytes_finalized: 0,
        },
    );

    let jobs = Arc::clone(&state.jobs);
    let events_tx = state.events_tx.clone();
    let stop_ticker = spawn_progress_ticker(
        Arc::clone(&jobs),
        events_tx.clone(),
        job_id,
        ctx,
        Arc::clone(&progress),
        Arc::clone(&progress_files),
        Arc::clone(&progress_files_finalized),
        Arc::clone(&progress_bytes_finalized),
    );

    // Registered before the task so a cancel that arrives before the transfer starts is kept.
    let cancel = register_transfer_cancel(job_id);
    tokio::task::spawn_blocking(move || {
        // Marks the console busy for the job: a helper stop is refused meanwhile.
        let _busy = busy;
        let _reading = reading;
        let _stop_guard = TickerStopGuard::new(stop_ticker);
        let mut fail_guard =
            JobFailOnDropGuard::new(Arc::clone(&jobs), events_tx.clone(), job_id, started_at_ms);
        if fail_job_unless_console_ready(&jobs, &events_tx, job_id, started_at_ms, &addr) {
            fail_guard.mark_succeeded();
            return;
        }
        let mut cfg = make_transfer_config(&addr);
        // The flag registered before the task: the core checks it at every shard boundary.
        cfg.cancel = Some(cancel);
        cfg.excludes = req.excludes;
        cfg.progress_bytes = Some(Arc::clone(&progress));
        cfg.progress_files = Some(Arc::clone(&progress_files));
        cfg.progress_files_finalized = Some(Arc::clone(&progress_files_finalized));
        cfg.progress_bytes_finalized = Some(Arc::clone(&progress_bytes_finalized));
        attach_live_notes(&mut cfg, job_id);
        apply_per_request_bandwidth(&mut cfg, req.bandwidth_cap_mbps);
        // Resume is by job_id (the sender reopens with JobOpen); retries live in the
        // adapter's loop. An archive AVA1 cannot read (encryption, an unsupported method, a
        // path the manifest refuses, a damaged directory) is a failure with its own reason:
        // there is no other transport to hand it to.
        let result = ps5upload_ava1::upload::upload_zip(
            &cfg,
            tx_id,
            &req.dest_root,
            std::path::Path::new(&req.zip_path),
        )
        .map_err(zip_failure);
        publish_transfer_end(
            &jobs,
            &events_tx,
            job_id,
            started_at_ms,
            result,
            files_sent_count,
        );
        fail_guard.mark_succeeded();
    });

    (
        StatusCode::ACCEPTED,
        Json(JobCreated {
            job_id: job_id.to_string(),
        }),
    )
        .into_response()
}

/// Publishes how a transfer job ended. What the console already had and the files actually sent
/// come from the commit ack (a resume or a skip policy, SPEC §11.4; an all-skipped resume is
/// "already up to date"), `planned_files` when the ack has none.
fn publish_transfer_end(
    jobs: &Arc<Mutex<HashMap<Uuid, JobState>>>,
    events_tx: &broadcast::Sender<String>,
    job_id: Uuid,
    started_at_ms: u64,
    result: anyhow::Result<ps5upload_core::transfer::TransferResult>,
    planned_files: u64,
) {
    let completed_at_ms = now_ms();
    let state = match result {
        Ok(r) => {
            let (skipped_files, skipped_bytes, files_sent) =
                ava1_skip_counts(&r.commit_ack_body).unwrap_or((0, 0, planned_files));
            JobState::Done {
                started_at_ms,
                completed_at_ms,
                elapsed_ms: completed_at_ms.saturating_sub(started_at_ms),
                tx_id_hex: r.tx_id_hex,
                bytes_sent: r.bytes_sent,
                dest: r.dest,
                files_sent,
                skipped_files,
                skipped_bytes,
                commit_ack: serde_json::from_str(&r.commit_ack_body).ok(),
            }
        }
        Err(e) => job_failed_from_err(started_at_ms, completed_at_ms, &e),
    };
    set_job(jobs, events_tx, job_id, state);
}

/// A zip the AVA1 source refused as unusable becomes a typed job failure, so the client shows
/// the archive problem rather than a transport one.
fn zip_failure(e: anyhow::Error) -> anyhow::Error {
    if e.downcast_ref::<ps5upload_ava1::upload::ZipUnsupported>()
        .is_some()
    {
        return anyhow::Error::from(ps5upload_ava1::upload::UploadFailure {
            reason: "zip_unsupported".into(),
            detail: format!("{e}"),
        });
    }
    e
}

// ── .7z handlers ── mirror the zip handlers; see those for the rationale on
//    spawn_blocking (header read off the reactor), the SSE watchdog, and the
//    synchronous pre-flight plan before a job_id is returned. The only shape
//    difference is no ram_threshold (7z streams forward-only).

/// POST /api/7z/inspect — counts/sizes only (the header is tiny even for a
/// 124 GB archive). Reuses the `ZipInspect` response shape.
async fn sevenz_inspect_handler(Json(req): Json<SevenzInspectReq>) -> impl IntoResponse {
    let archive_path = req.archive_path;
    crate::log_info!("sevenz_inspect: archive={archive_path}");
    let started = std::time::Instant::now();
    let result = tokio::task::spawn_blocking({
        let p = archive_path.clone();
        move || inspect_7z(std::path::Path::new(&p))
    })
    .await;
    let elapsed_ms = started.elapsed().as_millis();
    match result {
        Ok(Ok(inspect)) => {
            crate::log_info!(
                "sevenz_inspect ok: archive={archive_path} files={} compressed={} elapsed_ms={elapsed_ms}",
                inspect.file_count,
                inspect.compressed_size,
            );
            (StatusCode::OK, Json(inspect)).into_response()
        }
        Ok(Err(e)) => {
            crate::log_warn!(
                "sevenz_inspect failed: archive={archive_path} elapsed_ms={elapsed_ms} err={e:#}"
            );
            json_err(StatusCode::BAD_REQUEST, e.to_string()).into_response()
        }
        Err(e) => {
            crate::log_warn!(
                "sevenz_inspect panicked: archive={archive_path} elapsed_ms={elapsed_ms} err={e}"
            );
            json_err(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()).into_response()
        }
    }
}

/// POST /api/7z/inspect/stream — SSE variant; same event shapes as the zip
/// stream (progress / done / error + heartbeat).
async fn sevenz_inspect_stream_handler(Json(req): Json<SevenzInspectReq>) -> impl IntoResponse {
    let archive_path = req.archive_path;
    crate::log_info!("sevenz_inspect (stream): archive={archive_path}");
    let started = std::time::Instant::now();

    let (tx, rx) = mpsc::channel::<InspectStreamEvent>(64);

    let path_for_worker = archive_path.clone();
    tokio::task::spawn_blocking(move || {
        let tx_progress = tx.clone();
        let result = ps5upload_core::transfer::inspect_7z_with_progress(
            std::path::Path::new(&path_for_worker),
            move |n| {
                let _ = tx_progress.blocking_send(InspectStreamEvent::Progress(n));
            },
        );
        let elapsed_ms = started.elapsed().as_millis();
        let final_event = match result {
            Ok(inspect) => {
                crate::log_info!(
                    "sevenz_inspect (stream) ok: archive={path_for_worker} files={} compressed={} elapsed_ms={elapsed_ms}",
                    inspect.file_count,
                    inspect.compressed_size,
                );
                InspectStreamEvent::Done(Box::new(inspect))
            }
            Err(e) => {
                let err = format!("{e:#}");
                crate::log_warn!(
                    "sevenz_inspect (stream) failed: archive={path_for_worker} elapsed_ms={elapsed_ms} err={err}"
                );
                InspectStreamEvent::Error(err)
            }
        };
        let _ = tx.blocking_send(final_event);
    });

    let stream = ReceiverStream::new(rx).map(|event| {
        let sse_event = match event {
            InspectStreamEvent::Progress(n) => Event::default()
                .event("progress")
                .data(serde_json::json!({ "entries_seen": n }).to_string()),
            InspectStreamEvent::Done(inspect) => Event::default()
                .event("done")
                .data(serde_json::to_string(&*inspect).unwrap_or_else(|_| "{}".to_string())),
            InspectStreamEvent::Error(err) => Event::default()
                .event("error")
                .data(serde_json::json!({ "error": err }).to_string()),
        };
        Ok::<_, std::convert::Infallible>(sse_event)
    });

    Sse::new(stream).keep_alive(
        KeepAlive::new()
            .interval(std::time::Duration::from_secs(1))
            .text("heartbeat"),
    )
}

/// POST /api/transfer/7z — start a 7z-archive upload job. Same job/progress/SSE
/// plumbing and resume semantics as the zip path; the progress denominator is
/// the total uncompressed size.
// ─── Profile (avatar + offline-account username) ────────────────────────────

#[derive(Deserialize)]
struct ProfileUsernameReq {
    #[serde(alias = "console", alias = "host")]
    addr: Option<String>,
    slot: i32,
    name: String,
}

#[derive(Deserialize)]
struct ProfileLocalUsernameReq {
    #[serde(alias = "console", alias = "host")]
    addr: Option<String>,
    uid: u32,
    name: String,
}

/// The PSN sign-in backup routes: the account slot np-fake-signin matches the user to, and the
/// user (0 or absent = the foreground user).
#[derive(Deserialize)]
struct ProfileNpReq {
    #[serde(alias = "console", alias = "host")]
    addr: Option<String>,
    #[serde(default)]
    slot: i32,
    #[serde(default)]
    uid: u32,
}

#[derive(Deserialize)]
struct ProfileActivateReq {
    #[serde(alias = "console", alias = "host")]
    addr: Option<String>,
    slot: i32,
    /// Accepts a JSON string ("0x1a2b" or decimal) as well as a number.
    ///
    /// A number alone is not safe here: an account id is 64-bit, and a
    /// JavaScript client cannot represent anything above 2^53 exactly — it
    /// would round and silently activate a DIFFERENT id than the user typed.
    /// The string form is what the client sends; the number form stays for
    /// any older caller.
    #[serde(default)]
    id: Option<AccountIdInput>,
    /// The console user this slot goes with: when the id changes, their trophy files are given
    /// the new one (#853). Absent: nothing else is touched.
    #[serde(default)]
    uid: Option<u32>,
}

#[derive(Deserialize)]
#[serde(untagged)]
enum AccountIdInput {
    Num(u64),
    Str(String),
}

impl AccountIdInput {
    /// None when the text is not a usable id. Zero is rejected: it means "no
    /// account", and clearing a slot is a separate endpoint.
    fn to_u64(&self) -> Option<u64> {
        let v = match self {
            Self::Num(n) => *n,
            Self::Str(s) => {
                let t = s.trim();
                let parsed = match t.strip_prefix("0x").or_else(|| t.strip_prefix("0X")) {
                    Some(hex) => u64::from_str_radix(hex, 16).ok()?,
                    None => t.parse::<u64>().ok()?,
                };
                parsed
            }
        };
        if v == 0 {
            None
        } else {
            Some(v)
        }
    }
}

#[derive(Deserialize)]
struct ProfileAvatarReq {
    #[serde(alias = "console", alias = "host")]
    addr: Option<String>,
    /// Host-side path to the source image the user picked (same model as
    /// the zip/7z handlers, which take a host `archive_path`).
    image_path: String,
    #[serde(default)]
    mode: Option<String>,
    #[serde(default)]
    uid: Option<u32>,
    #[serde(default)]
    username: Option<String>,
    #[serde(default)]
    crop: Option<ps5upload_core::profile::CropPosition>,
}

#[derive(Deserialize)]
struct ProfilePreviewReq {
    image_path: String,
    #[serde(default)]
    mode: Option<String>,
    #[serde(default)]
    crop: Option<ps5upload_core::profile::CropPosition>,
}

// ─── Console toast ──────────────────────────────────────────────────────

// ─── User create / delete ───────────────────────────────────────────────

#[derive(Deserialize)]
struct UserCreateReq {
    #[serde(alias = "console", alias = "host")]
    addr: Option<String>,
    name: String,
}

#[derive(Deserialize)]
struct UserDeleteReq {
    #[serde(alias = "console", alias = "host")]
    addr: Option<String>,
    /// The console user id: unsigned (0 to 4294967295) or the same 32 bits signed (-2147483648 to -1).
    uid: i64,
    #[serde(default)]
    wipe_saves: bool,
}

// ─── Backup & restore ───────────────────────────────────────────────────

#[derive(Deserialize)]
struct BackupSnapshotReq {
    #[serde(alias = "console", alias = "host")]
    addr: Option<String>,
    tag: String,
    path: String,
}

#[derive(Deserialize)]
struct BackupListReq {
    #[serde(alias = "console", alias = "host")]
    addr: Option<String>,
    #[serde(default)]
    tag: Option<String>,
}

#[derive(Deserialize)]
struct BackupRestoreReq {
    #[serde(alias = "console", alias = "host")]
    addr: Option<String>,
    tag: String,
    timestamp: i64,
}

#[derive(Deserialize)]
struct BackupDeleteReq {
    #[serde(alias = "console", alias = "host")]
    addr: Option<String>,
    tag: String,
    timestamp: i64,
}

// ── v4.1: Remote Play ─────────────────────────────────────────────────
#[derive(Deserialize)]
struct RemotePlayReq {
    #[serde(alias = "console", alias = "host")]
    addr: Option<String>,
    #[serde(default)]
    manual_account_id: Option<String>,
}

// ── v4.1: Notifications ───────────────────────────────────────────────
#[derive(Deserialize)]
struct NotifListReq {
    #[serde(alias = "console", alias = "host")]
    addr: Option<String>,
    #[serde(default)]
    since_seq: u64,
}

async fn profile_info_handler(
    State(state): State<AppState>,
    Query(q): Query<AddrQuery>,
) -> impl IntoResponse {
    let addr = console_addr_or_default(q.addr, &state.default_ps5_addr);
    let r = tokio::task::spawn_blocking(move || ps5upload_core::profile::profile_info(&addr))
        .await
        .map_err(anyhow::Error::from)
        .and_then(|r| r);
    match r {
        Ok(v) => (StatusCode::OK, Json(v)).into_response(),
        Err(e) => json_err(StatusCode::BAD_GATEWAY, format!("{e:#}")).into_response(),
    }
}

async fn profile_username_handler(Json(req): Json<ProfileUsernameReq>) -> impl IntoResponse {
    let Some(addr) = required_console_addr(req.addr) else {
        return missing_console_addr();
    };
    let slot = req.slot;
    let name = req.name;
    // A name the console cannot hold is the request's fault (400), not the console's (502).
    if let Err(why) = ps5upload_core::profile::check_user_name(&name) {
        return json_err(StatusCode::BAD_REQUEST, why).into_response();
    }
    crate::log_info!("profile_set_username: addr={addr} slot={slot}");
    let r = tokio::task::spawn_blocking(move || {
        ps5upload_core::profile::profile_set_username(&addr, slot, &name)
    })
    .await
    .map_err(anyhow::Error::from)
    .and_then(|r| r);
    match r {
        Ok(()) => (StatusCode::OK, Json(serde_json::json!({ "ok": true }))).into_response(),
        Err(e) => json_err(StatusCode::BAD_GATEWAY, format!("{e:#}")).into_response(),
    }
}

async fn profile_local_username_handler(
    Json(req): Json<ProfileLocalUsernameReq>,
) -> impl IntoResponse {
    let Some(addr) = required_console_addr(req.addr) else {
        return missing_console_addr();
    };
    let uid = req.uid;
    let name = req.name;
    // A name the console cannot hold is the request's fault (400), not the console's (502).
    if let Err(why) = ps5upload_core::profile::check_user_name(&name) {
        return json_err(StatusCode::BAD_REQUEST, why).into_response();
    }
    crate::log_info!("profile_set_local_username: addr={addr} uid={uid}");
    let r = tokio::task::spawn_blocking(move || {
        ps5upload_core::profile::profile_set_local_username(&addr, uid, &name)
    })
    .await
    .map_err(anyhow::Error::from)
    .and_then(|r| r);
    match r {
        Ok(()) => (StatusCode::OK, Json(serde_json::json!({ "ok": true }))).into_response(),
        Err(e) => json_err(StatusCode::BAD_GATEWAY, format!("{e:#}")).into_response(),
    }
}

async fn profile_activate_handler(
    State(_state): State<AppState>,
    Json(req): Json<ProfileActivateReq>,
) -> impl IntoResponse {
    let Some(addr) = required_console_addr(req.addr) else {
        return missing_console_addr();
    };
    let slot = req.slot;
    // No id (or a blank one) derives the id from the slot; a given id that does not parse is
    // refused rather than quietly replaced by the derived one.
    let id = match req.id.as_ref() {
        None => None,
        Some(AccountIdInput::Str(s)) if s.trim().is_empty() => None,
        Some(given) => match given.to_u64() {
            Some(id) => Some(id),
            None => {
                return json_err(StatusCode::BAD_REQUEST, "not a valid account id").into_response();
            }
        },
    };
    let uid = req.uid;
    let r = tokio::task::spawn_blocking(move || {
        let a = ps5upload_core::profile::profile_activate_detail(&addr, slot, id)?;
        // The user's trophy files still name the id the slot had (#853).
        let trophies = trophy_fix_routes::after_activation(&addr, uid, a.old_id.as_deref(), &a.id);
        Ok::<_, anyhow::Error>((a, trophies))
    })
    .await
    .map_err(anyhow::Error::from)
    .and_then(|r| r);
    match r {
        Ok((a, trophies)) => (
            StatusCode::OK,
            Json(serde_json::json!({
                "ok": true,
                "id": a.id,
                "old_id": a.old_id,
                "trophies": trophies,
            })),
        )
            .into_response(),
        Err(e) => json_err(StatusCode::BAD_GATEWAY, format!("{e:#}")).into_response(),
    }
}

/// POST /api/profile/np/state — the user's sign-in state and whether a backup is kept.
async fn profile_np_state_handler(Json(req): Json<ProfileNpReq>) -> impl IntoResponse {
    let Some(addr) = required_console_addr(req.addr) else {
        return missing_console_addr();
    };
    let (slot, uid) = (req.slot, req.uid);
    let seen_addr = addr.clone();
    let r = tokio::task::spawn_blocking(move || {
        ps5upload_core::profile::profile_np_state(&addr, slot, uid)
    })
    .await
    .map_err(anyhow::Error::from)
    .and_then(|r| r);
    match r {
        Ok(v) => {
            // What Play's sign-in step reads, in the log when it changes (#971, #990).
            rp_diag::np_state_seen(&seen_addr, &v);
            (StatusCode::OK, Json(v)).into_response()
        }
        Err(e) => json_err(StatusCode::BAD_GATEWAY, format!("{e:#}")).into_response(),
    }
}

/// POST /api/profile/np/backup — keep what np-fake-signin overwrites, before it runs.
async fn profile_np_backup_handler(Json(req): Json<ProfileNpReq>) -> impl IntoResponse {
    let Some(addr) = required_console_addr(req.addr) else {
        return missing_console_addr();
    };
    let (slot, uid) = (req.slot, req.uid);
    crate::log_info!("profile_np_backup: addr={addr} slot={slot} uid={uid}");
    let r = tokio::task::spawn_blocking(move || {
        ps5upload_core::profile::profile_np_backup(&addr, slot, uid)
    })
    .await
    .map_err(anyhow::Error::from)
    .and_then(|r| r);
    match r {
        Ok(created) => (
            StatusCode::OK,
            Json(serde_json::json!({ "ok": true, "created": created })),
        )
            .into_response(),
        Err(e) => json_err(StatusCode::BAD_GATEWAY, format!("{e:#}")).into_response(),
    }
}

/// POST /api/profile/np/restore — put the kept sign-in state back (undo np-fake-signin).
async fn profile_np_restore_handler(Json(req): Json<ProfileNpReq>) -> impl IntoResponse {
    let Some(addr) = required_console_addr(req.addr) else {
        return missing_console_addr();
    };
    let uid = req.uid;
    crate::log_info!("profile_np_restore: addr={addr} uid={uid}");
    let r = tokio::task::spawn_blocking(move || {
        ps5upload_core::profile::profile_np_restore(&addr, uid)
    })
    .await
    .map_err(anyhow::Error::from)
    .and_then(|r| r);
    match r {
        Ok(written) => (
            StatusCode::OK,
            Json(serde_json::json!({ "ok": true, "written": written })),
        )
            .into_response(),
        Err(e) => json_err(StatusCode::BAD_GATEWAY, format!("{e:#}")).into_response(),
    }
}

/// POST /api/ps5/users/create — create a new local user account.
async fn user_create_handler(Json(req): Json<UserCreateReq>) -> impl IntoResponse {
    let Some(addr) = required_console_addr(req.addr) else {
        return missing_console_addr();
    };
    let name = req.name;
    crate::log_info!("user_create: addr={addr} name={name}");
    let r = tokio::task::spawn_blocking(move || ps5upload_core::users::user_create(&addr, &name))
        .await
        .map_err(anyhow::Error::from)
        .and_then(|r| r);
    match r {
        Ok(result) => (
            StatusCode::OK,
            Json(serde_json::json!({
                "ok": true,
                "uid": result.uid,
                "name": result.name,
            })),
        )
            .into_response(),
        Err(e) => json_err(StatusCode::BAD_GATEWAY, format!("{e:#}")).into_response(),
    }
}

/// POST /api/ps5/users/delete — delete a local user account.
async fn user_delete_handler(
    State(_state): State<AppState>,
    Json(req): Json<UserDeleteReq>,
) -> impl IntoResponse {
    // Destructive: acts only on the console the request names, never the default one.
    let Some(addr) = required_console_addr(req.addr) else {
        return missing_console_addr();
    };
    // Never truncated onto another user: a number that is not a 32-bit user id is refused.
    let Some(uid) = ps5upload_core::users::user_id_from_i64(req.uid) else {
        return json_err(StatusCode::BAD_REQUEST, format!("invalid uid {}", req.uid))
            .into_response();
    };
    let wipe_saves = req.wipe_saves;
    crate::log_info!("user_delete: addr={addr} uid={uid} (0x{uid:08x}) wipe_saves={wipe_saves}");
    let r = tokio::task::spawn_blocking(move || {
        ps5upload_core::users::user_delete(&addr, uid, wipe_saves)
    })
    .await
    .map_err(anyhow::Error::from)
    .and_then(|r| r);
    match r {
        Ok(()) => (
            StatusCode::OK,
            Json(serde_json::json!({
                "ok": true,
                "uid": uid,
            })),
        )
            .into_response(),
        Err(e) => json_err(StatusCode::BAD_GATEWAY, format!("{e:#}")).into_response(),
    }
}

/// POST /api/ps5/backup/snapshot — snapshot a file or directory tree.
async fn backup_snapshot_handler(Json(req): Json<BackupSnapshotReq>) -> impl IntoResponse {
    let Some(addr) = required_console_addr(req.addr) else {
        return missing_console_addr();
    };
    let tag = req.tag;
    let path = req.path;
    crate::log_info!("backup_snapshot: addr={addr} tag={tag} path={path}");
    let r = tokio::task::spawn_blocking(move || {
        ps5upload_core::backup::backup_snapshot(&addr, &tag, &path)
    })
    .await
    .map_err(anyhow::Error::from)
    .and_then(|r| r);
    match r {
        Ok(result) => (
            StatusCode::OK,
            Json(serde_json::json!({
                "ok": true,
                "tag": result.tag,
                "timestamp": result.timestamp,
                "files": result.files,
                "bytes": result.bytes,
            })),
        )
            .into_response(),
        Err(e) => json_err(StatusCode::BAD_GATEWAY, format!("{e:#}")).into_response(),
    }
}

/// GET /api/ps5/backup/list — list snapshots (optionally filtered by tag).
async fn backup_list_handler(
    State(state): State<AppState>,
    Query(req): Query<BackupListReq>,
) -> impl IntoResponse {
    let addr = console_addr_or_default(req.addr, &state.default_ps5_addr);
    let tag = req.tag.unwrap_or_default();
    let r = tokio::task::spawn_blocking(move || ps5upload_core::backup::backup_list(&addr, &tag))
        .await
        .map_err(anyhow::Error::from)
        .and_then(|r| r);
    match r {
        Ok(list) => (StatusCode::OK, Json(list)).into_response(),
        Err(e) => json_err(StatusCode::BAD_GATEWAY, format!("{e:#}")).into_response(),
    }
}

/// POST /api/ps5/backup/restore — restore a snapshot.
async fn backup_restore_handler(
    State(_state): State<AppState>,
    Json(req): Json<BackupRestoreReq>,
) -> impl IntoResponse {
    // Destructive: acts only on the console the request names, never the default one.
    let Some(addr) = required_console_addr(req.addr) else {
        return missing_console_addr();
    };
    let tag = req.tag;
    let ts = req.timestamp;
    crate::log_info!("backup_restore: addr={addr} tag={tag} ts={ts}");
    let r = tokio::task::spawn_blocking(move || {
        ps5upload_core::backup::backup_restore(&addr, &tag, ts)
    })
    .await
    .map_err(anyhow::Error::from)
    .and_then(|r| r);
    match r {
        Ok(result) => (
            StatusCode::OK,
            Json(serde_json::json!({
                "ok": true,
                "tag": result.tag,
                "restored": result.restored,
                "skipped": result.skipped,
                "failed": result.failed,
                "partial": result.partial,
            })),
        )
            .into_response(),
        Err(e) => json_err(StatusCode::BAD_GATEWAY, format!("{e:#}")).into_response(),
    }
}

/// POST /api/ps5/backup/delete — delete a snapshot.
async fn backup_delete_handler(
    State(_state): State<AppState>,
    Json(req): Json<BackupDeleteReq>,
) -> impl IntoResponse {
    // Destructive: acts only on the console the request names, never the default one.
    let Some(addr) = required_console_addr(req.addr) else {
        return missing_console_addr();
    };
    let tag = req.tag;
    let ts = req.timestamp;
    let tag_clone = tag.clone();
    crate::log_info!("backup_delete: addr={addr} tag={tag} ts={ts}");
    let r =
        tokio::task::spawn_blocking(move || ps5upload_core::backup::backup_delete(&addr, &tag, ts))
            .await
            .map_err(anyhow::Error::from)
            .and_then(|r| r);
    match r {
        Ok(()) => (
            StatusCode::OK,
            Json(serde_json::json!({
                "ok": true,
                "tag": tag_clone,
                "timestamp": ts,
            })),
        )
            .into_response(),
        Err(e) => json_err(StatusCode::BAD_GATEWAY, format!("{e:#}")).into_response(),
    }
}

// ── v4.1: Remote Play handlers ────────────────────────────────────────
async fn remoteplay_request_handler(Json(req): Json<RemotePlayReq>) -> impl IntoResponse {
    let Some(addr) = required_console_addr(req.addr) else {
        return missing_console_addr();
    };
    let acct = req.manual_account_id;
    crate::log_info!("remoteplay_request: addr={addr}");
    let r = tokio::task::spawn_blocking(move || {
        ps5upload_core::remoteplay::remoteplay_request(&addr, acct.as_deref())
    })
    .await
    .map_err(anyhow::Error::from)
    .and_then(|r| r);
    match r {
        Ok(snap) => (
            StatusCode::OK,
            Json(serde_json::json!({"ok": true, "pin": snap.pin, "account_id": snap.account_id})),
        )
            .into_response(),
        Err(e) => json_err(StatusCode::BAD_GATEWAY, format!("{e:#}")).into_response(),
    }
}

async fn remoteplay_status_handler(
    State(state): State<AppState>,
    Query(q): Query<AddrQuery>,
) -> impl IntoResponse {
    let addr = console_addr_or_default(q.addr, &state.default_ps5_addr);
    let r =
        tokio::task::spawn_blocking(move || ps5upload_core::remoteplay::remoteplay_status(&addr))
            .await
            .map_err(anyhow::Error::from)
            .and_then(|r| r);
    match r {
        Ok(result) => (StatusCode::OK, Json(result)).into_response(),
        Err(e) => json_err(StatusCode::BAD_GATEWAY, format!("{e:#}")).into_response(),
    }
}

#[derive(serde::Deserialize)]
struct RemotePlayEnableBody {
    /// "service" (system toggle) or "user" (per-user permission, FW 10.00+).
    scope: String,
}

async fn remoteplay_readiness_handler(
    State(state): State<AppState>,
    Query(q): Query<AddrQuery>,
) -> impl IntoResponse {
    let addr = console_addr_or_default(q.addr, &state.default_ps5_addr);
    let seen_addr = addr.clone();
    let r = tokio::task::spawn_blocking(move || {
        ps5upload_core::remoteplay::remoteplay_readiness(&addr)
    })
    .await
    .map_err(anyhow::Error::from)
    .and_then(|r| r);
    match r {
        Ok(result) => {
            // What the next pairing try's record says about the console (rp_diag.rs).
            rp_diag::readiness_seen(&seen_addr, &result);
            (StatusCode::OK, Json(result)).into_response()
        }
        Err(e) => json_err(StatusCode::BAD_GATEWAY, format!("{e:#}")).into_response(),
    }
}

async fn remoteplay_enable_handler(
    Query(q): Query<AddrQuery>,
    Json(body): Json<RemotePlayEnableBody>,
) -> impl IntoResponse {
    let Some(addr) = required_console_addr(q.addr) else {
        return missing_console_addr();
    };
    if body.scope != "service" && body.scope != "user" {
        return json_err(
            StatusCode::BAD_REQUEST,
            "scope must be \"service\" or \"user\"".to_string(),
        )
        .into_response();
    }
    let scope = body.scope.clone();
    let r = tokio::task::spawn_blocking(move || {
        ps5upload_core::remoteplay::remoteplay_enable(&addr, &scope)
    })
    .await
    .map_err(anyhow::Error::from)
    .and_then(|r| r);
    match r {
        Ok(result) => (StatusCode::OK, Json(result)).into_response(),
        Err(e) => json_err(StatusCode::BAD_GATEWAY, format!("{e:#}")).into_response(),
    }
}

/// The console a POST is about: `?addr=` (the desktop app) or a JSON body's `addr` (the browser
/// build, `postJson(..., { addr })`). The query wins when both are given.
///
/// Remote Play cancel read only the query, so a browser cancel went to the default console and
/// failed with "the console did not answer on the AVA1 port in time" while the real console kept
/// its PIN (seen on a Phat at FW 13.60).
fn post_addr(query: Option<String>, body: &[u8]) -> Option<String> {
    #[derive(Deserialize)]
    struct AddrBody {
        #[serde(default)]
        #[serde(alias = "console", alias = "host")]
        addr: Option<String>,
    }
    query.filter(|a| !a.trim().is_empty()).or_else(|| {
        serde_json::from_slice::<AddrBody>(body)
            .ok()
            .and_then(|b| b.addr)
            .filter(|a| !a.trim().is_empty())
    })
}

async fn remoteplay_cancel_handler(
    Query(q): Query<AddrQuery>,
    body: axum::body::Bytes,
) -> impl IntoResponse {
    let Some(addr) = required_console_addr(post_addr(q.addr, &body)) else {
        return missing_console_addr();
    };
    let r =
        tokio::task::spawn_blocking(move || ps5upload_core::remoteplay::remoteplay_cancel(&addr))
            .await
            .map_err(anyhow::Error::from)
            .and_then(|r| r);
    match r {
        Ok(()) => (StatusCode::OK, Json(serde_json::json!({"ok": true}))).into_response(),
        Err(e) => json_err(StatusCode::BAD_GATEWAY, format!("{e:#}")).into_response(),
    }
}

// ── v4.1: Notifications handler ───────────────────────────────────────
async fn notif_list_handler(
    State(state): State<AppState>,
    Query(req): Query<NotifListReq>,
) -> impl IntoResponse {
    let addr = console_addr_or_default(req.addr, &state.default_ps5_addr);
    let since = req.since_seq;
    let r = tokio::task::spawn_blocking(move || ps5upload_core::notif::notif_list(&addr, since))
        .await
        .map_err(anyhow::Error::from)
        .and_then(|r| r);
    match r {
        Ok(result) => (StatusCode::OK, Json(result)).into_response(),
        Err(e) => json_err(StatusCode::BAD_GATEWAY, format!("{e:#}")).into_response(),
    }
}

#[derive(Deserialize)]
struct LocalImageReq {
    path: Option<String>,
    device: Option<String>,
}

/// POST /api/local/image/attach  { "path": "/path/to.exfat" }
///
/// Attaches the image so the OS mounts it, and returns where. This is a
/// host-side operation -- no console involved.
async fn local_image_attach(Json(req): Json<LocalImageReq>) -> impl IntoResponse {
    let Some(path) = req.path else {
        return json_err(StatusCode::BAD_REQUEST, "path is required").into_response();
    };
    let r = tokio::task::spawn_blocking(move || ps5upload_core::local_image::attach(&path))
        .await
        .map_err(anyhow::Error::from)
        .and_then(|r| r);
    match r {
        Ok(info) => (StatusCode::OK, Json(info)).into_response(),
        Err(e) => json_err(StatusCode::BAD_REQUEST, format!("{e:#}")).into_response(),
    }
}

/// POST /api/local/image/detach  { "device": "/dev/disk4" }
async fn local_image_detach(Json(req): Json<LocalImageReq>) -> impl IntoResponse {
    let Some(device) = req.device else {
        return json_err(StatusCode::BAD_REQUEST, "device is required").into_response();
    };
    let r = tokio::task::spawn_blocking(move || ps5upload_core::local_image::detach(&device))
        .await
        .map_err(anyhow::Error::from)
        .and_then(|r| r);
    match r {
        Ok(()) => (StatusCode::OK, Json(serde_json::json!({ "ok": true }))).into_response(),
        Err(e) => json_err(StatusCode::BAD_REQUEST, format!("{e:#}")).into_response(),
    }
}

/// GET /api/local/image/status — what is attached, and whether this
/// platform can attach at all.
async fn local_image_status() -> impl IntoResponse {
    let unsupported = ps5upload_core::local_image::unsupported_reason();
    (
        StatusCode::OK,
        Json(serde_json::json!({
            "attached": ps5upload_core::local_image::status(),
            "supported": unsupported.is_none(),
            "unsupported_reason": unsupported,
        })),
    )
        .into_response()
}

/// POST /api/ps5/activity/reset
///
/// Discards ps5upload's recorded play time on the console. This is our
/// own tracking, not the console's own records, which are not writable.
async fn activity_reset_handler(Query(q): Query<AddrQuery>) -> impl IntoResponse {
    let Some(addr) = required_console_addr(q.addr) else {
        return missing_console_addr();
    };
    let r = tokio::task::spawn_blocking(move || ps5upload_core::activity::activity_reset(&addr))
        .await
        .map_err(anyhow::Error::from)
        .and_then(|r| r);
    match r {
        Ok(result) => (StatusCode::OK, Json(result)).into_response(),
        Err(e) => json_err(StatusCode::BAD_GATEWAY, format!("{e:#}")).into_response(),
    }
}

/// POST /api/ps5/notif/clear
///
/// Empties the payload's notification ring. These are messages
/// ps5upload put on the console's screen, so this clears everything
/// the Notifications screen can show.
async fn notif_clear_handler(Query(q): Query<AddrQuery>) -> impl IntoResponse {
    let Some(addr) = required_console_addr(q.addr) else {
        return missing_console_addr();
    };
    let r = tokio::task::spawn_blocking(move || ps5upload_core::notif::notif_clear(&addr))
        .await
        .map_err(anyhow::Error::from)
        .and_then(|r| r);
    match r {
        Ok(result) => (StatusCode::OK, Json(result)).into_response(),
        Err(e) => json_err(StatusCode::BAD_GATEWAY, format!("{e:#}")).into_response(),
    }
}

// ── v4.2: Cheat engine handlers ──────────────────────────────────────
#[derive(Deserialize)]
struct CheatsAddrQuery {
    #[serde(alias = "console", alias = "host")]
    addr: Option<String>,
}

#[derive(Deserialize)]
struct CheatsGetQuery {
    #[serde(alias = "console", alias = "host")]
    addr: Option<String>,
    title_id: String,
}

#[derive(Deserialize)]
struct CheatsDeleteQuery {
    #[serde(alias = "console", alias = "host")]
    addr: Option<String>,
    title_id: String,
}

#[derive(Deserialize)]
struct CheatsDeleteFileReq {
    #[serde(alias = "console", alias = "host")]
    addr: Option<String>,
    title_id: String,
    /// The file's name, from `files` of `/api/ps5/cheats/get`.
    file: String,
}

#[derive(Deserialize)]
struct CheatsToggleReq {
    #[serde(alias = "console", alias = "host")]
    addr: Option<String>,
    title_id: String,
    index: i32,
    #[serde(default = "default_true")]
    on: bool,
}

fn default_true() -> bool {
    true
}

#[derive(Deserialize)]
struct CheatsEngineSetReq {
    #[serde(alias = "console", alias = "host")]
    addr: Option<String>,
    /// The cheat engine on or off. Absent: left as it is.
    enabled: Option<bool>,
    /// Allow cheats that change a game's program code, on firmware 14.00 and later (some of these
    /// PS5s crash from them). Absent: left as it is.
    code_cheats: Option<bool>,
}

async fn cheats_list_handler(
    State(state): State<AppState>,
    Query(q): Query<CheatsAddrQuery>,
) -> impl IntoResponse {
    let addr = console_addr_or_default(q.addr, &state.default_ps5_addr);
    let r = tokio::task::spawn_blocking(move || ps5upload_core::cheats::cheats_list(&addr))
        .await
        .map_err(anyhow::Error::from)
        .and_then(|r| r);
    match r {
        Ok(result) => (StatusCode::OK, Json(result)).into_response(),
        Err(e) => json_err(StatusCode::BAD_GATEWAY, format!("{e:#}")).into_response(),
    }
}

async fn cheats_get_handler(
    State(state): State<AppState>,
    Query(q): Query<CheatsGetQuery>,
) -> impl IntoResponse {
    let addr = console_addr_or_default(q.addr, &state.default_ps5_addr);
    let title_id = q.title_id;
    let r =
        tokio::task::spawn_blocking(move || ps5upload_core::cheats::cheats_get(&addr, &title_id))
            .await
            .map_err(anyhow::Error::from)
            .and_then(|r| r);
    match r {
        Ok(result) => (StatusCode::OK, Json(result)).into_response(),
        Err(e) => json_err(StatusCode::BAD_GATEWAY, format!("{e:#}")).into_response(),
    }
}

async fn cheats_toggle_handler(Json(req): Json<CheatsToggleReq>) -> impl IntoResponse {
    let Some(addr) = required_console_addr(req.addr) else {
        return missing_console_addr();
    };
    let title_id = req.title_id;
    let index = req.index;
    let on = req.on;
    let r = tokio::task::spawn_blocking(move || {
        ps5upload_core::cheats::cheats_toggle(&addr, &title_id, index, on)
    })
    .await
    .map_err(anyhow::Error::from)
    .and_then(|r| r);
    match r {
        Ok(result) => (StatusCode::OK, Json(result)).into_response(),
        Err(e) => json_err(StatusCode::BAD_GATEWAY, format!("{e:#}")).into_response(),
    }
}

/// POST /api/ps5/cheats/delete `{addr, title_id}`. A POST, like every other call that changes
/// the console: a GET could be issued by any page in a browser without Fetch Metadata.
async fn cheats_delete_handler(
    State(_state): State<AppState>,
    Json(q): Json<CheatsDeleteQuery>,
) -> impl IntoResponse {
    // Destructive: acts only on the console the request names, never the default one.
    let Some(addr) = required_console_addr(q.addr) else {
        return missing_console_addr();
    };
    let title_id = q.title_id;
    let r = tokio::task::spawn_blocking(move || {
        ps5upload_core::cheats::cheats_delete(&addr, &title_id)
    })
    .await
    .map_err(anyhow::Error::from)
    .and_then(|r| r);
    match r {
        Ok(ok) => (StatusCode::OK, Json(serde_json::json!({ "ok": ok }))).into_response(),
        Err(e) => json_err(StatusCode::BAD_GATEWAY, format!("{e:#}")).into_response(),
    }
}

/// POST /api/ps5/cheats/delete-file `{addr, title_id, file}`: remove one of a title's cheat files and
/// keep the others with their switches. `ok` is false with `err` when nothing was removed (`cheats_on`:
/// switch its cheats off first, or close the game). A route of its own: an engine without it answers
/// 404, where `cheats/delete` would have ignored the field and removed every file.
async fn cheats_delete_file_handler(Json(q): Json<CheatsDeleteFileReq>) -> impl IntoResponse {
    let Some(addr) = required_console_addr(q.addr) else {
        return missing_console_addr();
    };
    let r = tokio::task::spawn_blocking(move || {
        ps5upload_core::cheats::cheats_delete_file(&addr, &q.title_id, &q.file)
    })
    .await
    .map_err(anyhow::Error::from)
    .and_then(|r| r);
    match r {
        Ok(result) => (StatusCode::OK, Json(result)).into_response(),
        Err(e) => json_err(StatusCode::BAD_GATEWAY, format!("{e:#}")).into_response(),
    }
}

/// POST /api/ps5/cheats/reload `{addr}` (a POST for the same reason as delete).
async fn cheats_reload_handler(Json(q): Json<CheatsAddrQuery>) -> impl IntoResponse {
    let Some(addr) = required_console_addr(q.addr) else {
        return missing_console_addr();
    };
    let r = tokio::task::spawn_blocking(move || ps5upload_core::cheats::cheats_reload(&addr))
        .await
        .map_err(anyhow::Error::from)
        .and_then(|r| r);
    match r {
        Ok(ok) => (StatusCode::OK, Json(serde_json::json!({ "ok": ok }))).into_response(),
        Err(e) => json_err(StatusCode::BAD_GATEWAY, format!("{e:#}")).into_response(),
    }
}

async fn cheats_status_handler(
    State(state): State<AppState>,
    Query(q): Query<CheatsAddrQuery>,
) -> impl IntoResponse {
    let addr = console_addr_or_default(q.addr, &state.default_ps5_addr);
    let r = tokio::task::spawn_blocking(move || ps5upload_core::cheats::cheats_status(&addr))
        .await
        .map_err(anyhow::Error::from)
        .and_then(|r| r);
    match r {
        Ok(result) => (StatusCode::OK, Json(result)).into_response(),
        Err(e) => json_err(StatusCode::BAD_GATEWAY, format!("{e:#}")).into_response(),
    }
}

async fn cheats_engine_set_handler(Json(req): Json<CheatsEngineSetReq>) -> impl IntoResponse {
    let Some(addr) = required_console_addr(req.addr) else {
        return missing_console_addr();
    };
    let (enabled, code_cheats) = (req.enabled, req.code_cheats);
    if enabled.is_none() && code_cheats.is_none() {
        return json_err(
            StatusCode::BAD_REQUEST,
            "enabled or code_cheats is required",
        )
        .into_response();
    }
    let r = tokio::task::spawn_blocking(move || {
        ps5upload_core::cheats::cheats_settings_set(&addr, enabled, code_cheats)
    })
    .await
    .map_err(anyhow::Error::from)
    .and_then(|r| r);
    match r {
        Ok(result) => (StatusCode::OK, Json(result)).into_response(),
        Err(e) => json_err(StatusCode::BAD_GATEWAY, format!("{e:#}")).into_response(),
    }
}

/* ── Community cheat repo browse + download ─────────────────────── */

#[derive(Deserialize)]
struct CheatsRepoSearchQuery {
    #[serde(default)]
    query: String,
    /// `1`: the user asked for this search, so a site that gave no answer a moment ago is asked
    /// again now.
    #[serde(default)]
    retry: Option<String>,
}

async fn cheats_repos_list_handler(State(_state): State<AppState>) -> impl IntoResponse {
    let repos = ps5upload_core::cheats::cheat_repos();
    (StatusCode::OK, Json(repos)).into_response()
}

async fn cheats_repos_search_handler(
    State(_state): State<AppState>,
    Query(q): Query<CheatsRepoSearchQuery>,
) -> impl IntoResponse {
    let retry = matches!(q.retry.as_deref(), Some("1") | Some("true"));
    let r = tokio::task::spawn_blocking(move || {
        ps5upload_core::cheats::cheats_repo_search(&q.query, retry)
    })
    .await
    .map_err(anyhow::Error::from)
    .and_then(|r| r);
    match r {
        Ok(result) => (StatusCode::OK, Json(result)).into_response(),
        Err(e) => json_err(StatusCode::BAD_GATEWAY, format!("{e:#}")).into_response(),
    }
}

#[derive(Deserialize)]
struct CheatsRepoDownloadReq {
    #[serde(alias = "console", alias = "host")]
    addr: Option<String>,
    repo_id: String,
    filename: String,
    title_id: String,
}

async fn cheats_repos_download_handler(
    Json(req): Json<CheatsRepoDownloadReq>,
) -> impl IntoResponse {
    let Some(addr) = required_console_addr(req.addr) else {
        return missing_console_addr();
    };
    let r = tokio::task::spawn_blocking(move || {
        ps5upload_core::cheats::cheats_repo_download(
            &addr,
            &req.repo_id,
            &req.filename,
            &req.title_id,
        )
    })
    .await
    .map_err(anyhow::Error::from)
    .and_then(|r| r);
    match r {
        Ok(result) => (StatusCode::OK, Json(result)).into_response(),
        Err(e) => json_err(StatusCode::BAD_GATEWAY, format!("{e:#}")).into_response(),
    }
}

/* ── Activity tracker ─────────────────────────────────────────────── */

#[derive(Deserialize)]
struct ActivityDbQueryParams {
    #[serde(alias = "console", alias = "host")]
    addr: Option<String>,
    #[serde(default = "default_db_query")]
    query: String,
}

fn default_db_query() -> String {
    "recently_played".to_string()
}

async fn activity_get_handler(
    State(state): State<AppState>,
    Query(q): Query<CheatsAddrQuery>,
) -> impl IntoResponse {
    let addr = console_addr_or_default(q.addr, &state.default_ps5_addr);
    let r = tokio::task::spawn_blocking(move || ps5upload_core::activity::activity_get(&addr))
        .await
        .map_err(anyhow::Error::from)
        .and_then(|r| r);
    match r {
        Ok(result) => (StatusCode::OK, Json(result)).into_response(),
        Err(e) => json_err(StatusCode::BAD_GATEWAY, format!("{e:#}")).into_response(),
    }
}

async fn activity_db_query_handler(
    State(state): State<AppState>,
    Query(q): Query<ActivityDbQueryParams>,
) -> impl IntoResponse {
    let addr = console_addr_or_default(q.addr, &state.default_ps5_addr);
    let query = q.query;
    let r = tokio::task::spawn_blocking(move || {
        if query == "play_time" {
            return play_history::read(&addr).map(|(read, _)| read);
        }
        ps5upload_core::activity::activity_db_query(&addr, &query)
    })
    .await
    .map_err(anyhow::Error::from)
    .and_then(|r| r);
    match r {
        Ok(result) => (StatusCode::OK, Json(result)).into_response(),
        Err(e) => json_err(StatusCode::BAD_GATEWAY, format!("{e:#}")).into_response(),
    }
}

/* ── SDK Changer ──────────────────────────────────────────────────── */

async fn sdk_scan_handler(
    State(state): State<AppState>,
    Query(q): Query<CheatsAddrQuery>,
) -> impl IntoResponse {
    let addr = console_addr_or_default(q.addr, &state.default_ps5_addr);
    let r = tokio::task::spawn_blocking(move || ps5upload_core::sdk_changer::sdk_scan(&addr))
        .await
        .map_err(anyhow::Error::from)
        .and_then(|r| r);
    match r {
        Ok(result) => (StatusCode::OK, Json(result)).into_response(),
        Err(e) => json_err(StatusCode::BAD_GATEWAY, format!("{e:#}")).into_response(),
    }
}

#[derive(Deserialize)]
struct SdkPatchReq {
    #[serde(alias = "console", alias = "host")]
    addr: Option<String>,
    title_id: String,
    target_sdk: String,
    /// Opt-in libc.prx symbol swap — see sdk_changer.rs.
    #[serde(default)]
    patch_libc: bool,
}

async fn sdk_patch_handler(
    State(_state): State<AppState>,
    Json(req): Json<SdkPatchReq>,
) -> impl IntoResponse {
    let Some(addr) = required_console_addr(req.addr) else {
        return missing_console_addr();
    };
    let title_id = req.title_id;
    let target_sdk = req.target_sdk;
    let patch_libc = req.patch_libc;
    let r = tokio::task::spawn_blocking(move || {
        ps5upload_core::sdk_changer::sdk_patch(&addr, &title_id, &target_sdk, patch_libc)
    })
    .await
    .map_err(anyhow::Error::from)
    .and_then(|r| r);
    match r {
        Ok(result) => (StatusCode::OK, Json(result)).into_response(),
        Err(e) => json_err(StatusCode::BAD_GATEWAY, format!("{e:#}")).into_response(),
    }
}

#[derive(Deserialize)]
struct SdkRestoreReq {
    #[serde(alias = "console", alias = "host")]
    addr: Option<String>,
    title_id: String,
}

async fn sdk_restore_handler(
    State(_state): State<AppState>,
    Json(req): Json<SdkRestoreReq>,
) -> impl IntoResponse {
    let Some(addr) = required_console_addr(req.addr) else {
        return missing_console_addr();
    };
    let title_id = req.title_id;
    let r = tokio::task::spawn_blocking(move || {
        ps5upload_core::sdk_changer::sdk_restore(&addr, &title_id)
    })
    .await
    .map_err(anyhow::Error::from)
    .and_then(|r| r);
    match r {
        Ok(result) => (StatusCode::OK, Json(result)).into_response(),
        Err(e) => json_err(StatusCode::BAD_GATEWAY, format!("{e:#}")).into_response(),
    }
}

/* ── FW Spoof detection ──────────────────────────────────────────── */

async fn fw_spoof_status_handler(
    State(state): State<AppState>,
    Query(q): Query<CheatsAddrQuery>,
) -> impl IntoResponse {
    let addr = console_addr_or_default(q.addr, &state.default_ps5_addr);
    let r = tokio::task::spawn_blocking(move || ps5upload_core::fw_spoof::fw_spoof_status(&addr))
        .await
        .map_err(anyhow::Error::from)
        .and_then(|r| r);
    match r {
        Ok(result) => (StatusCode::OK, Json(result)).into_response(),
        Err(e) => json_err(StatusCode::BAD_GATEWAY, format!("{e:#}")).into_response(),
    }
}

async fn profile_avatar_preview_handler(Json(req): Json<ProfilePreviewReq>) -> impl IntoResponse {
    let mode = ps5upload_core::profile::SquareMode::parse(req.mode.as_deref().unwrap_or("crop"))
        .with_crop(req.crop);
    let path = req.image_path;
    let r: Result<Vec<u8>, anyhow::Error> = tokio::task::spawn_blocking(move || {
        let bytes = profile_image::read(&path)?;
        ps5upload_core::profile::avatar_preview_png(&bytes, mode)
    })
    .await
    .map_err(anyhow::Error::from)
    .and_then(|r| r);
    match r {
        Ok(png) => {
            use base64::Engine as _;
            let b64 = base64::engine::general_purpose::STANDARD.encode(&png);
            let data_url = format!("data:image/png;base64,{b64}");
            (
                StatusCode::OK,
                Json(serde_json::json!({ "data_url": data_url })),
            )
                .into_response()
        }
        Err(e) => json_err(StatusCode::BAD_REQUEST, format!("{e:#}")).into_response(),
    }
}

#[derive(Deserialize)]
struct AvatarCurrentQuery {
    #[serde(alias = "console", alias = "host")]
    addr: Option<String>,
    uid: u32,
}

/// The image type of an avatar file by its first bytes: PNG or JPEG, or None (a .dds, say).
fn avatar_mime(bytes: &[u8]) -> Option<&'static str> {
    if bytes.starts_with(b"\x89PNG\r\n\x1a\n") {
        Some("image/png")
    } else if bytes.starts_with(&[0xFF, 0xD8, 0xFF]) {
        Some("image/jpeg")
    } else {
        None
    }
}

#[cfg(test)]
mod avatar_mime_tests {
    #[test]
    fn a_jpeg_named_png_is_shown_as_a_jpeg() {
        assert_eq!(
            super::avatar_mime(b"\x89PNG\r\n\x1a\nrest"),
            Some("image/png")
        );
        assert_eq!(
            super::avatar_mime(&[0xFF, 0xD8, 0xFF, 0xE0, 0, 0x10, b'J', b'F']),
            Some("image/jpeg")
        );
        assert_eq!(super::avatar_mime(b"DDS |...."), None);
        assert_eq!(super::avatar_mime(b""), None);
    }
}

/// GET /api/profile/avatar/current?addr&uid — read the user's CURRENT avatar
/// image from Sony's profile cache so the UI can show it before a change. The
/// cache dir is `/system_data/priv/cache/profile/0x<UID>/` — UPPERCASE hex, to
/// match the payload's `0x%08X`; `avatar.png` (fall back to `picture.png`) is
/// the squared source our apply (and offact) writes there. 117 KB-ish, well
/// under the 2 MiB FS_READ cap, so one read suffices. A user who never set a
/// custom avatar may have no PNG there — then `data_url` is null and the UI
/// falls back to its placeholder.
async fn profile_avatar_current_handler(
    State(state): State<AppState>,
    Query(q): Query<AvatarCurrentQuery>,
) -> impl IntoResponse {
    let addr = console_addr_or_default(q.addr, &state.default_ps5_addr);
    let uid = q.uid;
    let found: Option<(Vec<u8>, &'static str)> = tokio::task::spawn_blocking(move || {
        let dir = format!("/system_data/priv/cache/profile/0x{uid:08X}");
        for name in ["avatar.png", "picture.png"] {
            let path = format!("{dir}/{name}");
            if let Ok(bytes) = ps5upload_core::fs_ops::fs_read(&addr, &path, 0, 2 * 1024 * 1024) {
                // By what the file is, not its name: a PSN avatar is often a JPEG named .png
                // (#718). The cache also holds .dds we can't show.
                if let Some(mime) = avatar_mime(&bytes) {
                    return Some((bytes, mime));
                }
            }
        }
        None
    })
    .await
    .unwrap_or(None);
    let data_url = found.map(|(bytes, mime)| {
        use base64::Engine as _;
        let b64 = base64::engine::general_purpose::STANDARD.encode(&bytes);
        format!("data:{mime};base64,{b64}")
    });
    (
        StatusCode::OK,
        Json(serde_json::json!({ "data_url": data_url })),
    )
        .into_response()
}

async fn profile_avatar_handler(Json(req): Json<ProfileAvatarReq>) -> impl IntoResponse {
    let Some(addr) = required_console_addr(req.addr) else {
        return missing_console_addr();
    };
    let mode = ps5upload_core::profile::SquareMode::parse(req.mode.as_deref().unwrap_or("crop"))
        .with_crop(req.crop);
    let uid = req.uid.unwrap_or(0);
    let username = req.username;
    let image_path = req.image_path;
    let started = std::time::Instant::now();
    let image_label = if image_path.starts_with("data:") {
        "browser upload"
    } else {
        &image_path
    };
    crate::log_info!("profile_avatar: addr={addr} image={image_label} mode={mode:?} uid={uid}");
    let r = tokio::task::spawn_blocking(move || {
        let bytes = profile_image::read(&image_path)?;
        ps5upload_core::profile::profile_apply_avatar(&addr, uid, username.as_deref(), &bytes, mode)
    })
    .await
    .map_err(anyhow::Error::from)
    .and_then(|r| r);
    match r {
        Ok(applied) => {
            crate::log_info!(
                "profile_avatar ok: uid={} files={} in {} ms",
                applied.uid,
                applied.files_copied,
                started.elapsed().as_millis()
            );
            (StatusCode::OK, Json(applied)).into_response()
        }
        Err(e) => {
            crate::log_warn!(
                "profile_avatar failed in {} ms: {e:#}",
                started.elapsed().as_millis()
            );
            json_err(StatusCode::BAD_GATEWAY, format!("{e:#}")).into_response()
        }
    }
}

async fn transfer_7z_handler(
    State(state): State<AppState>,
    Json(req): Json<Transfer7zReq>,
) -> impl IntoResponse {
    let Some(addr) = required_console_addr(req.addr) else {
        return missing_console_addr();
    };
    // macOS folder access (#1022): a source waiting on its dialog, or refused, is said now.
    if let Some(refusal) = source_access_refusal(vec![req.archive_path.clone()]).await {
        return refusal;
    }
    // Counted busy from here, before any await: a stop or removal of the helper running
    // now refuses this, and one that starts later sees this job (helper_stop::try_enter).
    let Some(busy) = helper_stop::try_enter_at(&addr, &[&req.dest_root]) else {
        return helper_stop::stopping_refusal();
    };
    // Our own write there: the folder sizes it touches are no longer right (#974).
    folder_sizes::changed(&addr, &[&req.dest_root]);
    // Read until the upload ends: an unpack that frees this archive as it goes
    // (`archive_free`) is refused meanwhile, and this upload while one runs.
    let reading =
        match crate::image_edit_in_place::Reading::take(std::path::Path::new(&req.archive_path)) {
            Ok(r) => r,
            Err(why) => return json_err(StatusCode::CONFLICT, why).into_response(),
        };
    let caller_supplied_tx_id = req.tx_id.is_some();
    let tx_id = match parse_or_random_tx_id(req.tx_id.as_deref()) {
        Ok(id) => id,
        Err(e) => return json_err(StatusCode::BAD_REQUEST, e.to_string()).into_response(),
    };

    let plan_started = std::time::Instant::now();
    let (total_bytes, preview) = {
        let archive_path = req.archive_path.clone();
        let excludes = req.excludes.clone();
        let planned = tokio::task::spawn_blocking(move || {
            sevenz_plan_preview(std::path::Path::new(&archive_path), &excludes)
        })
        .await;
        match planned {
            Ok(Ok(v)) => v,
            Ok(Err(e)) => {
                let elapsed_ms = plan_started.elapsed().as_millis();
                crate::log_warn!(
                    "transfer_7z plan failed: archive={} elapsed_ms={elapsed_ms} err={e:#}",
                    req.archive_path,
                );
                return json_err(StatusCode::BAD_REQUEST, e.to_string()).into_response();
            }
            Err(e) => {
                return json_err(
                    StatusCode::INTERNAL_SERVER_ERROR,
                    format!("7z planning task panicked/cancelled: {e}"),
                )
                .into_response()
            }
        }
    };
    let plan_elapsed_ms = plan_started.elapsed().as_millis();
    crate::log_info!(
        "transfer_7z plan: archive={} entries={} bytes={total_bytes} elapsed_ms={plan_elapsed_ms}",
        req.archive_path,
        preview.len(),
    );
    let files: Vec<PlannedFile> = preview
        .into_iter()
        .map(|(rel_path, size)| PlannedFile { rel_path, size })
        .collect();
    let files_sent_count = files.len() as u64;

    let job_id = Uuid::new_v4();
    telemetry::tag(job_id, "7z");
    telemetry::set_drive(job_id, &req.dest_root);
    mesh_api::note_job(job_id, &addr, "Upload", &req.dest_root);
    let started_at_ms = now_ms();
    crate::log_info!(
        "transfer_7z: job={job_id} addr={addr} archive={} dest_root={} resume={} files={} bytes={total_bytes}",
        req.archive_path,
        req.dest_root,
        caller_supplied_tx_id,
        files_sent_count
    );
    let progress = Arc::new(AtomicU64::new(0));
    let progress_files = Arc::new(AtomicU64::new(0));
    let progress_files_finalized = Arc::new(AtomicU64::new(0));
    let progress_bytes_finalized = Arc::new(AtomicU64::new(0));
    let ctx = TickerContext {
        started_at_ms,
        total_bytes,
        dynamic_total_bytes: None,
        skipped_files: 0,
        skipped_bytes: 0,
    };
    set_job(
        &state.jobs,
        &state.events_tx,
        job_id,
        JobState::Running {
            stage: None,
            started_at_ms,
            bytes_sent: 0,
            total_bytes,
            files: files.into(),
            skipped_files: 0,
            skipped_bytes: 0,
            files_processing: 0,
            files_finalized: 0,
            files_finalizing_total: 0,
            bytes_finalized: 0,
        },
    );

    let jobs = Arc::clone(&state.jobs);
    let events_tx = state.events_tx.clone();
    let stop_ticker = spawn_progress_ticker(
        Arc::clone(&jobs),
        events_tx.clone(),
        job_id,
        ctx,
        Arc::clone(&progress),
        Arc::clone(&progress_files),
        Arc::clone(&progress_files_finalized),
        Arc::clone(&progress_bytes_finalized),
    );

    // Registered before the task so a cancel that arrives before the transfer starts is kept.
    let cancel = register_transfer_cancel(job_id);
    tokio::task::spawn_blocking(move || {
        // Marks the console busy for the job: a helper stop is refused meanwhile.
        let _busy = busy;
        let _reading = reading;
        let _stop_guard = TickerStopGuard::new(stop_ticker);
        let mut fail_guard =
            JobFailOnDropGuard::new(Arc::clone(&jobs), events_tx.clone(), job_id, started_at_ms);
        if fail_job_unless_console_ready(&jobs, &events_tx, job_id, started_at_ms, &addr) {
            fail_guard.mark_succeeded();
            return;
        }
        let mut cfg = make_transfer_config(&addr);
        // The flag registered before the task: the core checks it at every shard boundary.
        cfg.cancel = Some(cancel);
        cfg.excludes = req.excludes;
        cfg.progress_bytes = Some(Arc::clone(&progress));
        cfg.progress_files = Some(Arc::clone(&progress_files));
        cfg.progress_files_finalized = Some(Arc::clone(&progress_files_finalized));
        cfg.progress_bytes_finalized = Some(Arc::clone(&progress_bytes_finalized));
        attach_live_notes(&mut cfg, job_id);
        apply_per_request_bandwidth(&mut cfg, req.bandwidth_cap_mbps);
        // Resume is by job_id (the sender reopens with JobOpen); retries live in the
        // adapter's loop. An archive AVA1 cannot read (encryption, a feature the decoder lacks)
        // is a failure with its own reason: there is no other transport to hand it to.
        let result = ps5upload_ava1::upload::upload_7z(
            &cfg,
            tx_id,
            &req.dest_root,
            std::path::Path::new(&req.archive_path),
        )
        .map_err(|e| {
            if e.downcast_ref::<ps5upload_ava1::upload::SevenzUnsupported>()
                .is_some()
            {
                anyhow::Error::from(ps5upload_ava1::upload::UploadFailure {
                    reason: "7z_unsupported".into(),
                    detail: format!("{e}"),
                })
            } else {
                e
            }
        });
        publish_transfer_end(
            &jobs,
            &events_tx,
            job_id,
            started_at_ms,
            result,
            files_sent_count,
        );
        fail_guard.mark_succeeded();
    });

    (
        StatusCode::ACCEPTED,
        Json(JobCreated {
            job_id: job_id.to_string(),
        }),
    )
        .into_response()
}

// ── tar / .zst handlers ── the 7z handlers' shape. A tar has no index: a plain `.tar` is
//    listed by its headers (instant), a compressed one is decoded once to list it. That listing
//    is cached (`tar_archive::cached_layout`), so the Upload card's inspect pays for it and the
//    upload that follows starts at once. An upload whose archive nobody inspected lists it
//    inside the job (phase "listing", cancellable) and the job's total and files appear then.

/// POST /api/tar/inspect — counts, sizes, entry names and the game of a tar or `.zst`. A
/// compressed tar is decoded to answer, so this can take as long as reading the archive; the
/// `/stream` variant beats while it runs.
async fn tar_inspect_handler(Json(req): Json<TarInspectReq>) -> impl IntoResponse {
    let archive_path = req.archive_path;
    crate::log_info!("tar_inspect: archive={archive_path}");
    let started = std::time::Instant::now();
    let result = tokio::task::spawn_blocking({
        let p = archive_path.clone();
        move || {
            ps5upload_core::tar_archive::inspect_tar_with_progress(
                std::path::Path::new(&p),
                &|_| {},
            )
        }
    })
    .await;
    let elapsed_ms = started.elapsed().as_millis();
    match result {
        Ok(Ok(inspect)) => {
            crate::log_info!(
                "tar_inspect ok: archive={archive_path} files={} unpacked={} elapsed_ms={elapsed_ms}",
                inspect.file_count,
                inspect.total_uncompressed,
            );
            (StatusCode::OK, Json(inspect)).into_response()
        }
        Ok(Err(e)) => {
            crate::log_warn!(
                "tar_inspect failed: archive={archive_path} elapsed_ms={elapsed_ms} err={e:#}"
            );
            json_err(StatusCode::BAD_REQUEST, format!("{e:#}")).into_response()
        }
        Err(e) => json_err(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()).into_response(),
    }
}

/// POST /api/tar/inspect/stream — SSE variant; the zip/7z stream's event shapes (progress with
/// `entries_seen` / done / error, plus the heartbeat that keeps a long decode alive).
async fn tar_inspect_stream_handler(Json(req): Json<TarInspectReq>) -> impl IntoResponse {
    let archive_path = req.archive_path;
    crate::log_info!("tar_inspect (stream): archive={archive_path}");
    let started = std::time::Instant::now();
    let (tx, rx) = mpsc::channel::<InspectStreamEvent>(64);
    let path_for_worker = archive_path.clone();
    tokio::task::spawn_blocking(move || {
        let tx_progress = tx.clone();
        let result = ps5upload_core::tar_archive::inspect_tar_with_progress(
            std::path::Path::new(&path_for_worker),
            &move |n| {
                let _ = tx_progress.blocking_send(InspectStreamEvent::Progress(n));
            },
        );
        let elapsed_ms = started.elapsed().as_millis();
        let final_event = match result {
            Ok(inspect) => {
                crate::log_info!(
                    "tar_inspect (stream) ok: archive={path_for_worker} files={} unpacked={} elapsed_ms={elapsed_ms}",
                    inspect.file_count,
                    inspect.total_uncompressed,
                );
                InspectStreamEvent::Done(Box::new(inspect))
            }
            Err(e) => {
                let err = format!("{e:#}");
                crate::log_warn!(
                    "tar_inspect (stream) failed: archive={path_for_worker} elapsed_ms={elapsed_ms} err={err}"
                );
                InspectStreamEvent::Error(err)
            }
        };
        let _ = tx.blocking_send(final_event);
    });
    let stream = ReceiverStream::new(rx).map(|event| {
        let sse_event = match event {
            InspectStreamEvent::Progress(n) => Event::default()
                .event("progress")
                .data(serde_json::json!({ "entries_seen": n }).to_string()),
            InspectStreamEvent::Done(inspect) => Event::default()
                .event("done")
                .data(serde_json::to_string(&*inspect).unwrap_or_else(|_| "{}".to_string())),
            InspectStreamEvent::Error(err) => Event::default()
                .event("error")
                .data(serde_json::json!({ "error": err }).to_string()),
        };
        Ok::<_, std::convert::Infallible>(sse_event)
    });
    Sse::new(stream).keep_alive(
        KeepAlive::new()
            .interval(std::time::Duration::from_secs(1))
            .text("heartbeat"),
    )
}

/// POST /api/transfer/tar — upload a tar or `.zst`, unpacked. The plan comes from the cached
/// listing when there is one; otherwise the job lists the archive first and fills in its total.
async fn transfer_tar_handler(
    State(state): State<AppState>,
    Json(req): Json<TransferTarReq>,
) -> impl IntoResponse {
    let Some(addr) = required_console_addr(req.addr) else {
        return missing_console_addr();
    };
    // macOS folder access (#1022): a source waiting on its dialog, or refused, is said now.
    if let Some(refusal) = source_access_refusal(vec![req.archive_path.clone()]).await {
        return refusal;
    }
    // Counted busy from here, before any await: a stop or removal of the helper running
    // now refuses this, and one that starts later sees this job (helper_stop::try_enter).
    let Some(busy) = helper_stop::try_enter_at(&addr, &[&req.dest_root]) else {
        return helper_stop::stopping_refusal();
    };
    // Our own write there: the folder sizes it touches are no longer right (#974).
    folder_sizes::changed(&addr, &[&req.dest_root]);
    // Read until the upload ends: an unpack that frees this archive as it goes
    // (`archive_free`) is refused meanwhile, and this upload while one runs.
    let reading =
        match crate::image_edit_in_place::Reading::take(std::path::Path::new(&req.archive_path)) {
            Ok(r) => r,
            Err(why) => return json_err(StatusCode::CONFLICT, why).into_response(),
        };
    let caller_supplied_tx_id = req.tx_id.is_some();
    let tx_id = match parse_or_random_tx_id(req.tx_id.as_deref()) {
        Ok(id) => id,
        Err(e) => return json_err(StatusCode::BAD_REQUEST, e.to_string()).into_response(),
    };
    let archive = std::path::PathBuf::from(&req.archive_path);
    if ps5upload_core::tar_archive::stream_kind(&archive).is_none() {
        return json_err(
            StatusCode::BAD_REQUEST,
            format!(
                "not a tar or .zst archive (.tar, .tar.zst, .tzst, .tar.gz, .tgz, .tar.xz, .txz, \
                 .tar.bz2, .tbz2, .tbz, .zst): {}",
                req.archive_path
            ),
        )
        .into_response();
    }
    // Off the reactor: the archive may sit on a slow share.
    let planned = {
        let archive = archive.clone();
        let excludes = req.excludes.clone();
        tokio::task::spawn_blocking(move || {
            archive.is_file().then(|| {
                ps5upload_core::tar_archive::cached_layout(&archive)
                    .map(|l| ps5upload_core::tar_archive::tar_plan(&l, &excludes))
                    .unwrap_or_default()
            })
        })
        .await
        .ok()
        .flatten()
    };
    let Some((total_bytes, preview)) = planned else {
        return json_err(
            StatusCode::BAD_REQUEST,
            format!("no such archive: {}", req.archive_path),
        )
        .into_response();
    };
    let listed = !preview.is_empty();
    let files: Vec<PlannedFile> = preview
        .into_iter()
        .map(|(rel_path, size)| PlannedFile { rel_path, size })
        .collect();
    let files_sent_count = files.len() as u64;

    let job_id = Uuid::new_v4();
    telemetry::tag(job_id, "tar");
    telemetry::set_drive(job_id, &req.dest_root);
    mesh_api::note_job(job_id, &addr, "Upload", &req.dest_root);
    let started_at_ms = now_ms();
    crate::log_info!(
        "transfer_tar: job={job_id} addr={addr} archive={} dest_root={} resume={} listed={listed} files={} bytes={total_bytes}",
        req.archive_path,
        req.dest_root,
        caller_supplied_tx_id,
        files_sent_count
    );
    let progress = Arc::new(AtomicU64::new(0));
    let progress_files = Arc::new(AtomicU64::new(0));
    let progress_files_finalized = Arc::new(AtomicU64::new(0));
    let progress_bytes_finalized = Arc::new(AtomicU64::new(0));
    // Filled in by the transfer once it has listed the archive (when the plan had no listing).
    let listed_total = Arc::new(AtomicU64::new(total_bytes));
    let ctx = TickerContext {
        started_at_ms,
        total_bytes,
        dynamic_total_bytes: Some(Arc::clone(&listed_total)),
        skipped_files: 0,
        skipped_bytes: 0,
    };
    set_job(
        &state.jobs,
        &state.events_tx,
        job_id,
        JobState::Running {
            stage: None,
            started_at_ms,
            bytes_sent: 0,
            total_bytes,
            files: files.into(),
            skipped_files: 0,
            skipped_bytes: 0,
            files_processing: 0,
            files_finalized: 0,
            files_finalizing_total: 0,
            bytes_finalized: 0,
        },
    );

    let jobs = Arc::clone(&state.jobs);
    let events_tx = state.events_tx.clone();
    let stop_ticker = spawn_progress_ticker(
        Arc::clone(&jobs),
        events_tx.clone(),
        job_id,
        ctx,
        Arc::clone(&progress),
        Arc::clone(&progress_files),
        Arc::clone(&progress_files_finalized),
        Arc::clone(&progress_bytes_finalized),
    );

    // Registered before the task so a cancel that arrives before the transfer starts is kept.
    let cancel = register_transfer_cancel(job_id);
    tokio::task::spawn_blocking(move || {
        // Marks the console busy for the job: a helper stop is refused meanwhile.
        let _busy = busy;
        let _reading = reading;
        let _stop_guard = TickerStopGuard::new(stop_ticker);
        let mut fail_guard =
            JobFailOnDropGuard::new(Arc::clone(&jobs), events_tx.clone(), job_id, started_at_ms);
        if fail_job_unless_console_ready(&jobs, &events_tx, job_id, started_at_ms, &addr) {
            fail_guard.mark_succeeded();
            return;
        }
        let mut cfg = make_transfer_config(&addr);
        cfg.cancel = Some(cancel);
        cfg.excludes = req.excludes;
        cfg.progress_total = Some(Arc::clone(&listed_total));
        cfg.progress_bytes = Some(Arc::clone(&progress));
        cfg.progress_files = Some(Arc::clone(&progress_files));
        cfg.progress_files_finalized = Some(Arc::clone(&progress_files_finalized));
        cfg.progress_bytes_finalized = Some(Arc::clone(&progress_bytes_finalized));
        attach_live_notes(&mut cfg, job_id);
        apply_per_request_bandwidth(&mut cfg, req.bandwidth_cap_mbps);
        let mut planned_files = files_sent_count;
        // Not listed yet: list it here (the "listing" phase), so the job's file list and total
        // appear before the first byte is sent. The upload then reads the listing from the cache.
        if !listed {
            let listing = ps5upload_core::tar_archive::tar_layout_watched(
                &archive,
                ps5upload_core::tar_archive::TarWatch {
                    cancel: cfg.cancel.as_deref(),
                    live: cfg.progress_live.as_deref(),
                    on_files: None,
                },
            );
            match listing {
                Ok(layout) => {
                    let (total, plan) =
                        ps5upload_core::tar_archive::tar_plan(&layout, &cfg.excludes);
                    crate::log_info!(
                        "transfer_tar listed: job={job_id} codec={} files={} bytes={total} links_left_out={} special_left_out={}",
                        layout.codec.name(),
                        plan.len(),
                        layout.links,
                        layout.special,
                    );
                    planned_files = plan.len() as u64;
                    listed_total.store(total, Ordering::Release);
                    let mut map = jobs.lock().unwrap_or_else(|p| p.into_inner());
                    if let Some(JobState::Running {
                        files, total_bytes, ..
                    }) = map.get_mut(&job_id)
                    {
                        *files = Arc::new(
                            plan.into_iter()
                                .map(|(rel_path, size)| PlannedFile { rel_path, size })
                                .collect(),
                        );
                        *total_bytes = total;
                    }
                }
                Err(e) => {
                    crate::log_warn!("transfer_tar listing failed: job={job_id} err={e:#}");
                    let e = ps5upload_ava1::upload::tar_open_error(e, &archive);
                    publish_transfer_end(&jobs, &events_tx, job_id, started_at_ms, Err(e), 0);
                    fail_guard.mark_succeeded();
                    return;
                }
            }
        }
        let result = ps5upload_ava1::upload::upload_tar(&cfg, tx_id, &req.dest_root, &archive);
        publish_transfer_end(
            &jobs,
            &events_tx,
            job_id,
            started_at_ms,
            result,
            planned_files,
        );
        fail_guard.mark_succeeded();
    });

    (
        StatusCode::ACCEPTED,
        Json(JobCreated {
            job_id: job_id.to_string(),
        }),
    )
        .into_response()
}

/// POST /api/rar/inspect — desktop only. Counts + uncompressed size of a
/// `.rar` (multi-volume opens from the first part; `password` for encrypted). Without a
/// `password`, a saved one that opens the archive is used (`/api/archive-passwords`).
#[cfg(not(any(target_os = "android", target_os = "ios")))]
async fn rar_inspect_handler(
    saved: SavedPasswords,
    Json(req): Json<RarInspectReq>,
) -> impl IntoResponse {
    let p = req.archive_path.clone();
    let pw = req.password.clone();
    let r = tokio::task::spawn_blocking(move || {
        let pw = saved_rar_password(&saved, &p, pw);
        ps5upload_core::transfer::inspect_rar(std::path::Path::new(&p), pw.as_deref())
    })
    .await;
    match r {
        Ok(Ok(v)) => (StatusCode::OK, Json(v)).into_response(),
        Ok(Err(e)) => json_err(StatusCode::BAD_REQUEST, format!("{e:#}")).into_response(),
        Err(e) => json_err(
            StatusCode::INTERNAL_SERVER_ERROR,
            format!("rar inspect task: {e}"),
        )
        .into_response(),
    }
}

#[cfg(any(target_os = "android", target_os = "ios"))]
async fn rar_inspect_handler() -> impl IntoResponse {
    json_err(
        StatusCode::NOT_IMPLEMENTED,
        "RAR is not supported on this build",
    )
    .into_response()
}

/// POST /api/transfer/rar — desktop only. Host-extract the `.rar` (any volume
/// set, optional password) to a temp dir, then stream the tree to the PS5 via
/// the directory transfer. Mirrors `transfer_7z_handler`'s job model. Without a `password`, a
/// saved one that opens the archive is used (`/api/archive-passwords`).
#[cfg(not(any(target_os = "android", target_os = "ios")))]
async fn transfer_rar_handler(
    State(state): State<AppState>,
    saved: SavedPasswords,
    Json(mut req): Json<TransferRarReq>,
) -> impl IntoResponse {
    let Some(addr) = required_console_addr(req.addr) else {
        return missing_console_addr();
    };
    // macOS folder access (#1022): a source waiting on its dialog, or refused, is said now.
    if let Some(refusal) = source_access_refusal(vec![req.archive_path.clone()]).await {
        return refusal;
    }
    // Counted busy from here, before any await: a stop or removal of the helper running
    // now refuses this, and one that starts later sees this job (helper_stop::try_enter).
    let Some(busy) = helper_stop::try_enter_at(&addr, &[&req.dest_root]) else {
        return helper_stop::stopping_refusal();
    };
    // Our own write there: the folder sizes it touches are no longer right (#974).
    folder_sizes::changed(&addr, &[&req.dest_root]);
    // Read until the upload ends: an unpack that frees this archive as it goes
    // (`archive_free`) is refused meanwhile, and this upload while one runs.
    let reading =
        match crate::image_edit_in_place::Reading::take(std::path::Path::new(&req.archive_path)) {
            Ok(r) => r,
            Err(why) => return json_err(StatusCode::CONFLICT, why).into_response(),
        };
    let caller_supplied_tx_id = req.tx_id.is_some();
    let tx_id = match parse_or_random_tx_id(req.tx_id.as_deref()) {
        Ok(id) => id,
        Err(e) => return json_err(StatusCode::BAD_REQUEST, e.to_string()).into_response(),
    };

    // Plan: list entries (names + sizes) without extracting.
    let (total_bytes, preview) = {
        let archive_path = req.archive_path.clone();
        let excludes = req.excludes.clone();
        let pw = req.password.take();
        let planned = tokio::task::spawn_blocking(move || {
            // The password the upload goes on with as well: the one given, or a saved one.
            let pw = saved_rar_password(&saved, &archive_path, pw);
            let plan = ps5upload_core::transfer::rar_plan_preview(
                std::path::Path::new(&archive_path),
                pw.as_deref(),
                &excludes,
            );
            (plan, pw)
        })
        .await;
        let planned = planned.map(|(plan, pw)| {
            req.password = pw;
            plan
        });
        match planned {
            Ok(Ok(v)) => v,
            Ok(Err(e)) => {
                crate::log_warn!(
                    "transfer_rar plan failed: archive={} err={e:#}",
                    req.archive_path
                );
                return json_err(StatusCode::BAD_REQUEST, e.to_string()).into_response();
            }
            Err(e) => {
                return json_err(
                    StatusCode::INTERNAL_SERVER_ERROR,
                    format!("rar planning task panicked/cancelled: {e}"),
                )
                .into_response()
            }
        }
    };
    let files: Vec<PlannedFile> = preview
        .into_iter()
        .map(|(rel_path, size)| PlannedFile { rel_path, size })
        .collect();
    let files_sent_count = files.len() as u64;

    let job_id = Uuid::new_v4();
    telemetry::tag(job_id, "rar");
    telemetry::set_drive(job_id, &req.dest_root);
    mesh_api::note_job(job_id, &addr, "Upload", &req.dest_root);
    let started_at_ms = now_ms();
    crate::log_info!(
        "transfer_rar: job={job_id} addr={addr} archive={} dest_root={} resume={} files={} bytes={total_bytes}",
        req.archive_path,
        req.dest_root,
        caller_supplied_tx_id,
        files_sent_count
    );
    let progress = Arc::new(AtomicU64::new(0));
    let progress_files = Arc::new(AtomicU64::new(0));
    let progress_files_finalized = Arc::new(AtomicU64::new(0));
    let progress_bytes_finalized = Arc::new(AtomicU64::new(0));
    // The plan leaves out entries whose headers give no size; the transfer stores the measured
    // total here once it has decoded them.
    let measured_total = Arc::new(AtomicU64::new(total_bytes));
    let ctx = TickerContext {
        started_at_ms,
        total_bytes,
        dynamic_total_bytes: Some(Arc::clone(&measured_total)),
        skipped_files: 0,
        skipped_bytes: 0,
    };
    set_job(
        &state.jobs,
        &state.events_tx,
        job_id,
        JobState::Running {
            stage: None,
            started_at_ms,
            bytes_sent: 0,
            total_bytes,
            files: files.into(),
            skipped_files: 0,
            skipped_bytes: 0,
            files_processing: 0,
            files_finalized: 0,
            files_finalizing_total: 0,
            bytes_finalized: 0,
        },
    );

    let jobs = Arc::clone(&state.jobs);
    let events_tx = state.events_tx.clone();
    let stop_ticker = spawn_progress_ticker(
        Arc::clone(&jobs),
        events_tx.clone(),
        job_id,
        ctx,
        Arc::clone(&progress),
        Arc::clone(&progress_files),
        Arc::clone(&progress_files_finalized),
        Arc::clone(&progress_bytes_finalized),
    );

    // Registered before the task so a cancel that arrives before the transfer starts is kept.
    let cancel = register_transfer_cancel(job_id);
    tokio::task::spawn_blocking(move || {
        // Marks the console busy for the job: a helper stop is refused meanwhile.
        let _busy = busy;
        let _reading = reading;
        let _stop_guard = TickerStopGuard::new(stop_ticker);
        let mut fail_guard =
            JobFailOnDropGuard::new(Arc::clone(&jobs), events_tx.clone(), job_id, started_at_ms);
        if fail_job_unless_console_ready(&jobs, &events_tx, job_id, started_at_ms, &addr) {
            fail_guard.mark_succeeded();
            return;
        }
        let mut cfg = make_transfer_config(&addr);
        // The flag registered before the task: the core checks it at every shard boundary.
        cfg.cancel = Some(cancel);
        cfg.excludes = req.excludes;
        cfg.progress_total = Some(measured_total);
        cfg.progress_bytes = Some(Arc::clone(&progress));
        cfg.progress_files = Some(Arc::clone(&progress_files));
        cfg.progress_files_finalized = Some(Arc::clone(&progress_files_finalized));
        cfg.progress_bytes_finalized = Some(Arc::clone(&progress_bytes_finalized));
        attach_live_notes(&mut cfg, job_id);
        apply_per_request_bandwidth(&mut cfg, req.bandwidth_cap_mbps);
        // The password stays in this request for the job's lifetime and is never logged;
        // resume passes reuse it from the RarSource. An archive AVA1 cannot read is a failure
        // with its own reason: there is no other transport to hand it to.
        let result = ps5upload_ava1::upload::upload_rar(
            &cfg,
            tx_id,
            &req.dest_root,
            std::path::Path::new(&req.archive_path),
            req.password.as_deref(),
        )
        .map_err(|e| {
            if e.downcast_ref::<ps5upload_ava1::upload::RarUnsupported>()
                .is_some()
            {
                anyhow::Error::from(ps5upload_ava1::upload::UploadFailure {
                    reason: "rar_unsupported".into(),
                    detail: format!("{e}"),
                })
            } else {
                e
            }
        });
        publish_transfer_end(
            &jobs,
            &events_tx,
            job_id,
            started_at_ms,
            result,
            files_sent_count,
        );
        fail_guard.mark_succeeded();
    });

    (
        StatusCode::ACCEPTED,
        Json(JobCreated {
            job_id: job_id.to_string(),
        }),
    )
        .into_response()
}

#[cfg(any(target_os = "android", target_os = "ios"))]
async fn transfer_rar_handler() -> impl IntoResponse {
    json_err(
        StatusCode::NOT_IMPLEMENTED,
        "RAR is not supported on this build",
    )
    .into_response()
}

/// POST /api/rar/packages — the `.pkg` entries of a ZIP, 7z or RAR (any folder depth), from
/// the headers alone, so several packages in one archive can be found before anything is
/// unpacked (R6, #370). `PKG_ALLOW` is the same allow-list the unpack passes as `excludes`, so
/// what is listed here is exactly what `/api/transfer/rar` will send (with `!*.fpkg` and
/// `!*.pkg.#`, the later files of a package in parts, beside it). On a phone only RAR is
/// refused: ZIP and 7z are pure Rust and their unpack routes exist there. A RAR without a
/// `password` is opened with a saved one that fits (`/api/archive-passwords`).
async fn rar_packages_handler(
    saved: SavedPasswords,
    Json(req): Json<RarPackagesReq>,
) -> impl IntoResponse {
    let p = req.archive_path.clone();
    let pw = req.password.clone();
    let r = tokio::task::spawn_blocking(move || {
        let pw = saved_rar_password(&saved, &p, pw);
        let files = archive_package_entries(&p, pw.as_deref())?;
        // A ZIP's packages also say what they are (#969): cheap to read there, not in a 7z or RAR.
        let briefs = if archive_kind_of(&p) == Some(ArchiveKind::Zip) {
            let wanted: Vec<String> = files.iter().map(|(path, _)| path.clone()).collect();
            archive_choose::zip_package_briefs(std::path::Path::new(&p), &wanted)
        } else {
            Default::default()
        };
        anyhow::Ok((files, briefs))
    })
    .await;
    match r {
        Ok(Ok((files, briefs))) => {
            let mut packages: Vec<serde_json::Value> = files
                .iter()
                .map(|(path, size)| match briefs.get(path) {
                    Some(info) => serde_json::json!({ "path": path, "size": size, "info": info }),
                    None => serde_json::json!({ "path": path, "size": size }),
                })
                .collect();
            packages.sort_by(|a, b| a["path"].as_str().cmp(&b["path"].as_str()));
            (
                StatusCode::OK,
                Json(serde_json::json!({ "packages": packages, "allow": RAR_PKG_ALLOW })),
            )
                .into_response()
        }
        Ok(Err(e)) => json_err(StatusCode::BAD_REQUEST, format!("{e:#}")).into_response(),
        Err(e) => json_err(
            StatusCode::INTERNAL_SERVER_ERROR,
            format!("rar packages task: {e}"),
        )
        .into_response(),
    }
}

/// `/api/archive/entries` request.
#[derive(Deserialize)]
struct ArchiveEntriesReq {
    archive_path: String,
    /// RAR only.
    #[serde(default)]
    password: Option<String>,
}

/// POST /api/archive/entries — what a ZIP, 7z, RAR or tar holds, as the rows "Choose files"
/// ticks (#969): each package, each folder that holds no package, each loose file beside a
/// package. Read from the listing alone; a ZIP's packages also have their headers read. The
/// ticked rows go back as `=path` entries in the transfer's `excludes`. A RAR without a
/// `password` is opened with a saved one that fits (`/api/archive-passwords`).
async fn archive_entries_handler(
    saved: SavedPasswords,
    Json(req): Json<ArchiveEntriesReq>,
) -> impl IntoResponse {
    let p = req.archive_path.clone();
    let pw = req.password.clone();
    let r = tokio::task::spawn_blocking(move || {
        let pw = saved_rar_password(&saved, &p, pw);
        archive_choose::archive_entries(&p, pw.as_deref())
    })
    .await;
    match r {
        Ok(Ok(entries)) => (StatusCode::OK, Json(entries)).into_response(),
        Ok(Err(e)) => json_err(StatusCode::BAD_REQUEST, format!("{e:#}")).into_response(),
        Err(e) => json_err(
            StatusCode::INTERNAL_SERVER_ERROR,
            format!("archive entries task: {e}"),
        )
        .into_response(),
    }
}

/// The saved archive passwords, where the app's routes are given them (the engine's own router;
/// a router put together without them works as before).
type SavedPasswords = Option<axum::Extension<archive_passwords::Saved>>;

/// The password a route opens the RAR at `path` with: the one it was given, else a saved one
/// that opens it (#1436). Reads the archive when something is saved: off the reactor.
fn saved_rar_password(saved: &SavedPasswords, path: &str, given: Option<String>) -> Option<String> {
    archive_passwords::for_route(saved.as_ref().map(|s| &s.0), path, given)
}

/// The exclude entry that keeps only packages (see `ps5upload_core::excludes`).
const RAR_PKG_ALLOW: &str = "!*.pkg";
/// The same for a package named `.fpkg` (the name a converted package can carry).
const RAR_FPKG_ALLOW: &str = "!*.fpkg";
/// The later files of a package in parts that are named after it: `Game.pkg.0`, `Game.pkg.1`…
/// and `Game.pkg.002`… They are unpacked beside their first file, and go in with it.
const RAR_PART_ALLOW: &str = ps5upload_core::excludes::PKG_PARTS_ALLOW;

/// Which archive reader a path's name asks for. A split RAR is recognised by any of its
/// parts' names; a `.7z.001` style split 7z is not supported and is not claimed here.
#[derive(Debug, PartialEq, Eq, Clone, Copy)]
enum ArchiveKind {
    Zip,
    SevenZ,
    Rar,
}

fn archive_kind_of(path: &str) -> Option<ArchiveKind> {
    let lower = path.to_ascii_lowercase();
    if lower.ends_with(".zip") {
        Some(ArchiveKind::Zip)
    } else if lower.ends_with(".7z") {
        Some(ArchiveKind::SevenZ)
    } else if lower.ends_with(".rar") {
        Some(ArchiveKind::Rar)
    } else {
        None
    }
}

/// The `.pkg` files inside a ZIP, 7z or RAR (path inside the archive, unpacked size), read
/// from the archive's listing without unpacking anything, with the later files of a package in
/// parts (`Game.pkg.0`, `Game.pkg.002`…): they are no packages, and whoever installs puts them
/// with their first file, as with `Game_1.pkg`. `password` only applies to RAR: the ZIP and 7z
/// readers here do not decrypt.
fn archive_package_entries(
    path: &str,
    password: Option<&str>,
) -> anyhow::Result<Vec<(String, u64)>> {
    let allow = [RAR_PKG_ALLOW, RAR_FPKG_ALLOW, RAR_PART_ALLOW].map(str::to_string);
    let p = std::path::Path::new(path);
    match archive_kind_of(path) {
        Some(ArchiveKind::Zip) => Ok(ps5upload_core::transfer::zip_plan_preview(p, &allow)?.1),
        Some(ArchiveKind::SevenZ) => {
            Ok(ps5upload_core::transfer::sevenz_plan_preview(p, &allow)?.1)
        }
        #[cfg(not(any(target_os = "android", target_os = "ios")))]
        Some(ArchiveKind::Rar) => {
            Ok(ps5upload_core::transfer::rar_layout(p, password, &allow)?.files)
        }
        #[cfg(any(target_os = "android", target_os = "ios"))]
        Some(ArchiveKind::Rar) => {
            let _ = password;
            anyhow::bail!("RAR is not supported on this build")
        }
        None => anyhow::bail!("not a .zip, .7z or .rar archive: {path}"),
    }
}

/// POST /api/link/probe — what a link actually serves: a package, some other
/// real file, or something that is not a download (R4, #368). Decided from the response, not
/// the URL's spelling.
async fn link_probe_handler(Json(req): Json<LinkProbeReq>) -> impl IntoResponse {
    let url = req.url.trim().to_string();
    if !valid_link_url(&url) {
        return json_err(
            StatusCode::BAD_REQUEST,
            "url must be an http(s) link with no fragment or control characters",
        )
        .into_response();
    }
    let insecure = req.insecure_tls;
    match tokio::task::spawn_blocking(move || link::probe(&url, insecure)).await {
        Ok(Ok(c)) => (StatusCode::OK, Json(c)).into_response(),
        Ok(Err(e)) => json_err(StatusCode::BAD_GATEWAY, e).into_response(),
        Err(e) => json_err(
            StatusCode::INTERNAL_SERVER_ERROR,
            format!("link probe task: {e}"),
        )
        .into_response(),
    }
}

pub(crate) fn valid_link_url(url: &str) -> bool {
    url.len() <= 4093
        && !url.bytes().any(|b| b < 0x20 || b == 0x7f)
        && !url.contains('#')
        && url.parse::<axum::http::Uri>().ok().is_some_and(|u| {
            matches!(u.scheme_str(), Some("http" | "https"))
                && u.host().is_some_and(|h| !h.is_empty())
        })
}

/// POST /api/link/download — download-only (R4, #368): the engine's ranged
/// fetcher is the AVA1 source, so the link streams to a console folder with nothing staged on
/// this computer. The link is probed AGAIN here and refused unless it is a real file
/// download; the client's earlier probe is a convenience, never the authority.
async fn link_download_handler(
    State(state): State<AppState>,
    Json(req): Json<LinkDownloadReq>,
) -> impl IntoResponse {
    let url = req.url.trim().to_string();
    if !valid_link_url(&url) {
        return json_err(
            StatusCode::BAD_REQUEST,
            "url must be an http(s) link with no fragment or control characters",
        )
        .into_response();
    }
    let dest_dir = match link::valid_console_dir(&req.dest_dir) {
        Ok(d) => d,
        Err(e) => return json_err(StatusCode::BAD_REQUEST, e).into_response(),
    };
    let Some(addr) = required_console_addr(req.addr) else {
        return missing_console_addr();
    };
    // Counted busy from here, before any await: a stop or removal of the helper running
    // now refuses this, and one that starts later sees this job (helper_stop::try_enter).
    let Some(busy) = helper_stop::try_enter_at(&addr, &[&req.dest_dir]) else {
        return helper_stop::stopping_refusal();
    };
    // Our own write there: the folder sizes it touches are no longer right (#974).
    folder_sizes::changed(&addr, &[&req.dest_dir]);
    let tx_id = match parse_or_random_tx_id(req.tx_id.as_deref()) {
        Ok(id) => id,
        Err(e) => return json_err(StatusCode::BAD_REQUEST, e.to_string()).into_response(),
    };
    let insecure = req.insecure_tls;
    let probe_url = url.clone();
    let class = match tokio::task::spawn_blocking(move || link::probe(&probe_url, insecure)).await {
        Ok(Ok(c)) => c,
        Ok(Err(e)) => return json_err(StatusCode::BAD_GATEWAY, e).into_response(),
        Err(e) => {
            return json_err(
                StatusCode::INTERNAL_SERVER_ERROR,
                format!("link probe task: {e}"),
            )
            .into_response()
        }
    };
    if class.kind == link::LinkKind::Refused {
        let msg = class.message.clone().unwrap_or_default();
        return (
            StatusCode::UNPROCESSABLE_ENTITY,
            Json(serde_json::json!({
                "error": msg,
                "reason": class.reason,
            })),
        )
            .into_response();
    }
    let Some(total) = class.total_size.filter(|t| *t > 0) else {
        return json_err(
            StatusCode::UNPROCESSABLE_ENTITY,
            "the server did not say how big the file is, so it cannot be streamed to the console",
        )
        .into_response();
    };
    // Without byte ranges the file is read in order on one connection (`WholeLinkSource`).
    let ranges = class.ranges;
    let validators = class.validators.clone();
    // An .lz4 link is unpacked on the way: the console gets the image, not the .lz4.
    let lz4 = class.lz4.clone().filter(|_| req.unpack);
    let packed = total;
    let (default_name, total) = match &lz4 {
        Some(info) => match (info.unpacked_size, &info.unsupported) {
            (Some(n), None) if n > 0 => (info.unpacked_name.clone(), n),
            (_, why) => {
                return (
                    StatusCode::UNPROCESSABLE_ENTITY,
                    Json(serde_json::json!({
                        "error": why.clone().unwrap_or_else(|| "this .lz4 cannot be unpacked on the way".into()),
                        "reason": "lz4_not_streamable",
                    })),
                )
                    .into_response();
            }
        },
        None => (class.filename.clone(), total),
    };
    let name = req
        .file_name
        .as_deref()
        .map(link::sanitize_name)
        .filter(|n| !n.is_empty())
        .unwrap_or(default_name);
    let dest_path = format!("{dest_dir}/{name}");

    let job_id = Uuid::new_v4();
    telemetry::tag(job_id, "link_download");
    telemetry::set_drive(job_id, &dest_dir);
    mesh_api::note_job(job_id, &addr, "Upload", &dest_dir);
    let started_at_ms = now_ms();
    // The host only: a link can carry a signed token in its path or query.
    let host = url
        .parse::<axum::http::Uri>()
        .ok()
        .and_then(|u| u.host().map(str::to_string))
        .unwrap_or_default();
    crate::log_info!(
        "link_download: job={job_id} addr={addr} host={host} dest={dest_path} bytes={total} ranges={ranges}{}",
        if lz4.is_some() {
            format!(" lz4_packed={packed}")
        } else {
            String::new()
        }
    );
    let progress = Arc::new(AtomicU64::new(0));
    let progress_files = Arc::new(AtomicU64::new(0));
    let progress_files_finalized = Arc::new(AtomicU64::new(0));
    let progress_bytes_finalized = Arc::new(AtomicU64::new(0));
    let ctx = TickerContext {
        started_at_ms,
        total_bytes: total,
        dynamic_total_bytes: None,
        skipped_files: 0,
        skipped_bytes: 0,
    };
    set_job(
        &state.jobs,
        &state.events_tx,
        job_id,
        JobState::Running {
            stage: None,
            started_at_ms,
            bytes_sent: 0,
            total_bytes: total,
            files: vec![PlannedFile {
                rel_path: name.clone(),
                size: total,
            }]
            .into(),
            skipped_files: 0,
            skipped_bytes: 0,
            files_processing: 0,
            files_finalized: 0,
            files_finalizing_total: 0,
            bytes_finalized: 0,
        },
    );
    let jobs = Arc::clone(&state.jobs);
    let events_tx = state.events_tx.clone();
    let stop_ticker = spawn_progress_ticker(
        Arc::clone(&jobs),
        events_tx.clone(),
        job_id,
        ctx,
        Arc::clone(&progress),
        Arc::clone(&progress_files),
        Arc::clone(&progress_files_finalized),
        Arc::clone(&progress_bytes_finalized),
    );

    // Registered before the task so a cancel that arrives before the transfer starts is kept.
    let cancel = register_transfer_cancel(job_id);
    tokio::task::spawn_blocking(move || {
        // Marks the console busy for the job: a helper stop is refused meanwhile.
        let _busy = busy;
        let _stop_guard = TickerStopGuard::new(stop_ticker);
        let mut fail_guard =
            JobFailOnDropGuard::new(Arc::clone(&jobs), events_tx.clone(), job_id, started_at_ms);
        if fail_job_unless_console_ready(&jobs, &events_tx, job_id, started_at_ms, &addr) {
            fail_guard.mark_succeeded();
            return;
        }
        let mut cfg = make_transfer_config(&addr);
        cfg.cancel = Some(cancel);
        cfg.progress_bytes = Some(Arc::clone(&progress));
        cfg.progress_files = Some(Arc::clone(&progress_files));
        cfg.progress_files_finalized = Some(Arc::clone(&progress_files_finalized));
        cfg.progress_bytes_finalized = Some(Arc::clone(&progress_bytes_finalized));
        attach_live_notes(&mut cfg, job_id);
        apply_per_request_bandwidth(&mut cfg, req.bandwidth_cap_mbps);
        let stop = cfg.cancel.clone();
        let remote = Arc::new(
            crate::remote_pkg::RemoteSource::new_with_options(url.clone(), packed, insecure)
                .with_validators(validators)
                // A cancel also ends a fetch that is waiting out the host's 429/503.
                .with_stop(move || stop.as_ref().is_some_and(|c| c.load(Ordering::Relaxed))),
        );
        // A plain file is read at any offset (resume continues where the console stopped); an
        // .lz4 is decoded forward on one thread and its decoded bytes are what is sent.
        let (source, seq): (
            Arc<dyn ava1::source::Source>,
            Option<Arc<dyn ava1::seq::SeqSource>>,
        ) = if !ranges {
            let s = Arc::new(link::WholeLinkSource::new(
                url,
                insecure,
                name.clone(),
                total,
            ));
            (s.clone(), Some(s))
        } else if lz4.is_some() {
            let s = Arc::new(
                link_lz4::Lz4LinkSource::new(remote, packed, name.clone(), total)
                    .pad_short(lz4.as_ref().is_some_and(|i| i.size_from_image)),
            );
            (s.clone(), Some(s))
        } else {
            (
                Arc::new(link::LinkSource::new(remote, name.clone(), total)),
                None,
            )
        };
        let result = ava1::manifest::single(source.as_ref(), &name)
            .map_err(anyhow::Error::from)
            .and_then(|manifest| {
                // `dest` is the full path: JF_SINGLE_FILE writes `<dest>.ava-part` and
                // renames it (the same contract `upload_file_in` follows).
                // The console ends a job whose sender delivers nothing for a while
                // (ERR_STALLED). For a file on disk that means a wedged read; for a link
                // it is an ordinary slow host: the first byte is only handed over once a
                // whole download window has arrived. The download keeps running here in
                // the meantime and the console keeps the job, so open it again and carry
                // on, until the host has delivered nothing durable for too long.
                let mut moved_at = std::time::Instant::now();
                let mut durable_seen = progress_bytes_finalized.load(Ordering::Relaxed);
                loop {
                    let mut opts = ava1::send::SendOptions::upload(&dest_path);
                    opts.flags = ps5upload_ava1::gen::JF_SINGLE_FILE;
                    opts.seq = seq.clone();
                    let r = ps5upload_ava1::upload::upload_with(
                        &cfg.addr,
                        tx_id,
                        manifest.clone(),
                        source.clone(),
                        opts,
                        &cfg,
                    );
                    let durable = progress_bytes_finalized.load(Ordering::Relaxed);
                    let cancelled = cfg
                        .cancel
                        .as_ref()
                        .is_some_and(|c| c.load(Ordering::Relaxed));
                    if durable > durable_seen {
                        durable_seen = durable;
                        moved_at = std::time::Instant::now();
                    }
                    let quiet = moved_at.elapsed();
                    match link_stall_verdict(&r, cancelled, quiet) {
                        LinkStall::Retry => {
                            crate::log_info!(
                                "link_download: job={job_id} the host delivered no data in time ({} of {} s without any); reopening the job",
                                quiet.as_secs(),
                                LINK_QUIET_MAX.as_secs()
                            );
                            std::thread::sleep(std::time::Duration::from_secs(1));
                        }
                        LinkStall::Done => break r,
                    }
                }
            });
        publish_transfer_end(&jobs, &events_tx, job_id, started_at_ms, result, 1);
        fail_guard.mark_succeeded();
    });

    (
        StatusCode::ACCEPTED,
        Json(JobCreated {
            job_id: job_id.to_string(),
        }),
    )
        .into_response()
}

/// Registers the files of a list as read by a running job. A long list goes by its files'
/// folders, and past that it is left out: one entry a file, each looked up on the disk, would
/// hold up a list of a hundred thousand.
fn read_until_sent<'a>(
    files: impl Iterator<Item = &'a str>,
) -> Result<Vec<image_edit_in_place::Reading>, String> {
    const MOST: usize = 256;
    let files: std::collections::BTreeSet<&std::path::Path> =
        files.map(std::path::Path::new).collect();
    let read = if files.len() <= MOST {
        files
    } else {
        files.into_iter().filter_map(|f| f.parent()).collect()
    };
    if read.len() > MOST {
        return Ok(Vec::new());
    }
    read.into_iter()
        .map(image_edit_in_place::Reading::take)
        .collect()
}

/// Every place a file list writes to: its folder, and each file it puts somewhere else by an
/// absolute path of its own.
fn file_list_paths(req: &TransferFileListReq) -> Vec<&str> {
    let root = req.dest_root.trim_end_matches('/');
    let below = |d: &str| d.strip_prefix(root).is_some_and(|r| r.starts_with('/'));
    std::iter::once(req.dest_root.as_str())
        .chain(
            req.files
                .iter()
                .map(|f| f.dest.as_str())
                .filter(|d| d.starts_with('/') && !below(d)),
        )
        .collect()
}

/// POST /api/transfer/file-list
async fn transfer_file_list_handler(
    State(state): State<AppState>,
    Json(req): Json<TransferFileListReq>,
) -> impl IntoResponse {
    if req.files.is_empty() {
        return json_err(StatusCode::BAD_REQUEST, "files list is empty").into_response();
    }
    let Some(addr) = required_console_addr(req.addr.clone()) else {
        return missing_console_addr();
    };
    // macOS folder access (#1022): a source waiting on its dialog, or refused, is said now.
    if let Some(refusal) =
        source_access_refusal(req.files.iter().map(|f| f.src.clone()).collect()).await
    {
        return refusal;
    }
    // Counted busy from here, before any await: a stop or removal of the helper running
    // now refuses this, and one that starts later sees this job (helper_stop::try_enter).
    let writes = file_list_paths(&req);
    let Some(busy) = helper_stop::try_enter_at(&addr, &writes) else {
        return helper_stop::stopping_refusal();
    };
    // Our own write there: the folder sizes it touches are no longer right (#974).
    folder_sizes::changed(&addr, &writes);
    let tx_id = match parse_or_random_tx_id(req.tx_id.as_deref()) {
        Ok(id) => id,
        Err(e) => return json_err(StatusCode::BAD_REQUEST, e.to_string()).into_response(),
    };

    // Read until the upload ends: they can't be deleted from the Collection meanwhile.
    let reading = match read_until_sent(req.files.iter().map(|f| f.src.as_str())) {
        Ok(reading) => reading,
        Err(why) => return json_err(StatusCode::CONFLICT, why).into_response(),
    };
    let job_id = Uuid::new_v4();
    mesh_api::note_job(job_id, &addr, "Upload", &req.dest_root);
    let started_at_ms = now_ms();
    let entries: Vec<FileListEntry> = req
        .files
        .into_iter()
        .map(|f| FileListEntry {
            src: f.src,
            dest: f.dest,
        })
        .collect();
    // Sum source sizes + build the planned file list so Running has a
    // denominator + per-file progress from the first tick — done OFF the async
    // reactor. A large file-list (tens of thousands of entries) or a slow /
    // network source would otherwise park a reactor worker thread inside
    // std::fs::metadata and stall SSE, /pkg-host serving, and every OTHER
    // console. The client already waits for this planning before it receives
    // the job_id (the plan seeds JobState::Running), so moving it to a blocking
    // thread changes only which thread blocks. `entries` (consumed by the
    // transfer below) moves through the blocking task and back out.
    //
    // (2.9.0) Metadata failures previously fell through to `size = 0`,
    // which corrupted the `total_bytes` denominator — the user saw
    // "47 of 100 GB" with wrong N. Worse, the file then hit the
    // shard-emit phase where `File::open` failed for the same path,
    // aborting the transfer with a misleading "open <path>: io error"
    // and leaving the user guessing whether metadata or open was the
    // problem. Skip-with-warn is strictly better: drop the entry from
    // the plan (denominator is honest), log the path + reason so a
    // user reading engine.log can diagnose, and let the transfer
    // proceed on the files we can actually read. Metadata-but-not-
    // open is rare (only Windows ACL + macOS sandboxed apps + raced
    // delete), so the skipped set should be small or empty.
    let (entries, files, planner_skipped) = {
        let dest_root = req.dest_root.clone();
        match tokio::task::spawn_blocking(move || {
            let mut planner_skipped: Vec<(String, String)> = Vec::new();
            // A file whose metadata fails leaves the plan AND the transfer list: sent on, the
            // core stats it again and the whole job fails on it.
            let mut kept = Vec::with_capacity(entries.len());
            let mut files: Vec<PlannedFile> = Vec::with_capacity(entries.len());
            for e in entries {
                let size = match std::fs::metadata(&e.src) {
                    Ok(m) => m.len(),
                    Err(err) => {
                        planner_skipped.push((e.src.clone(), err.to_string()));
                        continue;
                    }
                };
                let rel = std::path::Path::new(&e.dest)
                    .strip_prefix(std::path::Path::new(&dest_root))
                    .map(|p| p.to_string_lossy().into_owned())
                    .unwrap_or_else(|_| e.dest.clone())
                    .replace(std::path::MAIN_SEPARATOR, "/");
                files.push(PlannedFile {
                    rel_path: rel,
                    size,
                });
                kept.push(e);
            }
            (kept, files, planner_skipped)
        })
        .await
        {
            Ok(v) => v,
            Err(e) => {
                return json_err(
                    StatusCode::INTERNAL_SERVER_ERROR,
                    format!("file-list planning task panicked/cancelled: {e}"),
                )
                .into_response()
            }
        }
    };
    for (src, err) in &planner_skipped {
        log_warn!("planner: skipped {} (metadata failed: {})", src, err);
    }
    if entries.is_empty() {
        // Nothing readable: no job, the first reason tells the user what is wrong.
        let (src, err) = &planner_skipped[0];
        return json_err(
            StatusCode::BAD_REQUEST,
            format!("no readable file in the list: {src}: {err}"),
        )
        .into_response();
    }
    let total_bytes: u64 = files.iter().map(|f| f.size).sum();
    let files_sent_count = files.len() as u64;
    let progress = Arc::new(AtomicU64::new(0));
    let progress_files = Arc::new(AtomicU64::new(0));
    // P3 / v2.18.0 — apply-phase counters. The engine's
    // send_commit_and_expect_ack reads APPLY_PROGRESS frames from
    // the payload during the commit wait and stores into these.
    // The ticker (spawn_progress_ticker) reads and writes them to
    // JobState::Running's files_finalized / bytes_finalized fields.
    let progress_files_finalized = Arc::new(AtomicU64::new(0));
    let progress_bytes_finalized = Arc::new(AtomicU64::new(0));
    let ctx = TickerContext {
        started_at_ms,
        total_bytes,
        dynamic_total_bytes: None,
        skipped_files: 0,
        skipped_bytes: 0,
    };
    // Tagged once the job is certain (see `transfer_file_handler`).
    telemetry::tag(job_id, "file_list");
    telemetry::set_drive(job_id, &req.dest_root);
    set_job(
        &state.jobs,
        &state.events_tx,
        job_id,
        JobState::Running {
            stage: None,
            started_at_ms,
            bytes_sent: 0,
            total_bytes,
            files: files.into(),
            skipped_files: 0,
            skipped_bytes: 0,
            files_processing: 0,
            // P3 / v2.18.0 — apply-phase counters start at 0; the
            // ticker fills them in once APPLY_PROGRESS frames begin
            // arriving from the payload during commit.
            files_finalized: 0,
            files_finalizing_total: 0,
            bytes_finalized: 0,
        },
    );

    let jobs = Arc::clone(&state.jobs);
    let events_tx = state.events_tx.clone();
    let stop_ticker = spawn_progress_ticker(
        Arc::clone(&jobs),
        events_tx.clone(),
        job_id,
        ctx,
        Arc::clone(&progress),
        Arc::clone(&progress_files),
        Arc::clone(&progress_files_finalized),
        Arc::clone(&progress_bytes_finalized),
    );

    // Registered before the task so a cancel that arrives before the transfer starts is kept.
    let cancel = register_transfer_cancel(job_id);
    tokio::task::spawn_blocking(move || {
        // Marks the console busy for the job: a helper stop is refused meanwhile.
        let _reading = reading;
        let _busy = busy;
        let _stop_guard = TickerStopGuard::new(stop_ticker);
        let mut fail_guard =
            JobFailOnDropGuard::new(Arc::clone(&jobs), events_tx.clone(), job_id, started_at_ms);
        if fail_job_unless_console_ready(&jobs, &events_tx, job_id, started_at_ms, &addr) {
            fail_guard.mark_succeeded();
            return;
        }
        let mut cfg = make_transfer_config(&addr);
        // The flag registered before the task: the core checks it at every shard boundary.
        cfg.cancel = Some(cancel);
        cfg.progress_bytes = Some(Arc::clone(&progress));
        cfg.progress_files = Some(Arc::clone(&progress_files));
        cfg.progress_files_finalized = Some(Arc::clone(&progress_files_finalized));
        cfg.progress_bytes_finalized = Some(Arc::clone(&progress_bytes_finalized));
        attach_live_notes(&mut cfg, job_id);
        apply_per_request_bandwidth(&mut cfg, req.bandwidth_cap_mbps);
        crate::log_info!("transfer_file_list: job={job_id} protocol=ava1");
        // Resume is by job_id (the sender reopens with JobOpen); retries live in the adapter's
        // loop. A list that names several directories becomes one job per directory.
        let result = ps5upload_ava1::upload::upload_list(&cfg, tx_id, &req.dest_root, &entries);
        publish_transfer_end(
            &jobs,
            &events_tx,
            job_id,
            started_at_ms,
            result,
            files_sent_count,
        );
        fail_guard.mark_succeeded();
    });

    // The job runs without these files, so the caller is told now: otherwise the run reports
    // success with them simply absent.
    (
        StatusCode::ACCEPTED,
        Json(file_list_created(job_id, &planner_skipped)),
    )
        .into_response()
}

/// A file-list job's answer: its id and the sources it left out because they could not be read.
fn file_list_created(job_id: Uuid, skipped: &[(String, String)]) -> serde_json::Value {
    serde_json::json!({
        "job_id": job_id.to_string(),
        "skipped_unreadable": skipped
            .iter()
            .map(|(path, error)| serde_json::json!({ "path": path, "error": error }))
            .collect::<Vec<_>>(),
    })
}

// ─── Download (PS5 → host) ───────────────────────────────────────────────────

#[derive(Deserialize)]
struct TransferDownloadReq {
    /// The console (a `:port` suffix from an older client is ignored).
    #[serde(alias = "console", alias = "host")]
    addr: Option<String>,
    /// Path on the PS5 to download. For `kind: "folder"` this is the
    /// root of the tree; for `kind: "file"` it's the file itself.
    src_path: String,
    /// Local directory the download lands inside. The remote
    /// basename is appended underneath this — so `dest_dir=/tmp/x`
    /// with `src_path=/data/foo` produces `/tmp/x/foo` (file or
    /// folder, mirroring the upload "one folder per title" rule).
    dest_dir: String,
    /// "file" or "folder". The caller already knows from context
    /// (Library/FileSystem row) so we trust the hint and skip a
    /// stat round-trip just to classify.
    kind: String,
    /// When true, bypasses the payload's writable-root allowlist so system
    /// files (/system/, /system_data/, /system_ex/) can be downloaded.
    /// Read-only — the payload ignores this flag for destructive ops.
    #[serde(default)]
    unsafe_read: bool,
    /// When true, a console name this computer can't hold (`a\b`, `a:b`, `CON`) is written
    /// under its reversible form (`ps5upload_core::host_names`) instead of refused; an upload
    /// with `unescape_names` puts it back exactly. The saves code's downloads (#729).
    #[serde(default)]
    escape_names: bool,
    /// A move to a saved server (`dest_dir` is `remote://…`): once the copy is complete and
    /// checked on the server, the source is deleted on the console. A failed or cancelled copy
    /// leaves it (download_relay::finish_move). Refused with any other destination.
    #[serde(default)]
    remove_source: bool,
}

/// Where an AVA1 download lands (Task 25).
enum Ava1DownloadTarget {
    /// A tree under this directory: `dest_dir/<basename>`; `true` keeps names this computer
    /// can't hold under their reversible form (`TransferDownloadReq::escape_names`).
    Folder(std::path::PathBuf, bool),
    /// One `.zip` at this path, Stored (resumable) or Deflated (cannot resume).
    Zip(std::path::PathBuf, ps5upload_ava1::download::ZipCompression),
    /// A folder on a saved server (`remote://id/dir`), through this engine (download_relay.rs);
    /// `true` moves (the source is deleted once the copy is checked).
    Server(String, bool),
}

/// Starts a console -> computer download over AVA1 and answers `ACCEPTED` with the job id.
/// Three things to know:
/// - nothing is enumerated here: the console's own manifest is the source of truth, so the
///   initial `Running` has an empty per-file list (bytes and total are correct; the list
///   returns when the manifest feeds the UI) and there is no skipped-entry report;
/// - the total is unknown until the manifest arrives, so the ticker reads
///   `dynamic_total_bytes`, which the transfer fills in (a zero total is never published
///   as if it were real);
/// - the job id doubles as the AVA1 job id, so the journal, the `JobOpen` and the job
///   record name the same value.
fn start_ava1_download(
    state: &AppState,
    addr: String,
    src: String,
    kind: DownloadKind,
    unsafe_read: bool,
    target: Ava1DownloadTarget,
) -> axum::response::Response {
    // Counted busy before the job exists: a stop or removal of the helper running now refuses it.
    let Some(busy) = helper_stop::try_enter_at(&addr, &[&src]) else {
        return helper_stop::stopping_refusal();
    };
    let job_id = Uuid::new_v4();
    telemetry::tag(job_id, "download");
    let started_at_ms = now_ms();
    let basename = src
        .trim_end_matches('/')
        .rsplit('/')
        .next()
        .unwrap_or("")
        .to_string();
    let dest_display = match &target {
        Ava1DownloadTarget::Folder(dir, _) => dir.join(&basename).to_string_lossy().to_string(),
        Ava1DownloadTarget::Zip(zip, _) => zip.to_string_lossy().to_string(),
        Ava1DownloadTarget::Server(dir, _) => format!("{}/{basename}", dir.trim_end_matches('/')),
    };
    crate::log_info!("transfer_download: job={job_id} protocol=ava1 src={src} dest={dest_display}");
    let progress = Arc::new(AtomicU64::new(0));
    let progress_files = Arc::new(AtomicU64::new(0));
    let progress_files_finalized = Arc::new(AtomicU64::new(0));
    let progress_bytes_finalized = Arc::new(AtomicU64::new(0));
    let dynamic_total = Arc::new(AtomicU64::new(0));
    let ctx = TickerContext {
        started_at_ms,
        total_bytes: 0,
        dynamic_total_bytes: Some(Arc::clone(&dynamic_total)),
        skipped_files: 0,
        skipped_bytes: 0,
    };
    set_job(
        &state.jobs,
        &state.events_tx,
        job_id,
        JobState::Running {
            stage: None,
            started_at_ms,
            bytes_sent: 0,
            total_bytes: 0,
            files: Default::default(),
            skipped_files: 0,
            skipped_bytes: 0,
            files_processing: 0,
            files_finalized: 0,
            files_finalizing_total: 0,
            bytes_finalized: 0,
        },
    );
    let jobs = Arc::clone(&state.jobs);
    let events_tx = state.events_tx.clone();
    let stop_ticker = spawn_progress_ticker(
        Arc::clone(&jobs),
        events_tx.clone(),
        job_id,
        ctx,
        Arc::clone(&progress),
        Arc::clone(&progress_files),
        Arc::clone(&progress_files_finalized),
        Arc::clone(&progress_bytes_finalized),
    );
    let counters = ps5upload_ava1::download::Counters {
        bytes: Arc::clone(&progress),
        files: Arc::clone(&progress_files),
        files_finalized: Arc::clone(&progress_files_finalized),
        bytes_finalized: Arc::clone(&progress_bytes_finalized),
        total: Some(dynamic_total),
        live: Some(live_notes_for(job_id)),
        ..Default::default()
    };
    let changed = Arc::clone(&counters.changed);
    // POST /api/jobs/{id}/cancel flips this; the download stops at its next check and
    // the job ends failed with `transfer_cancelled`, like a cancelled upload.
    let cancel = register_transfer_cancel(job_id);
    tokio::task::spawn_blocking(move || {
        // Marks the console busy for the job: a helper stop is refused meanwhile.
        let _busy = busy;
        let _stop_guard = TickerStopGuard::new(stop_ticker);
        let id = *job_id.as_bytes();
        let ready =
            || !fail_job_unless_console_ready(&jobs, &events_tx, job_id, started_at_ms, &addr);
        run_download_job(
            &jobs,
            &events_tx,
            job_id,
            started_at_ms,
            dest_display,
            &progress_files,
            &changed,
            ready,
            || match &target {
                Ava1DownloadTarget::Folder(dir, false) => ps5upload_ava1::download::to_local_kept(
                    &addr,
                    &src,
                    kind,
                    dir,
                    unsafe_read,
                    id,
                    &counters,
                    Some(cancel),
                ),
                Ava1DownloadTarget::Folder(dir, true) => {
                    ps5upload_ava1::download::to_local_escaped(
                        &addr,
                        &src,
                        kind,
                        dir,
                        unsafe_read,
                        id,
                        &counters,
                        Some(cancel),
                    )
                }
                Ava1DownloadTarget::Zip(zip, compression) => ps5upload_ava1::download::to_zip_with(
                    &addr,
                    &src,
                    kind,
                    zip,
                    unsafe_read,
                    *compression,
                    id,
                    &counters,
                    Some(cancel),
                ),
                Ava1DownloadTarget::Server(dir, remove_source) => download_relay::to_server(
                    &addr,
                    &src,
                    kind,
                    dir,
                    unsafe_read,
                    *remove_source,
                    &counters,
                    cancel,
                    &relay_dir(),
                ),
            },
        );
    });
    (
        StatusCode::ACCEPTED,
        Json(JobCreated {
            job_id: job_id.to_string(),
        }),
    )
        .into_response()
}

/// How many changed files a finished download names; all of them are counted.
const CHANGED_NAMES: usize = 20;

/// What a finished download says about files that were written to while they were read, in the
/// same words as an upload's (`changed_count`, `changed_files`). None: there were none.
fn changed_body(changed: &std::collections::BTreeSet<String>) -> Option<serde_json::Value> {
    (!changed.is_empty()).then(|| {
        serde_json::json!({
            "changed_count": changed.len(),
            "changed_files": changed.iter().take(CHANGED_NAMES).collect::<Vec<_>>(),
        })
    })
}

/// Runs a download's transfer and records how the job ended: done, or failed with the
/// transfer's error (`transfer_cancelled` after a cancel). `ready` records its own
/// failure and returns false when the console cannot take the job.
#[allow(clippy::too_many_arguments)]
fn run_download_job(
    jobs: &Arc<Mutex<HashMap<Uuid, JobState>>>,
    events_tx: &broadcast::Sender<String>,
    job_id: Uuid,
    started_at_ms: u64,
    dest_display: String,
    progress_files: &AtomicU64,
    changed: &Mutex<std::collections::BTreeSet<String>>,
    ready: impl FnOnce() -> bool,
    transfer: impl FnOnce() -> anyhow::Result<u64>,
) {
    let mut fail_guard =
        JobFailOnDropGuard::new(Arc::clone(jobs), events_tx.clone(), job_id, started_at_ms);
    if !ready() {
        fail_guard.mark_succeeded();
        return;
    }
    let id = *job_id.as_bytes();
    match transfer() {
        Ok(bytes) => {
            let completed_at_ms = now_ms();
            let files = progress_files.load(Ordering::Relaxed);
            set_job(
                jobs,
                events_tx,
                job_id,
                JobState::Done {
                    started_at_ms,
                    completed_at_ms,
                    elapsed_ms: completed_at_ms.saturating_sub(started_at_ms),
                    tx_id_hex: id.iter().map(|b| format!("{b:02x}")).collect::<String>(),
                    bytes_sent: bytes,
                    dest: dest_display,
                    files_sent: files,
                    skipped_files: 0,
                    skipped_bytes: 0,
                    commit_ack: changed_body(&changed.lock().unwrap()),
                },
            );
        }
        Err(e) => {
            let completed_at_ms = now_ms();
            set_job(
                jobs,
                events_tx,
                job_id,
                job_failed_from_err(started_at_ms, completed_at_ms, &e),
            );
        }
    }
    fail_guard.mark_succeeded();
}

/// POST /api/transfer/download — PS5 → host file/folder pull.
///
/// Mirrors the upload job machinery: returns a job_id immediately,
/// the heavy work runs on a blocking task, progress lands in the
/// shared bytes counter that the 200 ms ticker republishes through
/// the SSE stream the same way uploads do.
async fn transfer_download_handler(
    State(state): State<AppState>,
    Json(req): Json<TransferDownloadReq>,
) -> impl IntoResponse {
    let req_unsafe = req.unsafe_read;
    // A move deletes the source on the console: it must name the console (a plain copy may
    // still use the default one).
    let mgmt_addr = if req.remove_source {
        match required_console_addr(req.addr.clone()) {
            Some(a) => a,
            None => return missing_console_addr(),
        }
    } else {
        console_addr_or_default(req.addr.clone(), &state.default_ps5_addr)
    };
    crate::log_info!(
        "transfer_download: addr={mgmt_addr} src_path={} dest_dir={} kind={}",
        req.src_path,
        req.dest_dir,
        req.kind
    );
    let kind = match req.kind.as_str() {
        "file" => DownloadKind::File,
        "folder" => DownloadKind::Folder,
        other => {
            return json_err(
                StatusCode::BAD_REQUEST,
                format!("kind must be 'file' or 'folder', got '{other}'"),
            )
            .into_response();
        }
    };
    // Reject malformed src_paths up-front. Without this check, a "/"
    // or empty source produced "<dest>/download" with the dest
    // basename derivation falling through to the unwrap_or default.
    // Better to surface the user's bad input now than silently
    // produce a confusingly-named output.
    let trimmed_src = req.src_path.trim_end_matches('/');
    if trimmed_src.is_empty() {
        return json_err(StatusCode::BAD_REQUEST, "src_path cannot be empty or '/'")
            .into_response();
    }
    if req.dest_dir.trim().is_empty() {
        return json_err(StatusCode::BAD_REQUEST, "dest_dir cannot be empty").into_response();
    }
    // A folder on a saved server (a NAS share, FTP, SFTP, WebDAV): through this engine.
    if download_relay::is_server_dest(&req.dest_dir) {
        if let Err(e) = crate::remote::path::parse(&req.dest_dir) {
            return json_err(StatusCode::BAD_REQUEST, format!("{e}")).into_response();
        }
        // A move deletes on the console: only what Files could delete, never a whole drive.
        if req.remove_source && (req_unsafe || !download_relay::movable_source(trimmed_src)) {
            return json_err(
                StatusCode::BAD_REQUEST,
                format!("{trimmed_src} can't be moved off the PS5; copy it instead"),
            )
            .into_response();
        }
        if req.remove_source {
            // A move deletes the console's copy (#974).
            folder_sizes::changed(&mgmt_addr, &[trimmed_src]);
        }
        return start_ava1_download(
            &state,
            mgmt_addr,
            req.src_path.clone(),
            kind,
            req_unsafe,
            Ava1DownloadTarget::Server(req.dest_dir.clone(), req.remove_source),
        );
    }
    if req.remove_source {
        return json_err(
            StatusCode::BAD_REQUEST,
            "remove_source needs a saved server as dest_dir",
        )
        .into_response();
    }

    let dest_dir = std::path::PathBuf::from(&req.dest_dir);
    // rsplit on a non-empty string always yields at least one piece,
    // but a panic in a handler kills every console's transfers — fail
    // soft with a 400 rather than expecting the invariant holds.
    let Some(basename) = trimmed_src.rsplit('/').next() else {
        return json_err(StatusCode::BAD_REQUEST, "src_path cannot be empty or '/'")
            .into_response();
    };
    // With `escape_names` the name lands under its reversible form (checked by the download).
    let bad_char = basename.contains('/') || (basename.contains('\\') && !req.escape_names);
    if basename == "." || basename == ".." || bad_char {
        return json_err(
            StatusCode::BAD_REQUEST,
            format!(
                "src_path produces an invalid destination basename ({basename:?}); refusing to download"
            ),
        )
        .into_response();
    }
    if let Some(why) =
        ps5upload_core::transfer::host_unsafe_component(basename).filter(|_| !req.escape_names)
    {
        return json_err(
            StatusCode::BAD_REQUEST,
            format!("{basename:?} cannot be saved on this computer: {why}."),
        )
        .into_response();
    }
    // Stat via spawn_blocking — dest_dir can be a network mount where
    // a blocking stat would stall the reactor for every console.
    let dest_dir_for_stat = dest_dir.clone();
    match tokio::task::spawn_blocking(move || std::fs::metadata(&dest_dir_for_stat)).await {
        Ok(Ok(md)) if md.is_dir() => {}
        Ok(Ok(_)) => {
            return json_err(
                StatusCode::BAD_REQUEST,
                format!("dest_dir is not a directory: {}", dest_dir.display()),
            )
            .into_response();
        }
        Ok(Err(e)) => {
            return json_err(
                StatusCode::BAD_REQUEST,
                format!("cannot access dest_dir {}: {e}", dest_dir.display()),
            )
            .into_response();
        }
        Err(e) => {
            return json_err(StatusCode::INTERNAL_SERVER_ERROR, format!("{e:#}")).into_response()
        }
    }
    // The console's own manifest is the source of truth: nothing is enumerated here, and the
    // readiness check (helper present, paired) runs on the job's blocking thread.
    start_ava1_download(
        &state,
        mgmt_addr,
        req.src_path.clone(),
        kind,
        req_unsafe,
        Ava1DownloadTarget::Folder(dest_dir, req.escape_names),
    )
}

#[derive(Deserialize)]
struct TransferDownloadZipReq {
    #[serde(alias = "console", alias = "host")]
    addr: Option<String>,
    /// Remote file or folder to archive.
    src_path: String,
    /// "file" | "folder".
    kind: String,
    /// Absolute host path of the `.zip` to create (the user-picked save path).
    dest_zip: String,
    /// When true, allows reading files outside the normal payload path
    /// allow-list (e.g. /system, /system_data). Read-only. Default false.
    #[serde(default)]
    unsafe_read: bool,
    /// "stored" (default: resumes mid-entry after a dropped connection) or "deflate"
    /// (smaller for text-heavy trees; cannot resume, so a drop restarts the archive).
    #[serde(default)]
    compression: Option<String>,
    /// What to do with a file already at `dest_zip`: `replace` overwrites it (the person chose
    /// that, say in a save dialog). Absent: refuse with a 409, as the link download does.
    #[serde(default)]
    existing: Option<String>,
}

/// POST /api/transfer/download-zip — pull a PS5 file/folder straight into a
/// `.zip` on the host, streaming each file through Deflate as it downloads (no
/// scratch dir, no second pass). Same job machinery as `/transfer/download`:
/// returns a job_id immediately; progress lands in the shared bytes counter the
/// ticker republishes over SSE. Sequential by nature (one zip stream).
async fn transfer_download_zip_handler(
    State(state): State<AppState>,
    Json(req): Json<TransferDownloadZipReq>,
) -> impl IntoResponse {
    let mgmt_addr = console_addr_or_default(req.addr, &state.default_ps5_addr);
    crate::log_info!(
        "transfer_download_zip: addr={mgmt_addr} src_path={} dest_zip={} kind={}",
        req.src_path,
        req.dest_zip,
        req.kind
    );
    let kind = match req.kind.as_str() {
        "file" => DownloadKind::File,
        "folder" => DownloadKind::Folder,
        other => {
            return json_err(
                StatusCode::BAD_REQUEST,
                format!("kind must be 'file' or 'folder', got '{other}'"),
            )
            .into_response();
        }
    };
    if req.src_path.trim_end_matches('/').is_empty() {
        return json_err(StatusCode::BAD_REQUEST, "src_path cannot be empty or '/'")
            .into_response();
    }
    if req.dest_zip.trim().is_empty() {
        return json_err(StatusCode::BAD_REQUEST, "dest_zip cannot be empty").into_response();
    }
    let dest_zip = std::path::PathBuf::from(&req.dest_zip);
    let zip_compression = match req.compression.as_deref() {
        None | Some("") | Some("stored") => ps5upload_ava1::download::ZipCompression::Stored,
        Some("deflate") => ps5upload_ava1::download::ZipCompression::Deflate,
        Some(other) => {
            return json_err(
                StatusCode::BAD_REQUEST,
                &format!("compression must be \"stored\" or \"deflate\", not {other:?}"),
            )
            .into_response();
        }
    };
    let req_unsafe_zip = req.unsafe_read;
    // The save dialog hands us a path inside an existing dir, but verify the
    // parent is a real directory (off-reactor — it may be a network mount) so a
    // bad path fails fast with a clear message instead of mid-stream.
    if let Some(parent) = dest_zip.parent().map(|p| p.to_path_buf()) {
        match tokio::task::spawn_blocking(move || std::fs::metadata(&parent)).await {
            Ok(Ok(md)) if md.is_dir() => {}
            Ok(_) => {
                return json_err(
                    StatusCode::BAD_REQUEST,
                    "dest_zip's parent folder doesn't exist or isn't a directory",
                )
                .into_response()
            }
            Err(e) => {
                return json_err(StatusCode::INTERNAL_SERVER_ERROR, format!("{e:#}"))
                    .into_response()
            }
        }
    }
    // A finished download renames over the destination: an archive already there would be gone
    // without a word.
    if req.existing.as_deref() != Some("replace") {
        let at = dest_zip.clone();
        if let Ok(Ok(md)) = tokio::task::spawn_blocking(move || std::fs::metadata(&at)).await {
            return (
                StatusCode::CONFLICT,
                Json(serde_json::json!({
                    "error": format!("{} already exists ({} bytes).", dest_zip.display(), md.len()),
                    "existing_path": dest_zip.display().to_string(),
                    "existing_bytes": md.len(),
                })),
            )
                .into_response();
        }
    }

    start_ava1_download(
        &state,
        mgmt_addr,
        req.src_path.clone(),
        kind,
        req_unsafe_zip,
        Ava1DownloadTarget::Zip(dest_zip, zip_compression),
    )
}

/// POST /api/transfer/dir-diff-preview
///
/// Dry-run reconcile: same walk + diff as `dir-reconcile`, but returns
/// the plan instead of starting an upload. Lets the renderer show
/// "X new, Y replaced, Z unchanged" before the user clicks Upload.
/// Always uses Fast mode — the Safe-mode hash check would defeat the
/// "preview is cheap" promise.
async fn transfer_dir_diff_preview_handler(
    State(state): State<AppState>,
    Json(req): Json<TransferDirReconcileReq>,
) -> impl IntoResponse {
    // Named, as for every other upload route (and through the same resolver, so a console's
    // name or id works here as it does there): never "whichever console is the default".
    let _ = &state;
    let Some(addr) = required_console_addr(req.addr.clone()) else {
        return missing_console_addr().into_response();
    };
    let mgmt = addr.clone();
    let src_path = std::path::PathBuf::from(&req.src_dir);
    let dest_root = req.dest_root.clone();
    let excludes = req.excludes.clone();
    let res = tokio::task::spawn_blocking(move || {
        crate::log_info!(
            "diff-preview: src={src} dest={dest} mgmt={mgmt}",
            src = src_path.display(),
            dest = dest_root,
            mgmt = mgmt,
        );
        // false: best-effort preview — bail out fast (reconcile_busy) if a
        // real upload's remote walk is already running, rather than piling on
        // a second mgmt-port walk and risking a connection storm.
        reconcile(
            &mgmt,
            &src_path,
            &dest_root,
            ReconcileMode::Fast,
            &excludes,
            false,
        )
    })
    .await;
    match res {
        Ok(Err(ref e)) if e.to_string().contains("reconcile_busy") => {
            // A scan is already in progress; tell the renderer to keep
            // showing nothing (best-effort preview, not an error).
            (
                StatusCode::OK,
                Json(serde_json::json!({
                    "busy": true,
                    "to_send_count": 0,
                    "to_send_bytes": 0,
                    "already_present_count": 0,
                    "already_present_bytes": 0,
                    "sample_to_send": [],
                })),
            )
                .into_response()
        }
        Ok(Ok(plan)) => {
            // Sample first 32 to_send relpaths so the renderer can
            // show "what would change" without a 50K-file response.
            let sample: Vec<String> = plan
                .to_send
                .iter()
                .take(32)
                .map(|f| f.rel_path.clone())
                .collect();
            (
                StatusCode::OK,
                Json(serde_json::json!({
                    "to_send_count": plan.to_send.len(),
                    "to_send_bytes": plan.bytes_to_send,
                    "already_present_count": plan.already_present,
                    "already_present_bytes": plan.bytes_already_present,
                    "sample_to_send": sample,
                })),
            )
                .into_response()
        }
        Ok(Err(e)) => json_err(StatusCode::BAD_REQUEST, format!("reconcile: {e}")).into_response(),
        Err(e) => {
            json_err(StatusCode::INTERNAL_SERVER_ERROR, format!("task join: {e}")).into_response()
        }
    }
}

/// POST /api/transfer/dir-reconcile
///
/// Resume-friendly directory upload: the console decides what to skip (size and mtime in
/// `fast` mode, content in `safe` mode, SPEC §11.4), so this is the folder upload with the
/// user's skip-existing choice. The job's `total_bytes` and progress reflect what is sent.
/// Remote (NAS) sources go the same way.
///
/// Request body mirrors `TransferDirReq` plus an optional `mode` ("fast"|"safe"; default
/// "fast"). `streams` is accepted for older clients and ignored (AVA1 spreads one job over its
/// own lanes). Response is the same `JobCreated` shape as the other transfer handlers.
async fn transfer_dir_reconcile_handler(
    State(state): State<AppState>,
    Json(req): Json<TransferDirReconcileReq>,
) -> impl IntoResponse {
    let _ = &state;
    let Some(addr) = required_console_addr(req.addr.clone()) else {
        return missing_console_addr().into_response();
    };
    // macOS folder access (#1022): a source waiting on its dialog, or refused, is said now.
    if let Some(refusal) = source_access_refusal(vec![req.src_dir.clone()]).await {
        return refusal;
    }
    let skip = match req.mode.as_deref().unwrap_or("fast") {
        "fast" => "fast",
        "safe" => "safe",
        other => {
            return json_err(
                StatusCode::BAD_REQUEST,
                format!("unknown reconcile mode: {other}"),
            )
            .into_response();
        }
    };
    let dir_req = TransferDirReq {
        addr: Some(addr),
        tx_id: req.tx_id,
        dest_root: req.dest_root,
        src_dir: req.src_dir,
        excludes: req.excludes,
        bandwidth_cap_mbps: req.bandwidth_cap_mbps,
        skip_existing: Some(skip.to_string()),
        unescape_names: false,
        recover: false,
    };
    transfer_dir_handler(State(state), Json(dir_req))
        .await
        .into_response()
}

/// GET /api/jobs/{id}: a transfer job, an install by its own id (`<epoch>-<seq>`, the same
/// status as `/api/pkg/install/status`), or a payload that waits for an install.
async fn get_job(
    State(state): State<AppState>,
    installs: pkg_install::PkgInstallStateHandle,
    Path(id): Path<String>,
) -> impl IntoResponse {
    if install::is_install_job_id(&id) {
        return match installs.jobs.get(&id) {
            Some(st) => (StatusCode::OK, Json(st)).into_response(),
            None => json_err(StatusCode::NOT_FOUND, "job not found").into_response(),
        };
    }
    let uuid = match id.parse::<Uuid>() {
        Ok(u) => u,
        Err(_) => return json_err(StatusCode::BAD_REQUEST, "invalid job id").into_response(),
    };
    if let Some(job) = installs.payload_waits.get(uuid) {
        return (StatusCode::OK, Json(job)).into_response();
    }
    // Serialized under the lock rather than cloned: the snapshot carries the
    // file list's length only (`files_count`), so this stays cheap at 2 polls/s.
    let job = state
        .jobs
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .get(&uuid)
        .map(|j| serde_json::json!(j));
    match job {
        Some(job) => (StatusCode::OK, Json(with_live_notes(uuid, job))).into_response(),
        None => json_err(StatusCode::NOT_FOUND, "job not found").into_response(),
    }
}

/// GET /api/jobs/{id}/files — a running job's planned file list (`{"files":
/// [{"rel_path","size"}...]}`), fetched once by the UI that shows it. The job
/// snapshot only carries its length. A finished job no longer has one: `[]`.
async fn get_job_files(State(state): State<AppState>, Path(id): Path<String>) -> impl IntoResponse {
    let uuid = match id.parse::<Uuid>() {
        Ok(u) => u,
        Err(_) => return json_err(StatusCode::BAD_REQUEST, "invalid job id").into_response(),
    };
    // Only the Arc is cloned under the lock; a list of tens of thousands of files is
    // serialized after it is released, so progress ticks are not held up behind it.
    let files: Arc<Vec<PlannedFile>> = match state
        .jobs
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .get(&uuid)
    {
        Some(JobState::Running { files, .. }) => Arc::clone(files),
        Some(_) => Arc::default(),
        None => return json_err(StatusCode::NOT_FOUND, "job not found").into_response(),
    };
    (
        StatusCode::OK,
        Json(serde_json::json!({ "files": &*files })),
    )
        .into_response()
}

/// POST /api/jobs/{id}/cancel — truly stop a running transfer. Flips the job's
/// registered cancel flag; the core aborts at its next shard boundary with
/// `transfer_cancelled` and the partial tx is left interrupted/resumable (same
/// as a dropped connection). Idempotent — cancelling an unknown/finished job is
/// a no-op 200 (`cancelled:false`); the client may race the job ending. An install's id stops
/// that install, as `/api/pkg/install/stop` does. A payload that waits for an install is not sent
/// any more; once its send began, `cancelled` is false.
async fn cancel_job(
    installs: pkg_install::PkgInstallStateHandle,
    Path(id): Path<String>,
) -> impl IntoResponse {
    if install::is_install_job_id(&id) {
        let cancelled = installs.jobs.request_cancel(&id);
        crate::log_info!("cancel_job: install job={id} cancelled={cancelled}");
        return (
            StatusCode::OK,
            Json(serde_json::json!({ "cancelled": cancelled })),
        )
            .into_response();
    }
    let uuid = match id.parse::<Uuid>() {
        Ok(u) => u,
        Err(_) => return json_err(StatusCode::BAD_REQUEST, "invalid job id").into_response(),
    };
    let payload = installs.payload_waits.cancel(uuid);
    let cancelled: bool = match payload {
        Some(cancelled) => cancelled,
        None => signal_transfer_cancel(uuid),
    };
    crate::log_info!("cancel_job: job={uuid} cancelled={cancelled}");
    (
        StatusCode::OK,
        Json(serde_json::json!({ "cancelled": cancelled })),
    )
        .into_response()
}

#[derive(Deserialize)]
struct EngineLogsQuery {
    /// Return only entries whose seq is strictly greater than this. First
    /// call should pass `since=0` (or omit); subsequent calls pass the
    /// highest seq seen to receive only new lines.
    #[serde(default)]
    since: u64,
}

/// GET /api/engine-logs?since=<seq> — tail the engine log ring so the
/// renderer can surface recent engine activity in its own Log tab.
async fn engine_logs_tail(Query(q): Query<EngineLogsQuery>) -> impl IntoResponse {
    let entries = engine_log::tail_since(q.since);
    let next_seq = entries.last().map(|e| e.seq).unwrap_or(q.since);
    (
        StatusCode::OK,
        Json(serde_json::json!({
            "entries": entries,
            "next_seq": next_seq,
            "latest_seq": engine_log::latest_seq(),
        })),
    )
}

#[derive(Deserialize)]
struct DebugCrashQuery {
    mode: Option<String>,
}

/// GET /api/debug/crash?mode=panic|exit — fault-injection for VALIDATING the
/// crash-logging paths (panic hook → ring, stderr-EOF → engine-exit event).
/// Hard-gated behind `PS5UPLOAD_ENGINE_DEBUG=1`: with the env unset (every
/// normal app launch) it 404s, so it can never be triggered in production.
async fn debug_crash(Query(q): Query<DebugCrashQuery>) -> axum::response::Response {
    if !debug_routes_on() {
        return no_such_route();
    }
    match q.mode.as_deref() {
        // Unwinds the handler task; the global panic hook records the panic
        // into the ring (the thing that reaches the bug bundle). tokio keeps
        // the process alive, so the engine survives — this tests the HOOK.
        Some("panic") => panic!("forced debug panic (PS5UPLOAD_ENGINE_DEBUG)"),
        // Exits the process; the desktop parent's stderr-EOF watcher then
        // emits ps5upload-engine-exit. Tests process-death detection.
        Some("exit") => std::process::exit(7),
        _ => (StatusCode::BAD_REQUEST, "mode=panic|exit").into_response(),
    }
}

/// GET /api/ps5/port-check?ip=&port= — TCP reachability probe.
///
/// Exists so the self-hosted web UI can light up the same connection
/// status dots the desktop client does. A browser cannot open a raw
/// socket, so without this the Connection screen and the first-run
/// reachability step were both dead in a browser session (#300).
///
/// Mirrors the `port_check` Tauri command's shape exactly —
/// `{ open: bool, error: string|null }` — so the two transports stay
/// interchangeable behind `portProbe()`.
async fn ps5_port_check(Query(q): Query<PortCheckQuery>) -> impl IntoResponse {
    let ip = q.ip.trim().to_string();
    if ip.is_empty() {
        return (
            StatusCode::BAD_REQUEST,
            Json(serde_json::json!({ "open": false, "error": "ip is required" })),
        );
    }
    let timeout = Duration::from_millis(q.timeout_ms.unwrap_or(1500).clamp(100, 10_000));
    // Home first, always; a port the console serves to Tailscale goes there only when the
    // console is away (`ps5upload_core::route`). `via` says which path answered.
    let res = tokio::task::spawn_blocking(move || {
        let host = ps5upload_core::events::console_host(&ip);
        match ps5upload_core::route::dial(&host, q.port, false) {
            Some(a) => {
                let (via, _) = tailnet_engine::via_json(&ps5upload_core::route::via(&host));
                let r = ps5upload_core::payload_lifecycle::probe_port(
                    &a.ip().to_string(),
                    a.port(),
                    timeout,
                );
                (r, via)
            }
            None => (
                ps5upload_core::payload_lifecycle::probe_port(&ip, q.port, timeout),
                "lan",
            ),
        }
    })
    .await;
    match res {
        Ok((Ok(()), via)) => (
            StatusCode::OK,
            Json(serde_json::json!({ "open": true, "error": null, "via": via })),
        ),
        // #1006: the loader of a console being sent a helper (or a minute after) is not
        // connected to. Answered as the app's own port check answers it: not looked at, not
        // closed (`checked: false`), so nothing reads it as "no loader".
        Ok((Err(e), via)) if e == ps5upload_core::loader_gate::NOT_CHECKED => (
            StatusCode::OK,
            Json(serde_json::json!({ "open": true, "checked": false, "error": e, "via": via })),
        ),
        Ok((Err(e), via)) => (
            StatusCode::OK,
            Json(serde_json::json!({ "open": false, "error": e, "via": via })),
        ),
        Err(e) => (
            StatusCode::OK,
            Json(serde_json::json!({ "open": false, "error": format!("probe task: {e}") })),
        ),
    }
}

#[derive(Debug, Deserialize)]
struct PortCheckQuery {
    #[serde(alias = "console", alias = "addr", alias = "host")]
    ip: String,
    port: u16,
    /// Optional override so a slow LAN can be probed more patiently.
    timeout_ms: Option<u64>,
}

/// GET /api/version — engine self-identification.
///
/// Returned shape: `{"version": "x.y.z"}`. Used by the Tauri shell
/// to detect a version-mismatched sibling engine on the bound port:
/// if /api/version disagrees with the version the shell was built
/// against, the shell kills the old engine + respawns its own.
/// Without this, an upgrade-and-relaunch cycle could leave the shell
/// talking to the prior version's engine indefinitely (silently
/// missing any newly-added routes — e.g. the FS_OP frames added in
/// 2.2.7).
#[derive(serde::Deserialize)]
struct ToastBody {
    #[serde(alias = "console", alias = "host")]
    addr: Option<String>,
    title: String,
    subtitle: Option<String>,
    icon: Option<String>,
    action_url: Option<String>,
}

/// `POST /api/ps5/toast`: a notification on the console's screen, over its management port. The web
/// UI's way to it, for "Upload complete" on the TV.
async fn ps5_toast(Json(b): Json<ToastBody>) -> axum::response::Response {
    let Some(addr) = required_console_addr(b.addr) else {
        return missing_console_addr();
    };
    let req = ps5upload_core::app_lifecycle::ToastRequest {
        title: b.title,
        subtitle: b.subtitle.unwrap_or_default(),
        icon: b.icon.unwrap_or_default(),
        action_url: b.action_url.unwrap_or_default(),
    };
    let sent =
        tokio::task::spawn_blocking(move || ps5upload_core::app_lifecycle::toast_send(&addr, &req))
            .await;
    match sent {
        Ok(Ok(ack)) => Json(ack).into_response(),
        Ok(Err(e)) => json_err(StatusCode::BAD_GATEWAY, format!("{e:#}")).into_response(),
        Err(e) => json_err(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()).into_response(),
    }
}

/// GET /api/version: the engine's version and capability flags ([`api_types::EngineVersion`]).
async fn engine_version() -> impl IntoResponse {
    (StatusCode::OK, Json(api_types::EngineVersion::current()))
}

/// GET /api/activity?since=<seq> — running jobs (a save backup too) and the endings after `since`, for the app's
/// background watcher (see `activity`).
async fn activity_handler(
    State(state): State<AppState>,
    installs: pkg_install::PkgInstallStateHandle,
    q: activity::SinceQuery,
) -> impl IntoResponse {
    let mut active: Vec<activity::Active> = {
        let jobs = state.jobs.lock().unwrap_or_else(|e| e.into_inner());
        jobs.iter()
            .filter_map(|(id, s)| match s {
                JobState::Running {
                    started_at_ms,
                    bytes_sent,
                    total_bytes,
                    ..
                } => Some(activity::transfer_active(
                    &id.to_string(),
                    *bytes_sent,
                    *total_bytes,
                    *started_at_ms,
                )),
                _ => None,
            })
            .collect()
    };
    active.extend(installs.jobs.running().iter().map(activity::install_active));
    active.extend(installs.payload_waits.activity());
    active.extend(share::activity());
    active.extend(join::self_play::activity());
    // Off the async workers: the record's lock is held while a pass writes its file.
    active.extend(
        tokio::task::spawn_blocking(save_backup_run::activity)
            .await
            .unwrap_or_default(),
    );
    Json(activity::snapshot(q.since, active))
}

#[derive(Deserialize)]
struct ListJobsQuery {
    /// Only jobs that changed after this event number: a row's `seq`, the
    /// `x-ps5upload-last-seq` header of an earlier answer, or an `id:` from `/api/events`.
    since_seq: Option<u64>,
    /// At most this many rows: the next ones after `since_seq`, else the newest.
    limit: Option<usize>,
}

/// GET /api/jobs?since_seq=&limit= — transfers (`kind: "transfer"`), installs (`kind: "install"`,
/// whose `job` is the status `/api/pkg/install/status` gives) and payloads that wait for an install
/// (`kind: "payload"`), newest first; with `since_seq`, oldest
/// change first so a poller's cursor never skips a job. `GET /api/jobs/{id}` and its `cancel` take
/// either id. The job map keeps the last 256 finished jobs.
async fn list_jobs(
    State(state): State<AppState>,
    installs: pkg_install::PkgInstallStateHandle,
    Query(q): Query<ListJobsQuery>,
) -> impl IntoResponse {
    let bus = event_bus::bus();
    // Read before the jobs: an event that lands in between is seen again next time, not missed.
    let last_seq = bus.last_seq();
    let jobs = state.jobs.lock().unwrap_or_else(|e| e.into_inner());
    let mut rows: Vec<(u64, u64, serde_json::Value)> = jobs
        .iter()
        .map(|(uuid, s)| {
            let id = uuid.to_string();
            let seq = bus.job_seq(&id);
            let row = serde_json::json!({
                "job_id": id,
                "kind": "transfer",
                "status": match s {
                    JobState::Running { .. } => "running",
                    JobState::Done {..} => "done",
                    JobState::Failed {..} => "failed",
                },
                "seq": seq,
                "job": with_live_notes(*uuid, serde_json::json!(s)),
            });
            (seq, s.started_at_ms(), row)
        })
        .collect();
    drop(jobs);
    rows.extend(installs.jobs.all().iter().map(|st| {
        let seq = bus.job_seq(&st.job);
        let mut row = install::job_list_entry(st);
        row["seq"] = seq.into();
        // An install's `started_at` is in seconds.
        (seq, st.started_at.saturating_mul(1000), row)
    }));
    rows.extend(
        installs
            .payload_waits
            .rows()
            .into_iter()
            .map(|(id, started_at_ms, mut row)| {
                let seq = bus.job_seq(&id);
                row["seq"] = seq.into();
                (seq, started_at_ms, row)
            }),
    );
    match q.since_seq {
        Some(after) => {
            rows.retain(|r| r.0 > after);
            rows.sort_by_key(|r| r.0);
        }
        None => rows.sort_by_key(|r| std::cmp::Reverse(r.1)),
    }
    rows.truncate(q.limit.unwrap_or(usize::MAX));
    // A truncated page's cursor is its own last row, or the rest would be skipped.
    let cursor = match (q.since_seq, q.limit) {
        (Some(_), Some(limit)) if rows.len() == limit => rows.last().map_or(last_seq, |r| r.0),
        _ => last_seq,
    };
    let summary: Vec<serde_json::Value> = rows.into_iter().map(|r| r.2).collect();
    (
        [("x-ps5upload-last-seq", cursor.to_string())],
        Json(summary),
    )
}

// ─── Bug-report bundling (browser / self-hosted web UI) ──────────────────────

/// One entry to place in the bundle. Exactly one of `text` / `base64` is used;
/// `text` wins when both are present.
#[derive(Deserialize)]
struct BugBundleEntry {
    /// Zip-relative path, e.g. "logs/app.jsonl". Traversal is rejected.
    path: String,
    #[serde(default)]
    text: Option<String>,
    #[serde(default)]
    base64: Option<String>,
}

#[derive(Deserialize)]
struct BugBundleReq {
    #[serde(default)]
    filename: Option<String>,
    entries: Vec<BugBundleEntry>,
}

/// Reject anything that could escape the archive root or produce a surprising
/// path on extraction. The client builds these names, but the engine is a
/// network service and must not trust its caller.
fn bundle_path_ok(p: &str) -> bool {
    !p.is_empty()
        && p.len() <= 200
        && !p.starts_with('/')
        && !p.starts_with('\\')
        && !p.contains("..")
        && !p.contains(':')
        && !p.contains('\0')
        && p.split('/')
            .all(|seg| !seg.is_empty() && seg != "." && seg != "..")
}

/// Zips the bundle's entries, or says why not.
fn build_bug_bundle(entries: &[BugBundleEntry]) -> Result<Vec<u8>, (StatusCode, String)> {
    use base64::Engine as _;
    use std::io::{Cursor, Write};

    // A bundle is diagnostics, not a file transfer. Cap it so a malformed or
    // hostile caller cannot drive the engine's memory through the roof.
    const MAX_TOTAL: usize = 64 * 1024 * 1024;

    let failed = |why: &str| (StatusCode::INTERNAL_SERVER_ERROR, why.to_string());
    let mut buf = Cursor::new(Vec::<u8>::new());
    let mut total = 0usize;
    let mut zw = zip::ZipWriter::new(&mut buf);
    let opts: zip::write::SimpleFileOptions = zip::write::SimpleFileOptions::default()
        .compression_method(zip::CompressionMethod::Deflated);
    for e in entries {
        if !bundle_path_ok(&e.path) {
            return Err((
                StatusCode::BAD_REQUEST,
                format!("unsafe entry path: {}", e.path),
            ));
        }
        let bytes: Vec<u8> = if let Some(t) = &e.text {
            t.as_bytes().to_vec()
        } else if let Some(b) = &e.base64 {
            base64::engine::general_purpose::STANDARD
                .decode(b)
                .map_err(|_| {
                    (
                        StatusCode::BAD_REQUEST,
                        format!("entry {} has invalid base64", e.path),
                    )
                })?
        } else {
            Vec::new()
        };
        total = total.saturating_add(bytes.len());
        if total > MAX_TOTAL {
            return Err((
                StatusCode::PAYLOAD_TOO_LARGE,
                "bundle too large".to_string(),
            ));
        }
        zw.start_file(e.path.clone(), opts)
            .map_err(|_| failed("zip entry failed"))?;
        zw.write_all(&bytes)
            .map_err(|_| failed("zip write failed"))?;
    }
    zw.finish().map_err(|_| failed("zip finish failed"))?;
    Ok(buf.into_inner())
}

/// POST /api/bug-report/bundle — zip client-supplied entries and return the
/// archive as a download.
///
/// The desktop app builds its bundle in the Tauri shell, which can read the
/// local log files and open a save dialog. A browser can do neither, so the
/// self-hosted web UI had no way to produce a bug report at all — it rendered
/// the whole form and then said "requires the desktop app", which is where a
/// user who has just hit a bug finds out they cannot report it.
///
/// The client already holds everything the bundle needs (its own log ring, the
/// engine log tail over HTTP, the PS5 snapshot and payload logs), so the engine
/// only has to do the two things a browser cannot: build the zip and hand it
/// back as an attachment.
async fn bug_report_bundle_handler(Json(req): Json<BugBundleReq>) -> axum::response::Response {
    if req.entries.is_empty() {
        return json_err(StatusCode::BAD_REQUEST, "entries is required").into_response();
    }
    let filename = req.filename;
    let entries = req.entries;
    let count = entries.len();
    // Deflating up to 64 MiB takes a while: not on an async worker, which serves every console.
    let built = match tokio::task::spawn_blocking(move || build_bug_bundle(&entries)).await {
        Ok(built) => built,
        Err(e) => {
            return json_err(
                StatusCode::INTERNAL_SERVER_ERROR,
                format!("bundle task failed: {e}"),
            )
            .into_response()
        }
    };
    let buf = match built {
        Ok(buf) => buf,
        Err((status, why)) => return json_err(status, why).into_response(),
    };

    // Keep the leaf name simple: it lands in the user's Downloads folder and is
    // echoed into a Content-Disposition header.
    let name = filename
        .as_deref()
        .filter(|n| {
            !n.is_empty()
                && n.len() <= 128
                && n.chars()
                    .all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.'))
        })
        .unwrap_or("ps5upload-bugreport.zip");

    let body = buf;
    crate::log_info!(
        "bug-report bundle: {} entries, {} bytes, name={}",
        count,
        body.len(),
        name
    );
    let mut headers = axum::http::HeaderMap::new();
    headers.insert(
        axum::http::header::CONTENT_TYPE,
        axum::http::HeaderValue::from_static("application/zip"),
    );
    if let Ok(v) = axum::http::HeaderValue::from_str(&format!("attachment; filename=\"{name}\"")) {
        headers.insert(axum::http::header::CONTENT_DISPOSITION, v);
    }
    (StatusCode::OK, headers, body).into_response()
}

// ─── Entry point ──────────────────────────────────────────────────────────────

/// Every connection the engine accepts sends at once (TCP_NODELAY). Without it a small
/// write waits until the peer acknowledges the last one, and a Linux peer that is also
/// sending (the Remote Play page's pad input) holds its acks up to 40 ms: Remote Play frames
/// reached the page ~10-30 ms late on Linux, the "net" figure in its stats. Measured on a
/// Linux loopback: video frames at 60/s with pad input 20/s took 9 ms (median) and 33 ms (95th
/// percentile) to arrive; with this, 0.2 and 0.7 ms. Bulk transfers are written in large
/// chunks, so they lose nothing by it.
fn no_delay(
    l: tokio::net::TcpListener,
) -> axum::serve::TapIo<tokio::net::TcpListener, fn(&mut tokio::net::TcpStream)> {
    use axum::serve::ListenerExt;
    fn set(tcp: &mut tokio::net::TcpStream) {
        let _ = tcp.set_nodelay(true);
    }
    l.tap_io(set as fn(&mut tokio::net::TcpStream))
}

/// Cooperative shutdown signal. Set by either the parent-watcher
/// thread (stdin EOF when parent died) or a Unix signal handler
/// (SIGTERM / SIGINT — `kill` from systemd, ^C from a dev terminal).
/// `axum::serve(...).with_graceful_shutdown` awaits this future,
/// drains in-flight requests up to the cap, then returns. Replaces
/// a `process::exit(0)` torn-down hard exit that left in-flight
/// transfers / pkg-host streams dropped abruptly.
///
/// `notify_one` stores a permit when nothing waits yet, so a parent that dies while the server
/// is still starting (before this future is polled) is not missed; `notify_waiters` dropped it
/// and left only the 10 s hard exit.
static SHUTDOWN: tokio::sync::Notify = tokio::sync::Notify::const_new();

async fn shutdown_signal() {
    let notify = &SHUTDOWN;
    // Race the cooperative notify with platform signal handlers so
    // both manual `kill` and parent-death paths get clean drain.
    //
    // Signal-handler install can fail under restrictive sandboxes
    // (Snap, Flatpak, some AppImage configs with seccomp). Prior
    // code used `.expect()` and panicked the runtime in that case;
    // now we fall back to "notify-only" so the engine still shuts
    // down cooperatively when the parent process exits.
    #[cfg(unix)]
    {
        use tokio::signal::unix::{signal, SignalKind};
        match (
            signal(SignalKind::terminate()),
            signal(SignalKind::interrupt()),
        ) {
            (Ok(mut sigterm), Ok(mut sigint)) => {
                tokio::select! {
                    _ = notify.notified() => {}
                    _ = sigterm.recv() => {
                        stderr_quiet("[ps5upload-engine] SIGTERM — shutting down");
                    }
                    _ = sigint.recv() => {
                        stderr_quiet("[ps5upload-engine] SIGINT — shutting down");
                    }
                }
            }
            _ => {
                crate::log_warn!(
                    "could not install SIGTERM/SIGINT handlers — falling back to notify-only shutdown (sandbox?)"
                );
                notify.notified().await;
            }
        }
    }
    #[cfg(not(unix))]
    {
        // Windows: ctrl-c only. SIGTERM-equivalent is the Windows
        // service control manager, out of scope for the dev path.
        tokio::select! {
            _ = notify.notified() => {}
            _ = tokio::signal::ctrl_c() => {
                stderr_quiet("[ps5upload-engine] Ctrl-C — shutting down");
            }
        }
    }
}

fn trigger_shutdown() {
    SHUTDOWN.notify_one();
}

/// How long the drain may take once a stop was asked for. Under Docker's 10 seconds before SIGKILL.
const DRAIN_CEILING: std::time::Duration = std::time::Duration::from_secs(8);

/// After a stop was asked for: a response that does not finish in time does not get to keep the
/// process, and the journal is flushed before it goes. Not for an engine inside a phone app, whose
/// process is the app.
fn spawn_drain_ceiling() {
    std::thread::spawn(|| {
        std::thread::sleep(DRAIN_CEILING);
        stderr_quiet("[ps5upload-engine] drain took too long — exiting");
        ps5upload_core::events::emit(
            ps5upload_core::events::Cat::System,
            ps5upload_core::events::Level::Info,
            "engine_stop",
            None,
            "engine stopped with requests still open",
        );
        event_journal::flush_now();
        std::process::exit(0);
    });
}

/// How long a stopping engine waits for its resumable image builds to save where they are.
/// Inside [`DRAIN_CEILING`], which ends the process whatever is still going.
const SAVE_AT_STOP: std::time::Duration = std::time::Duration::from_secs(6);

/// What a stopping engine does about its running jobs: waits, at most `limit`, for the
/// resumable image builds that are writing (`saving` says how many) to make what they wrote
/// durable and save a checkpoint there. Answers how many had not by then.
///
/// It does not wait for jobs to finish. A conversion can take hours more, and the engine has
/// let its port go by now: nothing could show the job or stop it, the app's next engine would
/// know nothing of it, and that engine clears unfinished outputs it does not know as leftovers
/// (or goes on from the same checkpoint, writing the same file). Nor does it cancel them: a
/// cancelled build removes its partial output, which is exactly what must be kept. So a build
/// that can be gone on from saves its place and stops, and the others end with the process, as
/// they do when it is killed. The engine never outlives its parent by more than the drain.
fn save_running_builds(limit: std::time::Duration, saving: impl Fn() -> usize) -> usize {
    let end = std::time::Instant::now() + limit;
    loop {
        let left = saving();
        if left == 0 || std::time::Instant::now() >= end {
            return left;
        }
        std::thread::sleep(std::time::Duration::from_millis(20));
    }
}

/// The jobs running now.
fn running_job_count(jobs: &Mutex<HashMap<Uuid, JobState>>) -> usize {
    jobs.lock()
        .unwrap_or_else(|e| e.into_inner())
        .values()
        .filter(|j| matches!(j, JobState::Running { .. }))
        .count()
}

/// Print to stderr without panicking. `eprintln!` panics when stderr is a closed pipe, which is
/// exactly the state a dead desktop parent leaves behind (it was reading our stderr): the
/// parent-watch thread died on its first message and the engine lived on, holding its port.
fn stderr_quiet(msg: &str) {
    use std::io::Write;
    let _ = writeln!(std::io::stderr(), "{msg}");
}

/// Spawn the parent-watch thread when running under the desktop shell.
///
/// **Why:** the engine binds 19113. If the parent (Tauri shell) dies
/// abruptly — taskkill /F, segfault, panic, OOM, kernel kill, power
/// loss recovery — `kill_on_drop(true)` on the parent side never
/// fires (no `Drop` runs on a crashed process), and the engine is
/// orphaned holding the port. Next launch can't bind 19113 and the
/// user is stuck until they manually kill the orphan.
///
/// **How:** the parent spawns us with `Stdio::piped()` for stdin and
/// holds the write end; the OS guarantees that handle is closed when
/// the parent process dies, however it dies. We park a thread on a
/// blocking `stdin().read()`. When read returns Ok(0) (EOF), the
/// parent is gone — exit immediately. No FFI, no per-OS code, no env
/// crates needed. Works the same on Linux, macOS, Windows.
///
/// **Gating:** opt-in via `PS5UPLOAD_PARENT_WATCH=1` so a developer
/// running the engine standalone (`cargo run -p ps5upload-engine`)
/// doesn't get auto-killed when their stdin closes (e.g. piping a
/// file in, or running headless under nohup).
fn spawn_parent_watcher() {
    if std::env::var("PS5UPLOAD_PARENT_WATCH").as_deref() != Ok("1") {
        return;
    }
    std::thread::spawn(|| {
        use std::io::Read;
        // Single-byte read in a loop: any data the parent sends is
        // ignored, but a 0-byte return means EOF (parent's pipe write
        // end was closed → parent died, however that happened).
        let mut buf = [0u8; 64];
        let mut stdin = std::io::stdin().lock();
        let why = loop {
            match stdin.read(&mut buf) {
                Ok(0) => break "parent process died (stdin EOF)".to_string(),
                Ok(_) => continue,
                Err(e) => break format!("parent-watch stdin read error: {e}"),
            }
        };
        // Shut down first: the parent that read our stderr is usually gone, so nothing
        // printed from here on may be able to stop this thread.
        trigger_shutdown();
        stderr_quiet(&format!(
            "[engine] {why}; finishing open requests and saving resumable builds, then exiting"
        ));
        // Belt-and-braces watchdog: if axum's graceful-shutdown drain takes
        // longer than 10 seconds (e.g. a stuck pkg-host range read), hard-exit
        // so we don't keep the port held by a zombie engine after the parent
        // is gone.
        std::thread::sleep(std::time::Duration::from_secs(10));
        stderr_quiet("[engine] graceful shutdown timed out; hard exit");
        std::process::exit(0);
    });
}

/// Configuration for the engine server. Shared by the desktop CLI
/// entry (`run_cli`) and the in-process mobile entry
/// (`serve_in_process`); the two differ only in these flags.
pub struct EngineConfig {
    /// Socket to bind. Desktop: `"0.0.0.0:19113"` (so the PS5 can reach
    /// `/pkg-host/*` for fakepkg installs). Mobile in-process: the same
    /// (`0.0.0.0:19113`, so the PS5 can fetch packages from the phone); the
    /// renderer uses loopback, and the guard keeps `/api/*` local.
    pub bind: String,
    /// Default PS5 transfer address. Per-request `addr` params override
    /// it, so this is only a fallback.
    pub ps5_addr: String,
    /// Install the stdin-EOF parent-watcher. Desktop sidecar only — on
    /// mobile the engine shares the app process, so there is no parent
    /// pipe to watch.
    pub parent_watch: bool,
    /// On bind/serve failure, use the historic `process::exit` codes
    /// (desktop sidecar) instead of returning `Err` (mobile, where
    /// exiting would kill the whole app).
    pub exit_on_error: bool,
    /// Extra peers allowed past the loopback guard (besides loopback), set
    /// from `PS5UPLOAD_ALLOW_IP` (comma-separated IPs or CIDR ranges). Lets
    /// remote desktop clients reach the `/api/*` surface when self-hosting.
    pub allow_ips: Vec<AllowRule>,
    /// Also serve over HTTPS on this port (`PS5UPLOAD_HTTPS`, `PS5UPLOAD_HTTPS_PORT`; see
    /// https_serve.rs). `None`: plain HTTP alone.
    pub https_port: Option<u16>,
}

/// Core server entry. Builds the router, binds, and serves until
/// graceful shutdown. Behavior is identical to the former `main`; the
/// `EngineConfig` flags select desktop-sidecar vs. in-process behavior.
async fn run(cfg: EngineConfig) -> anyhow::Result<()> {
    // The port first: everything below touches the data directory and the journal, and an engine
    // that finds a sibling already serving must leave without having touched either.
    // Bind `0.0.0.0` so the PS5 can fetch `/pkg-host/*` for fakepkg
    // installs. The loopback-guard middleware (above) gates every
    // other route to peers whose source IP is on the loopback range,
    // preserving the pre-2.2.52 "API is local-only" invariant for
    // everything that isn't the deliberately PS5-facing pkg-host
    // route. Pre-2.2.52 we bound `127.0.0.1`, which kept the API
    // safe from the LAN by accident — but also broke pkg install
    // because the PS5 couldn't reach the same listener it had to
    // download from.
    let bind = cfg.bind.clone();
    let listener = match tokio::net::TcpListener::bind(&bind).await {
        Ok(l) => l,
        Err(e) => {
            // Mobile / in-process: never exit the process (that would
            // kill the whole app) — surface the bind failure as an Err
            // for the caller to log/retry.
            if !cfg.exit_on_error {
                return Err(anyhow::anyhow!(
                    "in-process engine failed to bind {bind}: {e}"
                ));
            }
            // Port already bound. Don't panic — that's both noisy in
            // the user's engine.log and surfaces to the renderer as
            // "engine request failed" with no useful diagnostic.
            // Probe whether the port answers a TCP connect at all
            // (cheap, no extra HTTP-client dep). If it does, an
            // engine — ours or otherwise — is up and the Tauri
            // shell's probe-then-spawn flow on the next start() will
            // pick the right action (use it / surface an error).
            // Exit 0 in that case. If even the connect fails, the
            // port's in some half-bound state (e.g. TIME_WAIT or
            // permissions) — exit non-zero with a clear log.
            // Probe via loopback rather than `bind` (which is `0.0.0.0`
            // and not a routable connect target). If something is bound
            // on this port at all, the loopback form will accept.
            let probe_addr = bind.replacen("0.0.0.0", "127.0.0.1", 1);
            let connectable = tokio::time::timeout(
                std::time::Duration::from_millis(500),
                tokio::net::TcpStream::connect(&probe_addr),
            )
            .await
            .ok()
            .and_then(|r| r.ok())
            .is_some();
            if connectable {
                stderr_quiet(&format!(
                    "[ps5upload-engine] {bind} already bound by another \
                     process (likely a sibling engine); exiting 0",
                ));
                return Ok(());
            }
            stderr_quiet(&format!(
                "[ps5upload-engine] failed to bind {bind}: {e} \
                 (port held by an unresponsive process — kill it or \
                 override with PS5UPLOAD_ENGINE_PORT)",
            ));
            std::process::exit(2);
        }
    };
    // The hello tells each console's PS5Upload Play this port (before any session opens).
    if let Ok(at) = listener.local_addr() {
        mesh_api::set_listening(at);
    }
    // Convert (and the package viewer) read games on saved servers and the console in place.
    convert_source::register();
    // Every management call (hardware, filesystem, apps, ...) goes through one transport
    // seam in the core crate; this registers the AVA1 implementation over the shared pool.
    host_guard::log_settings();
    // A console it cannot serve is a `helper_not_ava1` error, never another protocol.
    ps5upload_ava1::mgmt::install();
    // Friends' PS5s over the engine's own tailnet node: a listener of their own on 127.0.0.1 that
    // serves only their two sockets (tailnet_guest.rs), which the node serves on this engine's
    // HTTP port (the port bound, a fallback one included). Before the node starts; kept while the
    // engine serves.
    let _guest = tailnet_guest::boot(listener.local_addr().map_or(0, |a| a.port())).await;
    // The engine's own tailnet node (when turned on) and the away routing (tailnet_engine.rs).
    tailnet_engine::boot();
    // The consoles' USB Ethernet adapters (experimental): probes them and settles which link
    // transfers use (usbnet_engine.rs). The router it answers through is installed above.
    usbnet_engine::boot();
    // Every new session says who this engine is, whatever opened it (Devices showed a phone
    // that had only checked the console's status as an app from before 8.0.0).
    // At home, also put this device on the PS5's Tailscale list (tailnet_api::list_me_at_home).
    ps5upload_ava1::pool::on_new_session(|console| {
        mesh_api::greet(console);
        tailnet_api::list_me_at_home(console);
    });
    // A console the router starts sending another way (home to Tailscale or back): the AVA1
    // pool lets go of what it learnt the old way (#1055).
    ps5upload_core::route::on_change(|host| ps5upload_ava1::pool::pool().route_changed(host));
    // Renamed variables: the old name is read once with a deprecation line. Archives stream
    // (nothing is staged or held back to inflate), so both settings are accepted and reported
    // but change nothing.
    for (new, old) in [ZIP_RAM_THRESHOLD_ENV, ARCHIVE_STAGE_ENV] {
        if renamed_env(new, old).is_some() {
            crate::log_info!("{new} is set; archives stream now, so it has no effect");
        }
    }
    // One-time 6.0 upgrade clean-up of files no 6.x code reads (moved aside, never deleted).
    if let Some(dir) = ps5upload_core::state_dir::state_dir() {
        let moved = migrate_6::run_host(&dir);
        if !moved.is_empty() {
            crate::log_info!(
                "6.0 upgrade: moved old files nothing reads any more to {}: {}",
                dir.join("legacy-5x").display(),
                moved.join(", ")
            );
        }
    }
    // SPEC.md §14.3: expire old AVA1 job directories at start and then daily.
    ava1_api::spawn_journal_gc();
    // One line at startup: where the AVA1 state lives, which key this engine is, and how many
    // consoles trust it. The per-transfer `protocol=` line stays per transfer.
    let ava = ps5upload_ava1::pool();
    crate::log_info!(
        "{}",
        ava1_startup_line(
            &ava.ava_dir().display().to_string(),
            &ava.identity_prefix(),
            ava.paired_count()
        )
    );
    if cfg.parent_watch {
        spawn_parent_watcher();
    }
    // Route ps5upload-core's log stream into the same ring the engine's
    // own logs land in, so the renderer's Log tab sees *both* sources
    // (reconcile per-parent progress, transfer retries, etc.) without
    // having to install a separate pipe for core diagnostics.
    ps5upload_core::log::set_sink(|msg| engine_log::record("info", msg.to_string()));
    // clog!/core_debug! lines, with their level and category. The level setting comes off disk
    // first, so a raise made before a restart is still in force (until it runs out).
    ps5upload_core::log::set_leveled_sink(engine_log::core_sink);
    // The converter's build code (shared with the console program) logs through the same ring.
    engine_log::install_convert_sink();
    log_levels::load_saved();
    diag_api::mark_started();
    // The bug-report journal: every crate's events (ps5upload_core::events) land on disk here.
    event_journal::install();
    ps5upload_core::events::emit(
        ps5upload_core::events::Cat::System,
        ps5upload_core::events::Level::Info,
        "engine_start",
        None,
        format!("engine {} started", env!("CARGO_PKG_VERSION")),
    );

    let ps5_addr = cfg.ps5_addr.clone();
    let guard_cfg = LoopbackGuardConfig {
        allowed_ips: cfg.allow_ips.clone().into(),
    };

    // 2048, not 512: one process fans events for up to 12 consoles, and
    // a lagging SSE consumer that falls more than `capacity` behind
    // silently drops events — including terminal job events the UI
    // never recovers from. Headroom is cheap; lost terminals aren't.
    let (events_tx, _) = broadcast::channel(2048);

    let state = AppState {
        jobs: Arc::new(Mutex::new(HashMap::new())),
        default_ps5_addr: ps5_addr.clone(),
        events_tx,
    };
    // "Use less of this computer" as it was last set (#632).
    workshop_api::load();
    // Play Together: the defaults a self-hosted engine takes from its environment, then "Invites
    // work" and the rest as they were last set.
    self_host::log_settings();
    // Read now, so that a wrong folder is said at the start and not at the first page.
    let _ = webui::served();
    join::load_invites();
    // "Play from another device": an expired code leaves the hub; remembered devices can knock.
    join::self_play::spawn_keeper();
    // PS5Upload Play: a `play` event on the feed when a console's status changes.
    play_app::spawn_feed();
    // …the grant each console's helper hands its app, renewed while the session lasts…
    play_app::spawn_grants();
    // …and a LAN responder so the app finds this engine without the helper (UDP 19261).
    if let Ok(at) = listener.local_addr() {
        play_discovery::start(at, cfg.allow_ips.clone());
    }
    // The built-in hub, only when PS5UPLOAD_HUB_LISTEN asks for it (a listener of its own).
    builtin_hub::start().await;

    // The Collection's automatic refresh (a no-op until a folder is added).
    collection_api::spawn_auto_refresh();
    // Install sessions live in their own state (served by pkg_install::api_router below); the helper
    // log mirror also reads it, to stay off a console while an install runs.
    let pkg_state = std::sync::Arc::new(pkg_install::PkgInstallState::restored());
    // Automatic save backups wait for an install too.
    save_backup::watch_installs(pkg_state.clone());
    mesh_drive::watch_installs(pkg_state.clone());
    // Copies each connected console's helper log into the event journal.
    {
        let jobs = state.jobs.clone();
        let installs = pkg_state.clone();
        helper_mirror::spawn(std::sync::Arc::new(move || {
            installs.jobs.any_active()
                || jobs
                    .lock()
                    .map(|g| g.values().any(|s| matches!(s, JobState::Running { .. })))
                    .unwrap_or(true)
        }));
    }

    let state_jobs_for_presence = state.jobs.clone();
    let jobs_at_stop = state.jobs.clone();
    let sweep_installs = pkg_state.clone();
    let stop_installs = pkg_state.clone();
    // Packages the PS5's own page asks this engine to install (#1170; off unless turned on).
    install_help::spawn(pkg_state.clone());
    let (app, mcp_state) = build_app_and_mcp(
        state,
        pkg_state,
        guard_cfg,
        host_guard::base_path(),
        queue_api::QueueState::from_env(),
    );
    // Mirror to stdout (terminal users) AND the engine.log ring
    // (post-mortem diagnosis from the desktop shell once the
    // terminal is closed). Printed only once the bind has succeeded:
    // it used to come first, so a log showing it proved nothing about
    // whether the engine was actually listening.
    // Never `println!`: it panics when stdout is a closed pipe (the app that started the
    // engine already gone), and the engine then never serves.
    {
        use std::io::Write;
        let _ = writeln!(
            std::io::stdout(),
            "[ps5upload-engine] listening on http://{bind}  (ps5={ps5_addr})"
        );
    }
    crate::log_info!("listening on http://{bind}  (ps5={ps5_addr})");
    // Fan boosts end on time and are undone even if the app closed in between.
    fan_boost::spawn_sweeper();
    // Automatic save backups run here, not in a window: they carry on with no app open.
    save_backup::spawn(
        &bind,
        &std::env::var("PS5UPLOAD_BASE_URL").unwrap_or_default(),
    );
    // Save backups to a network share: on an interval, or when a game is closed (#592).
    save_backup_server::spawn();
    // Save sync between two consoles: suggests a copy after a game closes, and keeps the games
    // the user turned on in step by itself (save_sync_auto).
    save_sync::spawn();
    // Mesh Drive folders are kept in sync here too, app open or not.
    mesh_drive::spawn();
    // A console that runs hot, for the person who asked to be told (alerts.rs).
    alerts::spawn_heat_watch();
    // What the person asked to be done at a time of day, with no window open.
    automations::spawn();
    home_assistant::spawn();
    pkg_install::spawn_stale_upload_sweep(sweep_installs);
    // What the other devices see of this engine, with no window open to say so.
    mesh_api::spawn_presence(state_jobs_for_presence);
    // A test engine only: a recorded session played as a live Play Together host
    // (PS5UPLOAD_DEV_REPLAY_HOST, rp_dev_replay.rs). Nothing without the variable.
    rp_dev_replay::start_from_env();
    // Server copies an earlier run left behind (an extract that failed, then the app closed)
    // are removed here: nothing else knows them after a restart.
    tokio::task::spawn_blocking(remote::fetch::sweep_stale_copies);
    // The same for a share's made files and a speed test's, by age: another engine may be
    // running on this data folder, and what it made lately is in use.
    tokio::task::spawn_blocking(|| {
        share::sweep_left_shares();
        if let Some(cutoff) = std::time::SystemTime::now().checked_sub(SPEED_TEST_KEEP) {
            sweep_older_than(&speed_test_dir(), cutoff);
        }
        // What a copy from a PS5 to a server had staged when the engine was cut off: a whole game
        // file at most. A day, because the folder is as old as its last new file.
        if let Some(cutoff) = std::time::SystemTime::now().checked_sub(RELAY_KEEP) {
            sweep_older_than(&relay_dir(), cutoff);
        }
    });
    tokio::task::spawn_blocking(settings_backup::seal_old_backups);
    // Graceful shutdown: when the parent-watcher fires (stdin EOF), the
    // SHUTDOWN Notify wakes this future, axum stops
    // accepting new connections, drains in-flight ones, then returns.
    // `spawn_drain_ceiling` is the hard ceiling: an open `/api/events`, a
    // browser upload or a `/pkg-host` read would otherwise hold the drain
    // until Docker's SIGKILL, and the stop line below would never be written.
    // `into_make_service_with_connect_info::<SocketAddr>` is what makes
    // the `ConnectInfo<SocketAddr>` extractor work in the loopback-guard
    // middleware. Without this, axum hands handlers a generic ConnectInfo
    // and the middleware would have to fall back to header-based source
    // detection (less reliable, easier to spoof from a hostile LAN peer).
    // The same router over HTTPS when asked (https_serve.rs); it stops with the HTTP server.
    let (https_stop, https_stop_rx) = tokio::sync::watch::channel(false);
    if let Some(aria2) = aria2_rpc::current() {
        aria2.start_with_shutdown(https_stop_rx.clone());
    }
    if let Some(port) = cfg.https_port {
        let https_bind = match bind.rsplit_once(':') {
            Some((host, _)) => format!("{host}:{port}"),
            None => format!("0.0.0.0:{port}"),
        };
        tokio::spawn(https_serve::start(https_bind, app.clone(), https_stop_rx));
    }
    let served = if cfg.exit_on_error {
        axum::serve(
            no_delay(listener),
            app.into_make_service_with_connect_info::<std::net::SocketAddr>(),
        )
        .with_graceful_shutdown(async move {
            shutdown_signal().await;
            let _ = https_stop.send(true);
            // Ports this engine holds open on the router (Play Rooms over the internet) are
            // given back now, while the connections drain.
            tokio::spawn(join_net::nat::release_all());
            stop_installs.payload_waits.stop_all();
            // An open MCP subscription would hold the drain up for as long as its client stays.
            mcp_state.begin_shutdown();
            spawn_drain_ceiling();
            // This process is on its way out, and the jobs it runs end with it. A resumable
            // image build saves where it is first (see `save_running_builds`).
            ps5upload_convert_core::image_build::save_and_stop();
        })
        .await
    } else {
        serve_rebindable(&bind, listener, app, async move {
            shutdown_signal().await;
            let _ = https_stop.send(true);
            tokio::spawn(join_net::nat::release_all());
            stop_installs.payload_waits.stop_all();
            mcp_state.begin_shutdown();
        })
        .await
    };
    // Whatever is still held on the router goes before the process does (nothing held: at once).
    join_net::nat::release_all().await;
    let running = running_job_count(&jobs_at_stop);
    if cfg.exit_on_error {
        let unsaved = tokio::task::spawn_blocking(|| {
            save_running_builds(SAVE_AT_STOP, ps5upload_convert_core::image_build::saving)
        })
        .await
        .unwrap_or(0);
        if running > 0 {
            stderr_quiet(&format!(
                "[ps5upload-engine] stopped with {running} job(s) running ({unsaved} image build(s) not saved to the last byte)"
            ));
        }
    }
    ps5upload_core::events::emit(
        ps5upload_core::events::Cat::System,
        ps5upload_core::events::Level::Info,
        "engine_stop",
        None,
        &if running == 0 {
            "engine stopped".to_string()
        } else {
            format!("engine stopped with {running} job(s) running")
        },
    );
    event_journal::flush_now();
    if let Err(e) = served {
        stderr_quiet(&format!("[ps5upload-engine] axum serve terminated: {e}"));
        if cfg.exit_on_error {
            std::process::exit(3);
        }
        return Err(anyhow::anyhow!("axum serve terminated: {e}"));
    }
    Ok(())
}

/// The whole HTTP surface: every route and layer, nothing started. `base` is the URL prefix
/// (`PS5UPLOAD_BASE_URL`), empty for the root.
#[cfg(test)]
fn build_app(
    state: AppState,
    pkg_state: pkg_install::PkgInstallStateHandle,
    guard_cfg: LoopbackGuardConfig,
    base: &str,
) -> Router {
    build_app_and_mcp(
        state,
        pkg_state,
        guard_cfg,
        base,
        queue_api::QueueState::from_env(),
    )
    .0
}

/// [`build_app`], and the MCP server in it: an open subscription must be told when the engine stops.
fn build_app_and_mcp(
    state: AppState,
    pkg_state: pkg_install::PkgInstallStateHandle,
    guard_cfg: LoopbackGuardConfig,
    base: &str,
    queue: queue_api::QueueState,
) -> (Router, mcp::McpState) {
    let mcp_events = state.events_tx.clone();
    let ps5_addr = state.default_ps5_addr.clone();
    // Job snapshots onto the numbered feed of `GET /api/events`.
    event_bus::forward_jobs(&state.events_tx);
    let op_registry = std::sync::Arc::new(ops::OpRegistry::default());
    let ops_router = ops::router(op_registry.clone(), state.clone(), pkg_state.clone());
    let activity_installs = pkg_state.clone();
    let jobs_installs = pkg_state.clone();
    let helper_stop_installs = pkg_state.clone();
    let helper_uninstall_installs = pkg_state.clone();
    let home_restart_installs = pkg_state.clone();
    let eject_installs = pkg_state.clone();
    let browser_payload_installs = pkg_state.clone();
    let health_fix_installs = pkg_state.clone();
    let cleanup_installs = pkg_state.clone();
    let trash_uses = collection_tidy_api::InUse {
        installs: pkg_state.clone(),
        queue: queue.clone(),
    };
    // Files' folder sizes (#974): the measuring worker sleeps until something is queued.
    folder_sizes::start(pkg_state.clone());
    // The helper sends the engine starts itself (PS5Upload Play's Host, host_helper.rs).
    helper_send::set_installs(pkg_state.clone());
    let app = Router::new()
        .route("/", get(ui_handler))
        .route(
            "/api/activity",
            get(
                move |st: State<AppState>, Query(q): Query<activity::SinceQuery>| {
                    activity_handler(st, activity_installs.clone(), q)
                },
            ),
        )
        .route("/api/activity/label", post(activity::label_handler))
        .route("/api/data-folder", get(state_io::data_folder_handler))
        .route("/api/alerts", get(alerts::get_list).post(alerts::post_add))
        .route(
            "/api/alerts/{id}",
            post(alerts::post_change).delete(alerts::delete_one),
        )
        .route("/api/alerts/{id}/test", post(alerts::post_test))
        .route(
            "/api/automations",
            get(automations::get_list).post(automations::post_add),
        )
        .route(
            "/api/automations/{id}",
            post(automations::post_change).delete(automations::delete_one),
        )
        .route("/api/automations/{id}/run", post(automations::post_run))
        .route("/api/automations/{id}/stop", post(automations::post_stop))
        .route("/api/ps5/status", get(ps5_status))
        .route("/api/ps5/connect-timings", get(ps5_connect_timings))
        .route("/api/ps5/link-history", get(ps5_link_history))
        .route("/api/ps5/port-check", get(ps5_port_check))
        .route("/api/ps5/toast", post(ps5_toast))
        .route("/api/ps5/readiness", get(ps5_readiness))
        .route(
            ps5upload_core::mgmt_proxy::ROUTE,
            post(mgmt_route::mgmt_call_handler),
        )
        .route("/api/ps5/health/scan", get(health_scan_handler))
        .route("/api/net/doctor", get(net_doctor_handler))
        .route("/api/net/doctor/reply", get(net_doctor_reply_handler))
        .route("/api/net/way", get(net_way_handler))
        .route("/api/ps5/trophies", get(trophies_api::trophies_handler))
        .route(
            "/api/ps5/trophies/earned",
            get(trophies_api::earned_handler),
        )
        .route("/api/ps5/trophies/icon", get(trophies_api::icon_handler))
        .route("/api/speed-test/prepare", post(speed_test_prepare_handler))
        .route("/api/speed-test/cleanup", post(speed_test_cleanup_handler))
        .route("/api/ps5/health/junk", get(health_junk_handler))
        .route(
            "/api/ps5/health/fix",
            post(move |Json(req): Json<HealthFixReq>| {
                health_fix_handler(health_fix_installs.clone(), req)
            }),
        )
        .route("/api/ps5/cleanup", post(ps5_cleanup))
        .route("/api/ps5/volumes", get(ps5_volumes))
        .route("/api/ps5/drive-name", axum::routing::put(drive_names::put))
        .route("/api/ps5/pkg/scan-external", get(ps5_pkg_scan_external))
        .route("/api/ps5/pkg/metadata", get(ps5_pkg_metadata))
        .route("/api/ps5/list-dir", get(ps5_list_dir))
        .route("/api/ps5/space-check", post(space_check::handler))
        .route("/api/ps5/disk-usage", post(disk_usage::start))
        .route("/api/ps5/disk-usage/{id}", get(disk_usage::status))
        .route("/api/ps5/disk-usage/{id}/cancel", post(disk_usage::cancel))
        .route("/api/ps5/folder-sizes", get(folder_sizes::sizes))
        .route(
            "/api/ps5/folder-sizes/queue",
            get(folder_sizes::queue_status),
        )
        .route("/api/ps5/folder-sizes/measure", post(folder_sizes::measure))
        .route("/api/ps5/folder-sizes/cancel", post(folder_sizes::cancel))
        .route("/api/ps5/cleanup/scan", post(console_cleanup_api::scan))
        .route(
            "/api/ps5/tailnet",
            get(tailnet_api::status).post(tailnet_api::op),
        )
        .route(
            "/api/tailnet",
            get(tailnet_api::engine_status).post(tailnet_api::engine_op),
        )
        .route(
            "/api/ps5/usbnet",
            get(usbnet_api::status).post(usbnet_api::op),
        )
        .route("/api/tailnet/route", get(tailnet_api::route))
        .route("/api/tailnet/check", get(tailnet_api::check))
        .route("/api/tailnet/via", get(tailnet_api::via))
        .route("/api/tailnet/consoles", get(tailnet_discover::consoles))
        .route("/api/tailnet/consoles/add", post(tailnet_discover::add))
        .route(
            "/api/ps5/cleanup/scan/{id}",
            get({
                let queue = queue.clone();
                move |state: State<AppState>,
                      path: axum::extract::Path<u32>,
                      q: Query<console_cleanup_api::AddrQuery>| {
                    console_cleanup_api::scan_status(queue.clone(), state, path, q)
                }
            }),
        )
        .route(
            "/api/ps5/cleanup/scan/{id}/apply",
            post({
                let queue = queue.clone();
                move |axum::extract::Path(id): axum::extract::Path<u32>,
                      Json(req): Json<console_cleanup_api::ApplyBody>| {
                    console_cleanup_api::apply(cleanup_installs.clone(), queue.clone(), id, req)
                }
            }),
        )
        .route(
            "/api/ps5/cleanup/apply/{id}",
            get(console_cleanup_api::apply_status),
        )
        .route("/api/ps5/cleanup/cancel", post(console_cleanup_api::cancel))
        .route(
            "/api/ps5/install/cancel",
            get(install_cancel_api::probe).post(install_cancel_api::cancel),
        )
        .route(
            "/api/ps5/addon/uninstall",
            get(addon_uninstall_api::probe).post(addon_uninstall_api::uninstall),
        )
        // One game's own system library, from a file the person brings.
        .route("/api/ps5/game-libraries", get(own_library_api::libraries))
        .route(
            "/api/ps5/game-libraries/add",
            post(own_library_api::add_library),
        )
        .route(
            "/api/ps5/game-libraries/remove",
            post(own_library_api::remove_library),
        )
        .route("/api/ps5/console-tasks", get(console_tasks_api::list))
        .route("/api/ps5/console-sync", get(console_sync_api::snapshot))
        .route("/api/ps5/leases", get(console_sync_api::list))
        .route("/api/ps5/leases/check", post(console_sync_api::check))
        .route("/api/ps5/console-library", get(console_sync_api::library))
        .route(
            "/api/ps5/console-tasks/cancel",
            post(console_tasks_api::cancel),
        )
        .route("/api/ps5/console-shares", get(console_shares_api::list))
        .route(
            "/api/ps5/console-shares/save",
            post(console_shares_api::save),
        )
        .route(
            "/api/ps5/console-shares/remove",
            post(console_shares_api::remove),
        )
        .route("/api/ava1/identity", get(ava1_api::identity_handler))
        .route("/api/ava1/console", get(ava1_api::console_handler))
        .route("/api/ava1/pairing", get(ava1_api::pairing_handler))
        .route(
            "/api/ava1/pairing/confirm",
            post(ava1_api::pairing_confirm_handler),
        )
        .route(
            "/api/ava1/pairing/start",
            post(ava1_api::pairing_start_handler),
        )
        .route(
            "/api/ava1/pairing/cancel",
            post(ava1_api::pairing_cancel_handler),
        )
        .route(
            "/api/ava1/pairing/allow",
            post(ava1_api::pairing_allow_handler),
        )
        .route(
            "/api/ava1/pairing/forget",
            post(ava1_api::pairing_forget_handler),
        )
        .route(
            "/api/ava1/same-console",
            post(ava1_api::same_console_handler),
        )
        .route("/api/game/inspect", post(inspect::inspect_handler))
        .route(
            "/api/game/inspect/image",
            get(inspect::inspect_image_handler),
        )
        .route(
            "/api/game/inspect/files",
            get(inspect::inspect_files_handler),
        )
        .route("/api/fpkg/inspect", post(fpkg_api::fpkg_inspect_handler))
        .route("/api/fpkg/build", post(fpkg_api::fpkg_build_handler))
        .route("/api/fpkg/delete", post(fpkg_api::fpkg_delete_handler))
        .route("/api/fpkg/finish", post(fpkg_api::fpkg_finish_handler))
        .route("/api/fpkg/unchecked", get(fpkg_api::fpkg_unchecked_handler))
        .route("/api/fpkg/ampr-emu", post(ampr_emu_api::ampr_emu_handler))
        .route(
            "/api/fpkg/zstd-runtime",
            post(ampr_emu_api::zstd_runtime_handler),
        )
        .route(
            "/api/fpkg/ampr-index",
            post(ampr_index_api::ampr_index_handler),
        )
        .route("/api/fpkg/estimate", post(fpkg_api::fpkg_estimate_handler))
        .route(
            "/api/fpkg/languages",
            post(fpkg_api::fpkg_languages_handler),
        )
        .route("/api/fpkg/extract", post(fpkg_api::fpkg_extract_handler))
        .route(
            "/api/fpkg/extract/free-check",
            post(archive_free::free_check_handler),
        )
        .route(
            "/api/fpkg/extract/cleanup",
            post(fpkg_api::fpkg_extract_cleanup_handler),
        )
        .route("/api/exfat/build", post(fpkg_api::exfat_build_handler))
        .route("/api/folder/build", post(fpkg_api::folder_build_handler))
        .route(
            "/api/image/browse",
            post(image_browse::image_browse_handler),
        )
        .route(
            "/api/image/edit/check",
            post(image_edit_in_place::check_handler),
        )
        .route(
            "/api/collection/settings",
            get(collection_api::get_settings).put(collection_api::put_settings),
        )
        .route("/api/collection/library", get(collection_api::get_library))
        .route("/api/collection/games/{id}", get(collection_api::get_game))
        .route(
            "/api/collection/games/{id}/cover",
            get(collection_api::get_cover),
        )
        .route(
            "/api/collection/scan",
            get(collection_api::get_scan).post(collection_api::post_scan),
        )
        .route(
            "/api/collection/scan/cancel",
            post(collection_api::post_scan_cancel),
        )
        .route("/api/collection/export", get(collection_api::get_export))
        .route("/api/collection/console", get(collection_api::get_console))
        .route(
            "/api/collection/check",
            get(collection_check_api::get_checks).post(collection_check_api::post_check),
        )
        .route(
            "/api/collection/check/cancel",
            post(collection_check_api::post_check_cancel),
        )
        .route("/api/games/installed", get(games_api::list_installed))
        .route("/api/console-backup/scan", post(console_backup::post_scan))
        .route(
            "/api/console-backup/backup",
            post(console_backup::post_backup),
        )
        .route(
            "/api/console-backup/inspect",
            post(console_backup::post_inspect),
        )
        .route(
            "/api/console-backup/restore",
            post(console_backup::post_restore),
        )
        .route(
            "/api/console-backup/status",
            get(console_backup::get_status),
        )
        .route(
            "/api/console-backup/cancel",
            post(console_backup::post_cancel),
        )
        .route(
            "/api/save-backup",
            get(save_backup::get_view).put(save_backup::put_settings),
        )
        .route("/api/save-backup/run", post(save_backup::post_run))
        .route(
            "/api/save-backup/server",
            get(save_backup_server::get_view).put(save_backup_server::put_settings),
        )
        .route(
            "/api/save-backup/server/run",
            post(save_backup_server::post_run),
        )
        .route(
            "/api/save-backup/server/list",
            get(save_backup_server::get_list),
        )
        .route(
            "/api/save-backup/server/restore",
            post(save_backup_server::post_restore),
        )
        // What a backup run is doing and did, kept as it goes (#895).
        .route("/api/save-backup/runs", get(save_backup_pass::get_runs))
        .route(
            "/api/save-backup/runs/now",
            get(save_backup_pass::get_runs_now),
        )
        .route(
            "/api/save-backup/runs/cancel",
            post(save_backup_pass::post_cancel),
        )
        .route(
            "/api/save-backup/runs/continue",
            post(save_backup_pass::post_continue),
        )
        // Console folders backed up with the saves (#899).
        .route("/api/save-backup/folders", get(save_folders::get_list))
        .route(
            "/api/save-backup/folders/check",
            get(save_folders::get_check),
        )
        .route(
            "/api/save-backup/folders/restore",
            post(save_folders::post_restore),
        )
        .route("/api/play-history", get(play_history::get_history))
        .route("/api/play-history/art", get(play_art::get_art))
        .route("/api/play-history/total", post(play_totals::post_total))
        .route(
            "/api/home-assistant",
            get(home_assistant::get_view).put(home_assistant::put_settings),
        )
        .route("/api/save-backup/list", get(save_backup::get_list))
        .route("/api/save-backup/picture", get(save_moments::get_picture))
        // A copy of each backup on the PS5's own internal, M.2 or USB drive.
        .route(
            "/api/save-backup/console/drives",
            get(save_backup_console::get_drives),
        )
        .route(
            "/api/save-backup/console/list",
            get(save_backup_console::get_list),
        )
        .route(
            "/api/save-backup/console/restore",
            post(save_backup_console::post_restore),
        )
        .route("/api/save-backup/switch", get(emulator_saves::get_switch))
        .route("/api/save-backup/ps2", get(ps2_saves::get_ps2))
        .route("/api/save-backup/restore", post(save_backup::post_restore))
        .route(
            "/api/save-backup/restore-file",
            post(save_backup::post_restore_file),
        )
        .route("/api/save-backup/note", get(save_backup::get_note))
        .route(
            "/api/save-backup/snapshot",
            post(save_backup::post_snapshot),
        )
        .route(
            "/api/save-backup/import-ps4",
            post(save_backup::post_import_ps4),
        )
        .route("/api/save-backup/share", post(save_copy::post_share))
        // The same, written into the user's Decrypted folder of a backup place (#886).
        .route("/api/save-backup/export", post(save_backup::post_export))
        .route(
            "/api/save-backup/reset-check",
            post(save_reset_check::post_check),
        )
        .route("/api/save-backup/loose", post(save_loose::post_find))
        .route(
            "/api/save-backup/loose/restore",
            post(save_loose::post_restore),
        )
        .route(
            "/api/save-backup/openable",
            post(save_openable::post_beside),
        )
        // A shared save's zip comes as the body, written to disk as it arrives (its own limit).
        .route(
            "/api/save-backup/use-shared",
            post(save_copy::post_use_shared),
        )
        // Another user's save of the same game on the same console (#612).
        .route("/api/save-backup/copy", post(save_copy::post_copy))
        // The same user's save of another version of the game (another region or edition).
        .route("/api/save-backup/convert", post(save_copy::post_convert))
        .route("/api/save-backup/now", post(save_backup::post_back_up_now))
        .route("/api/save-backup/latest", get(save_backup::get_latest))
        .route(
            "/api/save-backup/restore-to-user",
            post(save_copy::post_restore_to_user),
        )
        // A backup made on another PS5, which can be off (#1101).
        .route(
            "/api/save-backup/restore-to-console",
            post(save_copy::post_restore_to_console),
        )
        .route("/api/save-backup/consoles", get(save_backup::get_consoles))
        .route(
            "/api/save-backup/copy-console",
            post(save_copy::post_copy_console),
        )
        .route(
            "/api/save-backup/copy-console/targets",
            get(save_copy::get_copy_targets),
        )
        // One user's saves kept in step across two consoles, on the user's say-so.
        .route("/api/save-sync", get(save_sync::get_view))
        .route(
            "/api/save-sync/pair",
            axum::routing::put(save_sync::put_pair),
        )
        .route(
            "/api/save-sync/pair/remove",
            post(save_sync::post_remove_pair),
        )
        .route("/api/save-sync/status", get(save_sync::get_status))
        .route("/api/save-sync/apply", post(save_sync::post_apply))
        .route("/api/save-sync/dismiss", post(save_sync::post_dismiss))
        .route("/api/save-sync/games", get(save_sync_auto::get_games))
        .route(
            "/api/save-sync/auto",
            axum::routing::put(save_sync_auto::put_auto),
        )
        .route(
            "/api/save-sync/sync-now",
            post(save_sync_auto::post_sync_now),
        )
        .route("/api/save-sync/resolve", post(save_sync_auto::post_resolve))
        .route(
            "/api/save-sync/first-copy",
            post(save_sync_auto::post_first_copy),
        )
        .route(
            "/api/shared/{name}",
            get(shared_state::get_doc).put(shared_state::put_doc),
        )
        .route("/api/shared/{name}/schema", get(shared_state::schema))
        // The console list and settings with names and types, every platform.
        .route(
            "/api/consoles",
            get(consoles_api::list).put(consoles_api::put),
        )
        .route(
            "/api/consoles/settings",
            axum::routing::patch(consoles_api::patch_settings),
        )
        .route(
            "/api/consoles/document",
            get(consoles_api::get_document).put(consoles_api::put_document),
        )
        .route(
            "/api/settings",
            get(settings_api::get).patch(settings_api::patch),
        )
        .route("/api/games/{id}", get(games_api::get_game))
        .route("/api/games/{id}/refresh", post(games_api::refresh))
        .route("/api/console-snapshots/keep", post(games_api::keep))
        .route("/api/console-snapshots/forget", post(games_api::forget))
        .route(
            "/api/collection/trash/preview",
            post({
                let uses = trash_uses.clone();
                move |req| collection_tidy_api::post_trash_preview(uses.clone(), req)
            }),
        )
        .route(
            "/api/collection/trash/apply",
            post({
                let uses = trash_uses.clone();
                move |req| collection_tidy_api::post_trash_apply(uses.clone(), req)
            }),
        )
        .route(
            "/api/collection/rename",
            get(collection_tidy_api::get_rename).post({
                let uses = trash_uses.clone();
                move |req| collection_tidy_api::post_rename(uses.clone(), req)
            }),
        )
        .route(
            "/api/collection/organize/plan",
            post(collection_tidy_api::post_organize_plan),
        )
        .route(
            "/api/collection/organize/plan/start",
            post(collection_tidy_api::post_organize_plan_start),
        )
        .route(
            "/api/collection/organize/plan/status",
            get(collection_tidy_api::get_organize_plan_status),
        )
        .route(
            "/api/collection/organize/plan/cancel",
            post(collection_tidy_api::post_organize_plan_cancel),
        )
        .route(
            "/api/collection/organize/apply",
            post(collection_tidy_api::post_organize_apply),
        )
        .route(
            "/api/collection/organize/runs",
            get(collection_tidy_api::get_organize_runs),
        )
        .route(
            "/api/collection/organize/revert",
            post(collection_tidy_api::post_organize_revert),
        )
        .route("/api/collection/junk", get(collection_tidy_api::get_junk))
        .route(
            "/api/collection/junk/scan",
            post(collection_tidy_api::post_junk_scan),
        )
        .route(
            "/api/collection/junk/cancel",
            post(collection_tidy_api::post_junk_cancel),
        )
        .route(
            "/api/collection/junk/clean",
            post(collection_tidy_api::post_junk_clean),
        )
        .route("/api/collection/macos", get(collection_tidy_api::get_macos))
        .route(
            "/api/collection/macos/finder",
            axum::routing::put(collection_tidy_api::put_macos_finder),
        )
        .route(
            "/api/collection/macos/spotlight",
            post(collection_tidy_api::post_macos_spotlight),
        )
        .route("/api/local/list-dir", get(local_list_dir_handler))
        .route(
            "/api/video/mp4",
            get(video_mp4::status).post(video_mp4::start),
        )
        .route("/api/video/mp4/job", get(video_mp4::job))
        .route("/api/video/mp4/stop", post(video_mp4::stop))
        .route("/api/local/game-icon", get(local_game_icon_handler))
        .route("/api/local/storage-roots", get(local_storage_roots_handler))
        .route("/api/ps5/fs/delete", post(ps5_fs_delete))
        .route("/api/ps5/fs/move", post(ps5_fs_move))
        .route("/api/ps5/fs/unpack", post(ps5_fs_unpack))
        .route("/api/ps5/fs/extract", post(ps5_fs_extract))
        .route("/api/pkg/install-parts", post(pkg_install_parts))
        .route("/api/ps5/fs/download-url", post(console_download::handler))
        .route("/api/ps5/fs/get", get(console_file_get::handler))
        .route("/api/ps5/captures/thumb", get(capture_thumbs::handler))
        .route("/api/ps5/dump", post(app_dump_api::dump))
        .route("/api/ps5/dumps", get(app_dump_runs::list))
        .route("/api/ps5/fs/copy", post(ps5_fs_copy))
        .route("/api/ps5/fs/op-status", get(ps5_fs_op_status))
        .route("/api/ps5/fs/op-cancel", post(ps5_fs_op_cancel))
        .route("/api/ps5/fs/mount", post(ps5_fs_mount))
        .route("/api/ps5/fs/unmount", post(ps5_fs_unmount))
        .route(
            "/api/ps5/usb/eject",
            post(move |Json(req): Json<UsbEjectReq>| ps5_usb_eject(eject_installs.clone(), req)),
        )
        .route("/api/ps5/saves/open", post(ps5_save_open))
        .route("/api/ps5/saves/close", post(ps5_save_close))
        .route("/api/ps5/saves/owner", post(ps5_save_owner))
        .route("/api/ps5/app/launch", post(ps5_app_launch))
        .route("/api/ps5/app/hub", post(ps5_app_hub))
        .route("/api/ps5/app/register", post(ps5_app_register))
        .route("/api/ps5/app/unregister", post(ps5_app_unregister))
        .route(
            "/api/ps5/app/uninstall-source",
            get(uninstall_source::plan_handler),
        )
        .route("/api/ps5/hw/info", get(ps5_hw_info))
        .route("/api/ps5/hw/temps", get(ps5_hw_temps))
        .route("/api/ps5/syslog/tail", get(ps5_syslog_tail))
        .route("/api/ps5/time/get", get(ps5_time_get_route))
        .route("/api/ps5/time/sync", post(ps5_time_sync_route))
        .route(
            "/api/ps5/smp-meta/control",
            post(ps5_smp_meta_control_route),
        )
        .route("/api/ps5/smp-meta/stats", get(ps5_smp_meta_stats_route))
        .route("/api/ps5/hw/power", get(ps5_hw_power))
        .route("/api/ps5/hw/storage", get(ps5_hw_storage))
        .route("/api/ps5/hw/drive-sensors", get(ps5_hw_drive_sensors))
        // the running game's sampled frame rate, live and captured (#774)
        .route("/api/ps5/hw/fps", get(game_fps_api::fps_live))
        .route(
            "/api/ps5/hw/fps/capture",
            get(game_fps_api::fps_capture_get),
        )
        .route(
            "/api/ps5/hw/fps/capture/start",
            post(game_fps_api::fps_capture_start),
        )
        .route(
            "/api/ps5/hw/fps/capture/stop",
            post(game_fps_api::fps_capture_stop),
        )
        .route(
            "/api/ps5/hw/fps/capture/csv",
            get(game_fps_api::fps_capture_csv),
        )
        .route("/api/ps5/proc/list", get(ps5_proc_list))
        .route("/api/ps5/app/lifecycle", post(ps5_app_lifecycle))
        .route("/api/ps5/klog", get(ps5_klog))
        // The app-managed corpus: the user builds it by importing a pack or
        // scanning a console, and every later backport reuses it.
        .route("/api/fakelibs/corpus", get(fakelibs_api::get_corpus))
        .route("/api/ps5/title-sdk-pair", get(fakelibs_api::title_sdk_pair))
        .route("/api/fakelibs/import", post(fakelibs_api::import))
        // Backport packs: inspect a folder the user downloaded, and take its
        // fakelib/ into the corpus. Path-based — a pack eboot is far too big
        // to push through an upload and straight back out again.
        .route("/api/backport/pack", get(fakelibs_api::inspect_pack))
        .route("/api/backport/pack/import", post(fakelibs_api::import_pack))
        .route("/api/fakelibs/scan", post(fakelibs_api::start_scan))
        .route("/api/fakelibs/scan/{id}", get(fakelibs_api::scan_status))
        .route(
            "/api/fakelibs/set/{id}",
            axum::routing::delete(fakelibs_api::delete_set),
        )
        .route("/api/ps5/net/interfaces", get(ps5_net_interfaces))
        .route(
            "/api/cache/artwork",
            get(cache_artwork_stats).delete(cache_artwork_clear),
        )
        .route("/api/ps5/appinfo", get(ps5_appinfo_query))
        .route(
            "/api/ps5/title-records",
            get(title_records_api::title_records),
        )
        .route(
            "/api/ps5/apps/hidden",
            get(ps5_hidden_icons).post(ps5_set_icon_hidden),
        )
        .route("/api/ps5/focus", get(ps5_focus))
        .route("/api/ps5/net/ports", get(ps5_net_ports))
        // 8.0.0: this engine as one of the devices that use a console (mesh_api.rs).
        .route("/api/mesh/me", get(mesh_api::me_get).post(mesh_api::me_set))
        .route("/api/mesh/state", get(mesh_api::state))
        .route("/api/mesh/activity", post(mesh_api::activity))
        .route("/api/mesh/lock", post(mesh_api::lock))
        .route("/api/mesh/device", post(mesh_api::device))
        .route("/api/mesh/settings", post(mesh_api::settings))
        .route(
            "/api/mesh/doc",
            get(mesh_api::doc_get).post(mesh_api::doc_put),
        )
        .route("/api/mesh/announce", post(mesh_api::announce))
        // 8.0.0 Mesh Drive (mesh_drive.rs).
        .route("/api/drive", get(mesh_drive::list))
        .route("/api/drive/local", get(mesh_drive::local))
        .route("/api/drive/create", post(mesh_drive::create))
        .route("/api/drive/check", post(mesh_drive::check))
        .route("/api/drive/join", post(mesh_drive::join))
        .route("/api/drive/approve", post(mesh_drive::approve))
        .route("/api/drive/password", post(mesh_drive::password))
        .route("/api/drive/link", post(mesh_drive::link))
        .route("/api/drive/unlink", post(mesh_drive::unlink))
        .route("/api/drive/conflicts", get(mesh_drive::conflicts))
        .route("/api/drive/resolve", post(mesh_drive::resolve))
        .route(
            "/api/settings-backup",
            get(settings_backup::list).post(settings_backup::save),
        )
        .route("/api/settings-backup/get", get(settings_backup::get))
        .route("/api/drive/leave", post(mesh_drive::leave))
        .route("/api/drive/delete", post(mesh_drive::delete))
        .route("/api/drive/pause", post(mesh_drive::pause))
        .route("/api/drive/sync", post(mesh_drive::sync_now))
        .route("/api/drive/confirm", post(mesh_drive::confirm))
        .route(
            "/api/ps5/files/prefs",
            get(console_files_api::prefs_get_handler),
        )
        .route(
            "/api/ps5/files/prefs/set",
            post(console_files_api::prefs_set_handler),
        )
        .route(
            "/api/ps5/files/handoff/put",
            post(console_files_api::handoff_put_handler),
        )
        .route(
            "/api/ps5/files/handoff/take",
            post(console_files_api::handoff_take_handler),
        )
        .route("/api/ps5/fs/read-preview", post(ps5_fs_read_preview))
        .route("/api/ps5/process/list", get(ps5_process_list))
        .route("/api/ps5/elfldr/health", get(ps5_elfldr_health))
        .route("/api/ps5/helper-silence", get(helper_silence::route))
        .route("/api/ampr/trace", get(ampr_trace::status))
        .route("/api/ampr/trace/start", post(ampr_trace::start))
        .route("/api/ampr/trace/stop", post(ampr_trace::stop))
        .route("/api/ampr/trace/collect", post(ampr_trace::collect))
        .route("/api/ampr/trace/generate", post(ampr_trace::generate))
        .route(
            "/api/ampr/profile",
            get(ampr_trace::profile_get).delete(ampr_trace::profile_delete),
        )
        .route(
            "/api/ps5/helper/replace-copy",
            post(helper_copies_api::replace_copy_handler),
        )
        .route(
            "/api/ps5/helper/restore-previous",
            post(helper_copies_api::restore_previous_handler),
        )
        .route(
            "/api/ps5/helper/store-in-pldmgr",
            post(helper_copies_api::store_in_pldmgr_handler),
        )
        .route("/api/ps5/pldmgr", get(pldmgr_api::overview))
        .route("/api/ps5/pldmgr/launch", post(pldmgr_api::launch))
        .route("/api/ps5/pldmgr/delete", post(pldmgr_api::delete))
        .route("/api/ps5/pldmgr/autoload", post(pldmgr_api::autoload))
        .route("/api/ps5/pldmgr/store", post(pldmgr_api::store))
        .route(
            "/api/ps5/pldmgr/upload",
            post(pldmgr_api::upload).layer(axum::extract::DefaultBodyLimit::max(128 * 1024 * 1024)),
        )
        .route("/api/ps5/elfldr/ensure", post(ps5_elfldr_ensure))
        .route(
            "/api/ps5/convert-runtime",
            post(convert_runtime::put_handler),
        )
        .route(
            "/api/ps5/convert-ampr-emu",
            post(convert_runtime::put_ampr_emu_handler),
        )
        .route("/api/ps5/process/kill", post(ps5_process_kill))
        .route("/api/ps5/power/control", post(ps5_power_control))
        .route(
            "/api/ps5/helper/stop",
            post(
                move |headers: HeaderMap,
                      Query(confirm): Query<together_guard::ConfirmQuery>,
                      Json(req): Json<HelperStopReq>| {
                    ps5_helper_stop(helper_stop_installs.clone(), headers, confirm, req)
                },
            ),
        )
        .route(
            "/api/ps5/helper/uninstall",
            post(
                move |headers: HeaderMap,
                      Query(confirm): Query<together_guard::ConfirmQuery>,
                      Json(req): Json<HelperUninstallReq>| {
                    ps5_helper_uninstall(helper_uninstall_installs.clone(), headers, confirm, req)
                },
            ),
        )
        .route(
            "/api/ps5/home/restart",
            post(
                move |headers: HeaderMap,
                      Query(confirm): Query<together_guard::ConfirmQuery>,
                      Json(req): Json<home_restart_api::HomeRestartReq>| {
                    home_restart_api::restart(home_restart_installs.clone(), headers, confirm, req)
                },
            ),
        )
        .route("/api/ps5/power/telemetry", get(ps5_power_telemetry))
        .route("/api/ps5/power/wake", post(ps5_power_wake))
        .route("/api/ps5/power/wake-login", post(ps5_power_wake_login))
        .route(
            "/api/ps5/power/wake-login/passcode",
            post(wake_login_api::answer),
        )
        // Remote Play stream spike (rp_stream_api).
        .route("/api/ps5/rp/ws", get(rp_stream_api::ws))
        .route("/api/ps5/rp/session", get(rp_stream_api::current))
        .route("/api/ps5/rp/controller", get(rp_stream_api::controller))
        .route(
            "/api/ps5/rp/pair/attempts",
            get(rp_diag::pair_attempts_handler),
        )
        // Remote Play with no app page (rp_control.rs), this computer only.
        .route("/api/ps5/rp/start", post(rp_stream_api::control::start))
        .route("/api/ps5/rp/stop", post(rp_stream_api::control::stop))
        .route(
            "/api/ps5/rp/settings",
            post(rp_stream_api::control::settings),
        )
        .route(
            "/api/ps5/rp/passcode",
            post(rp_stream_api::control::passcode),
        )
        .route(
            "/api/ps5/rp/keyboard",
            post(rp_stream_api::control::keyboard),
        )
        .route("/api/ps5/rp/mic", post(rp_stream_api::control::mic))
        .route("/api/ps5/rp/replay", get(rp_stream_api::replay))
        // Remote Play for a local script or agent (#615), this computer only.
        .route("/api/ps5/rp/frame", get(rp_stream_api::automation::frame))
        .route("/api/ps5/rp/input", post(rp_stream_api::automation::input))
        .route(
            "/api/ps5/rp/picture",
            post(rp_stream_api::automation::picture),
        )
        .route(
            "/api/ps5/rp/input/release",
            post(rp_stream_api::automation::release),
        )
        // The live feed for OBS (#635), this computer only.
        .route(
            "/api/ps5/rp/live.ts",
            get(rp_stream_api::live_feed::live_ts),
        )
        .route(
            "/api/ps5/rp/live/status",
            get(rp_stream_api::live_feed::status),
        )
        // Go live (#635): the Remote Play stream to YouTube, Twitch, Kick, Facebook, custom.
        .route("/api/stream/status", get(rp_golive::status))
        .route("/api/stream/start", post(rp_golive::start))
        .route("/api/stream/stop", post(rp_golive::stop))
        .route("/api/stream/destinations", post(rp_golive::add_destination))
        .route(
            "/api/stream/destinations/{id}",
            post(rp_golive::update_destination).delete(rp_golive::remove_destination),
        )
        .route(
            "/api/stream/tools/ffmpeg/install",
            post(rp_golive::install_ffmpeg),
        )
        .route("/api/ps5/vinput/caps", get(vinput_api::caps))
        .route("/api/ps5/vinput/ws", get(vinput_api::ws))
        .route(
            "/api/ps5/vinput",
            get(vinput_api::http_get).put(vinput_api::http_put),
        )
        .route("/api/ps5/vinput/report", post(vinput_api::http_report))
        .route(
            "/api/ps5/vinput/text",
            get(vinput_text::status)
                .post(vinput_text::start)
                .delete(vinput_text::stop),
        )
        .route("/api/ps5/vinput/text/setup", get(vinput_text::setup))
        .route("/rp-player", get(rp_stream_api::player))
        .route("/app-icon/{name}", get(app_icon::file))
        .route("/pad", get(pad_link::page))
        .route("/api/pad/ws", get(pad_link::ws))
        // Play Together (#641): guests as Players 2-4 (join.rs).
        .route("/join", get(join::page))
        .route("/join/lang/{name}", get(join_lang::file))
        .route("/api/join/ws", get(join::ws))
        .route("/api/join/relay", get(join::relay))
        .route("/api/join/bridge", get(join::bridge))
        .route("/api/join/signal", get(join::signal))
        // Play Together routes (join_route.rs): the checks socket a guest measures its ways with,
        // and what the host and an agent read about each guest's way.
        .route("/api/join/probe", get(join_route::probe))
        .route("/api/join/routes", get(join::routes))
        // The connection check for internet play (join_net/netcheck.rs): read-only.
        .route("/api/join/netcheck", get(join_net::netcheck::route))
        .route("/api/join", get(join::get_state))
        // A test guest this engine runs for a local script or agent (join_test_guest.rs).
        .route(
            "/api/join/test-guest",
            get(join_test_guest::status).post(join_test_guest::start),
        )
        .route("/api/join/test-guest/act", post(join_test_guest::act))
        .route("/api/join/test-guest/stop", post(join_test_guest::stop))
        .route("/api/join/open", post(join::open))
        .route("/api/join/close", post(join::close))
        .route("/api/join/invite", post(join::invite))
        // "Play as me": the host's private link for their own device (join.rs).
        .route("/api/join/owner", post(join::owner_link))
        .route("/api/join/owner/end", post(join::owner_end))
        // "Play from another device": a code and remembered devices (join_self.rs).
        .route("/api/join/self", get(join::self_play::get_view))
        .route("/api/join/self/code", post(join::self_play::make_code))
        // A code's lookup id, through to the hub's /self/find.
        .route("/api/join/self/find", get(join::self_play::find))
        .route("/api/join/self/rename", post(join::self_play::rename))
        .route(
            "/api/join/self/settings",
            post(join::self_play::set_settings),
        )
        .route("/api/join/self/end", post(join::self_play::end))
        .route("/api/join/self/forget", post(join::self_play::forget))
        .route("/api/join/decide", post(join::decide))
        .route("/api/join/kick", post(join::kick))
        .route("/api/join/room", post(join::room))
        .route("/api/join/unblock", post(join::unblock))
        .route("/api/join/assign", post(join::assign))
        .route("/api/join/take_back", post(join::quickplay::take_back))
        .route("/api/join/give_back", post(join::quickplay::give_back))
        .route(
            "/api/join/take_back_all",
            post(join::quickplay::take_back_all_route),
        )
        .route("/api/join/retry_pick", post(join::quickplay::retry_pick))
        .route("/api/join/restart", post(join::quickplay::restart_route))
        .route("/api/join/host_user", post(join::host_user_set))
        .route("/api/join/seat", post(join::seat))
        // Play Rooms viewers: pause or resume one, let one talk (join_room_api.rs).
        .route("/api/join/viewer", post(join::viewer_set))
        // Play Rooms: the ready check, and Recent players (the host's only, join_history.rs).
        .route("/api/join/ready", post(join::ready))
        .route("/api/join/history", get(join_history::get))
        .route("/api/join/history/forget", post(join_history::forget_route))
        .route("/api/join/preview", get(join::preview))
        .route("/api/join/rooms", get(join::rooms_proxy))
        // Is the rooms server working (hub_status.rs): the Rooms list and the invite show it.
        .route("/api/join/hub-status", get(hub_status::route))
        .route("/api/join/rooms/status", get(join::rooms_status_proxy))
        .route("/api/join/rooms/art", get(join::rooms_art_proxy))
        // A room by its code's fingerprint (13.1.10), through to the hub's /rooms/find.
        .route("/api/join/rooms/find", get(join::rooms_find_proxy))
        // A PS5Upload Play console by its console code's fingerprint (13.1.13), through to the
        // hub's /consoles/find.
        .route("/api/join/consoles/find", get(join::consoles_find_proxy))
        .route(
            "/api/join/rooms/{id}/preview",
            get(join::rooms_preview_proxy),
        )
        .route("/api/join/playing", post(join::playing))
        .route("/api/join/settings", post(join::set_settings))
        .route("/api/join/profiles", get(join::profiles))
        // Play Rooms chat and voice: the host's settings, mutes, own line and mic (join_comms.rs).
        .route("/api/join/comms", post(join_comms::set_comms))
        .route("/api/join/mute", post(join_comms::set_mute))
        .route("/api/join/chat", post(join_comms::host_chat))
        .route("/api/join/voice", post(join_comms::host_voice))
        .route("/api/join/friends", get(join_friends::list))
        .route("/api/join/friends/forget", post(join_friends::forget_route))
        .route("/api/join/friends/send", post(join_friends::send))
        .route("/api/play/app", get(play_app::ws))
        .route("/api/play/app/pair", post(play_app::pair))
        .route("/api/play/app/unpair", post(play_app::unpair))
        .route("/api/play/app/paired", get(play_app::paired))
        .route("/api/play/app/moved", post(play_app::moved))
        .route("/api/play/app/pair_confirm", post(play_app::pair_confirm))
        // PS5Upload Play on a PS5: install, update, remove, open (play_app_install.rs).
        .route("/api/play/app/installed", get(play_app_install::installed))
        .route("/api/play/app/install", post(play_app_install::install))
        .route("/api/play/app/remove", post(play_app_install::remove))
        .route("/api/play/app/open", post(play_app_install::open))
        // Share: an app's things to a friend (share/mod.rs).
        .route("/share", get(share::page))
        .route("/api/share/ws", get(share::ws))
        .route("/api/support", get(support_api::support))
        .route("/api/share", get(share::list).post(share::create))
        .route("/api/share/check", post(share::check))
        .route("/api/share/{id}", get(share::get_one).delete(share::cancel))
        .route("/api/share/{id}/decide", post(share::decide))
        .route("/api/share/receive", post(share::receive_open))
        .route(
            "/api/share/receive/{id}",
            get(share::receive_get).delete(share::receive_cancel),
        )
        .route(
            "/api/share/receive/{id}/accept",
            post(share::receive_accept),
        )
        .route(
            "/api/share/receive/{id}/use-save",
            post(share::receive_use_save),
        )
        .route(
            "/api/share/receive/{id}/data/{item}",
            get(share::receive_data),
        )
        .route(
            "/api/ps5/rp/pad-link",
            get(pad_link::get_status).post(pad_link::set_open),
        )
        .route("/api/ps5/rp/pad-link/decide", post(pad_link::decide))
        .route("/api/ps5/rp/pad-link/kick", post(pad_link::kick))
        .route("/api/ps5/rp/pad-link/control", post(pad_link::control))
        .route(
            "/api/ps5/rp/pad-link/internet",
            post(pad_link::set_internet),
        )
        .route("/api/ps5/rp/pad-relay", get(pad_link::relay))
        .route("/api/ps5/power/ddp-status", get(ps5_power_ddp_status))
        .route("/api/ps5/power/pair", post(ps5_power_pair))
        .route("/api/ps5/users/create", post(user_create_handler))
        .route("/api/ps5/users/delete", post(user_delete_handler))
        .route("/api/ps5/backup/snapshot", post(backup_snapshot_handler))
        .route("/api/ps5/backup/list", get(backup_list_handler))
        .route("/api/ps5/backup/restore", post(backup_restore_handler))
        .route("/api/ps5/backup/delete", post(backup_delete_handler))
        .route(
            "/api/ps5/remoteplay/request",
            post(remoteplay_request_handler),
        )
        .route("/api/ps5/remoteplay/status", get(remoteplay_status_handler))
        .route(
            "/api/ps5/remoteplay/readiness",
            get(remoteplay_readiness_handler),
        )
        .route(
            "/api/ps5/remoteplay/enable",
            post(remoteplay_enable_handler),
        )
        .route(
            "/api/ps5/remoteplay/cancel",
            post(remoteplay_cancel_handler),
        )
        .route("/api/ps5/notif/list", get(notif_list_handler))
        .route("/api/ps5/notif/clear", post(notif_clear_handler))
        .route("/api/ps5/activity/reset", post(activity_reset_handler))
        .route("/api/local/image/attach", post(local_image_attach))
        .route("/api/local/image/detach", post(local_image_detach))
        .route("/api/local/image/status", get(local_image_status))
        .route("/api/ps5/cheats/list", get(cheats_list_handler))
        .route("/api/ps5/cheats/get", get(cheats_get_handler))
        .route("/api/ps5/cheats/toggle", post(cheats_toggle_handler))
        .route("/api/ps5/cheats/delete", post(cheats_delete_handler))
        .route(
            "/api/ps5/cheats/delete-file",
            post(cheats_delete_file_handler),
        )
        .route("/api/ps5/cheats/reload", post(cheats_reload_handler))
        .route("/api/ps5/cheats/status", get(cheats_status_handler))
        .route(
            "/api/ps5/cheats/engine-set",
            post(cheats_engine_set_handler),
        )
        .route("/api/ps5/cheats/repos/list", get(cheats_repos_list_handler))
        .route(
            "/api/ps5/cheats/repos/search",
            get(cheats_repos_search_handler),
        )
        .route(
            "/api/ps5/cheats/repos/download",
            post(cheats_repos_download_handler),
        )
        .route("/api/ps5/activity/get", get(activity_get_handler))
        .route("/api/ps5/activity/db-query", get(activity_db_query_handler))
        .route("/api/ps5/sdk/scan", get(sdk_scan_handler))
        .route("/api/ps5/sdk/patch", post(sdk_patch_handler))
        .route("/api/ps5/sdk/restore", post(sdk_restore_handler))
        .route("/api/ps5/fw-spoof/status", get(fw_spoof_status_handler))
        .route(
            "/api/remote/connections",
            get(remote::api::list_handler).post(remote::api::add_handler),
        )
        .route(
            "/api/remote/connections/{id}",
            axum::routing::put(remote::api::update_handler).delete(remote::api::delete_handler),
        )
        .route(
            "/api/remote/connections/{id}/test",
            post(remote::api::test_saved_handler),
        )
        .merge(browser_payload::router(browser_payload_installs))
        .merge(payloads_api::router())
        .merge(console_tools_api::router())
        .merge(console_automation_api::router())
        .route("/api/remote/test", post(remote::api::test_form_handler))
        .route(
            "/api/remote/cloud",
            get(remote::api::cloud_services_handler),
        )
        .route(
            "/api/remote/connections/{id}/sign-in",
            get(remote::api::sign_in_status_handler)
                .post(remote::api::sign_in_start_handler)
                .delete(remote::api::sign_in_cancel_handler),
        )
        .route(
            "/api/remote/connections/{id}/sign-in/finish",
            post(remote::api::sign_in_finish_handler),
        )
        .route(
            "/api/remote/connections/{id}/sign-out",
            post(remote::api::sign_out_handler),
        )
        .route("/api/remote/list", post(remote::api::list_dir_handler))
        .route(
            "/api/remote/connections/{id}/host-key",
            post(remote::api::host_key_handler),
        )
        .route("/api/remote/fetch", post(remote::api::fetch_handler))
        .route(
            "/api/remote/fetch/cleanup",
            post(remote::api::fetch_cleanup_handler),
        )
        .route(
            "/api/remote/inspect-folder",
            post(remote::api::inspect_folder_handler),
        )
        .route("/api/remote/shares", post(remote::api::shares_form_handler))
        .route(
            "/api/remote/connections/{id}/shares",
            get(remote::api::shares_saved_handler),
        )
        .route("/api/ps5/saves/list", get(ps5_saves_list))
        .route("/api/ps5/screenshots/list", get(ps5_screenshots_list))
        .route("/api/ps5/videos/list", get(ps5_videos_list))
        .route("/api/ps5/smp/status", get(ps5_smp_status))
        // The same snapshot by a name that says what it is now: which mounter runs (`mounter`),
        // ShadowMount+'s state and Kraken Mount's (`kraken`).
        .route("/api/ps5/mounter/status", get(ps5_smp_status))
        .route("/api/ps5/kraken/remove", post(ps5_kraken_remove))
        .route(
            "/api/ps5/smp-emulator",
            get(ampr_emu_api::smp_emulator_handler),
        )
        .route("/api/ps5/smp/rescan", post(ps5_smp_rescan))
        .route("/api/ps5/smp/checkout", get(ps5_smp_checkout_status))
        .route("/api/ps5/smp/checkout/begin", post(ps5_smp_checkout_begin))
        .route(
            "/api/ps5/smp/checkout/finish",
            post(ps5_smp_checkout_finish),
        )
        .route("/api/ps5/smp/image-rw", get(ps5_smp_image_rw_status))
        .route("/api/ps5/smp/image-rw/begin", post(ps5_smp_image_rw_begin))
        .route(
            "/api/ps5/smp/image-rw/finish",
            post(ps5_smp_image_rw_finish),
        )
        .route("/api/ps5/hw/fan-threshold", post(ps5_hw_set_fan_threshold))
        .route(
            "/api/ps5/fan-boost",
            get(fan_boost::get).post(fan_boost::post),
        )
        .route("/api/ps5/peripheral", post(ps5_peripheral))
        .route(
            "/api/ps5/cheats/import",
            post(console_files_api::cheat_import_handler),
        )
        .route(
            "/api/ps5/minion/tile",
            post(console_files_api::minion_tile_handler),
        )
        .route("/api/ps5/minion/relay", post(ps5_page_relay::post_open))
        .route("/api/ps5/pkg/name", post(pkg_name_api::console_handler))
        .route(
            "/api/ps5/folder-rebind",
            post(console_files_api::folder_rebind_handler),
        )
        .route(
            "/api/ps5/install-help",
            get(install_help::get).post(install_help::set),
        )
        .route("/api/ps5/fs/stat", post(console_files_api::stat_handler))
        .route("/api/ps5/fs/chmod", post(ps5_fs_chmod))
        .route("/api/ps5/fs/mkdir", post(ps5_fs_mkdir))
        .route("/api/ps5/fs/write-bytes", post(ps5_fs_write_bytes))
        .route("/api/ps5/game-meta", get(ps5_game_meta))
        .route("/api/ps5/game-icon", get(ps5_game_icon))
        .route("/api/ps5/apps/installed", get(ps5_apps_installed))
        .route("/api/ps5/app-icon", get(ps5_app_icon))
        .route("/api/transfer/file", post(transfer_file_handler))
        .route("/api/transfer/dir", post(transfer_dir_handler))
        .route(
            "/api/transfer/unfinished",
            get(unfinished_api::list_handler),
        )
        .route(
            "/api/transfer/unfinished/discard",
            post(unfinished_api::discard_handler),
        )
        .route("/api/transfer/zip", post(transfer_zip_handler))
        .route("/api/transfer/ps5-to-ps5", post(ps5_to_ps5_handler))
        .route(
            "/api/transfer/ps5-to-ps5/remote",
            get(c2c_api::remote_handler),
        )
        .route("/api/transfer/ps5-to-ps5/test", post(c2c_api::test_handler))
        .route("/api/local/path-kind", get(local_path_kind_handler))
        .route(
            "/api/local/inspect-folder",
            get(local_inspect_folder_handler),
        )
        .route("/api/zip/inspect", post(zip_inspect_handler))
        .route("/api/zip/inspect/stream", post(zip_inspect_stream_handler))
        .route("/api/transfer/7z", post(transfer_7z_handler))
        .route("/api/7z/inspect", post(sevenz_inspect_handler))
        .route(
            "/api/7z/inspect/stream",
            post(sevenz_inspect_stream_handler),
        )
        .route("/api/transfer/tar", post(transfer_tar_handler))
        .route("/api/tar/inspect", post(tar_inspect_handler))
        .route("/api/tar/inspect/stream", post(tar_inspect_stream_handler))
        .route("/api/transfer/rar", post(transfer_rar_handler))
        .route("/api/rar/inspect", post(rar_inspect_handler))
        .route("/api/rar/packages", post(rar_packages_handler))
        .route("/api/archive/entries", post(archive_entries_handler))
        .route("/api/link/probe", post(link_probe_handler))
        .route("/api/link/download", post(link_download_handler))
        .route("/api/transfer/file-list", post(transfer_file_list_handler))
        .route("/api/transfer/download", post(transfer_download_handler))
        .route(
            "/api/transfer/download-zip",
            post(transfer_download_zip_handler),
        )
        .route("/api/profile/info", get(profile_info_handler))
        .route("/api/profile/username", post(profile_username_handler))
        .route(
            "/api/profile/local-username",
            post(profile_local_username_handler),
        )
        .route("/api/profile/activate", post(profile_activate_handler))
        .route("/api/profile/np/state", post(profile_np_state_handler))
        .route("/api/profile/np/backup", post(profile_np_backup_handler))
        .route("/api/profile/np/restore", post(profile_np_restore_handler))
        .route(
            "/api/profile/trophies/fix",
            post(trophy_fix_routes::trophy_fix_handler),
        )
        .route(
            "/api/profile/trophies/check",
            post(trophy_fix_routes::trophy_check_handler),
        )
        .route(
            "/api/profile/trophies/backups",
            post(trophy_fix_routes::trophy_backups_handler),
        )
        .route(
            "/api/profile/trophies/restore",
            post(trophy_fix_routes::trophy_restore_handler),
        )
        .route(
            "/api/profile/avatar",
            post(profile_avatar_handler)
                .layer(axum::extract::DefaultBodyLimit::max(12 * 1024 * 1024)),
        )
        .route(
            "/api/profile/avatar/current",
            get(profile_avatar_current_handler),
        )
        .route(
            "/api/profile/avatar/preview",
            post(profile_avatar_preview_handler)
                .layer(axum::extract::DefaultBodyLimit::max(12 * 1024 * 1024)),
        )
        .route(
            "/api/transfer/dir-reconcile",
            post(transfer_dir_reconcile_handler),
        )
        // Dry-run reconcile: walks both trees, returns the "what would
        // be sent" stats without starting an upload. Used by the
        // Upload screen's pre-flight diff preview. See
        // transfer_dir_diff_preview_handler.
        .route(
            "/api/transfer/dir-diff-preview",
            post(transfer_dir_diff_preview_handler),
        )
        .route("/api/version", get(engine_version))
        .route("/api/engine/update", get(engine_update::check))
        .route(
            "/api/jobs",
            get({
                let installs = jobs_installs.clone();
                move |st: State<AppState>, q: Query<ListJobsQuery>| {
                    list_jobs(st, installs.clone(), q)
                }
            }),
        )
        .route("/api/jobs/summaries", get(telemetry::summaries_handler))
        .route("/api/jobs/{id}/summary", get(telemetry::summary_handler))
        .route("/api/metrics", get(telemetry::metrics_handler))
        .route("/api/bug-report/bundle", post(bug_report_bundle_handler))
        .route("/api/title-meta/fetch", post(title_meta_api::fetch_handler))
        .route(
            "/api/jobs/{id}",
            get({
                let installs = jobs_installs.clone();
                move |st: State<AppState>, id: Path<String>| get_job(st, installs.clone(), id)
            }),
        )
        .route("/api/jobs/{id}/files", get(get_job_files))
        .route(
            "/api/jobs/{id}/cancel",
            post({
                let installs = jobs_installs.clone();
                move |id: Path<String>| cancel_job(installs.clone(), id)
            }),
        )
        .route("/api/jobs/{id}/pause", post(workshop_api::pause_job))
        .route("/api/jobs/{id}/resume", post(workshop_api::resume_job))
        .route("/api/workshop/jobs", get(workshop_api::get_jobs))
        .route(
            "/api/workshop/settings",
            get(workshop_api::get_settings).post(workshop_api::set_settings),
        )
        .route("/api/events", get(event_bus::events_handler))
        .route("/api/engine-logs", get(engine_logs_tail))
        .route(
            "/api/diag/log-level",
            get(diag_api::log_level_get).post(diag_api::log_level_set),
        )
        .route("/api/diag/features", get(diag_api::features))
        .route(
            "/api/logs/level",
            get(log_levels::get_level).put(log_levels::put_level),
        )
        .route("/api/logs/recent", get(log_levels::recent))
        .route("/api/event-journal", get(event_journal::events_handler))
        .route(
            "/api/ps5/helper-log-ftp",
            get(helper_mirror::ftp_log_handler),
        )
        .route("/api/debug/crash", get(debug_crash))
        .route("/api/openapi.json", get(openapi::serve))
        .with_state(state);

    // The archive passwords a person saved: the routes that open a RAR try them, and so do the
    // lists of links.
    let passwords = archive_passwords::Saved::from_env();
    passwords.report_in_diagnostics();
    let app = app.layer(axum::Extension(passwords.clone()));

    let links = archive_links::ArchiveLinks::from_env(queue.clone());
    queue.set_links(links.clone());
    links.set_passwords(passwords.clone());
    links.report_in_diagnostics();
    let aria2 = aria2_rpc::Aria2Manager::from_env(links.clone(), Some(ps5_addr.clone()));
    aria2_rpc::register(aria2.clone());
    let downloads = std::sync::Arc::new(remote_download::DownloadRegistry::default());
    links.set_downloads(downloads.clone());

    // All browser APIs must be merged before nesting under the URL prefix.
    // Package-host URLs stay at the root because the console fetches them directly.
    let app = app
        .merge(pkg_install::api_router(pkg_state.clone()))
        .merge(remote_download::router(downloads))
        .merge(queue_api::router(queue.clone()))
        .merge(archive_links::router(links.clone()))
        .merge(aria2_rpc::api_router(aria2))
        .merge(archive_passwords::router(passwords))
        .merge(homebrew_catalog::routes(homebrew_catalog::Catalog::new()))
        .merge(ops_router);

    // Queue items call this same API in-process, as the MCP server does.
    queue.attach(
        app.clone()
            .layer(axum::extract::DefaultBodyLimit::max(64 * 1024 * 1024)),
        pkg_state.clone(),
    );
    links.start();

    // The MCP server drives this same API in-process: it holds a clone of the router as it stands
    // here, without /mcp itself or the reverse-proxy prefix. The body limit and the request log are
    // what the outer layers below give an HTTP client.
    let mcp_state = mcp::McpState::new(
        app.clone()
            .layer(axum::extract::DefaultBodyLimit::max(64 * 1024 * 1024))
            .layer(middleware::from_fn(log_requests)),
        mcp_events,
        ps5_addr.clone(),
    );
    let app = app.merge(mcp::router(mcp_state.clone()));

    // Every path without a route of its own: a file or page of the app when there is a build of it
    // to serve (the Docker web UI image, webui.rs), else a 404. An unknown /api/* path is a JSON 404
    // either way.
    let app = app.fallback(api_errors::fallback);

    let app = if base.is_empty() {
        app
    } else {
        // Create Axum Router using the base URL as a prefix for all routes.
        axum::Router::new()
            .nest(base, app)
            .route(&format!("{base}/"), get(ui_handler))
    };

    let cors = CorsLayer::new()
        .allow_origin(AllowOrigin::predicate(|origin, request| {
            let Some(host) = request
                .headers
                .get(header::HOST)
                .and_then(|value| value.to_str().ok())
            else {
                return false;
            };
            origin
                .to_str()
                .ok()
                .is_some_and(|value| browser_origin_allows(value, host))
        }))
        .allow_methods(Any)
        .allow_headers(Any)
        // The renderer's JSON POST pollers would otherwise send a preflight before every request.
        .max_age(std::time::Duration::from_secs(600));

    let app = app
        .merge(pkg_install::host_router(pkg_state))
        // Explicit body-size cap. Axum's default DefaultBodyLimit is
        // 2 MiB, which is borderline for a TransferFileListReq carrying
        // tens of thousands of file paths and could silently change
        // with an axum upgrade. Setting it explicitly here documents
        // intent and protects against pathological local input from
        // OOMing the engine. 64 MiB is generous enough for our largest
        // legitimate payload (a 100k-entry file list with mid-length
        // paths is well under 30 MiB encoded JSON) and small enough
        // that a runaway request can't blow up RAM on a 4 GB box.
        .layer(axum::extract::DefaultBodyLimit::max(64 * 1024 * 1024))
        .layer(middleware::from_fn(take_small_body))
        // Request trace — inside the loopback guard (so we don't log rejected
        // LAN probes), wrapping the handlers so it times the full request.
        .layer(middleware::from_fn(log_requests))
        // `Prefer: respond-async`: outside the log, so the log shows each route's real answer;
        // inside CORS and the guards, so its 202 is an ordinary answer to an allowed request.
        .layer(middleware::from_fn_with_state(
            op_registry,
            ops::respond_async,
        ))
        // Tauri's renderer performs a few direct fetches to the sidecar for
        // liveness, job polling and streamed resources. Emit CORS headers only
        // for origins accepted by the same narrow trust rule as the guard
        // below. The guard sits outside this layer, so foreign origins are
        // rejected before CORS can answer either a simple request or preflight.
        .layer(cors)
        .layer(middleware::from_fn(web_pages::api_no_store))
        .layer(middleware::from_fn(web_pages::finish_pages))
        .layer(middleware::from_fn(browser_origin_guard))
        // Loopback-guard middleware MUST be applied last so it ends
        // up the OUTERMOST layer — axum wraps each `.layer()` around
        // the one below it. Pre-2.2.52 fix-round-2 the order was
        // (guard → cors → body-limit), which meant CORS preflight
        // requests from a LAN browser were answered 200 with
        // `Access-Control-Allow-Origin: *` BEFORE the guard saw them
        // — the actual GET still 403'd, but the engine's existence
        // and CORS posture were enumerable from the LAN. With the
        // guard outermost, an off-loopback peer hitting any
        // non-`/pkg-host/*` route is rejected immediately, before
        // body-limit / handler.
        .layer(middleware::from_fn_with_state(guard_cfg, loopback_guard))
        // Outside even the guards: their refusals are errors in the API's shape too. It also
        // works out the path without the prefix, which the guards above match on.
        .layer(middleware::from_fn_with_state(
            std::sync::Arc::<str>::from(base),
            api_errors::api_surface,
        ))
        // Outside the allowlist it feeds: behind a trusted proxy, the address that counts is the
        // client's.
        .layer(middleware::from_fn(host_guard::apply_trusted_proxy));
    (app, mcp_state)
}

fn rebind_signal() -> &'static tokio::sync::Notify {
    static SIGNAL: std::sync::OnceLock<tokio::sync::Notify> = std::sync::OnceLock::new();
    SIGNAL.get_or_init(tokio::sync::Notify::new)
}

/// Phones: drop the listening socket and bind a new one, leaving the engine and its running
/// requests alone. iOS can reclaim a suspended app's listening socket, after which nothing
/// connects and `accept` only fails, while the process itself is fine.
pub fn rebind_in_process() {
    rebind_signal().notify_one();
}

/// In-process serving: as `axum::serve`, plus `rebind_in_process`. Connections already open finish
/// on the old server, which has dropped its listener by then.
async fn serve_rebindable<F>(
    bind: &str,
    first: tokio::net::TcpListener,
    app: Router,
    shutdown: F,
) -> std::io::Result<()>
where
    F: std::future::Future<Output = ()> + Send + 'static,
{
    let (stop_all, _) = tokio::sync::watch::channel(false);
    let stop = stop_all.clone();
    tokio::spawn(async move {
        shutdown.await;
        let _ = stop.send(true);
    });
    let mut listener = first;
    loop {
        let (stop_this, stop_this_rx) = tokio::sync::oneshot::channel::<()>();
        let mut all = stop_all.subscribe();
        let serve = axum::serve(
            no_delay(listener),
            app.clone()
                .into_make_service_with_connect_info::<std::net::SocketAddr>(),
        )
        .with_graceful_shutdown(async move {
            tokio::select! {
                _ = stop_this_rx => {}
                _ = all.wait_for(|stopped| *stopped) => {}
            }
        });
        let mut serving = tokio::spawn(async move { serve.await });
        tokio::select! {
            ended = &mut serving => {
                return ended.unwrap_or_else(|e| Err(std::io::Error::other(e)));
            }
            _ = rebind_signal().notified() => {
                // The old server keeps draining on its own task.
                let _ = stop_this.send(());
                listener = loop {
                    match tokio::net::TcpListener::bind(bind).await {
                        Ok(l) => break l,
                        Err(e) => {
                            stderr_quiet(&format!(
                                "[ps5upload-engine] listening again on {bind}: {e}"
                            ));
                            tokio::time::sleep(std::time::Duration::from_millis(200)).await;
                        }
                    }
                };
            }
        }
    }
}

/// The message a caught panic carried (`catch_unwind`'s payload), for an error text.
pub(crate) fn panic_text(payload: &(dyn std::any::Any + Send)) -> String {
    payload
        .downcast_ref::<&str>()
        .map(|s| s.to_string())
        .or_else(|| payload.downcast_ref::<String>().cloned())
        .unwrap_or_else(|| "<non-string panic payload>".to_string())
}

/// Desktop sidecar entry point. Reads `PS5UPLOAD_ENGINE_PORT` /
/// `PS5_ADDR` from the environment (set by the Tauri shell when it
/// spawns the sidecar), binds `0.0.0.0`, installs the stdin parent-
/// watcher, and uses the historic `process::exit` codes on failure.
/// Behavior preserved verbatim from the former `main`.
/// Install a panic hook that records the panic into the engine log ring (so it
/// reaches the in-app Log tab + the bug bundle, not just stderr) while still
/// running the default hook (stderr print). Desktop sidecar only — the mobile
/// in-process path must not steal the host app's panic hook.
fn install_panic_logger() {
    let default = std::panic::take_hook();
    std::panic::set_hook(Box::new(move |info| {
        let loc = info
            .location()
            .map(|l| format!("{}:{}", l.file(), l.line()))
            .unwrap_or_else(|| "<unknown>".to_string());
        let msg = info
            .payload()
            .downcast_ref::<&str>()
            .map(|s| s.to_string())
            .or_else(|| info.payload().downcast_ref::<String>().cloned())
            .unwrap_or_else(|| "<non-string panic payload>".to_string());
        let bt = std::backtrace::Backtrace::force_capture();
        // engine_log caps + truncates the message, so a huge backtrace can't
        // blow up the ring.
        engine_log::record("error", format!("PANIC at {loc}: {msg}\n{bt}"));
        default(info);
    }));
}

/// A panic the phone app's own hook caught (client/src-tauri/src/mobile_log.rs), for the in-app
/// Log tab and the bug bundle. The engine's hook above is the desktop sidecar's; on a phone the
/// hook belongs to the host.
pub fn record_host_panic(text: String) {
    engine_log::record_quiet("error", text);
}

/// `ps5upload-engine --healthcheck`: exit 0 when this host's engine answers
/// `GET /api/jobs` with 200, 1 otherwise. The container images are `FROM
/// scratch` — no shell, no curl, no wget — so without this Docker and Compose
/// had nothing to run as a HEALTHCHECK. Plain std TCP, no async runtime, so it
/// works from the same binary in a fresh process.
pub fn healthcheck() -> i32 {
    use std::io::{Read, Write};
    let port: u16 = std::env::var("PS5UPLOAD_ENGINE_PORT")
        .ok()
        .and_then(|v| v.parse().ok())
        .unwrap_or(19113);
    let path = format!("{}/api/jobs", host_guard::base_path());
    let addr = std::net::SocketAddr::from(([127, 0, 0, 1], port));
    let timeout = std::time::Duration::from_secs(3);
    let ok = (|| -> std::io::Result<bool> {
        let mut stream = std::net::TcpStream::connect_timeout(&addr, timeout)?;
        stream.set_read_timeout(Some(timeout))?;
        stream.set_write_timeout(Some(timeout))?;
        stream.write_all(
            format!("GET {path} HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nConnection: close\r\n\r\n")
                .as_bytes(),
        )?;
        let mut head = [0u8; 16];
        let n = stream.read(&mut head)?;
        Ok(head[..n].starts_with(b"HTTP/1.1 200"))
    })()
    .unwrap_or(false);
    if ok {
        0
    } else {
        eprintln!("[ps5upload-engine] healthcheck: engine on {addr} did not answer 200");
        1
    }
}

pub use mcp::stdio::run_cli as run_mcp_bridge;

/// `ps5upload-engine inspect` and `convert` (convert_cli.rs), and the usage `--help` prints.
pub use convert_cli::run_cli as run_convert_cli;
pub const CLI_USAGE: &str = convert_cli::USAGE;

/// Set to `1` and the engine listens on this computer only (127.0.0.1), with play discovery
/// off as it follows that address. For tests and dev runs that start the engine binary: a
/// listener on every interface makes the macOS firewall ask about each new test build.
const BIND_LOOPBACK_ENV: &str = "PS5UPLOAD_BIND_LOOPBACK";

/// The address the engine binary listens on: every interface (the PS5, phones and other
/// computers reach it there), or loopback only when [`BIND_LOOPBACK_ENV`] is `1`.
fn cli_bind(port: u16, loopback_only: Option<&std::ffi::OsStr>) -> String {
    let host = match loopback_only.and_then(|v| v.to_str()).map(str::trim) {
        Some("1") => "127.0.0.1",
        _ => "0.0.0.0",
    };
    format!("{host}:{port}")
}

pub async fn run_cli() {
    install_panic_logger();
    // `PS5UPLOAD_ENGINE_PORT` matches the name the desktop client sets
    // when it spawns the sidecar. Previous generic `ENGINE_PORT` was too
    // easy to collide with other tools.
    let port: u16 = std::env::var("PS5UPLOAD_ENGINE_PORT")
        .ok()
        .and_then(|v| v.parse().ok())
        .unwrap_or(19113);
    let ps5_addr = configured_console().unwrap_or_else(|| "192.168.137.2".to_string());
    // Extra IPs allowed past the loopback guard (e.g. remote desktop
    // clients reaching a self-hosted engine). Comma-separated; unparseable
    // entries are dropped, unset → empty.
    // A bridged container gives the PS5 an address it cannot reach, so every
    // stream install fails. Say so at startup, where a self-hoster reads the
    // log, rather than only after the first failed install.
    if pkg_install::bridged_container_without_pkg_host_ip() {
        eprintln!(
            "[ps5upload-engine] WARNING: running in a container that sees only its own address \
             (bridge networking, or Docker Desktop on a Mac or Windows, even with host \
             networking) and no PS5UPLOAD_PKG_HOST_IP. Stream installs and invite links would \
             use an address the PS5 and other devices cannot reach. Set PS5UPLOAD_PKG_HOST_IP \
             to this computer's LAN address (on Linux, host networking also works)."
        );
    }
    // A mounted folder the engine's user cannot write (or read) fails later as a vague error in
    // whatever touched it first. Name it, the user, and the fix, at startup.
    // In the engine's own log as well, so a bug report has it.
    for problem in state_io::startup_folder_problems() {
        crate::log_warn!("{problem}");
    }
    let allow_raw = std::env::var("PS5UPLOAD_ALLOW_IP").unwrap_or_default();
    let allow_ips = parse_allow_ips(&allow_raw);
    let invalid = invalid_allow_ip_entries(&allow_raw);
    if !invalid.is_empty() {
        eprintln!(
            "[ps5upload-engine] WARNING: ignoring PS5UPLOAD_ALLOW_IP entries that are not an IP \
             or CIDR range: {}",
            invalid.join(", ")
        );
    }
    if !allow_ips.is_empty() {
        // The `/api/*` surface has NO authentication — it can install/uninstall
        // titles and read/write/delete files on the PS5. The loopback guard is
        // the only thing in front of it; PS5UPLOAD_ALLOW_IP punches a hole for
        // these IPs. That's fine on a trusted home LAN (the intended use), but
        // an IP allowlist is spoofable and grants any process on those hosts
        // full control — so make the open surface loud, and never expose the
        // engine to an untrusted network or the internet.
        eprintln!(
            "[ps5upload-engine] WARNING: PS5UPLOAD_ALLOW_IP grants UNAUTHENTICATED \
             /api/* access (full PS5 + file control) to {} extra IP(s): {}. \
             Use only on a trusted LAN; never expose this engine to the internet.",
            allow_ips.len(),
            allow_ips
                .iter()
                .map(|rule| rule.to_string())
                .collect::<Vec<_>>()
                .join(", ")
        );
    }
    // `run` calls `process::exit` directly on failure here
    // (exit_on_error = true), so the returned Result is only `Ok(())`
    // on normal graceful shutdown.
    let _ = run(EngineConfig {
        bind: cli_bind(port, std::env::var_os(BIND_LOOPBACK_ENV).as_deref()),
        ps5_addr,
        parent_watch: true,
        exit_on_error: true,
        allow_ips,
        https_port: https_serve::port_from_env(port),
    })
    .await;
}

/// In-process engine entry point for the Tauri **mobile** build, where
/// there is no sidecar binary to spawn. Binds loopback only, installs
/// no parent-watcher, and returns `Err` on failure instead of exiting
/// (an exit would tear down the whole app). The renderer keeps calling
/// `http://127.0.0.1:19113` exactly as on desktop — only the server's
/// host changes from a child process to this task.
pub async fn serve_in_process(bind: &str, ps5_addr: String) -> anyhow::Result<()> {
    run(EngineConfig {
        bind: bind.to_string(),
        ps5_addr,
        parent_watch: false,
        exit_on_error: false,
        allow_ips: Vec::new(),
        https_port: None,
    })
    .await
}

#[cfg(test)]
mod request_log_tests {
    use super::is_constant_poll;

    #[test]
    fn only_the_constant_polls_stay_out_of_the_debug_log() {
        use axum::http::Method;
        let get = |path: &str| is_constant_poll(&Method::GET, path);
        assert!(get("/api/engine-logs"));
        assert!(get("/api/activity"));
        assert!(!get("/api/ps5/status"));
        assert!(!get("/api/activity/other"));
        // The page's look at the lists of links, every two seconds while one is worked on: it
        // left ten minutes of everything else in the ring of 300 requests. What changes a list
        // is still written down.
        assert!(get("/api/archive-links"));
        assert!(!is_constant_poll(&Method::POST, "/api/archive-links"));
        assert!(!is_constant_poll(
            &Method::POST,
            "/api/archive-links/l1/cancel"
        ));
    }
}

#[cfg(test)]
mod rebind_tests {
    use super::*;
    use std::io::{Read, Write};

    async fn get(addr: std::net::SocketAddr) -> std::io::Result<String> {
        tokio::task::spawn_blocking(move || {
            let mut s = std::net::TcpStream::connect(addr)?;
            s.set_read_timeout(Some(std::time::Duration::from_secs(3)))?;
            s.write_all(b"GET /ping HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n")?;
            let mut out = String::new();
            s.read_to_string(&mut out)?;
            Ok(out)
        })
        .await
        .unwrap()
    }

    #[tokio::test]
    async fn a_rebind_makes_a_new_listener_on_the_same_port_and_shutdown_still_ends_it() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let app = Router::new().route("/ping", axum::routing::get(|| async { "pong" }));
        let (quit, quit_rx) = tokio::sync::oneshot::channel::<()>();
        let server = tokio::spawn(async move {
            serve_rebindable(&addr.to_string(), listener, app, async move {
                let _ = quit_rx.await;
            })
            .await
        });
        assert!(get(addr).await.unwrap().contains("pong"));

        rebind_in_process();
        // The switch takes a moment: the same port must answer again.
        let mut answered = false;
        for _ in 0..50 {
            tokio::time::sleep(std::time::Duration::from_millis(50)).await;
            if get(addr).await.is_ok_and(|r| r.contains("pong")) {
                answered = true;
                break;
            }
        }
        assert!(answered, "the port never answered after the rebind");

        let _ = quit.send(());
        tokio::time::timeout(std::time::Duration::from_secs(5), server)
            .await
            .expect("shutdown must still end serving")
            .unwrap()
            .unwrap();
    }
}

#[cfg(test)]
mod list_dir_status_tests {
    use super::*;

    #[test]
    fn a_missing_folder_is_404_a_closed_one_403_and_anything_else_stays_502() {
        let missing = "payload rejected FS_LIST_DIR(/mnt/usb0/ps5upload/pkg_library): fs_list_dir_opendir_errno_2";
        assert_eq!(list_dir_error_status(missing), StatusCode::NOT_FOUND);
        assert_eq!(
            list_dir_error_status("payload rejected FS_LIST_DIR(/x): fs_list_dir_opendir_errno_13"),
            StatusCode::FORBIDDEN
        );
        // errno 20 (ENOTDIR) and a dead link are neither "not there" nor "not allowed".
        assert_eq!(
            list_dir_error_status("payload rejected FS_LIST_DIR(/x): fs_list_dir_opendir_errno_20"),
            StatusCode::BAD_GATEWAY
        );
        assert_eq!(
            list_dir_error_status("connect 192.0.2.99:9120: timed out"),
            StatusCode::BAD_GATEWAY
        );
    }
}

#[cfg(test)]
mod external_scan_tests {
    use super::{external_scan_keeps, external_scan_subdirs, skip_in_external_scan, ExternalScan};
    use ps5upload_core::fs_ops::DirEntry;

    fn e(name: &str, kind: &str) -> DirEntry {
        DirEntry {
            name: name.into(),
            kind: kind.into(),
            size: 0,
            mtime: 0,
        }
    }

    fn one_game() -> ExternalScan {
        ExternalScan::ForTitle("PPSA01234".into())
    }

    #[test]
    fn the_whole_scan_goes_into_every_folder_as_before() {
        // A USB drive root: hidden folders a Mac left, and a games folder.
        let root = [
            e(".Spotlight-V100", "dir"),
            e(".Trashes", "dir"),
            e("games", "dir"),
            e("ps5upload", "dir"),
            e("notes.txt", "file"),
        ];
        assert_eq!(
            external_scan_subdirs(&ExternalScan::Everything, "/mnt/usb1", 0, &root),
            [".Spotlight-V100", ".Trashes", "games"]
        );
        let dump = [
            e("eboot.bin", "file"),
            e("sce_sys", "dir"),
            e("data", "dir"),
        ];
        assert_eq!(
            external_scan_subdirs(&ExternalScan::Everything, "/mnt/usb1", 2, &dump),
            ["sce_sys", "data"]
        );
        assert!(external_scan_keeps(&ExternalScan::Everything, "PPSA05678"));
    }

    #[test]
    fn a_game_page_scan_skips_hidden_and_game_folders() {
        let root = [
            e(".Spotlight-V100", "dir"),
            e(".Trashes", "dir"),
            e("games", "dir"),
            e("ps5upload", "dir"),
        ];
        assert_eq!(
            external_scan_subdirs(&one_game(), "/mnt/usb1", 0, &root),
            ["games"]
        );
        assert!(
            external_scan_subdirs(&one_game(), "/mnt/usb1", 3, &[e(".fseventsd", "dir")])
                .is_empty()
        );
        // A dumped game: thousands of folders, no packages.
        let dump = [
            e("eboot.bin", "file"),
            e("sce_sys", "dir"),
            e("data", "dir"),
        ];
        assert!(external_scan_subdirs(&one_game(), "/mnt/usb1", 2, &dump).is_empty());
        // An app folder with no eboot at its root still has sce_sys.
        assert!(external_scan_subdirs(
            &one_game(),
            "/mnt/usb1",
            2,
            &[e("SCE_SYS", "dir"), e("bin", "dir")]
        )
        .is_empty());
        // A folder of packages is walked; a file named sce_sys does not make a game.
        let pkgs = [e("DLC", "dir"), e("sce_sys", "file"), e("x.pkg", "file")];
        assert_eq!(
            external_scan_subdirs(&one_game(), "/mnt/usb1", 1, &pkgs),
            ["DLC"]
        );
    }

    #[test]
    fn a_game_page_scan_keeps_its_game_and_packages_it_cannot_tell() {
        assert!(external_scan_keeps(&one_game(), "PPSA01234"));
        assert!(external_scan_keeps(&one_game(), "ppsa01234"));
        assert!(external_scan_keeps(&one_game(), ""));
        assert!(!external_scan_keeps(&one_game(), "PPSA05678"));
    }

    #[test]
    fn the_scan_skips_our_own_package_library_on_a_drive() {
        // Packages staged on a USB/M.2 drive live in <drive>/ps5upload/; they
        // are already in the library and must not show again as "external".
        assert!(skip_in_external_scan("/mnt/usb0", 0, "ps5upload"));
        assert!(skip_in_external_scan("/mnt/usb0", 0, "PS5Upload"));
        // Only at the drive's top level: a user folder deeper down is scanned.
        assert!(!skip_in_external_scan("/mnt/usb0", 1, "ps5upload"));
        assert!(!skip_in_external_scan("/mnt/usb0", 0, "games"));
    }

    #[test]
    fn the_scan_skips_installed_games_on_extended_storage() {
        // A user was offered DOOM's installed update,
        // /mnt/ext0/user/patch/CUSA02092/patch.pkg, as a package to install.
        assert!(skip_in_external_scan("/mnt/ext0", 0, "user"));
        assert!(skip_in_external_scan("/mnt/ext1", 0, "user"));
        // A USB stick's own "user" folder is the user's, not the console's.
        assert!(!skip_in_external_scan("/mnt/usb0", 0, "user"));
        // Deeper down it's just a folder name.
        assert!(!skip_in_external_scan("/mnt/ext0", 1, "user"));
    }
}

#[cfg(test)]
mod loopback_guard_tests {
    use super::*;
    use std::net::IpAddr;

    fn ip(s: &str) -> IpAddr {
        s.parse().unwrap()
    }

    fn cfg(ips: &[&str]) -> LoopbackGuardConfig {
        LoopbackGuardConfig {
            allowed_ips: ips.iter().map(|s| AllowRule::parse(s).unwrap()).collect(),
        }
    }

    #[test]
    fn a_console_log_goes_out_without_a_secret() {
        let reply = console_log_reply("sceSomething key=abc123 url=http://u:hunter2@h/x done");
        let text = reply["text"].as_str().unwrap();
        assert!(
            !text.contains("abc123") && !text.contains("hunter2"),
            "{text}"
        );
        assert!(
            text.contains("sceSomething") && text.contains("done"),
            "{text}"
        );
    }

    #[test]
    fn loopback_always_allowed() {
        let c = cfg(&[]);
        assert!(loopback_allows(&c, ip("127.0.0.1"), "/api/jobs"));
        assert!(loopback_allows(&c, ip("::1"), "/api/jobs"));
    }

    #[test]
    fn off_loopback_denied_without_allowlist() {
        let c = cfg(&[]);
        assert!(!loopback_allows(&c, ip("192.168.1.50"), "/api/jobs"));
    }

    #[test]
    fn configured_ips_allowed_others_denied() {
        let c = cfg(&["192.168.1.50", "10.0.0.9"]);
        assert!(loopback_allows(&c, ip("192.168.1.50"), "/api/jobs"));
        assert!(loopback_allows(&c, ip("10.0.0.9"), "/api/jobs"));
        assert!(!loopback_allows(&c, ip("192.168.1.51"), "/api/jobs"));
    }

    #[test]
    fn pkg_host_allowed_from_any_peer() {
        let c = cfg(&[]);
        assert!(loopback_allows(&c, ip("10.0.0.7"), "/pkg-host/abc"));
    }

    #[test]
    fn home_screen_icons_reach_any_peer() {
        let c = cfg(&[]);
        assert!(loopback_allows(
            &c,
            ip("192.168.1.30"),
            "/app-icon/apple-touch-icon.png"
        ));
        assert!(loopback_allows(
            &c,
            ip("192.168.1.30"),
            "/app-icon/page.webmanifest"
        ));
        assert!(!loopback_allows(&c, ip("192.168.1.30"), "/app-icon"));
    }

    #[test]
    fn a_phone_reaches_only_the_controller_page_and_socket() {
        let c = cfg(&[]);
        assert!(loopback_allows(&c, ip("192.168.1.30"), "/pad"));
        assert!(loopback_allows(&c, ip("192.168.1.30"), "/api/pad/ws"));
        // Not the link itself, the relay, the session, or anything near the names.
        for p in [
            "/api/ps5/rp/pad-link",
            "/api/ps5/rp/pad-link/decide",
            "/api/ps5/rp/pad-link/internet",
            "/api/ps5/rp/pad-relay",
            "/api/ps5/rp/ws",
            "/api/ps5/rp/frame",
            "/api/ps5/rp/input",
            "/api/ps5/rp/input/release",
            "/api/ps5/rp/picture",
            "/api/ps5/rp/live.ts",
            "/api/ps5/rp/live/status",
            "/api/ps5/rp/start",
            "/api/ps5/rp/stop",
            "/api/ps5/rp/passcode",
            "/api/ps5/rp/keyboard",
            "/api/ps5/rp/mic",
            "/api/ps5/vinput",
            "/api/ps5/vinput/report",
            "/api/ps5/vinput/text",
            "/api/ps5/vinput/text/setup",
            "/api/consoles",
            "/api/consoles/document",
            "/api/settings",
            "/pad/../api/jobs",
            "/padx",
            "/api/pad/ws/x",
        ] {
            assert!(!loopback_allows(&c, ip("192.168.1.30"), p), "{p}");
        }
    }

    #[test]
    fn a_friend_reaches_only_the_join_page_and_socket() {
        let c = cfg(&[]);
        assert!(loopback_allows(&c, ip("192.168.1.30"), "/join"));
        assert!(loopback_allows(&c, ip("192.168.1.30"), "/api/join/ws"));
        // Its other languages (join_lang.rs), and nothing else under /join/.
        assert!(loopback_allows(
            &c,
            ip("192.168.1.30"),
            "/join/lang/de.json"
        ));
        assert!(loopback_allows(&c, ip("100.101.2.3"), "/api/join/signal"));
        assert!(loopback_allows(&c, ip("100.101.2.3"), "/api/join/probe"));
        assert!(loopback_allows(&c, ip("192.168.1.30"), "/api/join/preview"));
        // PS5Upload Play on a PS5 joining an internet room through this engine.
        assert!(loopback_allows(&c, ip("192.168.1.40"), "/api/join/bridge"));
        // The host's side of Play Together stays on this computer.
        for p in [
            "/api/join",
            "/api/join/open",
            "/api/join/close",
            "/api/join/invite",
            "/api/join/owner",
            "/api/join/owner/end",
            "/api/join/self",
            "/api/join/self/code",
            "/api/join/self/end",
            "/api/join/self/find",
            "/api/join/self/forget",
            "/api/join/self/rename",
            "/api/join/self/settings",
            "/api/join/decide",
            "/api/join/kick",
            "/api/join/room",
            "/api/join/rooms",
            "/api/join/hub-status",
            "/api/join/seat",
            "/api/join/viewer",
            "/api/join/unblock",
            "/api/join/ready",
            "/api/join/history",
            "/api/join/history/forget",
            "/api/join/playing",
            "/api/join/settings",
            "/api/join/comms",
            "/api/join/mute",
            "/api/join/chat",
            "/api/join/voice",
            "/api/join/relay",
            "/api/join/routes",
            "/api/join/netcheck",
            "/api/join/probe/x",
            "/api/join/ws/x",
            "/api/join/wsx",
            "/api/join/signal/x",
            "/api/join/bridge/x",
            "/join/../api/join/open",
            "/joinx",
            "/join/x",
            "/join/lang/",
            "/join/lang/x.json",
            "/join/lang/../../api/join/open",
        ] {
            assert!(!loopback_allows(&c, ip("192.168.1.30"), p), "{p}");
        }
        assert!(loopback_allows(&c, ip("127.0.0.1"), "/api/join/open"));
    }

    /// The main listener's guard is not widened for Tailscale: a 100.x peer (the system app's, or
    /// anyone routed here) is a LAN peer. The engine's own node never delivers here at all; its
    /// guest port has a listener and router of its own (tailnet_guest.rs).
    #[test]
    fn a_tailnet_peer_on_the_main_listener_is_a_lan_peer() {
        let c = cfg(&[]);
        for p in ["/api/join/ws", "/api/play/app"] {
            assert!(loopback_allows(&c, ip("100.101.2.3"), p), "{p}");
        }
        for p in [
            "/api/join/open",
            "/api/play/app/pair",
            "/api/play/app/paired",
            "/api/ps5/status",
            "/api/tailnet/status",
            "/api/jobs",
        ] {
            assert!(!loopback_allows(&c, ip("100.101.2.3"), p), "{p}");
        }
    }

    #[test]
    fn ps5upload_play_reaches_only_its_socket_and_pairing_stays_on_this_computer() {
        let c = cfg(&[]);
        assert!(loopback_allows(&c, ip("192.168.1.50"), "/api/play/app"));
        for p in [
            "/api/play/app/pair",
            "/api/play/app/unpair",
            "/api/play/app/paired",
            "/api/play/app/moved",
            "/api/play/app/pair_confirm",
            "/api/play/app/x",
            "/api/play/appx",
            "/api/play",
        ] {
            assert!(!loopback_allows(&c, ip("192.168.1.50"), p), "{p}");
        }
        assert!(loopback_allows(&c, ip("127.0.0.1"), "/api/play/app/pair"));
        assert!(loopback_allows(&c, ip("127.0.0.1"), "/api/play/app/moved"));
        assert!(loopback_allows(
            &c,
            ip("127.0.0.1"),
            "/api/play/app/pair_confirm"
        ));
    }

    #[test]
    fn the_engine_binary_listens_on_every_interface_unless_told_loopback() {
        use std::ffi::OsStr;
        // The product default: unset (or anything but 1) keeps every interface.
        assert_eq!(super::cli_bind(19113, None), "0.0.0.0:19113");
        assert_eq!(
            super::cli_bind(19113, Some(OsStr::new(""))),
            "0.0.0.0:19113"
        );
        assert_eq!(
            super::cli_bind(19113, Some(OsStr::new("0"))),
            "0.0.0.0:19113"
        );
        assert_eq!(
            super::cli_bind(8080, Some(OsStr::new("1"))),
            "127.0.0.1:8080"
        );
        assert_eq!(super::BIND_LOOPBACK_ENV, "PS5UPLOAD_BIND_LOOPBACK");
    }

    #[test]
    fn parse_allow_ips_handles_list_blanks_and_junk() {
        assert!(parse_allow_ips("").is_empty());
        let rules = parse_allow_ips(" 192.168.1.50 , ::1 ,, not-an-ip , 10.0.0.9");
        let shown: Vec<String> = rules.iter().map(|r| r.to_string()).collect();
        assert_eq!(shown, ["192.168.1.50", "::1", "10.0.0.9"]);
        assert_eq!(
            invalid_allow_ip_entries(" 192.168.1.50 , ::1 ,, not-an-ip , 10.0.0.0/33"),
            ["not-an-ip", "10.0.0.0/33"]
        );
    }

    #[test]
    fn a_cidr_range_admits_its_whole_subnet() {
        // A homelab engine is driven from phones and laptops whose DHCP
        // leases change; an exact-IP list meant a new 403 per renewal.
        let c = cfg(&["192.168.1.0/24"]);
        assert!(loopback_allows(&c, ip("192.168.1.7"), "/api/jobs"));
        assert!(loopback_allows(&c, ip("192.168.1.254"), "/api/jobs"));
        assert!(!loopback_allows(&c, ip("192.168.2.7"), "/api/jobs"));
        // A v4 client on a dual-stack socket arrives as ::ffff:a.b.c.d.
        assert!(loopback_allows(&c, ip("::ffff:192.168.1.7"), "/api/jobs"));
        // /0 is everything; a bare IP is /32.
        assert!(loopback_allows(
            &cfg(&["0.0.0.0/0"]),
            ip("8.8.8.8"),
            "/api/jobs"
        ));
        assert_eq!(
            AllowRule::parse("10.0.0.9").unwrap().to_string(),
            "10.0.0.9"
        );
        assert_eq!(
            AllowRule::parse("fd00::/8").unwrap().to_string(),
            "fd00::/8"
        );
        assert!(loopback_allows(
            &cfg(&["fd00::/8"]),
            ip("fd12::1"),
            "/api/jobs"
        ));
    }

    #[test]
    fn browser_guard_rejects_cross_site_fetches() {
        let mut headers = axum::http::HeaderMap::new();
        headers.insert("host", "127.0.0.1:19113".parse().unwrap());
        headers.insert("sec-fetch-site", "cross-site".parse().unwrap());
        assert!(!browser_request_allows(&headers, "/api/jobs"));
        assert!(browser_request_allows(
            &headers,
            "/pkg-host/session/file.pkg"
        ));
    }

    #[test]
    fn browser_guard_lets_a_link_from_another_site_open_a_page() {
        let mut headers = axum::http::HeaderMap::new();
        headers.insert("host", "ps5upload.home".parse().unwrap());
        headers.insert("sec-fetch-site", "cross-site".parse().unwrap());
        headers.insert("sec-fetch-mode", "navigate".parse().unwrap());
        headers.insert("sec-fetch-dest", "document".parse().unwrap());
        let get = axum::http::Method::GET;
        assert!(host_guard::is_page_navigation(&get, &headers, "/join"));
        // The guard's other half still refuses this shape, for what is not a page.
        assert!(!host_guard::is_page_navigation(&get, &headers, "/api/jobs"));
        assert!(!browser_request_allows(&headers, "/api/jobs"));
    }

    #[test]
    fn browser_guard_compares_servers_not_strings() {
        // A proxy's Host with the port spelled out, or dropped.
        assert!(browser_origin_allows("https://x", "x:443"));
        assert!(browser_origin_allows("https://x:8443", "x"));
        assert!(!browser_origin_allows("https://evil.example", "x"));
        // A proxy that rewrites Host and says what the browser asked for.
        let mut headers = axum::http::HeaderMap::new();
        headers.insert("host", "192.168.1.10:19113".parse().unwrap());
        headers.insert("origin", "https://ps5upload.home".parse().unwrap());
        assert!(!browser_request_allows(&headers, "/api/jobs"));
        headers.insert("x-forwarded-host", "ps5upload.home, inner".parse().unwrap());
        assert!(browser_request_allows(&headers, "/api/jobs"));
    }

    #[test]
    fn browser_guard_allows_same_origin_and_loopback_dev() {
        let mut headers = axum::http::HeaderMap::new();
        headers.insert("host", "nas.local:19113".parse().unwrap());
        headers.insert("origin", "http://nas.local:19113".parse().unwrap());
        assert!(browser_request_allows(&headers, "/api/jobs"));

        headers.insert("host", "127.0.0.1:19113".parse().unwrap());
        headers.insert("origin", "http://localhost:1420".parse().unwrap());
        headers.insert("sec-fetch-site", "cross-site".parse().unwrap());
        assert!(browser_request_allows(&headers, "/api/jobs"));
    }

    #[test]
    fn loopback_cross_origin_denied_in_release() {
        // A page the engine relays from the PS5 (its Minion UI on another loopback
        // port, e.g. :9180) must not reach the engine API with its loopback origin.
        let relayed = ("http://127.0.0.1:9180", "127.0.0.1:19113");
        // Dev (Vite) keeps the exception; release does not.
        assert!(browser_origin_allows_with(relayed.0, relayed.1, true));
        assert!(!browser_origin_allows_with(relayed.0, relayed.1, false));
        // Same-origin and the Tauri renderer are allowed regardless.
        assert!(browser_origin_allows_with(
            "http://127.0.0.1:19113",
            "127.0.0.1:19113",
            false
        ));
        assert!(browser_origin_allows_with(
            "http://tauri.localhost",
            "127.0.0.1:19113",
            false
        ));
        // A foreign web origin is still denied either way.
        assert!(!browser_origin_allows_with(
            "https://evil.example",
            "127.0.0.1:19113",
            true
        ));
    }

    #[test]
    fn browser_guard_allows_tauri_renderer() {
        let mut headers = axum::http::HeaderMap::new();
        headers.insert("host", "127.0.0.1:19113".parse().unwrap());
        headers.insert("origin", "http://tauri.localhost".parse().unwrap());
        headers.insert("sec-fetch-site", "cross-site".parse().unwrap());
        assert!(browser_request_allows(&headers, "/api/jobs"));

        headers.insert("origin", "tauri://localhost".parse().unwrap());
        assert!(browser_request_allows(&headers, "/api/jobs"));
    }

    #[test]
    fn browser_guard_allows_tauri_cover_images_without_origin() {
        let mut headers = axum::http::HeaderMap::new();
        headers.insert("host", "127.0.0.1:19113".parse().unwrap());
        headers.insert("referer", "http://tauri.localhost/library".parse().unwrap());
        headers.insert("sec-fetch-site", "cross-site".parse().unwrap());
        headers.insert("sec-fetch-dest", "image".parse().unwrap());

        assert!(browser_request_allows(&headers, "/api/ps5/app-icon"));
        assert!(browser_request_allows(&headers, "/api/ps5/game-icon"));
        // The Collection's covers: refused before, so a game with no online cover showed its
        // initials and the game page a broken image.
        assert!(browser_request_allows(
            &headers,
            "/api/collection/games/PPSA11386/cover"
        ));
        assert!(!browser_request_allows(
            &headers,
            "/api/collection/games/PPSA11386"
        ));
        assert!(!browser_request_allows(
            &headers,
            "/api/collection/games/a/b/cover"
        ));
    }

    #[test]
    fn browser_guard_keeps_originless_cross_site_access_narrow() {
        let mut headers = axum::http::HeaderMap::new();
        headers.insert("host", "127.0.0.1:19113".parse().unwrap());
        headers.insert("referer", "http://tauri.localhost/library".parse().unwrap());
        headers.insert("sec-fetch-site", "cross-site".parse().unwrap());
        headers.insert("sec-fetch-dest", "image".parse().unwrap());

        assert!(!browser_request_allows(&headers, "/api/jobs"));

        headers.insert("referer", "https://evil.example/".parse().unwrap());
        assert!(!browser_request_allows(&headers, "/api/ps5/app-icon"));

        headers.insert("referer", "http://tauri.localhost/".parse().unwrap());
        headers.insert("sec-fetch-dest", "empty".parse().unwrap());
        assert!(!browser_request_allows(&headers, "/api/ps5/app-icon"));
    }

    #[test]
    fn browser_guard_rejects_foreign_origin() {
        let mut headers = axum::http::HeaderMap::new();
        headers.insert("host", "127.0.0.1:19113".parse().unwrap());
        headers.insert("origin", "https://evil.example".parse().unwrap());
        assert!(!browser_request_allows(&headers, "/api/ps5/fs/delete"));
    }
}

#[cfg(test)]
mod cancel_registry_tests {
    use super::*;

    /// A folder host serving `dir/host/share` and an engine pool it accepts.
    async fn download_host(dir: &std::path::Path) -> ps5upload_ava1::Pool {
        use ava1::host::FolderHost;
        use ava1::keys::Identity;
        use ava1::peers::PeerStore;
        use ava1::server::{self, ServerCtx};
        use ava1::wire::Message;
        let ava = dir.join("engine");
        let key = Identity::load_or_create(&ava.join("identity"))
            .unwrap()
            .public();
        let mut peers = PeerStore::in_memory();
        peers.add(key, "engine").unwrap();
        let rpc: ava1::server::RpcHandler = Box::new(|method, _| {
            if method == ps5upload_ava1::gen::METHOD_NODE_INFO {
                let info = ps5upload_ava1::gen::NodeInfo {
                    version: "test".into(),
                    platform: "rust".into(),
                    name: "host".into(),
                    firmware: None,
                };
                ava1::session::RpcReply {
                    status: ps5upload_ava1::gen::STATUS_OK,
                    body: info.to_bytes().unwrap(),
                }
            } else {
                ava1::session::RpcReply {
                    status: ps5upload_ava1::gen::ERR_UNKNOWN_METHOD,
                    body: Vec::new(),
                }
            }
        });
        let ctx = ServerCtx::new(Identity::generate().unwrap(), "host", peers, rpc).with_jobs(
            Arc::new(FolderHost {
                root: dir.join("host/share"),
                jobs_dir: dir.join("host/jobs"),
            }),
        );
        let l = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = l.local_addr().unwrap().to_string();
        tokio::spawn(server::serve(l, Arc::new(ctx)));
        ps5upload_ava1::Pool::new(ava).with_addr(addr)
    }

    /// Runs one download job the way `start_ava1_download` does, cancelling it through
    /// `POST /api/jobs/{id}/cancel` first when `cancel` is set, and returns its final state.
    async fn download_job_end(
        pool: Arc<ps5upload_ava1::Pool>,
        out: std::path::PathBuf,
        cancel: bool,
    ) -> JobState {
        let jobs: Arc<Mutex<HashMap<Uuid, JobState>>> = Arc::default();
        let (events_tx, _rx) = broadcast::channel(16);
        let job_id = Uuid::new_v4();
        let flag = register_transfer_cancel(job_id);
        if cancel {
            let r = cancel_job(Default::default(), Path(job_id.to_string()))
                .await
                .into_response();
            assert_eq!(r.status(), StatusCode::OK);
        }
        let jobs2 = Arc::clone(&jobs);
        tokio::task::spawn_blocking(move || {
            let files = AtomicU64::new(0);
            run_download_job(
                &jobs2,
                &events_tx,
                job_id,
                now_ms(),
                out.to_string_lossy().into_owned(),
                &files,
                &Mutex::default(),
                || true,
                || {
                    ps5upload_ava1::download::to_local_in(
                        &pool,
                        "console",
                        "f.bin",
                        DownloadKind::File,
                        &out,
                        false,
                        *job_id.as_bytes(),
                        &ps5upload_ava1::download::Counters::default(),
                        Some(flag),
                    )
                },
            )
        })
        .await
        .unwrap();
        let end = jobs.lock().unwrap().get(&job_id).cloned();
        end.expect("the job recorded how it ended")
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn a_cancelled_download_job_ends_cancelled() {
        let dir = crate::test_tmp::temp_path(format!("dl-cancel-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(dir.join("host/share")).unwrap();
        std::fs::write(dir.join("host/share/f.bin"), vec![7u8; 1 << 20]).unwrap();
        let pool = Arc::new(download_host(&dir).await);

        // The same job without a cancel completes, so the cancel below is what stopped it.
        let done = dir.join("done");
        std::fs::create_dir_all(&done).unwrap();
        let end = download_job_end(Arc::clone(&pool), done.clone(), false).await;
        assert!(matches!(end, JobState::Done { .. }), "{end:?}");
        assert_eq!(std::fs::read(done.join("f.bin")).unwrap().len(), 1 << 20);

        let cancelled = dir.join("cancelled");
        std::fs::create_dir_all(&cancelled).unwrap();
        match download_job_end(pool, cancelled.clone(), true).await {
            JobState::Failed { error, .. } => assert_eq!(error, "transfer_cancelled"),
            other => panic!("expected a cancelled job, got {other:?}"),
        }
        assert!(!cancelled.join("f.bin").exists(), "nothing landed");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn register_returns_flag_and_signal_flips_it() {
        let id = Uuid::new_v4();
        let flag = register_transfer_cancel(id);
        assert!(!flag.load(Ordering::Relaxed), "starts unset");
        assert!(signal_transfer_cancel(id), "found the registered flag");
        assert!(flag.load(Ordering::Relaxed), "signal flipped the flag");
    }

    #[test]
    fn signal_unknown_job_is_false() {
        assert!(!signal_transfer_cancel(Uuid::new_v4()));
    }

    #[test]
    fn register_prunes_finished_entries() {
        // A "finished" transfer is one whose strong Arc has been dropped.
        // The registry holds only a Weak, so after the Arc drops,
        // weak.upgrade() returns None and the entry is pruned on the next
        // register call.
        let finished = Uuid::new_v4();
        drop(register_transfer_cancel(finished)); // we drop our returned Arc
                                                  // Registering any new job prunes the finished one.
        let live = register_transfer_cancel(Uuid::new_v4());
        let _hold = Arc::clone(&live); // keep the live one's Arc alive
        assert!(
            !signal_transfer_cancel(finished),
            "finished entry was pruned on the next register",
        );
    }

    #[test]
    fn signal_for_dead_weak_is_false() {
        // Regression: after the Arc is dropped, signal_transfer_cancel must
        // return false (not panic) because the Weak can no longer upgrade.
        let id = Uuid::new_v4();
        let flag = register_transfer_cancel(id);
        assert!(signal_transfer_cancel(id), "live transfer is signalable");
        drop(flag);
        assert!(
            !signal_transfer_cancel(id),
            "dead weak returns false, not panic",
        );
    }
}

#[cfg(test)]
mod helpers_tests {
    use super::*;

    /// A server that shows another key, is off or refuses the sign-in was "not found".
    #[test]
    fn a_server_that_cannot_be_read_says_why() {
        use ps5upload_core::source_fs::{ReadSeek, SourceFs, SourceMeta};
        use std::io::{Error, ErrorKind};
        use std::path::{Path, PathBuf};
        #[derive(Debug)]
        struct Answers(fn() -> std::io::Result<SourceMeta>);
        impl SourceFs for Answers {
            fn open(&self, _: &Path) -> std::io::Result<Box<dyn ReadSeek>> {
                unreachable!()
            }
            fn metadata(&self, _: &Path) -> std::io::Result<SourceMeta> {
                (self.0)()
            }
            fn mtime(&self, _: &Path) -> Option<u64> {
                None
            }
            fn read_dir(&self, _: &Path) -> std::io::Result<Vec<(PathBuf, bool)>> {
                unreachable!()
            }
        }
        let ask = |answer| server_folder(&Answers(answer), Path::new("/g"));
        assert_eq!(ask(|| Err(ErrorKind::NotFound.into())), Ok(false));
        assert_eq!(
            ask(|| Ok(SourceMeta {
                len: 0,
                is_dir: true,
                is_file: false
            })),
            Ok(true)
        );
        let key = crate::remote::RemoteError::HostKey {
            fingerprint: "SHA256:x".into(),
            changed: true,
        };
        assert!(key.to_string().contains("key has changed"));
        let why = ask(|| {
            Err(Error::other(
                "Sign-in failed: the server's key has changed since you last connected",
            ))
        })
        .unwrap_err();
        assert!(why.contains("key has changed"), "{why}");
    }

    /// A pattern naming a folder that also occurs ABOVE the source (`data`, `Games`) must only
    /// match inside it, as the transfer does: it emptied the plan, and the job then read
    /// "N bytes of 0" while the whole tree was sent.
    #[test]
    fn the_folder_plan_matches_excludes_inside_the_source_only() {
        let base = crate::test_tmp::temp_path(format!("ps5u-plan-{}", std::process::id()));
        let root = base.join("data").join("Games").join("G");
        std::fs::create_dir_all(root.join("data")).unwrap();
        std::fs::write(root.join("eboot.bin"), b"12345").unwrap();
        std::fs::write(root.join("data").join("a.bin"), b"123").unwrap();
        let excludes = vec!["data".to_string()];

        let (total, files) = walk_plan(&root, &excludes);
        assert_eq!(total, 5);
        assert_eq!(
            files
                .iter()
                .map(|f| f.rel_path.as_str())
                .collect::<Vec<_>>(),
            vec!["eboot.bin"]
        );

        let local = ps5upload_core::source_fs::LocalFs;
        let (total, files) = walk_plan_with(&local, &root, &excludes).unwrap();
        assert_eq!(total, 5);
        assert_eq!(files.len(), 1);

        // Nothing named by the pattern: the whole tree, however the source's own path reads.
        let (total, _) = walk_plan(&root, &["Games".to_string()]);
        assert_eq!(total, 8);

        let inventory = ps5upload_core::fs_ops::walk_local_inventory(&root, &excludes).unwrap();
        assert_eq!(inventory.keys().collect::<Vec<_>>(), vec!["eboot.bin"]);
        let _ = std::fs::remove_dir_all(&base);
    }

    /// A stopped folder upload's walk ends at its next folder, not at the end of the source.
    #[test]
    fn a_stopped_walk_ends_at_once() {
        let root = crate::test_tmp::temp_path(format!("ps5upload-walkstop-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        std::fs::create_dir_all(root.join("a/b")).unwrap();
        std::fs::write(root.join("a/b/f.bin"), b"xyz").unwrap();
        let stop = AtomicBool::new(true);
        assert!(walk_plan_until(&root, &[], &stop).1.is_empty());
        let local = ps5upload_core::source_fs::LocalFs;
        assert!(walk_plan_with_until(&local, &root, &[], &stop)
            .unwrap()
            .1
            .is_empty());
        assert_eq!(walk_plan(&root, &[]).0, 3);
        let _ = std::fs::remove_dir_all(&root);
    }

    /// Every transfer reports a resume the same way: zip, 7z and RAR used to say 0 skipped and the
    /// planned count as sent, whatever the console had.
    #[test]
    fn a_finished_job_reads_what_was_skipped_and_sent_from_the_ack() {
        let jobs: Arc<Mutex<HashMap<Uuid, JobState>>> = Arc::default();
        let (events_tx, _rx) = broadcast::channel(4);
        let job_id = Uuid::new_v4();
        let result = |ack: &str| {
            Ok(ps5upload_core::transfer::TransferResult {
                tx_id_hex: "00".into(),
                files_sent: 0,
                bytes_sent: 10,
                dest: "/data/x".into(),
                commit_ack_body: ack.into(),
            })
        };
        publish_transfer_end(
            &jobs,
            &events_tx,
            job_id,
            1,
            result(r#"{"skipped_files":3,"skipped_bytes":900,"files_sent":2}"#),
            5,
        );
        let g = jobs.lock().unwrap();
        match g.get(&job_id) {
            Some(JobState::Done {
                files_sent,
                skipped_files,
                skipped_bytes,
                ..
            }) => assert_eq!((*files_sent, *skipped_files, *skipped_bytes), (2, 3, 900)),
            other => panic!("{other:?}"),
        }
        drop(g);
        publish_transfer_end(&jobs, &events_tx, job_id, 1, result("{}"), 5);
        match jobs.lock().unwrap().get(&job_id) {
            Some(JobState::Done {
                files_sent,
                skipped_files,
                ..
            }) => assert_eq!((*files_sent, *skipped_files), (5, 0), "the plan's count"),
            other => panic!("{other:?}"),
        };
    }

    /// #275 — `POST /api/transfer/dir` used to await the full source walk
    /// before returning the job_id, so the client sat on "Starting…" for the
    /// whole walk (minutes on a Docker bind-mount) with no progress and no
    /// way to cancel. The id must now come back immediately, which also
    /// means a bad source can no longer be a 400: it surfaces as a job
    /// failure instead. This test pins the second half, which is the
    /// observable consequence of the first.
    #[tokio::test]
    async fn transfer_dir_reports_a_bad_source_as_a_job_failure_not_a_400() {
        let jobs: Arc<Mutex<HashMap<Uuid, JobState>>> = Arc::new(Mutex::new(HashMap::new()));
        let (events_tx, _rx) = broadcast::channel(16);
        let state = AppState {
            jobs: Arc::clone(&jobs),
            default_ps5_addr: "127.0.0.1:1".to_string(),
            events_tx,
        };
        let req = TransferDirReq {
            addr: Some("127.0.0.1:1".to_string()),
            tx_id: None,
            dest_root: "/data/nope".to_string(),
            src_dir: "/definitely/not/a/real/directory/for/tests".to_string(),
            excludes: vec![],
            bandwidth_cap_mbps: None,
            skip_existing: None,
            unescape_names: false,
            recover: false,
        };

        let resp = transfer_dir_handler(State(state), Json(req))
            .await
            .into_response();
        assert_eq!(
            resp.status(),
            StatusCode::ACCEPTED,
            "the job id must be handed out before the walk, so a missing \
             source can no longer be rejected synchronously"
        );

        // The spawned task marks the job Failed. Poll briefly rather than
        // sleeping a fixed amount so the test isn't timing-fragile.
        let mut failed = None;
        for _ in 0..100 {
            {
                let g = jobs.lock().unwrap();
                if let Some((_, JobState::Failed { error, .. })) =
                    g.iter().next().map(|(k, v)| (*k, v.clone()))
                {
                    failed = Some(error);
                    break;
                }
            }
            tokio::time::sleep(std::time::Duration::from_millis(20)).await;
        }
        let error = failed.expect("job should have been marked Failed");
        assert!(
            error.contains("source directory not found"),
            "unexpected error: {error}"
        );
    }

    /// A folder on a saved server is walked AND sent from the server: the transfer must get
    /// the server path, not the raw `remote://` string (which every server answers NotFound).
    #[tokio::test(flavor = "multi_thread")]
    async fn transfer_dir_sends_a_server_folder_from_the_server() {
        let r = crate::remote::pool::testing::install_global(&[
            ("/g/eboot.bin", b"0123456789"),
            ("/g/sce_sys/param.json", b"{}"),
        ]);
        let id = r
            .store
            .add(
                crate::remote::store::conn("NAS", crate::remote::store::Protocol::Smb),
                crate::remote::store::Secret::None,
            )
            .unwrap()
            .conn
            .id;
        let jobs: Arc<Mutex<HashMap<Uuid, JobState>>> = Arc::new(Mutex::new(HashMap::new()));
        let (events_tx, _rx) = broadcast::channel(16);
        let state = AppState {
            jobs: Arc::clone(&jobs),
            default_ps5_addr: "127.0.0.1:1".to_string(),
            events_tx,
        };
        let req = TransferDirReq {
            addr: Some("127.0.0.1:1".to_string()),
            tx_id: None,
            dest_root: "/data/x".to_string(),
            src_dir: format!("remote://{id}/g"),
            excludes: vec![],
            bandwidth_cap_mbps: None,
            skip_existing: None,
            unescape_names: false,
            recover: false,
        };
        let _ = transfer_dir_handler(State(state), Json(req))
            .await
            .into_response();
        let mut failed = None;
        for _ in 0..250 {
            if let Some(JobState::Failed { error, .. }) =
                jobs.lock().unwrap().values().next().cloned()
            {
                failed = Some(error);
                break;
            }
            tokio::time::sleep(std::time::Duration::from_millis(20)).await;
        }
        // No console answers at 127.0.0.1:1, so the job fails — but at the console, having
        // read the folder, not at the source.
        let error = failed.expect("the job ends (no console to send to)");
        assert!(
            !error.contains("remote://"),
            "read the raw remote path: {error}"
        );
        assert!(
            !error.contains("readdir"),
            "could not list the source: {error}"
        );
    }

    #[tokio::test]
    async fn an_unknown_skip_existing_mode_is_a_bad_request() {
        let (events_tx, _rx) = broadcast::channel(16);
        let state = AppState {
            jobs: Arc::new(Mutex::new(HashMap::new())),
            default_ps5_addr: "127.0.0.1:1".to_string(),
            events_tx,
        };
        let req = TransferDirReq {
            addr: Some("127.0.0.1:1".to_string()),
            tx_id: None,
            dest_root: "/data/x".to_string(),
            src_dir: "/nowhere".to_string(),
            excludes: vec![],
            bandwidth_cap_mbps: None,
            skip_existing: Some("sometimes".to_string()),
            unescape_names: false,
            recover: false,
        };
        let resp = transfer_dir_handler(State(state), Json(req))
            .await
            .into_response();
        assert_eq!(resp.status(), StatusCode::BAD_REQUEST);
    }

    fn running_with_files(n: usize) -> JobState {
        JobState::Running {
            stage: None,
            started_at_ms: 1,
            bytes_sent: 0,
            total_bytes: 0,
            files: (0..n)
                .map(|i| PlannedFile {
                    rel_path: format!("dir/file{i}.bin"),
                    size: 10,
                })
                .collect::<Vec<_>>()
                .into(),
            skipped_files: 0,
            skipped_bytes: 0,
            files_processing: 0,
            files_finalized: 0,
            files_finalizing_total: 0,
            bytes_finalized: 0,
        }
    }

    async fn body_json(resp: axum::response::Response) -> serde_json::Value {
        let bytes = axum::body::to_bytes(resp.into_body(), usize::MAX)
            .await
            .unwrap();
        serde_json::from_slice(&bytes).unwrap()
    }

    /// The 500 ms poll used to carry the whole planned file list (megabytes on a big
    /// folder). It carries the count; the list comes from `/files`, once.
    #[tokio::test]
    async fn a_running_job_snapshot_has_a_file_count_and_files_route_has_the_list() {
        let job_id = Uuid::new_v4();
        let (events_tx, _rx) = broadcast::channel(16);
        let state = AppState {
            jobs: Arc::new(Mutex::new(HashMap::from([(job_id, running_with_files(3))]))),
            default_ps5_addr: "127.0.0.1:1".to_string(),
            events_tx,
        };
        let snap = body_json(
            get_job(
                State(state.clone()),
                Default::default(),
                Path(job_id.to_string()),
            )
            .await
            .into_response(),
        )
        .await;
        assert_eq!(snap["status"], "running");
        assert_eq!(snap["files_count"], 3);
        assert!(snap.get("files").is_none(), "full list in the poll: {snap}");

        let no_paging = Query(ListJobsQuery {
            since_seq: None,
            limit: None,
        });
        let listed = body_json(
            list_jobs(State(state.clone()), Default::default(), no_paging)
                .await
                .into_response(),
        )
        .await;
        assert!(listed[0]["job"].get("files").is_none());
        assert_eq!(listed[0]["job"]["files_count"], 3);

        let files = body_json(
            get_job_files(State(state.clone()), Path(job_id.to_string()))
                .await
                .into_response(),
        )
        .await;
        let list = files["files"].as_array().unwrap();
        assert_eq!(list.len(), 3);
        assert_eq!(list[0]["rel_path"], "dir/file0.bin");
        assert_eq!(list[0]["size"], 10);

        let missing = get_job_files(State(state), Path(Uuid::new_v4().to_string()))
            .await
            .into_response();
        assert_eq!(missing.status(), StatusCode::NOT_FOUND);
    }

    /// An event carries the count too, and nothing is built when no one listens.
    /// The progress ticker never broadcasts "running" after the job's terminal event.
    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn the_ticker_never_sends_running_after_the_end() {
        for _ in 0..5 {
            let jobs: Arc<Mutex<HashMap<Uuid, JobState>>> = Arc::new(Mutex::new(HashMap::new()));
            let (events_tx, mut rx) = broadcast::channel(4096);
            let job_id = Uuid::new_v4();
            set_job(&jobs, &events_tx, job_id, running_with_files(0));
            let progress = Arc::new(AtomicU64::new(0));
            let stop = spawn_progress_ticker(
                jobs.clone(),
                events_tx.clone(),
                job_id,
                TickerContext {
                    started_at_ms: 1,
                    total_bytes: 100,
                    dynamic_total_bytes: None,
                    skipped_files: 0,
                    skipped_bytes: 0,
                },
                progress.clone(),
                Arc::default(),
                Arc::default(),
                Arc::default(),
            );
            let bump = progress.clone();
            let bumper = std::thread::spawn(move || {
                for i in 0..2000 {
                    bump.store(i, Ordering::Relaxed);
                    std::thread::sleep(Duration::from_micros(300));
                }
            });
            tokio::time::sleep(Duration::from_millis(410)).await;
            set_job(
                &jobs,
                &events_tx,
                job_id,
                JobState::Failed {
                    started_at_ms: 1,
                    completed_at_ms: 2,
                    elapsed_ms: 1,
                    error: "x".into(),
                    error_reason: None,
                    error_detail: None,
                    error_console: None,
                    error_space: None,
                },
            );
            tokio::time::sleep(Duration::from_millis(450)).await;
            stop.store(true, Ordering::Relaxed);
            bumper.join().unwrap();
            let mut ended = false;
            while let Ok(m) = rx.try_recv() {
                let v: serde_json::Value = serde_json::from_str(&m).unwrap();
                match v["job"]["status"].as_str() {
                    Some("failed") => ended = true,
                    Some("running") => assert!(!ended, "running after the end"),
                    _ => {}
                }
            }
            assert!(ended);
        }
    }

    #[test]
    fn set_job_events_carry_the_count_only() {
        let jobs: Arc<Mutex<HashMap<Uuid, JobState>>> = Arc::new(Mutex::new(HashMap::new()));
        let (events_tx, mut rx) = broadcast::channel(16);
        let job_id = Uuid::new_v4();
        set_job(&jobs, &events_tx, job_id, running_with_files(2));
        let msg: serde_json::Value = serde_json::from_str(&rx.try_recv().unwrap()).unwrap();
        assert_eq!(msg["job"]["files_count"], 2);
        assert!(msg["job"].get("files").is_none());
        drop(rx);
        // No receiver: still stored, nothing to send to.
        set_job(&jobs, &events_tx, job_id, running_with_files(4));
        assert!(matches!(
            jobs.lock().unwrap().get(&job_id),
            Some(JobState::Running { files, .. }) if files.len() == 4
        ));
    }

    #[test]
    fn an_all_skipped_ack_reports_nothing_sent() {
        let ack =
            r#"{"protocol":"ava1","files":5,"skipped_files":5,"skipped_bytes":900,"files_sent":0}"#;
        assert_eq!(ava1_skip_counts(ack), Some((5, 900, 0)));
        assert_eq!(ava1_skip_counts(r#"{"protocol":"other"}"#), None);
        assert_eq!(ava1_skip_counts("not json"), None);
    }

    #[tokio::test]
    async fn progress_ticker_adopts_a_late_discovered_total() {
        let job_id = Uuid::new_v4();
        let jobs = Arc::new(Mutex::new(HashMap::from([(
            job_id,
            JobState::Running {
                stage: None,
                started_at_ms: 1,
                bytes_sent: 0,
                total_bytes: 0,
                files: Default::default(),
                skipped_files: 0,
                skipped_bytes: 0,
                files_processing: 0,
                files_finalized: 0,
                files_finalizing_total: 0,
                bytes_finalized: 0,
            },
        )])));
        let (events_tx, _) = broadcast::channel::<String>(8);
        let progress = Arc::new(AtomicU64::new(37));
        let dynamic_total = Arc::new(AtomicU64::new(0));
        let stop = spawn_progress_ticker(
            Arc::clone(&jobs),
            events_tx,
            job_id,
            TickerContext {
                started_at_ms: 1,
                total_bytes: 0,
                dynamic_total_bytes: Some(Arc::clone(&dynamic_total)),
                skipped_files: 0,
                skipped_bytes: 0,
            },
            Arc::clone(&progress),
            Arc::new(AtomicU64::new(0)),
            Arc::new(AtomicU64::new(0)),
            Arc::new(AtomicU64::new(0)),
        );

        tokio::time::sleep(Duration::from_millis(260)).await;
        progress.store(0, Ordering::Release);
        dynamic_total.store(100, Ordering::Release);
        tokio::time::sleep(Duration::from_millis(260)).await;

        let guard = jobs.lock().unwrap_or_else(|e| e.into_inner());
        match guard.get(&job_id) {
            Some(JobState::Running {
                bytes_sent,
                total_bytes,
                ..
            }) => {
                assert_eq!(*bytes_sent, 0);
                assert_eq!(*total_bytes, 100);
            }
            _ => panic!("expected running job"),
        }
        drop(guard);
        stop.store(true, Ordering::Release);
    }

    #[test]
    fn external_pkg_header_classifies_cnt_and_fih() {
        // \x7FCNT stock package with a PS4 content id at offset 0x40.
        let mut head = vec![0u8; 0xA0];
        head[0..4].copy_from_slice(&[0x7F, b'C', b'N', b'T']);
        let cid = b"EP4293-CUSA32097_00-ASTNCPS4SIEE0000";
        head[0x40..0x40 + cid.len()].copy_from_slice(cid);
        let (content_id, title_id, platform) = external_pkg_header(&head);
        assert_eq!(content_id, "EP4293-CUSA32097_00-ASTNCPS4SIEE0000");
        assert_eq!(title_id, "CUSA32097");
        assert_eq!(platform, "ps4");

        // \x7FFIH PS5-native: platform is ps5 from the magic alone; the
        // content id isn't parsed for FIH (Sony's installer reads it).
        let mut fih = vec![0u8; 0xA0];
        fih[0..4].copy_from_slice(&[0x7F, b'F', b'I', b'H']);
        let (cid2, _tid2, plat2) = external_pkg_header(&fih);
        assert_eq!(cid2, "");
        assert_eq!(plat2, "ps5");
    }

    #[test]
    fn external_pkg_header_rejects_short_and_unknown() {
        // Shorter than the 0xA0 header window → all empty, no panic.
        assert_eq!(
            external_pkg_header(&[0u8; 16]),
            (String::new(), String::new(), String::new())
        );
        // Full length but an unrecognized magic → nothing classified.
        let mut head = vec![0u8; 0xA0];
        head[0..4].copy_from_slice(&[0xDE, 0xAD, 0xBE, 0xEF]);
        assert_eq!(
            external_pkg_header(&head),
            (String::new(), String::new(), String::new())
        );
    }

    #[test]
    fn a_running_job_says_which_link_only_for_a_console_with_a_usb_adapter() {
        use ps5upload_core::route::Link;
        use ps5upload_core::transfer::LiveNotes;
        let n = LiveNotes::default();
        let running = serde_json::json!({"status": "running", "bytes_sent": 1});
        // No adapter ever reported: nothing new.
        n.note_link(None);
        let v = merge_live_notes(Some(&n), running.clone());
        assert!(v.get("link").is_none() && v.get("link_mbps").is_none());
        n.note_link(Some(Link::Usb { mbps: 2500 }));
        let v = merge_live_notes(Some(&n), running.clone());
        assert_eq!(
            (v["link"].as_str(), v["link_mbps"].as_u64()),
            (Some("usb"), Some(2500))
        );
        // Fell back to the console's own address: no speed.
        n.note_link(Some(Link::Console));
        let v = merge_live_notes(Some(&n), running.clone());
        assert_eq!(v["link"], "console");
        assert!(v.get("link_mbps").is_none());
    }

    #[test]
    fn a_running_snapshot_carries_the_live_notes_and_a_finished_one_does_not() {
        use ps5upload_core::transfer::{LiveNotes, LIVE_PHASE_SKIPPING};
        use std::sync::atomic::Ordering::Relaxed;
        let n = LiveNotes::default();
        let running = serde_json::json!({"status": "running", "bytes_sent": 1});
        // Nothing reported: the snapshot is unchanged (the client shows nothing).
        assert_eq!(merge_live_notes(Some(&n), running.clone()), running);
        n.damaged_blocks.store(3, Relaxed);
        let v = merge_live_notes(Some(&n), running.clone());
        assert_eq!(v["damaged_blocks"], 3);
        assert!(v.get("files_restarted").is_none());
        n.bottleneck.store(ps5upload_ava1::gen::BN_DISK, Relaxed);
        n.phase.store(LIVE_PHASE_SKIPPING, Relaxed);
        n.skip_done_bytes.store(5, Relaxed);
        n.skip_total_bytes.store(20, Relaxed);
        let v = merge_live_notes(Some(&n), running.clone());
        assert_eq!(v["bottleneck"], "console drive");
        assert_eq!(v["phase"], "skipping");
        assert_eq!(
            (
                v["skip_done_bytes"].as_u64(),
                v["skip_total_bytes"].as_u64()
            ),
            (Some(5), Some(20))
        );
        assert!(
            v.get("settling").is_none(),
            "settling stays absent until the receiver says so"
        );
        assert!(v.get("settle_files_left").is_none());
        assert!(v.get("verifying").is_none());
        // #783: the console reads the last large files back
        n.verifying.store(true, Relaxed);
        let v = merge_live_notes(Some(&n), running.clone());
        assert_eq!(v["verifying"], true);
        // #873: no figures from a helper that does not say what is left to read back, then
        // what is left of the most it had
        assert!(v.get("verify_left_bytes").is_none() && v.get("verify_total_bytes").is_none());
        n.verify_left_bytes.store(3 << 30, Relaxed);
        n.verify_total_bytes.store(10 << 30, Relaxed);
        let v = merge_live_notes(Some(&n), running.clone());
        assert_eq!(
            (
                v["verify_left_bytes"].as_u64(),
                v["verify_total_bytes"].as_u64()
            ),
            (Some(3 << 30), Some(10 << 30))
        );
        n.verify_left_bytes.store(0, Relaxed);
        n.verify_total_bytes.store(0, Relaxed);
        // #873: nothing about the stretch after the last byte while bytes are on their way,
        // then how long ago it was acknowledged and how long the console has been quiet
        assert!(v.get("all_sent_ms").is_none() && v.get("console_quiet_ms").is_none());
        n.all_sent_ms.store(90_000, Relaxed);
        n.console_quiet_ms.store(61_000, Relaxed);
        let v = merge_live_notes(Some(&n), running.clone());
        assert_eq!(
            (v["all_sent_ms"].as_u64(), v["console_quiet_ms"].as_u64()),
            (Some(90_000), Some(61_000))
        );
        n.console_quiet_ms.store(0, Relaxed);
        let v = merge_live_notes(Some(&n), running.clone());
        assert_eq!(
            v["console_quiet_ms"], 0,
            "a console getting on with it: present and small"
        );
        n.all_sent_ms.store(0, Relaxed);
        // A download whose folder the console still goes through.
        assert!(v.get("reading_folder").is_none());
        n.reading_folder.store(true, Relaxed);
        let v = merge_live_notes(Some(&n), running.clone());
        assert_eq!(v["reading_folder"], true);
        n.reading_folder.store(false, Relaxed);
        // A download whose files this computer still makes permanent.
        assert!(v.get("saving").is_none());
        n.set_saving(Some((1200, 2000)));
        let v = merge_live_notes(Some(&n), running.clone());
        assert_eq!(v["saving"], true);
        assert_eq!(
            (&v["save_files_left"], &v["save_files_total"]),
            (&1200.into(), &2000.into())
        );
        assert!(v.get("settling").is_none(), "that is the console's");
        n.set_saving(None);
        n.settling.store(true, Relaxed);
        n.unswept.store(12, Relaxed);
        n.unswept_peak.store(50, Relaxed);
        let v = merge_live_notes(Some(&n), running);
        assert_eq!(v["settling"], true);
        assert!(v.get("verifying").is_none(), "never both lines");
        assert_eq!(
            (
                v["settle_files_left"].as_u64(),
                v["settle_files_total"].as_u64()
            ),
            (Some(12), Some(50))
        );
        let done = serde_json::json!({"status": "done"});
        assert_eq!(merge_live_notes(Some(&n), done.clone()), done);
    }

    #[test]
    fn a_resumed_running_snapshot_says_what_the_console_already_had() {
        use ps5upload_core::transfer::LiveNotes;
        use std::sync::atomic::Ordering::Relaxed;
        let n = LiveNotes::default();
        let running = serde_json::json!({"status": "running", "bytes_sent": 70});
        // A fresh upload: no note.
        assert!(merge_live_notes(Some(&n), running.clone())
            .get("resumed_bytes")
            .is_none());
        n.resumed_bytes.store(60, Relaxed);
        let v = merge_live_notes(Some(&n), running);
        assert_eq!(v["resumed_bytes"].as_u64(), Some(60));
        let done = serde_json::json!({"status": "done"});
        assert_eq!(merge_live_notes(Some(&n), done.clone()), done);
    }

    #[test]
    fn only_work_on_the_drive_holds_it() {
        let installs = std::sync::Arc::new(pkg_install::PkgInstallState::default());
        let (ps5, usb) = ("192.0.2.91", "/mnt/usb0");
        let upload = helper_stop::try_enter_at(ps5, &["/data/homebrew/x"]).unwrap();
        assert!(!our_work_uses(&installs, ps5, usb));
        drop(upload);
        let copy = helper_stop::try_enter_at(ps5, &["/data/x", "/mnt/usb0/x"]).unwrap();
        assert!(our_work_uses(&installs, ps5, usb));
        drop(copy);

        // An install holds it, unless its package is known to come from this computer: a package
        // on the console that is streamed after all is read back from its drive.
        let job = installs.jobs.begin(ps5).unwrap();
        assert!(our_work_uses(&installs, ps5, usb));
        let stream = install::status::Route::Stream;
        installs.jobs.update(&job, |s| {
            s.route = Some(stream);
            s.console_source = true;
        });
        assert!(our_work_uses(&installs, ps5, usb));
        installs.jobs.update(&job, |s| s.console_source = false);
        assert!(!our_work_uses(&installs, ps5, usb));
    }

    #[test]
    fn a_file_list_names_every_place_it_writes_to() {
        let req: TransferFileListReq = serde_json::from_value(serde_json::json!({
            "dest_root": "/data/x/",
            "files": [
                { "src": "a", "dest": "a.bin" },
                { "src": "b", "dest": "/data/x/b.bin" },
                { "src": "c", "dest": "/mnt/usb0/y/c.bin" },
                { "src": "d", "dest": "/data/xy/d.bin" },
            ],
        }))
        .unwrap();
        assert_eq!(
            file_list_paths(&req),
            ["/data/x/", "/mnt/usb0/y/c.bin", "/data/xy/d.bin"]
        );
    }

    #[test]
    fn a_picture_larger_than_one_answer_comes_whole() {
        let file: Vec<u8> = (0..2_741_306u32).map(|i| i as u8).collect();
        let from = |file: &[u8]| {
            let file = file.to_vec();
            // As the helper: at most 2 MiB, and less at the end.
            read_picture(move |at, len| {
                let at = (at as usize).min(file.len());
                let end = file.len().min(at + len.min(2 << 20) as usize);
                Ok(file[at..end].to_vec())
            })
        };
        assert_eq!(from(&file).unwrap(), file);
        assert_eq!(from(&file[..2 << 20]).unwrap().len(), 2 << 20);
        assert_eq!(from(&file[..300]).unwrap().len(), 300);
        assert!(from(&[]).unwrap().is_empty());
        assert!(from(&vec![7; MAX_PICTURE as usize + 1]).is_err());
        assert!(read_picture(|at, _| match at {
            0 => Ok(vec![1; 1 << 20]),
            _ => anyhow::bail!("the connection dropped"),
        })
        .is_err());
    }

    /// With two consoles, a request that names none used to act on the default one with a 200.
    #[tokio::test]
    async fn requests_that_change_a_console_must_name_it() {
        macro_rules! refused {
            ($handler:ident, $body:tt) => {{
                let req = serde_json::from_value(serde_json::json!($body)).unwrap();
                let status = $handler(Json(req)).await.into_response().status();
                assert_eq!(status, StatusCode::BAD_REQUEST, stringify!($handler));
            }};
        }
        refused!(ps5_fs_mkdir, { "path": "/data/x" });
        refused!(ps5_fs_mkdir, { "addr": "", "path": "/data/x" });
        refused!(ps5_fs_mkdir, { "addr": ":9021", "path": "/data/x" });
        let eject =
            serde_json::from_value(serde_json::json!({ "mount_point": "/mnt/usb0" })).unwrap();
        let installs = std::sync::Arc::new(pkg_install::PkgInstallState::default());
        assert_eq!(
            ps5_usb_eject(installs, eject).await.status(),
            StatusCode::BAD_REQUEST
        );
        refused!(ps5_save_close, {});
        refused!(ps5_save_owner, {"op": "info"});
        refused!(ps5_smp_checkout_finish, {});
        refused!(ps5_smp_image_rw_finish, {});
        refused!(user_create_handler, { "name": "x" });
        for status in [
            activity_reset_handler(Query(AddrQuery { addr: None }))
                .await
                .into_response()
                .status(),
            notif_clear_handler(Query(AddrQuery { addr: None }))
                .await
                .into_response()
                .status(),
        ] {
            assert_eq!(status, StatusCode::BAD_REQUEST);
        }
    }

    #[test]
    fn ntp_servers_are_names_or_addresses_only() {
        for good in [
            "pool.ntp.org",
            "time.apple.com",
            "ntp",
            "192.168.1.1",
            "fe80::1",
        ] {
            assert!(valid_ntp_server(good), "{good}");
        }
        for bad in [
            "",
            "http://pool.ntp.org",
            "pool.ntp.org/x",
            "pool.ntp.org:123",
            "a b",
            "-bad.example",
            "bad..example",
            "[::1]",
        ] {
            assert!(!valid_ntp_server(bad), "{bad}");
        }
    }

    #[test]
    fn test_only_routes_answer_only_when_debug_is_on() {
        assert!(!debug_routes_allowed(None));
        assert!(!debug_routes_allowed(Some("0")));
        assert!(debug_routes_allowed(Some("1")));
        assert_eq!(no_such_route().status(), StatusCode::NOT_FOUND);
    }

    #[test]
    fn a_failed_full_sensor_read_still_shows_the_temperatures() {
        let temps = || {
            Ok(HwTemps {
                cpu_temp: 41,
                ..Default::default()
            })
        };
        // The full read works: nothing else runs, nothing is marked.
        let t = hw_temps_with_fallback(temps, || panic!("no second read"), true).unwrap();
        assert_eq!(t.extended_error, None);
        // It fails: the temperatures, and why the rest is missing.
        let t =
            hw_temps_with_fallback(|| Err(anyhow::anyhow!("mgmt timed out")), temps, true).unwrap();
        assert_eq!(t.cpu_temp, 41);
        assert_eq!(t.extended_error.as_deref(), Some("mgmt timed out"));
        // Nothing answers: the first error, not a second one about the fallback.
        let e = hw_temps_with_fallback(
            || Err(anyhow::anyhow!("refused")),
            || Err(anyhow::anyhow!("also refused")),
            true,
        )
        .unwrap_err();
        assert_eq!(e.to_string(), "refused");
        // The basic read was already what was asked for: no point asking twice.
        let e = hw_temps_with_fallback(
            || Err(anyhow::anyhow!("refused")),
            || panic!("no second read"),
            false,
        )
        .unwrap_err();
        assert_eq!(e.to_string(), "refused");
    }

    #[test]
    fn post_addr_reads_the_query_or_the_json_body() {
        // The desktop app sends ?addr=, the browser build a JSON body.
        assert_eq!(
            post_addr(Some("10.0.0.5".into()), b"{}"),
            Some("10.0.0.5".into())
        );
        assert_eq!(
            post_addr(None, br#"{"addr":"10.0.0.7"}"#),
            Some("10.0.0.7".into())
        );
        // both: the query wins
        assert_eq!(
            post_addr(Some("10.0.0.5".into()), br#"{"addr":"10.0.0.7"}"#),
            Some("10.0.0.5".into())
        );
        // nothing usable: the caller falls back to the default console
        assert_eq!(post_addr(None, b""), None);
        assert_eq!(post_addr(None, b"{}"), None);
        assert_eq!(post_addr(None, br#"{"addr":null}"#), None);
        assert_eq!(post_addr(Some("".into()), br#"{"addr":" "}"#), None);
        assert_eq!(post_addr(None, b"not json"), None);
    }

    /// A destructive request that names no console is refused, never sent to the default one.
    #[test]
    fn a_destructive_request_must_name_its_console() {
        assert_eq!(
            required_console_addr(Some(" 10.0.0.7:1234 ".into())),
            Some("10.0.0.7".to_string())
        );
        for missing in [
            None,
            Some(String::new()),
            Some("  ".into()),
            Some(":1234".into()),
            Some(" :1234 ".into()),
        ] {
            assert_eq!(required_console_addr(missing), None);
        }
        assert_eq!(missing_console_addr().status(), StatusCode::BAD_REQUEST);
    }

    #[tokio::test]
    async fn delete_and_power_without_addr_are_400() {
        let (events_tx, _rx) = broadcast::channel(4);
        let state = AppState {
            jobs: Arc::new(Mutex::new(HashMap::new())),
            default_ps5_addr: "127.0.0.1:1".to_string(),
            events_tx,
        };
        let del = ps5_fs_delete(
            State(state.clone()),
            Json(FsPathReq {
                addr: None,
                path: "/data/x".into(),
                op_id: 0,
            }),
        )
        .await
        .into_response();
        assert_eq!(del.status(), StatusCode::BAD_REQUEST);
        let power = ps5_power_control(
            State(state),
            HeaderMap::new(),
            Query(together_guard::ConfirmQuery::default()),
            Json(PowerControlReq {
                addr: Some(String::new()),
                action: "reboot".into(),
                confirm_friends: false,
            }),
        )
        .await
        .into_response();
        assert_eq!(power.status(), StatusCode::BAD_REQUEST);
    }

    /// Failures repeat-collapse per console: one console's outage must not hide another's.
    #[test]
    fn the_failure_key_names_the_console() {
        assert_ne!(
            failure_key("GET", "/api/ps5/status", Some("10.0.0.1")),
            failure_key("GET", "/api/ps5/status", Some("10.0.0.2"))
        );
        assert_eq!(
            failure_key("GET", "/api/jobs", None),
            failure_key("GET", "/api/jobs", Some(""))
        );
    }

    #[test]
    fn a_delete_counts_for_a_game_at_or_inside_the_path_only() {
        let src = "/data/homebrew/Game";
        assert!(removes_source("/data/homebrew/Game", src));
        assert!(removes_source("/data/homebrew/Game/", src));
        assert!(removes_source("/data/homebrew", src));
        assert!(!removes_source("/data/homebrew/Game/file.txt", src));
        assert!(!removes_source("/data/homebrew/Gam", src));
        assert!(!removes_source("/data/homebrew/Game2", src));
        assert!(!removes_source("", src));
    }

    #[test]
    fn console_addr_or_default_uses_default_when_none() {
        assert_eq!(
            console_addr_or_default(None, "192.168.0.1:9120"),
            "192.168.0.1"
        );
    }

    #[test]
    fn parse_or_random_tx_id_round_trip() {
        let hex = "0123456789abcdef0123456789abcdef";
        let bytes = parse_or_random_tx_id(Some(hex)).unwrap();
        assert_eq!(bytes[0], 0x01);
        assert_eq!(bytes[15], 0xef);
    }

    #[test]
    fn parse_or_random_tx_id_rejects_short() {
        assert!(parse_or_random_tx_id(Some("dead")).is_err());
    }

    #[test]
    fn parse_or_random_tx_id_rejects_invalid_hex() {
        let bad = "zzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzz";
        assert!(parse_or_random_tx_id(Some(bad)).is_err());
    }

    #[test]
    fn a_link_download_rides_out_a_slow_host_but_not_a_dead_one() {
        let stall = || -> anyhow::Result<()> {
            Err(ps5upload_ava1::upload::UploadFailure {
                reason: "ava1_stalled".into(),
                detail: "console refused the transfer (18): progress stalled".into(),
            }
            .into())
        };
        // The host is slow: the console gave up waiting, the download did not, however often.
        let zero = std::time::Duration::ZERO;
        let almost = LINK_QUIET_MAX - std::time::Duration::from_secs(1);
        for quiet in [zero, almost] {
            assert_eq!(link_stall_verdict(&stall(), false, quiet), LinkStall::Retry);
        }
        // Nothing durable for all that time: the failure is the result.
        assert_eq!(
            link_stall_verdict(&stall(), false, LINK_QUIET_MAX),
            LinkStall::Done
        );
        // A cancel, a success and any other failure are never retried.
        assert_eq!(link_stall_verdict(&stall(), true, zero), LinkStall::Done);
        assert_eq!(link_stall_verdict(&Ok(()), false, zero), LinkStall::Done);
        let other: anyhow::Result<()> = Err(anyhow::anyhow!("no route to host"));
        assert_eq!(link_stall_verdict(&other, false, zero), LinkStall::Done);
    }

    #[test]
    fn parse_or_random_tx_id_none_yields_uuid() {
        let a = parse_or_random_tx_id(None).unwrap();
        let b = parse_or_random_tx_id(None).unwrap();
        assert_ne!(a, b, "two random tx_ids should differ");
    }

    #[test]
    fn hex_val_accepts_both_cases() {
        assert_eq!(hex_val(b'0').unwrap(), 0);
        assert_eq!(hex_val(b'9').unwrap(), 9);
        assert_eq!(hex_val(b'a').unwrap(), 10);
        assert_eq!(hex_val(b'f').unwrap(), 15);
        assert_eq!(hex_val(b'A').unwrap(), 10);
        assert_eq!(hex_val(b'F').unwrap(), 15);
    }

    #[test]
    fn hex_val_rejects_non_hex() {
        assert!(hex_val(b'g').is_err());
        assert!(hex_val(b' ').is_err());
        assert!(hex_val(b'!').is_err());
    }

    #[test]
    fn now_ms_is_close_to_system_time() {
        let n = now_ms();
        assert!(
            n > 1_700_000_000_000,
            "now_ms should be reasonable epoch ms"
        );
    }

    // ── extract_payload_error — Phase B error parser ───────────────────────

    #[test]
    fn extract_payload_error_plain_string_returns_none() {
        let e = anyhow::anyhow!("just a plain error with no json");
        let (r, d) = extract_payload_error(&e);
        assert_eq!(r, None);
        assert_eq!(d, None);
    }

    #[test]
    fn extract_payload_error_finds_both_fields() {
        let e = anyhow::anyhow!(
            "CommitTx rejected (Error): {{\"error\":\"direct_writer_io_error\",\"tx_id\":\"abc\",\"detail\":\"writer thread reported a disk write error mid-stream\"}}"
        );
        let (r, d) = extract_payload_error(&e);
        assert_eq!(r.as_deref(), Some("direct_writer_io_error"));
        assert_eq!(
            d.as_deref(),
            Some("writer thread reported a disk write error mid-stream")
        );
    }

    #[test]
    fn extract_payload_error_finds_only_error_when_detail_absent() {
        let e = anyhow::anyhow!("rejected: {{\"error\":\"fs_delete_path_not_allowed\"}}");
        let (r, d) = extract_payload_error(&e);
        assert_eq!(r.as_deref(), Some("fs_delete_path_not_allowed"));
        assert_eq!(d, None);
    }

    #[test]
    fn extract_payload_error_finds_only_detail_when_error_absent() {
        let e = anyhow::anyhow!("ack body: {{\"detail\":\"freestanding detail\"}}");
        let (r, d) = extract_payload_error(&e);
        assert_eq!(r, None);
        assert_eq!(d.as_deref(), Some("freestanding detail"));
    }

    #[test]
    fn extract_payload_error_walks_chain() {
        let inner = anyhow::anyhow!(
            "payload body: {{\"error\":\"direct_tx_corrupt\",\"detail\":\"shard 4 hash mismatch\"}}"
        );
        let outer = inner.context("transfer_file failed");
        let (r, d) = extract_payload_error(&outer);
        assert_eq!(r.as_deref(), Some("direct_tx_corrupt"));
        assert_eq!(d.as_deref(), Some("shard 4 hash mismatch"));
    }

    #[test]
    fn extract_payload_error_open_brace_without_close_skips() {
        // Defensive — a malformed log line should not crash the parser
        // or accidentally match a partial substring.
        let e = anyhow::anyhow!("error log opening {{ but no close");
        let (r, d) = extract_payload_error(&e);
        assert_eq!(r, None);
        assert_eq!(d, None);
    }

    #[test]
    fn extract_payload_error_unparseable_json_skips() {
        // The `{...}` substring exists but isn't valid JSON. Parser
        // must skip (not crash, not match) and continue down the chain.
        let e = anyhow::anyhow!("garbage {{not valid json at all}}");
        let (r, d) = extract_payload_error(&e);
        assert_eq!(r, None);
        assert_eq!(d, None);
    }

    #[test]
    fn extract_payload_error_ignores_non_string_fields() {
        // Defensive against a future payload variant emitting `error: 42`
        // — we want a clean (None, None) rather than a stringified int.
        let e = anyhow::anyhow!("body: {{\"error\":42,\"detail\":null}}");
        let (r, d) = extract_payload_error(&e);
        assert_eq!(r, None);
        assert_eq!(d, None);
    }

    // ── job_failed_from_err integration ────────────────────────────────────

    #[test]
    fn a_link_is_logged_by_its_host() {
        assert_eq!(
            log_source("HTTPS://me:pw@cdn.example:8443/dl/KEY/g.pkg?h=KEY"),
            "a link to cdn.example"
        );
        assert_eq!(log_source("/pc/games/g.pkg"), "/pc/games/g.pkg");
        assert_eq!(log_source("remote://nas/g.pkg"), "remote://nas/g.pkg");
    }

    #[test]
    fn job_failed_from_err_populates_reason_and_detail() {
        let inner = anyhow::anyhow!(
            "CommitTx rejected: {{\"error\":\"preflight_insufficient_space\",\"detail\":\"/mnt/ext0 short by 28 GiB\"}}"
        );
        let outer = inner.context("transfer pipeline failed at COMMIT");
        let state = job_failed_from_err(1000, 2000, &outer);
        match state {
            JobState::Failed {
                error,
                error_reason,
                error_detail,
                elapsed_ms,
                ..
            } => {
                assert_eq!(
                    error_reason.as_deref(),
                    Some("preflight_insufficient_space")
                );
                assert_eq!(error_detail.as_deref(), Some("/mnt/ext0 short by 28 GiB"));
                assert_eq!(elapsed_ms, 1000);
                // Raw error chain preserved so the UI's "View raw"
                // expander has full context.
                assert!(error.contains("CommitTx rejected"));
            }
            _ => panic!("expected Failed state"),
        }
    }

    /// A cancel wrapped in context is still a cancel: typed as `error_reason: "cancelled"`, the
    /// raw chain kept.
    #[test]
    fn a_cancel_however_worded_is_a_cancel() {
        let e = anyhow::anyhow!("transfer_cancelled")
            .context("uploading Game/eboot.bin")
            .context("the upload stopped");
        match job_failed_from_err(0, 1, &e) {
            JobState::Failed {
                error,
                error_reason,
                ..
            } => {
                assert_eq!(error_reason.as_deref(), Some(CANCELLED_REASON));
                assert!(error.ends_with("transfer_cancelled"), "{error}");
                assert!(is_cancelled_end(error_reason.as_deref(), Some(&error)));
            }
            _ => panic!("expected Failed state"),
        }
        // A failure that only mentions the word is not one.
        let e = anyhow::anyhow!("the server said: transfer_cancelled_by_peer is unknown");
        match job_failed_from_err(0, 1, &e) {
            JobState::Failed { error_reason, .. } => assert_eq!(error_reason, None),
            _ => panic!("expected Failed state"),
        }
        assert!(!is_cancelled_end(None, Some("uploading x: failed")));
        assert!(is_cancelled_end(Some("transfer_cancelled"), None));
        assert!(is_cancelled_end(None, Some("cancelled")));
    }

    #[test]
    fn job_failed_from_err_with_plain_error_leaves_structured_fields_none() {
        let e = anyhow::anyhow!("network blip mid-transfer");
        let state = job_failed_from_err(0, 500, &e);
        match state {
            JobState::Failed {
                error_reason,
                error_detail,
                ..
            } => {
                assert_eq!(error_reason, None);
                assert_eq!(error_detail, None);
            }
            _ => panic!("expected Failed state"),
        }
    }

    // ── AVA1 post-commit mapping — the reason pair the client keys on (A1) ────

    #[test]
    fn an_ava1_refusal_reaches_the_job_with_its_reason_and_detail() {
        let e = anyhow::Error::from(ps5upload_ava1::upload::UploadFailure {
            reason: "ava1_no_space".into(),
            detail: "console drive is full".into(),
        });
        match job_failed_from_err(100, 200, &e) {
            JobState::Failed {
                error_reason,
                error_detail,
                ..
            } => {
                assert_eq!(error_reason.as_deref(), Some("ava1_no_space"));
                assert_eq!(error_detail.as_deref(), Some("console drive is full"));
            }
            _ => panic!("expected Failed state"),
        }
    }

    #[test]
    fn a_post_commit_failure_has_its_own_reason() {
        let pce = ps5upload_ava1::PostCommitError {
            kind: ps5upload_ava1::PostCommitKind::Exists,
            detail: "the destination already exists on the console".to_string(),
        };
        let e = anyhow::Error::from(pce);
        let state = job_failed_from_err(1000, 2000, &e);
        match state {
            JobState::Failed {
                error,
                error_reason,
                error_detail,
                ..
            } => {
                assert_eq!(error_reason.as_deref(), Some("ava1_commit_exists"));
                assert_eq!(
                    error_detail.as_deref(),
                    Some("the destination already exists on the console"),
                    "error_detail carries the console's own message"
                );
                // The raw chain is still there for the UI's raw view.
                assert!(error.contains("the console refused to commit the transfer"));
            }
            _ => panic!("expected Failed state"),
        }
    }

    #[test]
    fn a_post_commit_cross_device_failure_has_its_own_reason() {
        // The second half of the pair the client keys on: one test per reason
        // (A1 pins the exact strings in both directions).
        let pce = ps5upload_ava1::PostCommitError {
            kind: ps5upload_ava1::PostCommitKind::CrossDevice,
            detail: "the destination is on another storage device".to_string(),
        };
        let e = anyhow::Error::from(pce);
        let state = job_failed_from_err(1000, 2000, &e);
        match state {
            JobState::Failed { error_reason, .. } => {
                assert_eq!(error_reason.as_deref(), Some("ava1_commit_cross_device"))
            }
            _ => panic!("expected Failed state"),
        }
    }

    #[test]
    fn a_post_commit_error_is_not_retryable() {
        // This pins the typed reason. The adapter's early return on this status
        // is the retry guarantee; this helper does not run the upload loop.
        let pce = ps5upload_ava1::PostCommitError {
            kind: ps5upload_ava1::PostCommitKind::Exists,
            detail: "destination taken".to_string(),
        };
        let e = anyhow::Error::from(pce);
        assert!(
            !ps5upload_core::transfer::is_retryable_transfer_error(&e),
            "a post-commit refusal carries no retryable io::Error"
        );
        // Wrapped the way a handler might pass it down, the classifier
        // must still say no.
        let wrapped = e.context("upload pipeline failed");
        assert!(!ps5upload_core::transfer::is_retryable_transfer_error(
            &wrapped
        ));
    }

    #[test]
    fn the_post_commit_branch_does_not_swallow_payload_json() {
        // Regression: the new typed branch must only fire on the typed
        // error — a payload JSON body that is NOT a PostCommitError still
        // takes the extract_payload_error path.
        let inner = anyhow::anyhow!(
            "CommitTx rejected: {{\"error\":\"preflight_insufficient_space\",\"detail\":\"/mnt/ext0 short by 28 GiB\"}}"
        );
        let state = job_failed_from_err(1000, 2000, &inner);
        match state {
            JobState::Failed {
                error_reason,
                error_detail,
                ..
            } => {
                assert_eq!(
                    error_reason.as_deref(),
                    Some("preflight_insufficient_space")
                );
                assert_eq!(error_detail.as_deref(), Some("/mnt/ext0 short by 28 GiB"));
            }
            _ => panic!("expected Failed state"),
        }
    }
}

#[cfg(test)]
mod cheats_route_tests {
    use super::*;

    #[test]
    fn cheats_toggle_req_deserializes_with_default_on() {
        let json = r#"{"title_id":"CUSA00001","index":0}"#;
        let req: CheatsToggleReq = serde_json::from_str(json).unwrap();
        assert_eq!(req.title_id, "CUSA00001");
        assert_eq!(req.index, 0);
        assert!(req.on, "on should default to true");
    }

    #[test]
    fn cheats_toggle_req_deserializes_explicit_off() {
        let json = r#"{"title_id":"CUSA00002","index":3,"on":false}"#;
        let req: CheatsToggleReq = serde_json::from_str(json).unwrap();
        assert_eq!(req.title_id, "CUSA00002");
        assert_eq!(req.index, 3);
        assert!(!req.on);
    }

    #[test]
    fn cheats_engine_set_req_deserializes() {
        let json = r#"{"enabled":true}"#;
        let req: CheatsEngineSetReq = serde_json::from_str(json).unwrap();
        assert_eq!((req.enabled, req.code_cheats), (Some(true), None));
        assert!(req.addr.is_none());
        let req: CheatsEngineSetReq = serde_json::from_str(r#"{"code_cheats":true}"#).unwrap();
        assert_eq!((req.enabled, req.code_cheats), (None, Some(true)));
    }

    #[tokio::test]
    async fn cheats_engine_set_with_nothing_to_set_is_a_bad_request() {
        let req = serde_json::from_str(r#"{"addr":"192.0.2.1"}"#).unwrap();
        let r = cheats_engine_set_handler(Json(req)).await.into_response();
        assert_eq!(r.status(), StatusCode::BAD_REQUEST);
    }
}

#[cfg(test)]
mod bug_bundle_tests {
    use super::bundle_path_ok;

    #[test]
    fn accepts_the_paths_the_bundle_actually_uses() {
        for p in [
            "report.json",
            "README.txt",
            "logs/app.jsonl",
            "logs/engine.log",
            "ps5/klog.txt",
            "ps5/payload-logs/03_ava_events.log",
            "images/shot.png",
        ] {
            assert!(bundle_path_ok(p), "should accept {p}");
        }
    }

    #[test]
    fn rejects_anything_that_could_escape_the_archive() {
        // The client builds these names, but this is a network service: a
        // caller on the LAN must not be able to write outside the zip root or
        // produce a path that surprises the extractor.
        let null_path = format!("with{}null.txt", '\0');
        let cases: Vec<String> = vec![
            String::new(),
            "/etc/passwd".into(),
            "\\windows\\system32".into(),
            "../outside.txt".into(),
            "logs/../../etc/hosts".into(),
            "C:/Users/me/thing.txt".into(),
            "logs//double.txt".into(),
            "logs/./same.txt".into(),
            null_path,
        ];
        for p in &cases {
            assert!(!bundle_path_ok(p), "should reject {p:?}");
        }
    }

    #[test]
    fn rejects_absurdly_long_paths() {
        assert!(!bundle_path_ok(&"a".repeat(201)));
        assert!(bundle_path_ok(&"a".repeat(200)));
    }
}

#[cfg(test)]
mod account_id_input_tests {
    use super::AccountIdInput;

    #[test]
    fn a_full_64_bit_id_survives_as_a_string() {
        // The reason the string form exists: this value is above 2^53, so a
        // JavaScript client sending it as a JSON number would round it and
        // activate a different account than the user typed.
        let big = 0x0123_4567_89ab_cdefu64;
        assert!(big > (1u64 << 53));
        assert_eq!(
            AccountIdInput::Str("0x0123456789abcdef".into()).to_u64(),
            Some(big)
        );
        assert_eq!(AccountIdInput::Str(big.to_string()).to_u64(), Some(big));
        assert_eq!(
            AccountIdInput::Str("0xffffffffffffffff".into()).to_u64(),
            Some(u64::MAX)
        );
    }

    #[test]
    fn accepts_hex_either_case_and_plain_decimal() {
        assert_eq!(AccountIdInput::Str("0x1A2B".into()).to_u64(), Some(0x1a2b));
        assert_eq!(AccountIdInput::Str("0X1a2b".into()).to_u64(), Some(0x1a2b));
        assert_eq!(AccountIdInput::Str("  6789 ".into()).to_u64(), Some(6789));
        assert_eq!(AccountIdInput::Num(6789).to_u64(), Some(6789));
    }

    #[test]
    fn rejects_zero_and_rubbish() {
        // Zero means "no account" — clearing a slot is its own endpoint, so
        // writing zero through activate would be a confusing way to do it.
        assert_eq!(AccountIdInput::Num(0).to_u64(), None);
        assert_eq!(AccountIdInput::Str("0".into()).to_u64(), None);
        assert_eq!(AccountIdInput::Str("0x0".into()).to_u64(), None);
        assert_eq!(AccountIdInput::Str("".into()).to_u64(), None);
        assert_eq!(AccountIdInput::Str("0x".into()).to_u64(), None);
        assert_eq!(AccountIdInput::Str("nonsense".into()).to_u64(), None);
        // Would overflow u64 — must not wrap into a valid-looking id.
        assert_eq!(
            AccountIdInput::Str("0x1ffffffffffffffff".into()).to_u64(),
            None
        );
    }
}

#[cfg(test)]
mod job_stage_tests {
    use super::*;

    fn running(stage: Option<JobStage>) -> JobState {
        JobState::Running {
            started_at_ms: 1,
            bytes_sent: 10,
            total_bytes: 100,
            files: Default::default(),
            skipped_files: 0,
            skipped_bytes: 0,
            files_processing: 0,
            files_finalized: 0,
            files_finalizing_total: 0,
            bytes_finalized: 0,
            stage,
        }
    }

    /// A build job's snapshot names the stage it is in, which the Convert screen lists.
    #[test]
    fn a_running_job_carries_its_stage() {
        let v = serde_json::to_value(running(Some(JobStage {
            id: "compress".into(),
            index: 2,
            count: 5,
            done: 7,
            total: 9,
        })))
        .unwrap();
        assert_eq!(v["stage"]["id"], "compress");
        assert_eq!(v["stage"]["index"], 2);
        assert_eq!(v["stage"]["done"], 7);
        let none = serde_json::to_value(running(None)).unwrap();
        assert!(none.get("stage").is_none());
    }
}

#[cfg(test)]
mod appdb_installed_additions_tests {
    use super::{appdb_installed_additions, registered_only_additions};
    use std::collections::HashSet;

    fn set(v: &[&str]) -> HashSet<String> {
        v.iter().map(|s| s.to_string()).collect()
    }

    /// Measured on FW 13.60 (both consoles): app.db lists homebrew apps that
    /// have no /user/appmeta folder, shell entries, and a preinstalled tile
    /// that was never downloaded. Only the first kind is installed.
    #[test]
    fn keeps_real_apps_drops_shell_entries_and_undownloaded_tiles() {
        let rows = vec![
            ("PLDM00001".to_string(), "Payload Manager".to_string()),
            ("NPXS40056".to_string(), "All Apps".to_string()),
            ("PPSA01325".to_string(), "ASTRO's PLAYROOM".to_string()),
            ("FAKE10101".to_string(), "FAKE10101".to_string()),
            ("PLDM00001".to_string(), "Payload Manager".to_string()),
        ];
        let dirs = set(&["PLDM00001", "FAKE10101", "NPXS40056"]);
        let got = appdb_installed_additions(&rows, &dirs, &HashSet::new());
        assert_eq!(
            got,
            vec![
                ("PLDM00001".to_string(), Some("Payload Manager".to_string())),
                // name equal to the id is not a name
                ("FAKE10101".to_string(), None),
            ]
        );
    }

    /// #473: a title past the first 256 app.db rows is still added once the
    /// rows arrive — the window, not the filter, was what hid it.
    #[test]
    fn a_late_sorting_title_past_row_256_is_kept() {
        let mut rows: Vec<(String, String)> = (0..1000)
            .map(|i| (format!("CUSA{i:05}"), format!("Game {i}")))
            .collect();
        rows.insert(0, ("AAAA00001".to_string(), "Early".to_string()));
        rows.push(("ZZZZ99999".to_string(), "Late Title".to_string()));
        let got = appdb_installed_additions(&rows, &set(&["ZZZZ99999"]), &HashSet::new());
        assert_eq!(
            got,
            vec![("ZZZZ99999".to_string(), Some("Late Title".to_string()))]
        );
    }

    /// #473: when app.db could not be read in full, a registered title with its
    /// app folder but no appmeta and no app.db row is a candidate.
    #[test]
    fn an_incomplete_appdb_read_reconciles_registered_titles_with_a_folder() {
        let got = registered_only_additions(
            [
                "PPSA00002",
                "ZZZZ99999",
                "CUSA00001",
                "PPSA00003",
                "NPXS40056",
                "not-an-id",
            ],
            &set(&[
                "ZZZZ99999",
                "CUSA00001",
                "PPSA00002",
                "NPXS40056",
                "not-an-id",
            ]),
            // already listed by the appmeta scan or app.db
            &set(&["CUSA00001"]),
            false,
        );
        // PPSA00003 has no folder; NPXS is a system id, never added this way.
        assert_eq!(got, vec!["PPSA00002".to_string(), "ZZZZ99999".to_string()]);
    }

    /// A complete app.db read that does not list a folder means the folder is not an
    /// installed title (a failed install, a partial uninstall): it is not added.
    #[test]
    fn a_complete_appdb_read_adds_no_folder_it_does_not_list() {
        let got =
            registered_only_additions(["PPSA00002"], &set(&["PPSA00002"]), &HashSet::new(), true);
        assert!(got.is_empty());
    }

    #[test]
    fn drops_the_console_page_tile() {
        let rows = vec![
            ("PSUP00001".to_string(), "PS5Upload".to_string()),
            ("PLDM00001".to_string(), "Payload Manager".to_string()),
        ];
        let got =
            appdb_installed_additions(&rows, &set(&["PSUP00001", "PLDM00001"]), &HashSet::new());
        assert_eq!(got.len(), 1);
        assert_eq!(got[0].0, "PLDM00001");
    }

    #[test]
    fn the_tile_id_matches_the_payload_config() {
        let cfg = include_str!("../../../../payload/include/config.h");
        let line = cfg
            .lines()
            .find(|l| l.contains("#define WEBUI_TILE_TITLE_ID"))
            .expect("config.h defines WEBUI_TILE_TITLE_ID");
        assert!(
            line.contains(&format!("\"{}\"", super::CONSOLE_WEBUI_TILE_TITLE_ID)),
            "{line}"
        );
        assert!(super::is_console_webui_tile("PSUP00001"));
        assert!(!super::is_console_webui_tile("PLDM00001"));
    }

    #[test]
    fn skips_titles_the_appmeta_scan_already_found() {
        let rows = vec![("PLDM00001".to_string(), "Payload Manager".to_string())];
        let got = appdb_installed_additions(&rows, &set(&["PLDM00001"]), &set(&["PLDM00001"]));
        assert!(got.is_empty());
    }
}

#[cfg(all(test, not(target_os = "android")))]
mod archive_packages_tests {
    use super::{archive_kind_of, archive_package_entries, ArchiveKind};
    use std::io::Write;

    #[test]
    fn the_archive_kind_follows_the_file_name() {
        assert_eq!(archive_kind_of("/x/Game.ZIP"), Some(ArchiveKind::Zip));
        assert_eq!(archive_kind_of("/x/game.7z"), Some(ArchiveKind::SevenZ));
        assert_eq!(
            archive_kind_of("/x/game.part01.rar"),
            Some(ArchiveKind::Rar)
        );
        assert_eq!(archive_kind_of("/x/game.pkg"), None);
        assert_eq!(archive_kind_of("/x/game.7z.001"), None);
    }

    #[test]
    fn a_zip_lists_only_its_packages_at_any_depth() {
        let dir = crate::test_tmp::temp_path(format!("ps5upload-arcpkg-{}", std::process::id()));
        std::fs::create_dir_all(&dir).expect("mkdir");
        let path = dir.join("bundle.zip");
        let mut zw = zip::ZipWriter::new(std::fs::File::create(&path).expect("create"));
        let opts = zip::write::SimpleFileOptions::default()
            .compression_method(zip::CompressionMethod::Stored);
        for (name, body) in [
            ("readme.txt", &b"hello"[..]),
            ("game/base.pkg", &b"0123456789"[..]),
            ("game/updates/patch.PKG", &b"abc"[..]),
            ("game/cover.png", &b"png"[..]),
        ] {
            zw.start_file(name, opts).expect("start");
            zw.write_all(body).expect("write");
        }
        zw.finish().expect("finish");

        let mut got = archive_package_entries(path.to_str().expect("utf8"), None).expect("list");
        got.sort();
        assert_eq!(
            got,
            vec![
                ("game/base.pkg".to_string(), 10),
                ("game/updates/patch.PKG".to_string(), 3)
            ]
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// A package in parts named after its first file: the later files are listed with it, so
    /// they are unpacked beside it.
    #[test]
    fn the_later_files_of_a_package_in_parts_are_listed_with_it() {
        let id = uuid::Uuid::new_v4().simple();
        let dir = crate::test_tmp::temp_path(format!("ps5upload-arcparts-{id}"));
        std::fs::create_dir_all(&dir).expect("mkdir");
        let path = dir.join("bundle.zip");
        let mut zw = zip::ZipWriter::new(std::fs::File::create(&path).expect("create"));
        let opts = zip::write::SimpleFileOptions::default()
            .compression_method(zip::CompressionMethod::Stored);
        for name in [
            "g/Big.pkg",
            "g/Big.pkg.0",
            "g/Big.pkg.1",
            "h/Old.pkg.001",
            "h/Old.pkg.002",
            "g/Big.pkg.txt",
            "g/notes.1",
        ] {
            zw.start_file(name, opts).expect("start");
            zw.write_all(b"12345").expect("write");
        }
        zw.finish().expect("finish");
        let got = archive_package_entries(path.to_str().expect("utf8"), None).expect("list");
        let mut names: Vec<&str> = got.iter().map(|(name, _)| name.as_str()).collect();
        names.sort_unstable();
        assert_eq!(
            names,
            [
                "g/Big.pkg",
                "g/Big.pkg.0",
                "g/Big.pkg.1",
                "h/Old.pkg.001",
                "h/Old.pkg.002"
            ]
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_file_that_is_no_archive_is_refused_by_name() {
        let err = archive_package_entries("/x/game.pkg", None).expect_err("refused");
        assert!(format!("{err:#}").contains("not a .zip, .7z or .rar"));
    }
}

/// The routes that open a RAR, with a person's saved archive passwords behind them (#1436).
#[cfg(all(test, not(any(target_os = "android", target_os = "ios"))))]
mod saved_password_route_tests {
    use super::*;
    use axum::body::{to_bytes, Body};
    use tower::ServiceExt;

    fn app(saved: &archive_passwords::Saved) -> Router {
        Router::new()
            .route("/api/rar/inspect", post(rar_inspect_handler))
            .route("/api/rar/packages", post(rar_packages_handler))
            .route("/api/archive/entries", post(archive_entries_handler))
            .layer(axum::Extension(saved.clone()))
    }

    async fn ask(app: &Router, path: &str, body: serde_json::Value) -> (StatusCode, String) {
        let request = axum::http::Request::builder()
            .method("POST")
            .uri(path)
            .header(header::CONTENT_TYPE, "application/json")
            .body(Body::from(body.to_string()))
            .unwrap();
        let answer = app.clone().oneshot(request).await.unwrap();
        let status = answer.status();
        let bytes = to_bytes(answer.into_body(), 1 << 20).await.unwrap();
        (status, String::from_utf8_lossy(&bytes).into_owned())
    }

    /// Its names are encrypted; the password is "password".
    fn locked() -> String {
        let path = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("../ps5upload-core/testdata/rar/comment-hpw-password.rar");
        path.to_string_lossy().into_owned()
    }

    #[tokio::test]
    async fn a_locked_rar_is_opened_with_a_saved_password_and_asks_when_none_fits() {
        if !ps5upload_core::rar_helper::helper_path().is_file() {
            eprintln!("skipped: the ps5upload-unrar helper is not built");
            return;
        }
        let saved = archive_passwords::Saved::new(None);
        let app = app(&saved);
        let routes = [
            "/api/rar/inspect",
            "/api/rar/packages",
            "/api/archive/entries",
        ];
        let body = serde_json::json!({ "archive_path": locked() });
        for path in routes {
            let (status, said) = ask(&app, path, body.clone()).await;
            assert_eq!(status, StatusCode::BAD_REQUEST, "{path}: {said}");
            assert!(said.contains("rar_password_required"), "{path}: {said}");
        }
        // Wrong ones only: the archive asks as it did, and does not call any of them wrong.
        saved.add("not this one").unwrap();
        saved.add("nor this").unwrap();
        for path in routes {
            let (status, said) = ask(&app, path, body.clone()).await;
            assert_eq!(status, StatusCode::BAD_REQUEST, "{path}: {said}");
            assert!(said.contains("rar_password_required"), "{path}: {said}");
            assert!(!said.contains("not this one"), "{path}: {said}");
        }
        saved.add("password").unwrap();
        for path in routes {
            let (status, said) = ask(&app, path, body.clone()).await;
            assert_eq!(status, StatusCode::OK, "{path}: {said}");
            assert!(!said.contains("\"password\""), "{path}: {said}");
        }
        // A password that was given is the one that is used: a wrong one stays wrong.
        let typed = serde_json::json!({ "archive_path": locked(), "password": "typed wrong" });
        for path in routes {
            let (status, said) = ask(&app, path, typed.clone()).await;
            assert_eq!(status, StatusCode::BAD_REQUEST, "{path}: {said}");
            assert!(said.contains("rar_password_wrong"), "{path}: {said}");
        }
        // A router without the saved passwords works as before.
        let bare = Router::new().route("/api/rar/packages", post(rar_packages_handler));
        let (status, said) = ask(&bare, "/api/rar/packages", body).await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{said}");
        assert!(said.contains("rar_password_required"), "{said}");
    }
}

#[cfg(test)]
mod speed_test_file_tests {
    use super::{expire_speed_test, speed_test_size_mib, sweep_older_than, write_speed_test_file};

    /// What an earlier run left goes at the start once it is old enough (a share's zip, a speed
    /// test's 2 GiB); anything younger may be another engine's and stays.
    #[test]
    fn the_start_sweep_takes_what_was_there_before_and_nothing_newer() {
        let dir = crate::test_tmp::temp_path(format!("ps5upload-sweep-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(dir.join("old-share")).unwrap();
        std::fs::write(dir.join("old-share").join("save.zip"), b"x").unwrap();
        std::fs::write(dir.join("ps5upload-speedtest.bin"), b"x").unwrap();
        let now = std::time::SystemTime::now();
        // Younger than the age asked for: nothing goes.
        let before = now - std::time::Duration::from_secs(3600);
        assert_eq!(sweep_older_than(&dir, before), 0);
        assert!(dir.join("old-share").join("save.zip").exists());
        let after = now + std::time::Duration::from_secs(3600);
        assert_eq!(sweep_older_than(&dir, after), 2);
        assert_eq!(std::fs::read_dir(&dir).unwrap().count(), 0);
        // A folder that is not there is nothing to sweep.
        assert_eq!(sweep_older_than(&dir.join("none"), after), 0);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_forgotten_speed_test_is_removed_unless_a_newer_one_runs() {
        let dir =
            crate::test_tmp::temp_path(format!("ps5upload-speedexp-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(dir.join("back")).unwrap();
        std::fs::write(dir.join("ps5upload-speedtest.bin"), b"x").unwrap();
        let latest = std::sync::atomic::AtomicU64::new(2);
        // The first test's timer, with a second test running: its files stay.
        assert!(!expire_speed_test(&dir, 1, &latest));
        assert!(dir.join("ps5upload-speedtest.bin").exists());
        assert!(expire_speed_test(&dir, 2, &latest));
        assert!(!dir.exists());
    }

    #[test]
    fn the_size_is_kept_within_bounds() {
        assert_eq!(speed_test_size_mib(None), 256);
        assert_eq!(speed_test_size_mib(Some(1)), 16);
        assert_eq!(speed_test_size_mib(Some(1_000_000)), 2048);
        assert_eq!(speed_test_size_mib(Some(512)), 512);
    }

    #[test]
    fn the_file_has_the_asked_size_and_does_not_repeat() {
        let dir = crate::test_tmp::temp_path(format!("ps5upload-speedfile-{}", std::process::id()));
        let path = dir.join("f.bin");
        assert_eq!(
            write_speed_test_file(&path, 2).expect("write"),
            2 * 1024 * 1024
        );
        let data = std::fs::read(&path).expect("read");
        assert_eq!(data.len(), 2 * 1024 * 1024);
        // Not compressible in the cheapest sense: the two megabytes differ, and it is not zeros.
        assert_ne!(data[..1024 * 1024], data[1024 * 1024..]);
        assert!(data.iter().any(|b| *b != 0));
        let _ = std::fs::remove_dir_all(&dir);
    }
}

#[cfg(test)]
mod module_case_upload_tests {
    use super::module_case_renames;

    #[test]
    fn a_game_folder_uploads_its_modules_under_the_eboot_spelling() {
        let d = crate::test_tmp::temp_path(format!("ps5u-modcase-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(d.join("Media/Modules")).unwrap();
        let mut eboot = vec![0u8; 4096];
        eboot.extend_from_slice(
            b"\0%s/Modules/Il2CppUserAssemblies.prx\0Il2cppUserAssemblies.prx\0",
        );
        std::fs::write(d.join("eboot.bin"), &eboot).unwrap();
        std::fs::write(d.join("Media/Modules/Il2cppUserAssemblies.prx"), b"m").unwrap();
        let got = module_case_renames(None, &d, &d.to_string_lossy());
        assert_eq!(
            got,
            vec![(
                "Media/Modules/Il2cppUserAssemblies.prx".to_string(),
                "Media/Modules/Il2CppUserAssemblies.prx".to_string()
            )]
        );
        // Not a game folder: nothing is read, nothing renamed.
        std::fs::remove_file(d.join("eboot.bin")).unwrap();
        assert!(module_case_renames(None, &d, &d.to_string_lossy()).is_empty());
        let _ = std::fs::remove_dir_all(&d);
    }
}

#[cfg(test)]
mod avatar_crop_position_tests {
    use super::*;
    #[tokio::test]
    async fn preview_can_frame_the_top_of_a_portrait_instead_of_its_center() {
        use base64::Engine as _;
        // A tiny red/green/blue portrait PNG, supplied by the browser.
        let png = base64::engine::general_purpose::STANDARD.decode("iVBORw0KGgoAAAANSUhEUgAAAAEAAAADCAIAAADdv/LVAAAADklEQVR4nGP4zwAEEAIAEfoC/qsosSMAAAAASUVORK5CYII=").unwrap();
        let source = format!(
            "data:image/png;base64,{}",
            base64::engine::general_purpose::STANDARD.encode(png)
        );
        let render = |y| {
            serde_json::from_value::<ProfilePreviewReq>(
                serde_json::json!({"image_path":source,"mode":"crop","crop":{"x":50,"y":y}}),
            )
            .unwrap()
        };
        let top = profile_avatar_preview_handler(Json(render(0)))
            .await
            .into_response();
        let center = profile_avatar_preview_handler(Json(render(50)))
            .await
            .into_response();
        assert_eq!(top.status(), StatusCode::OK);
        let top = axum::body::to_bytes(top.into_body(), usize::MAX)
            .await
            .unwrap();
        let center = axum::body::to_bytes(center.into_body(), usize::MAX)
            .await
            .unwrap();
        assert_ne!(top, center, "crop position must change the preview");
    }
}

#[cfg(test)]
mod no_delay_tests {
    use axum::serve::Listener;

    #[tokio::test]
    async fn accepted_connections_send_at_once() {
        let l = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = l.local_addr().unwrap();
        let mut l = super::no_delay(l);
        let _client = tokio::net::TcpStream::connect(addr).await.unwrap();
        let (io, _) = l.accept().await;
        assert!(io.nodelay().unwrap());
    }
}

#[cfg(test)]
mod stop_tests {
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::time::{Duration, Instant};

    /// A stopping engine waits for its resumable builds to save, and no longer than its limit:
    /// it must never stay behind for a job.
    #[test]
    fn a_stopping_engine_waits_for_saves_but_never_past_its_limit() {
        // Nothing writing: at once.
        let t = Instant::now();
        assert_eq!(super::save_running_builds(Duration::from_secs(5), || 0), 0);
        assert!(t.elapsed() < Duration::from_secs(1));
        // Two builds that save after a moment: waited for.
        let asked = AtomicUsize::new(0);
        let left = super::save_running_builds(Duration::from_secs(5), || {
            2usize.saturating_sub(asked.fetch_add(1, Ordering::Relaxed) / 3)
        });
        assert_eq!(left, 0);
        assert!(asked.load(Ordering::Relaxed) >= 7);
        // One that never does (a disk that hangs): given up on at the limit.
        let t = Instant::now();
        assert_eq!(
            super::save_running_builds(Duration::from_millis(200), || 1),
            1
        );
        let took = t.elapsed();
        assert!(
            took >= Duration::from_millis(200) && took < Duration::from_secs(3),
            "{took:?}"
        );
        // The whole stop stays inside the ceiling that ends the process.
        assert!(super::SAVE_AT_STOP < super::DRAIN_CEILING);
    }
}

// Test scratch paths removed when the test process exits (engine/test-support/test_tmp.rs).
#[cfg(test)]
#[path = "../../../test-support/test_tmp.rs"]
mod test_tmp;
mod video_mp4;

/// A per-process scratch folder that product code picks under `cfg!(test)` (a test data
/// directory): under `cargo test` it is removed when the test process exits; otherwise unchanged.
pub(crate) fn test_scratch(path: std::path::PathBuf) -> std::path::PathBuf {
    #[cfg(test)]
    return test_tmp::remove_at_exit(path);
    #[cfg(not(test))]
    path
}

#[cfg(test)]
mod icon_unreachable_tests {
    use super::*;

    /// A console whose helper does not answer is "can't reach it" (503), never "this game has no
    /// cover" (404): the app then tries again instead of showing the glyph, and nothing is kept.
    #[tokio::test]
    async fn an_unreachable_console_is_not_a_missing_cover() {
        // Nothing listens on port 9 here: every read is refused at once.
        let addr = "127.0.0.1:9".to_string();
        for thumb in [None, Some(256)] {
            let r = serve_cached_icon(
                addr.clone(),
                "app",
                "PPSA99901".into(),
                app_icon_paths("PPSA99901"),
                None,
                thumb,
            )
            .await;
            assert_eq!(r.status(), StatusCode::SERVICE_UNAVAILABLE, "{thumb:?}");
            let body = axum::body::to_bytes(r.into_body(), 1 << 16).await.unwrap();
            let v: serde_json::Value = serde_json::from_slice(&body).unwrap();
            assert_eq!(v["error"], "console_unreachable");
        }
        assert!(matches!(
            icon_cache::get(&addr, "app", "PPSA99901"),
            icon_cache::Cached::Unknown
        ));
    }
}

#[cfg(test)]
mod uninstall_leaves_no_package_tests {
    use super::package_outlives_uninstall;
    use std::cell::Cell;
    use std::time::Duration;

    #[test]
    fn a_package_still_there_after_the_wait_is_not_an_uninstall() {
        assert!(package_outlives_uninstall(
            Duration::from_millis(20),
            || Some(true)
        ));
        assert!(!package_outlives_uninstall(
            Duration::from_secs(5),
            || Some(false)
        ));
        // Drives that can't be read say nothing against what the helper found.
        assert!(!package_outlives_uninstall(Duration::from_secs(5), || None));
    }

    #[test]
    fn a_package_still_being_deleted_is_waited_for() {
        let looks = Cell::new(0);
        let gone = !package_outlives_uninstall(Duration::from_secs(30), || {
            looks.set(looks.get() + 1);
            Some(looks.get() < 2)
        });
        assert!(gone);
        assert_eq!(looks.get(), 2);
    }
}
