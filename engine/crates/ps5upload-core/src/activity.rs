//! Activity tracker proxy: get play-time stats and query the app/sl2 databases.

use anyhow::Result;
use serde::{Deserialize, Serialize};

use crate::mgmt::{self, m, Method};

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ActivityEntry {
    #[serde(default)]
    pub title_id: String,
    #[serde(default)]
    pub launches: u64,
    #[serde(default)]
    pub total_seconds: u64,
    #[serde(default)]
    pub last_launch_ts: i64,
    #[serde(default)]
    pub last_seen_ts: i64,
    #[serde(default)]
    pub session_active: bool,
    /// Installed-title name, joined from app.db by the payload. Absent
    /// when the title is no longer installed -- play time outlives the
    /// game. Every field here is `serde(default)`, so a payload that
    /// spells a key differently reads as a default rather than an error;
    /// the payload's activity_json selftest pins the wire spellings.
    #[serde(default)]
    pub name: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ActivityGetResponse {
    #[serde(default)]
    pub titles: Vec<ActivityEntry>,
    #[serde(default)]
    pub current_title: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ActivityDbRow {
    #[serde(default)]
    pub title_id: String,
    #[serde(default)]
    pub name: Option<String>,
    #[serde(default)]
    pub total_seconds: Option<i64>,
    /// `play_time` only: true when the console keeps no total of its own for the title and this is
    /// the sum of its session log, which covers a few weeks and shrinks (all that is left of an
    /// uninstalled game). None from a helper that does not say.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub from_log: Option<bool>,
    /// `play_time` only, beside the console's own number: what its session log has of the title.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub log_seconds: Option<i64>,
}

/// One finished game session as the PS5's system log has it (`play_sessions`). Its day and its ids
/// are the log's own text: the helper reads no date out of them.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct PlaySession {
    #[serde(default)]
    pub title_id: String,
    /// The row's `created_date`: when the session ended. Empty when the log has no such column.
    #[serde(default)]
    pub created_date: String,
    /// The document's `appSessionId` (digits), which looks like the session's start. Empty when it
    /// has none.
    #[serde(default)]
    pub app_session_id: String,
    /// Seconds in the foreground.
    #[serde(default)]
    pub fg_seconds: i64,
    /// `user_id0` to `user_id3` as the log has them: the PS5's users in the session.
    #[serde(default)]
    pub users: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ActivityDbQueryResponse {
    #[serde(default)]
    pub rows: Vec<ActivityDbRow>,
    #[serde(default)]
    pub source: String,
    #[serde(default)]
    pub error: Option<String>,
    /// `play_sessions` only: one page of the PS5's finished game sessions, newest first. None from
    /// a helper that does not know the query (it answers the error `unknown query`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sessions: Option<Vec<PlaySession>>,
    /// `play_sessions`: the last row this page looked at. The next page is `play_sessions:<next>`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub next: Option<i64>,
    /// `play_sessions`: older rows wait below `next`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub more: Option<bool>,
    /// `play_sessions`: rows of this page left out as the system's own apps and dialogs.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub not_games: Option<u32>,
    /// `play_sessions`: rows of this page left out because they are no session's.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub unreadable: Option<u32>,
    /// `play_sessions`: the log has a day for each session.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub has_date: Option<bool>,
    /// `play_sessions`: how many of the log's four user columns there are.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub user_columns: Option<u32>,
}

fn send_recv(addr: &str, method: Method, label: &str, body: Option<&[u8]>) -> Result<Vec<u8>> {
    // The handler's `{"ok":false,...}` bodies carry data the callers read; call_keep gives them back
    // as before, and leaves a plain refusal an error ("payload rejected <label>: <cause>").
    mgmt::call_keep(addr, method, label, body.unwrap_or(&[]))
}

pub fn activity_get(addr: &str) -> Result<ActivityGetResponse> {
    let resp = send_recv(addr, m::ACTIVITY_GET, "ActivityGet", None)?;
    Ok(serde_json::from_slice(&resp)?)
}

pub fn activity_db_query(addr: &str, query: &str) -> Result<ActivityDbQueryResponse> {
    let body = serde_json::json!({ "query": query });
    let resp = send_recv(
        addr,
        m::ACTIVITY_DB_QUERY,
        "ActivityDbQuery",
        Some(&serde_json::to_vec(&body)?),
    )?;
    Ok(serde_json::from_slice(&resp)?)
}

/// Result of resetting recorded play time.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct ActivityResetResult {
    #[serde(default)]
    pub ok: bool,
    /// How many titles were removed.
    #[serde(default)]
    pub removed: u32,
    #[serde(default)]
    pub error: Option<String>,
}

/// Discard all recorded play time on the console.
///
/// This is ps5upload's own tracking, kept in its own file -- not the
/// console's play-time records, which are not writable. So it resets
/// exactly what the Game Activity screen shows and nothing else.
pub fn activity_reset(addr: &str) -> Result<ActivityResetResult> {
    let resp = mgmt::call_keep(addr, m::ACTIVITY_RESET, "ACTIVITY_RESET", b"")?;
    Ok(serde_json::from_slice(&resp)?)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn deserialize_activity_get() {
        let json = r#"{
            "titles": [
                {"title_id":"CUSA00001","launches":5,"total_seconds":3600,
                 "last_launch_ts":1700000000,"last_seen_ts":1700003600,
                 "session_active":false}
            ],
            "current_title": "CUSA00002"
        }"#;
        let resp: ActivityGetResponse = serde_json::from_str(json).unwrap();
        assert_eq!(resp.titles.len(), 1);
        assert_eq!(resp.titles[0].title_id, "CUSA00001");
        assert_eq!(resp.titles[0].launches, 5);
        assert_eq!(resp.current_title, "CUSA00002");
    }

    /// The payload joins an installed-title name onto every tracked entry.
    /// Pinned here because `ActivityEntry` is `serde(default)` throughout:
    /// a key the payload spells differently deserializes to a default
    /// rather than an error, which is how "last_played"/"active" went
    /// unnoticed. The wire spellings themselves are pinned on the payload
    /// side, in payload/tests/activity_json_selftest.c.
    #[test]
    fn tracked_entry_carries_a_joined_title_name() {
        let json = r#"{
            "titles": [
                {"title_id":"CUSA00900","launches":1,"total_seconds":60,
                 "last_launch_ts":1700000000,"last_seen_ts":1700000060,
                 "session_active":true,"name":"Bloodborne"},
                {"title_id":"CUSA11111","launches":1,"total_seconds":60,
                 "last_launch_ts":1700000000,"last_seen_ts":1700000060,
                 "session_active":false}
            ],
            "current_title": ""
        }"#;
        let resp: ActivityGetResponse = serde_json::from_str(json).unwrap();
        assert_eq!(resp.titles[0].name.as_deref(), Some("Bloodborne"));
        // A deleted game keeps its play time but has no name to join.
        assert_eq!(resp.titles[1].name, None);
        assert!(resp.titles[0].session_active);
        assert_eq!(resp.titles[0].last_launch_ts, 1_700_000_000);
    }

    #[test]
    fn deserialize_activity_get_empty() {
        let json = r#"{}"#;
        let resp: ActivityGetResponse = serde_json::from_str(json).unwrap();
        assert!(resp.titles.is_empty());
    }

    #[test]
    fn deserialize_db_query() {
        let json = r#"{
            "rows": [
                {"title_id":"CUSA00001","name":"Game A"},
                {"title_id":"CUSA00002","name":"Game B","total_seconds":7200}
            ],
            "source": "app_db"
        }"#;
        let resp: ActivityDbQueryResponse = serde_json::from_str(json).unwrap();
        assert_eq!(resp.rows.len(), 2);
        assert_eq!(resp.source, "app_db");
        assert!(resp.error.is_none());
    }

    /// A page of `play_sessions` as the helper writes it (payload/tests/activity_json_selftest.c
    /// pins the spellings there), and an older helper's answer to the same question.
    #[test]
    fn deserialize_play_sessions() {
        let json = r#"{"sessions":[{"title_id":"PPSA01234","created_date":"2026-09-12 20:00:00.000",
            "app_session_id":"63893217600000000","fg_seconds":3600,"users":["268435457","268435458","-1","-1"]},
            {"title_id":"CUSA00900","created_date":"","app_session_id":"","fg_seconds":0,"users":[]}],
            "next":14,"more":true,"not_games":2,"unreadable":1,"has_date":true,"user_columns":4,
            "source":"sl2_log"}"#;
        let resp: ActivityDbQueryResponse = serde_json::from_str(json).unwrap();
        let sessions = resp.sessions.as_deref().unwrap();
        assert_eq!(sessions.len(), 2);
        assert_eq!(sessions[0].app_session_id, "63893217600000000");
        assert_eq!(sessions[0].users, ["268435457", "268435458", "-1", "-1"]);
        assert_eq!((resp.next, resp.more), (Some(14), Some(true)));
        assert_eq!((resp.not_games, resp.unreadable), (Some(2), Some(1)));
        assert_eq!((resp.has_date, resp.user_columns), (Some(true), Some(4)));

        let older: ActivityDbQueryResponse =
            serde_json::from_str(r#"{"rows":[],"source":"none","error":"unknown query"}"#).unwrap();
        assert!(older.sessions.is_none());
        // What the other queries answer is passed on without the new keys.
        assert_eq!(
            serde_json::to_string(&older).unwrap(),
            r#"{"rows":[],"source":"none","error":"unknown query"}"#
        );
    }

    #[test]
    fn deserialize_db_query_error() {
        let json = r#"{"rows":[],"source":"none","error":"cannot open db"}"#;
        let resp: ActivityDbQueryResponse = serde_json::from_str(json).unwrap();
        assert!(resp.rows.is_empty());
        assert_eq!(resp.error.as_deref(), Some("cannot open db"));
    }
}
