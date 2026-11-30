//! Why the console ended an AVA1 session (#986). The helper keeps a record of each of its last 50
//! connection ends in [`PATH`], one line each (the AVA1 library's `ava1_end_format`, after a UTC
//! time stamp):
//!
//! ```text
//! 2026-11-30T10:00:00Z sid=0123456789abcdef lane=2 reason=peer-reset err=54 ip=127.0.0.1 age_ms=34000 idle_ms=3 peer="PC" detail="Connection reset by peer"
//! ```
//!
//! After a session dropped mid-transfer and a new one is up, the sender reads the file and says in
//! its log (and in a failure, if the job then fails) which of the old session's connections ended
//! first and why: the console's side of a drop the engine only sees as a closed socket.

use std::time::Duration;

/// Where the helper keeps the records (`payload/include/ava1_ends.h`).
pub const PATH: &str = "/data/ps5upload/ava1_ends.log";

/// The most of the file read: 50 lines of at most 400 bytes.
const READ_MAX: u64 = 64 * 1024;

/// How long the read may take: it runs between two attempts of a transfer, never in its way.
const READ_TIMEOUT: Duration = Duration::from_secs(5);

/// One record's fields (only what a summary says).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct End<'a> {
    pub lane: u16,
    pub reason: &'a str,
    pub err: i32,
    pub age_ms: u64,
    pub idle_ms: u64,
    pub detail: &'a str,
}

/// `key=value` from a record; a quoted value runs to its closing quote (records never hold one
/// inside: the helper turns quotes into `?`). `detail` is the last field and is looked for from
/// the end, so a device name that reads like one cannot stand in for it.
fn field<'a>(line: &'a str, key: &str) -> Option<&'a str> {
    let pat = format!(" {key}=");
    let at = if key == "detail" {
        line.rfind(&pat)?
    } else {
        line.find(&pat)?
    } + key.len()
        + 2;
    let rest = &line[at..];
    if let Some(q) = rest.strip_prefix('"') {
        q.find('"').map(|end| &q[..end])
    } else {
        Some(rest.split(' ').next().unwrap_or(""))
    }
}

/// The records of session `sid` in `text` (the file), oldest first. The file names a session by
/// the first 8 bytes of its id.
pub fn records<'a>(text: &'a str, sid: &[u8; 16]) -> Vec<End<'a>> {
    let want: String = sid[..8].iter().map(|b| format!("{b:02x}")).collect();
    text.lines()
        .filter(|l| field(l, "sid") == Some(want.as_str()))
        .filter_map(|l| {
            Some(End {
                lane: field(l, "lane")?.parse().ok()?,
                reason: field(l, "reason")?,
                err: field(l, "err").and_then(|e| e.parse().ok()).unwrap_or(0),
                age_ms: field(l, "age_ms").and_then(|e| e.parse().ok()).unwrap_or(0),
                idle_ms: field(l, "idle_ms")
                    .and_then(|e| e.parse().ok())
                    .unwrap_or(0),
                detail: field(l, "detail").unwrap_or(""),
            })
        })
        .collect()
}

fn describe(e: &End) -> String {
    let what = if e.lane == 0 {
        "its control connection".to_string()
    } else {
        format!("lane {}", e.lane)
    };
    let detail = if e.detail.is_empty() {
        String::new()
    } else {
        format!(" ({})", e.detail)
    };
    let err = if e.err != 0 {
        format!(", err {}", e.err)
    } else {
        String::new()
    };
    format!(
        "{what}: {}{detail}{err}, after {:.1} s, {} ms after its last byte",
        e.reason,
        e.age_ms as f64 / 1000.0,
        e.idle_ms
    )
}

/// What the console says about how session `sid` ended: its first connection to end (the cause;
/// the others usually followed it), and the control connection's own end when that came later.
/// `None` when the file has no record of it.
pub fn summary(text: &str, sid: &[u8; 16]) -> Option<String> {
    let all = records(text, sid);
    let first = all.first()?;
    let mut s = format!("the console ended {}", describe(first));
    if first.lane != 0 {
        if let Some(control) = all.iter().find(|e| e.lane == 0) {
            s.push_str(&format!("; then {}", describe(control)));
        }
    }
    let more = all.len() - 1 - usize::from(first.lane != 0 && all.iter().any(|e| e.lane == 0));
    if more > 0 {
        s.push_str(&format!(" ({more} more of its connections ended)"));
    }
    Some(s)
}

