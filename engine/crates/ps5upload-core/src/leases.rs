//! The console's lease table and journal (cross-surface sync), the engine side of
//! `payload/include/leases.h`, `payload/include/console_events.h` and
//! `payload/include/library_manifest.h`. Read those headers for the rules; this module only
//! carries the wire types and the calls.
//!
//! Every call answers `Ok(None)` when the helper predates the feature (`ERR_UNKNOWN_METHOD`, or
//! no `caps.leases` in its status): the app then behaves as it did before. Keys are snake_case
//! and match what the payload emits (`payload/tests/lease_selftest.c` writes fixtures the tests
//! below read; never hand-write the JSON a test checks).

use std::time::Duration;

use anyhow::Result;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use crate::console_files::is_unsupported;
use crate::mgmt::{self, m, Method};

/// Default and renew cadence, as the helper uses them (`LEASE_TTL_DEFAULT_S`, `LEASE_RENEW_S`).
pub const LEASE_TTL_S: u32 = 90;
pub const LEASE_RENEW_S: u64 = 30;
/// The longest wait the helper grants a long-poll or a waiting take.
pub const EVENTS_WAIT_MAX_MS: u32 = 20_000;

/// The holder's device for the console itself (Minion and the helper's own work).
pub const DEVICE_CONSOLE: &str = "console";

/// What a status reply's `caps` says the helper serves. Absent on older helpers: all false.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct SyncCaps {
    #[serde(default, deserialize_with = "flag")]
    pub leases: bool,
    #[serde(default, deserialize_with = "flag")]
    pub events: bool,
    #[serde(default, deserialize_with = "flag")]
    pub library: bool,
    /// The helper owns the installer daemon (`installer.ensure`).
    #[serde(default, deserialize_with = "flag")]
    pub installer: bool,
}

/// `1`, `true` or a positive number all mean on.
fn flag<'de, D: serde::Deserializer<'de>>(d: D) -> std::result::Result<bool, D::Error> {
    let v = Value::deserialize(d)?;
    Ok(match v {
        Value::Bool(b) => b,
        Value::Number(n) => n.as_u64().unwrap_or(0) > 0,
        _ => false,
    })
}

impl SyncCaps {
    /// From a STATUS_ACK body (its `caps` object).
    pub fn from_status(status: &Value) -> Self {
        status
            .get("caps")
            .and_then(|c| serde_json::from_value(c.clone()).ok())
            .unwrap_or_default()
    }
}

/// One key of a take or check: `slot:install`, `title:PPSA01234`, `path:/data/x`,
/// `share:smb://nas/games/x`, `drive:/mnt/usb0`, or a mesh alias (`install`, `write:<p>`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct LeaseKey {
    pub key: String,
    /// `read`, `write`, `change` or `exclusive`.
    pub mode: String,
    /// The key names one file (write over write on it conflicts instead of warning).
    #[serde(default)]
    pub file: bool,
}

impl LeaseKey {
    pub fn new(key: impl Into<String>, mode: &str) -> Self {
        Self {
            key: key.into(),
            mode: mode.into(),
            file: false,
        }
    }
    pub fn path(p: &str, mode: &str) -> Self {
        Self::new(format!("path:{p}"), mode)
    }
}

/// A lease the helper lists (`L` in leases.h).
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct Lease {
    pub id: u64,
    pub key: String,
    pub mode: String,
    #[serde(default)]
    pub surface: String,
    /// 64 hex, or `console`.
    #[serde(default)]
    pub device: String,
    #[serde(default)]
    pub device_name: String,
    #[serde(default)]
    pub client: String,
    #[serde(default)]
    pub job: String,
    #[serde(default)]
    pub label: String,
    #[serde(default)]
    pub implicit: bool,
    /// Wall ms; 0 for an implicit lease (it lives as long as its work).
    #[serde(default)]
    pub until: u64,
    #[serde(default)]
    pub file: bool,
}

/// Who is in the way (`C` and `W` in leases.h).
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct LeaseHit {
    /// `install_busy`, `title_busy`, `path_writing`, `path_reading`, `path_changing`,
    /// `slot_busy`, `drive_busy`, `share_busy`; warnings `also_writing`, `still_arriving`.
    pub token: String,
    #[serde(default)]
    pub key: String,
    #[serde(default)]
    pub mode: String,
    #[serde(default)]
    pub id: u64,
    #[serde(default)]
    pub surface: String,
    #[serde(default)]
    pub device: String,
    #[serde(default)]
    pub device_name: String,
    #[serde(default)]
    pub label: String,
    /// The helper's plain English text; apps show their own translation of `token`.
    #[serde(default)]
    pub message: String,
}

/// The answer to a take.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Take {
    Got {
        id: u64,
        until: u64,
        warn: Vec<LeaseHit>,
    },
    Refused(LeaseHit),
}

/// The answer to a check.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Check {
    Free { warn: Vec<LeaseHit> },
    InUse(LeaseHit),
}

/// Who takes a lease (owner in leases.h; the device is the caller's AVA1 key, set by the helper).
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Owner {
    /// `app`, `engine_queue`, `api`, `mcp`.
    pub surface: String,
    /// The window or engine instance.
    pub client: String,
    pub job: String,
}

