//! Probe a PS5 for known third-party tool ports.
//!
//! A jailbroken PS5 typically hosts a few tools (a homebrew enabler, an FTP server, ...), each on
//! a well-known TCP port. This is deliberately dumb: TCP connect with a short timeout, report up
//! or down, no handshake, since each tool has its own protocol. A caller shows the tools that
//! answer; the ports below are what we can detect, not what must be installed.

use std::sync::mpsc;
use std::time::Duration;

use serde::Serialize;

use crate::payload_lifecycle::probe_port;

/// One well-known scene-tool listener.
#[derive(Clone, Copy)]
struct Companion {
    /// Short name in English: the Connection strip words it from the port and falls back to this.
    name: &'static str,
    /// Purpose blurb, the same way.
    role: &'static str,
    /// TCP port the tool listens on when running.
    port: u16,
    /// The tool serves its own web UI on that port, which the strip can open.
    web: bool,
}

/// Port values cross-checked against each project's README. Our own injection lives inside
/// `ps5upload.elf`, so it isn't a companion here.
const COMPANIONS: &[Companion] = &[
    // etaHEN and nexHEN both serve their control port here: which one answers is worked out
    // after the port does (`enabler_on_9028`), never assumed.
    Companion {
        name: ENABLER_NEUTRAL,
        role: "Homebrew enabler",
        port: ENABLER_PORT,
        web: false,
    },
    // Both etaHEN and shsrv serve a telnet shell here, so this port alone says nothing about
    // which is loaded (it used to read "Homebrew enabler" for a console with only shsrv).
    Companion {
        name: "Telnet shell",
        role: "Telnet shell (etaHEN or shsrv)",
        port: 2323,
        web: false,
    },
    Companion {
        name: "FTP",
        role: "FTP server payload",
        port: 2121,
        web: false,
    },
    Companion {
        name: "Payload Manager",
        role: "Keeps payloads on the console and loads them at boot (itsPLK)",
        port: 8084,
        web: true,
    },
    Companion {
        name: "LZ4 Compression",
        role: "Compresses games on the PS5 itself (LZ4 packs for AMPR titles)",
        port: 5920,
        web: true,
    },
];

/// The port both etaHEN and nexHEN serve their control on.
const ENABLER_PORT: u16 = 9028;
/// The row's name when the port answers and neither enabler could be told.
const ENABLER_NEUTRAL: &str = "Homebrew enabler (9028)";

/// Which homebrew enabler holds :9028, from what was found: nexHEN's package installer answered
/// (`nexhen_installer`), and the console's process names when the helper could list them.
/// Name and role; the neutral row when nothing tells them apart.
fn enabler_named(nexhen_installer: bool, procs: &[String]) -> (&'static str, &'static str) {
    let runs = |needle: &str| {
        procs
            .iter()
            .any(|p| p.to_ascii_lowercase().contains(needle))
    };
    if nexhen_installer || runs("nexhen daemon") {
        ("nexHEN", "Homebrew enabler + toolbox")
    } else if runs("etahen") {
        ("etaHEN", "Homebrew enabler + launcher")
    } else {
        (ENABLER_NEUTRAL, "Homebrew enabler")
    }
}

/// [`enabler_named`] for `host`: asks nexHEN's installer first (no helper needed), then the
/// helper's process list.
fn enabler_on_9028(host: &str) -> (&'static str, &'static str) {
    if crate::nexhen::installer_state(host).is_some() {
        return enabler_named(true, &[]);
    }
    let procs: Vec<String> = crate::process_mgr::process_list(host)
        .map(|l| {
            l.processes
                .into_iter()
                .flat_map(|p| [p.name, p.comm])
                .collect()
        })
        .unwrap_or_default();
    enabler_named(false, &procs)
}

/// One row per companion. `error` is the reason it is not reachable.
#[derive(Debug, Clone, Serialize)]
pub struct CompanionStatus {
    pub name: &'static str,
    pub role: &'static str,
    pub port: u16,
    pub web: bool,
    pub reachable: bool,
    pub error: Option<String>,
}

/// Short on purpose: this runs every time the Connection strip refreshes, and a dead PS5 shouldn't
/// hold the UI for seconds per port.
const PROBE_TIMEOUT: Duration = Duration::from_millis(1500);