/// The id the console gave session `s`, what its records name it by. ava1 1.0.13 has no accessor
/// for it (`Session::session_id` comes with the next ava1 release); until then it is read from the
/// Join the session would send for a lane, which carries it. Nothing is sent.
pub(crate) fn session_id(s: &ava1::session::Session) -> [u8; 16] {
    s.join_frame_for_test(0, [0; 16]).session_id
}

/// Reads the console's records and summarises session `sid`'s end ([`summary`]). Best effort:
/// `None` when the file cannot be read (an older helper has none) or does not name the session.
pub(crate) async fn fetch(console: &str, sid: [u8; 16]) -> Option<String> {
    let console = console.to_string();
    tokio::task::spawn_blocking(move || {
        let bytes = ps5upload_core::fs_ops::fs_read_with_timeout(
            &console,
            PATH,
            0,
            READ_MAX,
            Some(READ_TIMEOUT),
            false,
        )
        .ok()?;
        summary(&String::from_utf8_lossy(&bytes), &sid)
    })
    .await
    .ok()
    .flatten()
}

#[cfg(test)]
mod tests {
    use super::*;

    const SID: [u8; 16] = [
        0x01, 0x23, 0x45, 0x67, 0x89, 0xab, 0xcd, 0xef, 9, 9, 9, 9, 9, 9, 9, 9,
    ];

    fn line(sid: &str, lane: u16, reason: &str, err: i32, detail: &str) -> String {
        format!(
            "2026-11-30T10:00:00Z sid={sid} lane={lane} reason={reason} err={err} ip=127.0.0.1 \
             age_ms=34000 idle_ms=3 peer=\"PC one\" detail=\"{detail}\""
        )
    }

    #[test]
    fn reads_the_fields_of_one_session_only() {
        let text = [
            line("ffffffffffffffff", 0, "peer-bye", 0, ""),
            line(
                "0123456789abcdef",
                2,
                "peer-reset",
                54,
                "Connection reset by peer",
            ),
            line(
                "0123456789abcdef",
                0,
                "session-replaced",
                0,
                "the device opened a new session",
            ),
        ]
        .join("\n");
        let r = records(&text, &SID);
        assert_eq!(r.len(), 2);
        assert_eq!(
            r[0],
            End {
                lane: 2,
                reason: "peer-reset",
                err: 54,
                age_ms: 34000,
                idle_ms: 3,
                detail: "Connection reset by peer",
            }
        );
        assert_eq!(r[1].lane, 0);
        assert_eq!(r[1].detail, "the device opened a new session");
    }

    #[test]
    fn the_summary_names_the_first_end_then_the_session() {
        let text = [
            line(
                "0123456789abcdef",
                2,
                "peer-reset",
                54,
                "Connection reset by peer",
            ),
            line(
                "0123456789abcdef",
                1,
                "peer-reset",
                54,
                "Connection reset by peer",
            ),
            line(
                "0123456789abcdef",
                0,
                "session-replaced",
                0,
                "the device opened a new session",
            ),
        ]
        .join("\n");
        assert_eq!(
            summary(&text, &SID).unwrap(),
            "the console ended lane 2: peer-reset (Connection reset by peer), err 54, after 34.0 s, \
             3 ms after its last byte; then its control connection: session-replaced (the device \
             opened a new session), after 34.0 s, 3 ms after its last byte (1 more of its \
             connections ended)"
        );
    }

    #[test]
    fn a_session_that_ended_on_its_control_connection_says_so() {
        let text = line(
            "0123456789abcdef",
            0,
            "idle-timeout",
            0,
            "nothing received for 12000 ms",
        );
        assert_eq!(
            summary(&text, &SID).unwrap(),
            "the console ended its control connection: idle-timeout (nothing received for 12000 \
             ms), after 34.0 s, 3 ms after its last byte"
        );
    }

    #[test]
    fn nothing_about_the_session_is_none() {
        assert_eq!(summary("", &SID), None);
        assert_eq!(summary("garbage\nsid=\n", &SID), None);
        let other = line("ffffffffffffffff", 0, "peer-bye", 0, "");
        assert_eq!(summary(&other, &SID), None);
    }

    #[test]
    fn a_quoted_field_keeps_its_spaces_and_a_bad_number_drops_the_record() {
        let l = line(
            "0123456789abcdef",
            3,
            "protocol",
            0,
            "an unexpected frame (type 0x05) on lane 3",
        );
        assert_eq!(field(&l, "peer"), Some("PC one"));
        assert_eq!(
            records(&l, &SID)[0].detail,
            "an unexpected frame (type 0x05) on lane 3"
        );
        let bad = l.replace("lane=3", "lane=x");
        assert!(records(&bad, &SID).is_empty());
    }
}