fn call_json(addr: &str, method: Method, body: &Value, timeout: Duration) -> Result<Option<Value>> {
    match mgmt::call_with(
        addr,
        method,
        method.label,
        &serde_json::to_vec(body)?,
        Some(timeout),
    ) {
        Ok(b) => Ok(Some(serde_json::from_slice(&b)?)),
        Err(e) if is_unsupported(&e) => Ok(None),
        Err(e) => Err(e),
    }
}

const SHORT: Duration = Duration::from_secs(8);

fn hit_of(v: &Value) -> LeaseHit {
    serde_json::from_value(v.clone()).unwrap_or_default()
}

fn hits_of(v: Option<&Value>) -> Vec<LeaseHit> {
    v.and_then(Value::as_array)
        .map(|a| a.iter().map(hit_of).collect())
        .unwrap_or_default()
}

/// `lease.take`: every key or none. `wait_ms` > 0 waits for a conflict to end (capped by the
/// helper). `Ok(None)`: an older helper (go ahead as before).
pub fn take(
    addr: &str,
    keys: &[LeaseKey],
    owner: &Owner,
    label: &str,
    ttl_s: u32,
    wait_ms: u32,
) -> Result<Option<Take>> {
    let body = json!({
        "op": "take", "keys": keys, "ttl": ttl_s, "label": label,
        "surface": owner.surface, "client": owner.client, "job": owner.job, "wait_ms": wait_ms,
    });
    let timeout = SHORT + Duration::from_millis(u64::from(wait_ms.min(EVENTS_WAIT_MAX_MS)));
    let Some(v) = call_json(addr, m::LEASE, &body, timeout)? else {
        return Ok(None);
    };
    refusal(&v)?;
    if v.get("got").and_then(Value::as_bool) == Some(true) {
        Ok(Some(Take::Got {
            id: v.get("id").and_then(Value::as_u64).unwrap_or(0),
            until: v.get("until").and_then(Value::as_u64).unwrap_or(0),
            warn: hits_of(v.get("warn")),
        }))
    } else {
        Ok(Some(Take::Refused(
            v.get("conflict").map(hit_of).unwrap_or_default(),
        )))
    }
}

/// `lease.renew`: false when the helper no longer knows it (`lease_unknown`: take it again).
pub fn renew(addr: &str, id: u64, ttl_s: u32) -> Result<Option<bool>> {
    let v = call_json(
        addr,
        m::LEASE,
        &json!({"op":"renew","id":id,"ttl":ttl_s}),
        SHORT,
    )?;
    Ok(v.map(|v| v.get("got").and_then(Value::as_bool) == Some(true)))
}

/// `lease.release`.
pub fn release(addr: &str, id: u64) -> Result<()> {
    let _ = call_json(addr, m::LEASE, &json!({"op":"release","id":id}), SHORT)?;
    Ok(())
}

/// `lease.check`: whether `keys` could be taken now by this caller (`client` names the window).
pub fn check(addr: &str, keys: &[LeaseKey], client: &str) -> Result<Option<Check>> {
    let Some(v) = call_json(
        addr,
        m::LEASE,
        &json!({"op":"check","keys":keys,"client":client}),
        SHORT,
    )?
    else {
        return Ok(None);
    };
    refusal(&v)?;
    if v.get("free").and_then(Value::as_bool) == Some(true) {
        Ok(Some(Check::Free {
            warn: hits_of(v.get("warn")),
        }))
    } else {
        Ok(Some(Check::InUse(
            v.get("conflict").map(hit_of).unwrap_or_default(),
        )))
    }
}

/// `lease.fence`: whether lease `id` is still held (checked before a destructive step).
pub fn fence(addr: &str, id: u64) -> Result<Option<bool>> {
    let v = call_json(addr, m::LEASE, &json!({"op":"fence","id":id}), SHORT)?;
    Ok(v.map(|v| v.get("held").and_then(Value::as_bool) == Some(true)))
}

/// Every live lease, and the table's revision.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct LeaseList {
    #[serde(default)]
    pub rev: u64,
    #[serde(default)]
    pub leases: Vec<Lease>,
}

/// `lease.list`.
pub fn list(addr: &str) -> Result<Option<LeaseList>> {
    let Some(v) = call_json(addr, m::LEASE, &json!({"op":"list"}), SHORT)? else {
        return Ok(None);
    };
    refusal(&v)?;
    Ok(Some(serde_json::from_value(v)?))
}

fn refusal(v: &Value) -> Result<()> {
    if v.get("ok").and_then(Value::as_bool) == Some(false) {
        let err = v.get("err").and_then(Value::as_str).unwrap_or("refused");
        anyhow::bail!("payload rejected LEASE: {err}");
    }
    Ok(())
}

// ---- the console journal (console_events.h) ----

