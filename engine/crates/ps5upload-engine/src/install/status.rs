//! The unified install status + metrics types (spec 2 §4, §5). One status
//! object replaces the scattered dpi_ok/dpi_rc/register_path/may_not_launch/
//! ambiguous/via/bridge fields. No I/O, no Sony calls.

use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Phase {
    Resolve,
    Deliver,
    Install,
    Verify,
    Done,
    Failed,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Route {
    Loopback,
    Stream,
    Path,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Verdict {
    Installed,
    MayNotLaunch,
    Failed,
    /// Sony accepted it and nothing failed, but this engine cannot say it finished: the console
    /// fetches a bare link by itself, or an update's version had not moved when the wait ended.
    /// The console may still be working on it; the package is kept.
    Unverified,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PatchVerdict {
    Applied,
    DidNotApply,
    Regressed,
    Inconclusive,
}

impl From<ps5upload_core::patch_verify::PatchVerdict> for PatchVerdict {
    fn from(v: ps5upload_core::patch_verify::PatchVerdict) -> Self {
        use ps5upload_core::patch_verify::PatchVerdict as C;
        match v {
            C::Applied => PatchVerdict::Applied,
            C::DidNotApply => PatchVerdict::DidNotApply,
            C::Regressed => PatchVerdict::Regressed,
            C::Inconclusive => PatchVerdict::Inconclusive,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum FailReason {
    LoaderUnreachable,
    NoBringup,
    NoImage,
    SourceGone,
    /// The file behind the link changed during the install: what the console holds so far cannot
    /// be finished with it.
    OriginChanged,
    /// The link stopped giving the file (refused with 401/403/404/410, or a web page in its place):
    /// a temporary link expired or a host's limit. A new link is needed; the file did not change.
    LinkExpired,
    /// The server stopped answering byte ranges part-way: it sends the file only whole now.
    LinkNoRanges,
    SonyRefused,
    DestructiveGuard,
    BadRequest,
    /// Sony accepted the install but the console stopped pulling the package
    /// before it finished. The source is kept for a retry.
    Stalled,
    /// Sony refused a stream the console never fetched from: it could not
    /// reach this computer (firewall, VPN, another network).
    StreamUnreachable,
    /// As above, but Sony named the PS5's proxy setting as the cause.
    StreamProxy,
    /// Sony refused a package installed from the console's own storage (the
    /// staged / Loopback route) with a code measured on that route alone:
    /// 0x80B2116F (FW 9.60, 13.60) or 0x80B2150F (FW 5.10). The same package
    /// streamed from a computer installs, so the fix is the route, not the file.
    StagedRefused,
    /// The user stopped it.
    Cancelled,
    /// A PS4 update or add-on whose base game is not on the console. Sony accepts one and writes
    /// nothing (measured), so it is refused up front.
    BaseMissing,
    /// Another install holds the console, or this package is already being served to it.
    Busy,
    /// ShadowMount+ has this title registered from a disk image: Sony would install over the live
    /// registration and leave it with both (measured). The image has to be moved away first.
    ImageMounted,
    /// The installer took the request and its answer never came back. Sony may have it.
    ReplyLost,
    /// A later file of a package in parts, sent on its own: it has no package header, so the
    /// console can only refuse it (#1325). The first part installs them all.
    LaterPart,
    /// The package's file is not whole: still being downloaded or copied, or cut short. Refused
    /// before the installer, which would first remove the game it replaces.
    Unfinished,
    /// The first part of a package in parts, without the part that has to follow it in its folder.
    PartMissing,
    /// The first of several parts of a package on the PS5: this install would hand over that part
    /// alone. `/api/pkg/install-parts` installs the set.
    PartsOnConsole,
    /// The link gives something other than a package: a web page, a shop's error text, another
    /// file. The console would only answer with a code.
    NoPackage,
    /// The file is not a package, or its beginning is damaged. The console would only answer with
    /// a code.
    NotAPackage,
    /// The PS5's installer turned this device away: the owner blocked it, or has not allowed it yet.
    DeviceNotAllowed,
    /// The package is on another PS5, and that one doesn't answer (off, in rest mode, its helper
    /// not running): at the start, or for minutes during the install.
    SourceConsoleAway,
    /// The package on the other PS5 changed during the install: what the console holds so far
    /// cannot be finished with it.
    SourceConsoleChanged,
}

/// Where a stream install stopped (#1060), in facts: the app words it in the user's language.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct Stopped {
    /// Distinct bytes of the package the console had received when it stopped taking new ones.
    pub covered: u64,
    pub total: u64,
    /// It went on asking, but only again for parts it already had: not quiet, stuck.
    pub rereading: bool,
    /// An earlier try of the same package on this console stopped at the same place, which
    /// points at the package file (or at something the console's installer refuses in it), not
    /// at the connection.
    pub same_as_before: bool,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct Metrics {
    #[serde(default)]
    pub total_bytes: u64,
    #[serde(default)]
    pub served_bytes: u64,
    #[serde(default)]
    pub throughput_mbps: f64,
    /// While a package streams from this computer: how fast it went lately, and whether reading it
    /// here was what took the time ([`super::serve_log::Lately`]). Only of a stretch in which the
    /// PS5 took data evenly; absent while no cause can be named, and once the stream is over.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub lately: Option<super::serve_log::Lately>,
    #[serde(default)]
    pub phase_ms: BTreeMap<String, u64>,
    #[serde(default)]
    pub retries: u32,
    #[serde(default)]
    pub sony_rc: u32,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct InstallStatus {
    pub job: String,
    pub ps5_addr: String,
    pub content_id: String,
    pub title_id: Option<String>,
    pub phase: Phase,
    pub route: Option<Route>,
    pub verdict: Option<Verdict>,
    pub code: u32,
    pub hint: Option<String>,
    pub reason: Option<FailReason>,
    pub metrics: Metrics,
    pub app_ver_before: Option<String>,
    pub app_ver_after: Option<String>,
    pub patch_verdict: Option<PatchVerdict>,
    pub shortened: bool,
    /// The failure is the console refusing a package from its own storage and the same
    /// package can safely be sent through Stream: the client may offer "Retry with Stream".
    #[serde(default)]
    pub retry_with_stream: bool,
    /// With `FailReason::DestructiveGuard`: what the install would replace, so the client can ask
    /// in the right words: "game" (Sony removes it first), "update" (one already applied, which
    /// re-applying can undo) or "unknown" (a base game, and the console could not say whether it
    /// is installed).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub replaces: Option<String>,
    /// The package's type as the engine came to know it (`PS4DP`, `PS5GD`…), for a check the
    /// client goes on making after the job has ended.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub package_type: Option<String>,
    /// Windows only: which local adapter faces the console, what network category Windows gave it
    /// and whether the firewall lets this engine in on it. Set when the console could not reach
    /// this computer; the UI offers the fixes it implies. Never set off Windows.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub net_diag: Option<crate::win_net::NetDiag>,
    /// With `FailReason::StreamUnreachable` from the reach check or the no-request watchdog
    /// (#942): where the console was sent and how its connect ended, for the client to word.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reach: Option<super::reach::ReachFail>,
    /// On a running job: what it is waiting for before the console has moved a byte (an earlier
    /// install's call, the reach check, the console's first request). Absent otherwise.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub waiting: Option<super::reach::Waiting>,
    /// With `FailReason::Stalled` once the console had more than the header: where it stopped
    /// (#1060).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub stopped: Option<Stopped>,
    /// With `FailReason::Busy` from the console's lease table: who holds the install (their
    /// device, surface and what they do), so the app can name them in the user's language.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub held_by: Option<ps5upload_core::leases::LeaseHit>,
    /// `"nexhen"`: our own installer did not start, so the install went through nexHEN's package
    /// installer on the console. Absent otherwise.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub via: Option<String>,
    /// The package's own envelope says Sony signed it: the console takes those from the store, and
    /// refuses this one with a bare code (#1325). Absent when it isn't, or can't be told (a PS4 one).
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub official: bool,
    /// Why the new name asked for (`options.rename`) was not given: it installs with its own.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub rename_error: Option<String>,
    /// Epoch seconds (the engine has no date crate and stamps time this way
    /// everywhere, e.g. session `created_at_unix`); the client formats it.
    pub started_at: u64,
    pub updated_at: u64,
    /// The package is a file on the PS5's own drives, whichever way it gets to the installer: a
    /// streamed one is read back from there. Only for the engine (`JobStore::reads_the_console`).
    #[serde(skip)]
    pub console_source: bool,
}

impl InstallStatus {
    /// A fresh status in the Resolve phase with empty metrics and `now`
    /// timestamps.
    pub fn new(job: &str, ps5_addr: &str, content_id: &str) -> Self {
        let now = now_unix();
        InstallStatus {
            job: job.to_string(),
            ps5_addr: ps5_addr.to_string(),
            content_id: content_id.to_string(),
            title_id: None,
            phase: Phase::Resolve,
            route: None,
            verdict: None,
            code: 0,
            hint: None,
            reason: None,
            metrics: Metrics::default(),
            app_ver_before: None,
            app_ver_after: None,
            patch_verdict: None,
            shortened: false,
            retry_with_stream: false,
            replaces: None,
            package_type: None,
            net_diag: None,
            reach: None,
            waiting: None,
            stopped: None,
            held_by: None,
            via: None,
            official: false,
            rename_error: None,
            started_at: now,
            updated_at: now,
            console_source: false,
        }
    }
}

/// Current time as epoch seconds (matches the engine's `created_at_unix`).
pub fn now_unix() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

/// What a finished install shows as delivered. The count of bytes sent includes every range the
/// console read twice (its installer re-reads the package's end), so it can pass the package's
/// size: a finished job then said more was delivered than there is.
pub fn served_of_total(served: u64, total: u64) -> u64 {
    if total > 0 {
        served.min(total)
    } else {
        served
    }
}

/// served_bytes as MB (1_000_000) over the deliver phase in seconds.
pub fn throughput_mbps(served_bytes: u64, deliver_ms: u64) -> f64 {
    if deliver_ms == 0 {
        return 0.0;
    }
    (served_bytes as f64 / 1_000_000.0) / (deliver_ms as f64 / 1000.0)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn status_serializes_with_spec_field_names_and_nulls() {
        let s = InstallStatus {
            job: "j1".into(),
            ps5_addr: "192.168.0.100:9114".into(),
            content_id: "UP4433-PPSA17221_00".into(),
            title_id: Some("PPSA17221".into()),
            phase: Phase::Deliver,
            route: Some(Route::Stream),
            verdict: None,
            code: 0,
            hint: None,
            reason: None,
            metrics: Metrics::default(),
            app_ver_before: None,
            app_ver_after: None,
            patch_verdict: None,
            shortened: false,
            retry_with_stream: false,
            replaces: None,
            package_type: None,
            net_diag: None,
            reach: None,
            waiting: None,
            stopped: None,
            held_by: None,
            via: None,
            official: false,
            rename_error: None,
            started_at: 1_790_000_000,
            updated_at: 1_790_000_001,
            console_source: true,
        };
        let v: serde_json::Value = serde_json::to_value(&s).unwrap();
        assert_eq!(v["phase"], "deliver");
        assert_eq!(v["route"], "stream");
        assert!(v["verdict"].is_null());
        assert!(v["reason"].is_null());
        assert!(v["patch_verdict"].is_null());
        assert_eq!(v["shortened"], false);
        assert_eq!(v["metrics"]["total_bytes"], 0);
        assert_eq!(v["metrics"]["retries"], 0);
    }

    /// A refusal by the console's lease table names who holds the install; no holder, no field.
    #[test]
    fn busy_status_carries_the_holder_only_when_known() {
        let mut s = InstallStatus::new("j", "192.168.0.100:9114", "UP0000-PPSA00001_00");
        assert!(serde_json::to_value(&s).unwrap().get("held_by").is_none());
        s.reason = Some(FailReason::Busy);
        s.held_by = Some(ps5upload_core::leases::LeaseHit {
            token: "install_busy".into(),
            key: "slot:install".into(),
            surface: "minion".into(),
            device: "console".into(),
            device_name: "This PS5".into(),
            label: "Installing Astro Bot".into(),
            ..Default::default()
        });
        let v = serde_json::to_value(&s).unwrap();
        assert_eq!(v["reason"], "busy");
        assert_eq!(v["held_by"]["token"], "install_busy");
        assert_eq!(v["held_by"]["surface"], "minion");
        assert_eq!(v["held_by"]["device"], "console");
        assert_eq!(v["held_by"]["device_name"], "This PS5");
        assert_eq!(v["held_by"]["label"], "Installing Astro Bot");
    }

    #[test]
    fn enum_wire_strings_match_spec() {
        assert_eq!(
            serde_json::to_value(Verdict::MayNotLaunch).unwrap(),
            "may_not_launch"
        );
        assert_eq!(
            serde_json::to_value(Verdict::Unverified).unwrap(),
            "unverified"
        );
        assert_eq!(serde_json::to_value(Route::Loopback).unwrap(), "loopback");
        assert_eq!(serde_json::to_value(Phase::Failed).unwrap(), "failed");
        assert_eq!(
            serde_json::to_value(PatchVerdict::DidNotApply).unwrap(),
            "did_not_apply"
        );
        assert_eq!(
            serde_json::to_value(FailReason::LoaderUnreachable).unwrap(),
            ps5upload_core::payload_lifecycle::DPI_REASON_LOADER_UNREACHABLE
        );
    }

    #[test]
    fn throughput_is_mb_over_deliver_seconds() {
        assert!((throughput_mbps(100_000_000, 1000) - 100.0).abs() < 1e-6);
        assert_eq!(throughput_mbps(1, 0), 0.0);
    }

    #[test]
    fn a_finished_install_never_shows_more_delivered_than_the_package() {
        // The console read the last 262 MiB twice.
        assert_eq!(served_of_total(1_262, 1_000), 1_000);
        assert_eq!(served_of_total(900, 1_000), 900);
        // No total known: the count stands.
        assert_eq!(served_of_total(5, 0), 5);
    }
}