/// A host name gets its own, longer budget: a slow first lookup used to read as "this tool isn't
/// running" (#272). No row waits longer than this.
const ROW_DEADLINE: Duration = Duration::from_secs(12);

fn row(c: &Companion, result: Result<(), String>) -> CompanionStatus {
    CompanionStatus {
        name: c.name,
        role: c.role,
        port: c.port,
        web: c.web,
        reachable: result.is_ok(),
        error: result.err(),
    }
}

/// Probe every companion port on `host` at once; the slowest bounds the call, not the sum. One row
/// per companion, in table order, so a list renders stably.
pub fn probe_companions(host: &str) -> Vec<CompanionStatus> {
    let host = host.trim();
    if host.is_empty() {
        return COMPANIONS
            .iter()
            .map(|c| row(c, Err("No PS5 host configured".to_string())))
            .collect();
    }
    let (tx, rx) = mpsc::channel();
    for (i, c) in COMPANIONS.iter().enumerate() {
        let (row_tx, host, port) = (tx.clone(), host.to_string(), c.port);
        let spawned = std::thread::Builder::new()
            .name("companion-probe".into())
            .spawn(move || {
                let r = probe_port(&host, port, PROBE_TIMEOUT);
                let named = (port == ENABLER_PORT && r.is_ok()).then(|| enabler_on_9028(&host));
                let _ = row_tx.send((i, r, named));
            });
        if let Err(e) = spawned {
            let _ = tx.send((i, Err(format!("probe thread: {e}")), None));
        }
    }
    drop(tx);
    type Answer = (Result<(), String>, Option<(&'static str, &'static str)>);
    let mut results: Vec<Option<Answer>> = vec![None; COMPANIONS.len()];
    let deadline = std::time::Instant::now() + ROW_DEADLINE;
    while let Ok((i, r, named)) =
        rx.recv_timeout(deadline.saturating_duration_since(std::time::Instant::now()))
    {
        results[i] = Some((r, named));
    }
    COMPANIONS
        .iter()
        .zip(results)
        .map(|(c, r)| {
            let (r, named) = r.unwrap_or_else(|| (Err("timeout".to_string()), None));
            let mut out = row(c, r);
            if let Some((name, role)) = named {
                out.name = name;
                out.role = role;
            }
            out
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn no_host_is_said_on_every_row() {
        let rows = probe_companions("  ");
        assert_eq!(rows.len(), COMPANIONS.len());
        assert!(rows
            .iter()
            .all(|r| !r.reachable && r.error.as_deref() == Some("No PS5 host configured")));
    }

    #[test]
    fn the_enabler_on_9028_is_named_only_from_what_answers() {
        let procs = |v: &[&str]| v.iter().map(|s| s.to_string()).collect::<Vec<_>>();
        assert_eq!(enabler_named(true, &[]).0, "nexHEN");
        assert_eq!(enabler_named(false, &procs(&["nexHEN Daemon"])).0, "nexHEN");
        assert_eq!(
            enabler_named(false, &procs(&["SceShellUI", "etaHEN"])).0,
            "etaHEN"
        );
        assert_eq!(
            enabler_named(false, &procs(&["eboot.bin"])).0,
            ENABLER_NEUTRAL
        );
        // No helper to ask: neutral, never a guess.
        assert_eq!(enabler_named(false, &[]).0, ENABLER_NEUTRAL);
    }

    #[test]
    fn the_enabler_port_is_neutral_and_2323_is_just_a_shell() {
        // shsrv also listens on 2323, so that port must not claim to be the homebrew enabler.
        let by_port = |p: u16| COMPANIONS.iter().find(|c| c.port == p).unwrap();
        assert_eq!(by_port(9028).name, ENABLER_NEUTRAL);
        assert_eq!(by_port(2323).name, "Telnet shell");
        assert!(!by_port(2323).role.starts_with("Homebrew"));
    }

    #[test]
    fn rows_keep_table_order_and_a_name_that_never_resolves_fails_on_each() {
        let rows = probe_companions("no-such-host.invalid");
        let want: Vec<u16> = COMPANIONS.iter().map(|c| c.port).collect();
        let got: Vec<u16> = rows.iter().map(|r| r.port).collect();
        assert_eq!(got, want);
        assert!(rows.iter().all(|r| !r.reachable && r.error.is_some()));
    }
}