/// One journal event (`E` in console_events.h). `data` depends on `kind`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ConsoleEvent {
    pub seq: u64,
    /// Wall ms on the console's clock.
    #[serde(default)]
    pub at: u64,
    /// `task.started`, `task.progress`, `task.ended`, `queue.changed`, `lease.taken`,
    /// `lease.released`, `lease.expired`, `library.changed`, `titles.changed`,
    /// `install.started`, `install.ended`, `helper.stopping`.
    pub kind: String,
    #[serde(default)]
    pub data: Value,
}

/// One `events` reply.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct EventsReply {
    /// The helper's boot id: send it back with the next `since`.
    #[serde(default)]
    pub boot: u64,
    /// The newest sequence number: the next `since`.
    #[serde(default)]
    pub seq: u64,
    /// Events were missed (ring overrun, or another boot): re-read every snapshot.
    #[serde(default)]
    pub gap: bool,
    #[serde(default)]
    pub events: Vec<ConsoleEvent>,
}

/// `events`: what happened after `since` (waiting up to `wait_ms` for something). Run it on a
/// connection of its own: a waiting call holds one of the session's RPC workers.
pub fn events_since(
    addr: &str,
    since: u64,
    boot: u64,
    wait_ms: u32,
    kinds: &[&str],
) -> Result<Option<EventsReply>> {
    let wait_ms = wait_ms.min(EVENTS_WAIT_MAX_MS);
    let mut body = json!({"since":since,"boot":boot,"wait_ms":wait_ms});
    if !kinds.is_empty() {
        body["kinds"] = json!(kinds);
    }
    let timeout = SHORT + Duration::from_millis(u64::from(wait_ms));
    let Some(v) = call_json(addr, m::EVENTS, &body, timeout)? else {
        return Ok(None);
    };
    refusal(&v)?;
    Ok(Some(serde_json::from_value(v)?))
}

// ---- the shared library cache (library_manifest.h) ----

/// One library source (`S` in library_manifest.h).
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct LibrarySource {
    /// `console`, or a saved share's id.
    pub source: String,
    #[serde(default)]
    pub rev: u64,
    #[serde(default)]
    pub scanned_at: u64,
    #[serde(default)]
    pub scanned_by: String,
    #[serde(default)]
    pub count: u64,
    #[serde(default)]
    pub bytes: u64,
    #[serde(default)]
    pub stale: bool,
    #[serde(default)]
    pub scanning: bool,
    /// The scan result on the console (read it with fs.read).
    #[serde(default)]
    pub path: String,
    #[serde(default)]
    pub icons: String,
}

/// `library.list`.
pub fn library_list(addr: &str) -> Result<Option<Vec<LibrarySource>>> {
    let Some(v) = call_json(addr, m::LIBRARY, &json!({"op":"list"}), SHORT)? else {
        return Ok(None);
    };
    refusal(&v)?;
    Ok(Some(
        v.get("sources")
            .cloned()
            .map(serde_json::from_value)
            .transpose()?
            .unwrap_or_default(),
    ))
}

/// The answer to `library.get`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum LibraryGet {
    NotModified { rev: u64 },
    Changed(LibrarySource),
}

/// `library.get`: `if_rev` the rev you hold (0: none); `refresh` starts a rescan when stale.
pub fn library_get(
    addr: &str,
    source: &str,
    if_rev: u64,
    refresh: bool,
) -> Result<Option<LibraryGet>> {
    let body = json!({"op":"get","source":source,"if_rev":if_rev,"refresh":refresh});
    let Some(v) = call_json(addr, m::LIBRARY, &body, SHORT)? else {
        return Ok(None);
    };
    refusal(&v)?;
    if v.get("not_modified").and_then(Value::as_bool) == Some(true) {
        return Ok(Some(LibraryGet::NotModified {
            rev: v.get("rev").and_then(Value::as_u64).unwrap_or(0),
        }));
    }
    let s = v.get("source").cloned().unwrap_or(Value::Null);
    Ok(Some(LibraryGet::Changed(serde_json::from_value(s)?)))
}

/// `library.rescan`: starts one, or joins the one that runs.
pub fn library_rescan(addr: &str, source: &str) -> Result<Option<Value>> {
    call_json(
        addr,
        m::LIBRARY,
        &json!({"op":"rescan","source":source}),
        SHORT,
    )
}

// ---- the installer daemon, owned by the helper ----

/// `installer.ensure`'s answer: the same fields as the engine's own ensure.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct InstallerEnsure {
    #[serde(default)]
    pub listening: bool,
    #[serde(default)]
    pub sent: bool,
    #[serde(default)]
    pub version: String,
    #[serde(default)]
    pub state: String,
    #[serde(default)]
    pub reason: String,
    #[serde(default)]
    pub error: String,
}

/// `installer.ensure`: the helper brings its bundled daemon up (or keeps the one serving).
/// Bring-up can take the daemon's boot wait, so the timeout is long.
pub fn installer_ensure(addr: &str) -> Result<Option<InstallerEnsure>> {
    let Some(v) = call_json(
        addr,
        m::INSTALLER_ENSURE,
        &json!({}),
        Duration::from_secs(70),
    )?
    else {
        return Ok(None);
    };
    Ok(Some(serde_json::from_value(v)?))
}
