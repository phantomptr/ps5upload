//! Tag-based backup & restore over AVA1 management.
//!
//! Snapshots are stored on the PS5 at
//! `/data/ps5upload/backups/<tag>/<unix_timestamp>/`. Each snapshot has
//! a `.manifest` (basename → original-path mapping) and flattened copies
//! of the source files. Restore reads the manifest and copies each file
//! back to its original path.

use anyhow::{bail, Result};
use serde::{Deserialize, Serialize};

use crate::mgmt::{self, m};

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct BackupSnapshotResult {
    pub ok: bool,
    #[serde(default)]
    pub tag: String,
    #[serde(default)]
    pub timestamp: i64,
    #[serde(default)]
    pub files: i32,
    #[serde(default)]
    pub bytes: u64,
    #[serde(default)]
    pub err: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct BackupEntry {
    pub tag: String,
    pub timestamp: i64,
    pub files: i32,
    pub bytes: u64,
    /// Some of what it was made from could not be copied. An older helper does not say.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub partial: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct BackupList {
    pub snapshots: Vec<BackupEntry>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct BackupRestoreResult {
    pub ok: bool,
    #[serde(default)]
    pub tag: String,
    #[serde(default)]
    pub restored: i32,
    /// Manifest entries not used (outside the writable folders, damaged). 0 from an older helper,
    /// which did not count them.
    #[serde(default)]
    pub skipped: i32,
    /// Files that could not be written back (missing in the snapshot, a write error).
    #[serde(default)]
    pub failed: i32,
    /// Some files came back and some did not (`ok` is still true).
    #[serde(default)]
    pub partial: bool,
    #[serde(default)]
    pub err: String,
}

/// The restore's verdict: an error when the helper said it failed, or when nothing was restored.
/// An older helper answered ok:true with restored:0 when every entry was skipped or failed; that
/// is no success either.
fn restore_verdict(parsed: BackupRestoreResult) -> Result<BackupRestoreResult> {
    if !parsed.ok {
        bail!(
            "restore failed: {}",
            if parsed.err.is_empty() {
                "unknown error"
            } else {
                &parsed.err
            }
        );
    }
    if parsed.restored <= 0 {
        bail!("restore failed: nothing was restored");
    }
    Ok(parsed)
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct BackupDeleteResult {
    pub ok: bool,
    #[serde(default)]
    pub tag: String,
    #[serde(default)]
    pub timestamp: i64,
    #[serde(default)]
    pub err: String,
}

/// Tag validation: `[a-zA-Z0-9_-]`, 1–32 chars. Mirrors the payload
/// check so we reject bad input before round-tripping.
pub fn validate_tag(tag: &str) -> Result<()> {
    if tag.is_empty() || tag.len() > 32 {
        bail!("tag must be 1–32 characters");
    }
    for c in tag.chars() {
        if !c.is_ascii_alphanumeric() && c != '-' && c != '_' {
            bail!("tag may only contain [a-zA-Z0-9_-]");
        }
    }
    Ok(())
}

pub fn backup_snapshot(addr: &str, tag: &str, path: &str) -> Result<BackupSnapshotResult> {
    validate_tag(tag)?;
    let body = serde_json::json!({ "tag": tag, "path": path });
    // A job over AVA1: copying a save folder is quick, a whole title's data is not.
    let resp = mgmt::run_op(
        addr,
        mgmt::ops::BACKUP_SNAPSHOT,
        "BACKUP_SNAPSHOT",
        &serde_json::to_vec(&body)?,
        &mgmt::JobCall {
            op_id: 0,
            subject: path,
            deadline: BACKUP_DEADLINE,
        },
    )?;
    snapshot_verdict(serde_json::from_slice(&resp)?)
}

/// The snapshot's verdict: only a complete one is a success. An incomplete one stays on the console
/// (`partial` in the list) and its error says how much is missing.
fn snapshot_verdict(parsed: BackupSnapshotResult) -> Result<BackupSnapshotResult> {
    if !parsed.ok {
        bail!(
            "snapshot failed: {}",
            if parsed.err.is_empty() {
                "unknown error"
            } else {
                &parsed.err
            }
        );
    }
    Ok(parsed)
}

/// How long a snapshot or restore may take before the engine stops waiting for it.
const BACKUP_DEADLINE: std::time::Duration = std::time::Duration::from_secs(30 * 60);

pub fn backup_list(addr: &str, tag: &str) -> Result<BackupList> {
    let body = serde_json::json!({ "tag": tag });
    let resp = mgmt::call_keep(
        addr,
        m::BACKUP_LIST,
        "BACKUP_LIST",
        &serde_json::to_vec(&body)?,
    )?;
    let parsed: BackupList = serde_json::from_slice(&resp)?;
    Ok(parsed)
}

pub fn backup_restore(addr: &str, tag: &str, timestamp: i64) -> Result<BackupRestoreResult> {
    validate_tag(tag)?;
    let body = serde_json::json!({ "tag": tag, "timestamp": timestamp });
    let resp = mgmt::run_op(
        addr,
        mgmt::ops::BACKUP_RESTORE,
        "BACKUP_RESTORE",
        &serde_json::to_vec(&body)?,
        &mgmt::JobCall {
            op_id: 0,
            subject: tag,
            deadline: BACKUP_DEADLINE,
        },
    )?;
    restore_verdict(serde_json::from_slice(&resp)?)
}

pub fn backup_delete(addr: &str, tag: &str, timestamp: i64) -> Result<()> {
    validate_tag(tag)?;
    let body = serde_json::json!({ "tag": tag, "timestamp": timestamp });
    let resp = mgmt::call_keep(
        addr,
        m::BACKUP_DELETE,
        "BACKUP_DELETE",
        &serde_json::to_vec(&body)?,
    )?;
    let parsed: BackupDeleteResult = serde_json::from_slice(&resp)?;
    if !parsed.ok {
        bail!(
            "delete failed: {}",
            if parsed.err.is_empty() {
                "unknown error"
            } else {
                &parsed.err
            }
        );
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The tag names a directory on the console, so anything that could
    /// climb out of the backup root has to be refused before the frame
    /// is sent — not left to the payload to catch.
    #[test]
    fn rejects_tags_that_could_escape_the_backup_directory() {
        for bad in ["..", "../etc", "a/b", "a\\b", "a/../..", "./x", "a b"] {
            assert!(validate_tag(bad).is_err(), "tag {bad:?} should be rejected");
        }
    }

    #[test]
    fn rejects_empty_and_overlong_tags() {
        assert!(validate_tag("").is_err());
        assert!(validate_tag(&"a".repeat(33)).is_err());
        assert!(
            validate_tag(&"a".repeat(32)).is_ok(),
            "32 is the documented limit"
        );
        assert!(validate_tag("a").is_ok());
    }

    #[test]
    fn rejects_control_and_non_ascii_characters() {
        for bad in ["a\nb", "a\0b", "café", "日本語", "a\tb"] {
            assert!(validate_tag(bad).is_err(), "tag {bad:?} should be rejected");
        }
    }

    #[test]
    fn accepts_the_documented_character_set() {
        for good in ["pre-install", "snapshot_1", "ABC123", "a-b_c"] {
            assert!(
                validate_tag(good).is_ok(),
                "tag {good:?} should be accepted"
            );
        }
    }

    /// The payload emits snake_case JSON and every optional field has a
    /// serde default, so a renamed key does not error — it silently
    /// yields a zero. These pin the shapes the payload actually sends.
    #[test]
    fn parses_a_successful_snapshot() {
        let r: BackupSnapshotResult = serde_json::from_str(
            r#"{"ok":true,"tag":"pre-install","timestamp":1786320000,"files":12,"bytes":4096}"#,
        )
        .unwrap();
        assert!(r.ok);
        assert_eq!(r.tag, "pre-install");
        assert_eq!(r.files, 12);
        assert_eq!(r.bytes, 4096);
        assert!(r.err.is_empty());
    }

    #[test]
    fn parses_a_refused_snapshot_without_losing_the_reason() {
        let r: BackupSnapshotResult =
            serde_json::from_str(r#"{"ok":false,"err":"store_failed"}"#).unwrap();
        assert!(!r.ok);
        assert_eq!(r.err, "store_failed");
    }

    #[test]
    fn parses_a_restore_and_an_empty_list() {
        let r: BackupRestoreResult =
            serde_json::from_str(r#"{"ok":true,"tag":"t","restored":3}"#).unwrap();
        assert!(r.ok);
        assert_eq!(r.restored, 3);

        let l: BackupList = serde_json::from_str(r#"{"snapshots":[]}"#).unwrap();
        assert!(l.snapshots.is_empty());
    }

    fn restore(json: &str) -> Result<BackupRestoreResult> {
        restore_verdict(serde_json::from_str(json).unwrap())
    }

    #[test]
    fn a_partial_restore_keeps_its_counts() {
        let r = restore(
            r#"{"ok":true,"tag":"t","restored":2,"skipped":1,"failed":3,"partial":true,"err":""}"#,
        )
        .unwrap();
        assert_eq!(
            (r.restored, r.skipped, r.failed, r.partial),
            (2, 1, 3, true)
        );
    }

    #[test]
    fn a_restore_of_nothing_is_an_error() {
        let e = restore(
            r#"{"ok":false,"tag":"t","restored":0,"skipped":2,"failed":0,"partial":false,
                "err":"nothing was restored: 0 file(s) could not be written back, 2 entries were skipped (outside the allowed folders or damaged)"}"#,
        )
        .unwrap_err();
        assert!(format!("{e:#}").contains("2 entries were skipped"), "{e:#}");
        // An older helper said ok:true with restored:0 for the same thing.
        let e = restore(r#"{"ok":true,"tag":"t","restored":0,"err":""}"#).unwrap_err();
        assert!(format!("{e:#}").contains("nothing was restored"), "{e:#}");
        // An older helper's whole restore still parses, with zero for the new counts.
        let r = restore(r#"{"ok":true,"tag":"t","restored":3,"err":""}"#).unwrap();
        assert_eq!(
            (r.restored, r.skipped, r.failed, r.partial),
            (3, 0, 0, false)
        );
    }

    /// An incomplete snapshot is no success, and its error says how much is missing.
    #[test]
    fn an_incomplete_snapshot_is_an_error_with_the_count() {
        let r: BackupSnapshotResult = serde_json::from_str(
            r#"{"ok":false,"tag":"t","timestamp":5,"files":37,"bytes":9,"failed":3,"partial":true,
                "err":"incomplete: 3 file(s) or folder(s) could not be copied, 37 file(s) were"}"#,
        )
        .unwrap();
        let e = snapshot_verdict(r).unwrap_err().to_string();
        assert!(e.contains("incomplete: 3 file(s)"), "{e}");
        let list: BackupList = serde_json::from_str(
            r#"{"snapshots":[{"tag":"t","timestamp":5,"files":37,"bytes":9,"partial":true},
                {"tag":"t","timestamp":4,"files":40,"bytes":9}]}"#,
        )
        .unwrap();
        assert!(list.snapshots[0].partial && !list.snapshots[1].partial);
        let out = serde_json::to_string(&list).unwrap();
        assert_eq!(out.matches("partial").count(), 1, "{out}");
    }
}
