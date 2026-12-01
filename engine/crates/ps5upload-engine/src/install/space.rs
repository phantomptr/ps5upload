//! Space on the drives a game installs to, as the install-start log line says it, and the PS5
//! going quiet after reading only a package's header (#1050).
//!
//! A 286 GB stream install was refused on the PS5's own screen for lack of space (`0x80B22410`)
//! while the job still read `code=0x00000000`: the console had read the package's header and
//! asked for nothing more, and the code arrived only when the user pressed Stop. The log had no
//! drive figures to tell which drive was short, and nothing said the console had gone quiet.
//!
//! The PS5 installs to the drive its Settings › Storage › Installation location names, which the
//! helper cannot read, so every drive a game can install to is logged. No pure function here
//! refuses or stops anything: an estimate and a quiet console are for saying, never for deciding.

use ps5upload_core::volumes::{Volume, VolumeList};

const GIB: u64 = 1 << 30;

/// About how much free space installing a `pkg`-byte package takes on its drive: 1.2x the
/// package plus 1 GiB. The same estimate as the app's `installNeedBytes` (client
/// `lib/installSpace.ts`, where the measurements behind it are written down).
pub fn install_need_bytes(pkg: u64) -> u64 {
    let scaled = (u128::from(pkg) * 6).div_ceil(5);
    u64::try_from(scaled)
        .unwrap_or(u64::MAX)
        .saturating_add(GIB)
}

/// One drive a game can install to.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct InstallDrive {
    /// `internal`, `m2` or `usb`, as the app names them.
    pub kind: &'static str,
    pub path: String,
    /// What the file system says is free.
    pub free: u64,
    /// What a new write may take (free less the drive's working margin).
    pub usable: u64,
}

/// The drives a game can install to, as the app's `installDrives` picks them: internal storage
/// (`/user`, else `/data`), the M.2 drive (`/mnt/ext1`) and USB extended storage (`/mnt/ext0`).
/// A plain USB drive (`/mnt/usb*`) is never an install target.
pub fn install_drives(list: &VolumeList) -> Vec<InstallDrive> {
    let real: Vec<&Volume> = list
        .volumes
        .iter()
        .filter(|v| !v.is_placeholder && v.total_bytes > 0)
        .collect();
    let drive = |kind, v: &Volume| InstallDrive {
        kind,
        path: v.path.clone(),
        free: v.free_bytes,
        usable: v.allocatable_bytes(),
    };
    let mut out = Vec::new();
    if let Some(v) = real
        .iter()
        .find(|v| v.path == "/user")
        .or_else(|| real.iter().find(|v| v.path == "/data"))
    {
        out.push(drive("internal", v));
    }
    for v in &real {
        let Some(n) = v.path.strip_prefix("/mnt/ext") else {
            continue;
        };
        if n.is_empty() || !n.bytes().all(|b| b.is_ascii_digit()) || v.fs_type == "nullfs" {
            continue;
        }
        out.push(drive(if n == "0" { "usb" } else { "m2" }, v));
    }
    out
}

fn opt(v: Option<u64>) -> String {
    v.map_or_else(|| "?".into(), |n| n.to_string())
}

/// The install-start space line: the package's size and our estimate, what its `param.json`
/// declares, and every install drive's free and usable bytes. `drives` is `None` when the
/// volumes could not be read. Drives that have less usable room than the estimate, or than the
/// game's `appSizeInGib`, are named at the end, which is what a reader of a failed install's log
/// looks for first.
pub fn space_line(
    pkg: Option<u64>,
    app_size_gib: Option<u64>,
    ac_size_gib: Option<u64>,
    drives: Option<&[InstallDrive]>,
) -> String {
    let need = pkg.filter(|&p| p > 0).map(install_need_bytes);
    let app_bytes = app_size_gib.map(|g| g.saturating_mul(GIB));
    let drives_text = match drives {
        None => "unreadable".to_string(),
        Some([]) => "none listed".to_string(),
        Some(ds) => ds
            .iter()
            .map(|d| format!("{} {} free={} usable={}", d.kind, d.path, d.free, d.usable))
            .collect::<Vec<_>>()
            .join("; "),
    };
    let short_of = |limit: Option<u64>| -> String {
        let (Some(limit), Some(ds)) = (limit, drives) else {
            return "?".into();
        };
        let short: Vec<&str> = ds
            .iter()
            .filter(|d| d.usable < limit)
            .map(|d| d.kind)
            .collect();
        if short.is_empty() {
            "none".into()
        } else {
            short.join(",")
        }
    };
    format!(
        "install space: pkg={} estimate={} app_size_gib={} ac_size_gib={} app_size_bytes={} drives: {}; short of estimate: {}; short of app size: {}",
        opt(pkg),
        opt(need),
        opt(app_size_gib),
        opt(ac_size_gib),
        opt(app_bytes),
        drives_text,
        short_of(need),
        short_of(app_bytes),
    )
}

/// How long a stream install may go without a request, after the PS5 has read only the
/// package's header, before the job says the console has gone quiet. The PS5 that refused for
/// space read the header and asked for nothing more; a console pulling a package asks
/// continuously. Saying so never stops the install: a PS5 that is still finishing another
/// install also reads the next one's header and then waits.
pub const HEADER_ONLY_QUIET_MS: u64 = 20_000;

/// The most of a package the PS5 is taken to read while it checks the header: its first reads
/// and, on a large package, the trailing metadata it asks for in one quarter-gigabyte range.
pub const HEADER_READ_MAX: u64 = 512 << 20;

/// Whether a stream install looks like a PS5 that read the package's header and stopped: it has
/// received something (`covered` distinct bytes), no more than the header reads take (and less
/// than half the package, so a small package nearly done is not taken for one), and nothing has
/// moved for [`HEADER_ONLY_QUIET_MS`].
pub fn header_only_quiet(covered: u64, total: u64, idle_ms: u64) -> bool {
    covered > 0
        && total > 0
        && covered <= HEADER_READ_MAX.min(total / 2)
        && idle_ms >= HEADER_ONLY_QUIET_MS
}

/// Follows one stream session for [`header_only_quiet`], from the session's counters: `served`
/// (every byte sent, re-reads included: any request is movement), `covered` (distinct bytes) and
/// the package's `total`.
#[derive(Debug)]
pub struct HeaderQuiet {
    quiet: bool,
    last_served: u64,
    last_move: std::time::Instant,
}

impl HeaderQuiet {
    pub fn new(now: std::time::Instant) -> Self {
        Self {
            quiet: false,
            last_served: 0,
            last_move: now,
        }
    }

    /// One look at the session at `now`. `Some(quiet)` when that changed, with how long nothing
    /// has moved, else `None`.
    pub fn observe(
        &mut self,
        served: u64,
        covered: u64,
        total: u64,
        now: std::time::Instant,
    ) -> Option<(bool, u64)> {
        if served > self.last_served {
            self.last_served = served;
            self.last_move = now;
        }
        let idle_ms = now.saturating_duration_since(self.last_move).as_millis() as u64;
        let quiet = header_only_quiet(covered, total, idle_ms);
        (quiet != self.quiet).then(|| {
            self.quiet = quiet;
            (quiet, idle_ms)
        })
    }

    pub fn is_quiet(&self) -> bool {
        self.quiet
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn vol(path: &str, fs: &str, total: u64, free: u64) -> Volume {
        serde_json::from_value(serde_json::json!({
            "path": path,
            "fs_type": fs,
            "total_bytes": total,
            "free_bytes": free,
            "writable": true,
        }))
        .unwrap()
    }

    const GB: u64 = 1_000_000_000;

    /// #1050's console: internal storage had room for our estimate, the M.2 drive did not.
    fn issue_1050() -> VolumeList {
        VolumeList {
            volumes: vec![
                vol("/", "ufs", 10 * GB, 5 * GB),
                vol("/user", "ufs", 825 * GB, 340 * GB),
                vol("/mnt/ext1", "bfs", 1000 * GB, 5_800_000_000),
                vol("/mnt/usb0", "exfatfs", 500 * GB, 400 * GB),
                vol("/mnt/ext2", "nullfs", 500 * GB, 400 * GB),
            ],
        }
    }

    #[test]
    fn need_is_one_point_two_times_plus_a_gib() {
        assert_eq!(install_need_bytes(0), GIB);
        assert_eq!(install_need_bytes(5), 6 + GIB);
        // Rounded up, as the app's Math.ceil.
        assert_eq!(install_need_bytes(1), 2 + GIB);
        assert_eq!(install_need_bytes(u64::MAX), u64::MAX);
    }

    #[test]
    fn drives_are_internal_m2_and_usb_extended_only() {
        let ds = install_drives(&issue_1050());
        let kinds: Vec<(&str, &str)> = ds.iter().map(|d| (d.kind, d.path.as_str())).collect();
        assert_eq!(kinds, vec![("internal", "/user"), ("m2", "/mnt/ext1")]);
        assert_eq!(ds[0].free, 340 * GB);
        assert!(ds[0].usable <= ds[0].free);
    }

    #[test]
    fn data_stands_in_for_user() {
        let list = VolumeList {
            volumes: vec![
                vol("/data", "ufs", 825 * GB, 100 * GB),
                vol("/mnt/ext0", "exfatfs", 1, 1),
            ],
        };
        let ds = install_drives(&list);
        assert_eq!(ds[0].kind, "internal");
        assert_eq!(ds[0].path, "/data");
        assert_eq!(ds[1].kind, "usb");
    }

    #[test]
    fn line_names_the_short_drives_for_1050() {
        let ds = install_drives(&issue_1050());
        let pkg = 221_600_000_000; // 1.2x + 1 GiB is about 266 GB
        let line = space_line(Some(pkg), Some(320), Some(0), Some(&ds));
        assert!(line.contains(&format!("pkg={pkg}")), "{line}");
        assert!(
            line.contains(&format!("estimate={}", install_need_bytes(pkg))),
            "{line}"
        );
        assert!(line.contains("app_size_gib=320"), "{line}");
        assert!(line.contains("app_size_bytes=343597383680"), "{line}");
        assert!(line.contains("internal /user free=340000000000"), "{line}");
        assert!(line.contains("m2 /mnt/ext1 free=5800000000"), "{line}");
        // The estimate fits internal storage; the game's declared size does not.
        assert!(line.contains("short of estimate: m2;"), "{line}");
        assert!(line.ends_with("short of app size: internal,m2"), "{line}");
    }

    #[test]
    fn line_says_what_is_unknown() {
        let line = space_line(None, None, None, None);
        assert!(
            line.contains("pkg=? estimate=? app_size_gib=? ac_size_gib=?"),
            "{line}"
        );
        assert!(line.contains("drives: unreadable"), "{line}");
        assert!(line.contains("short of estimate: ?"), "{line}");
        assert!(space_line(Some(1), None, None, Some(&[])).contains("drives: none listed"));
    }

    #[test]
    fn header_only_quiet_needs_a_header_read_and_twenty_seconds() {
        let total = 286 * GB;
        // The #1050 shape: a few header reads, then nothing.
        assert!(header_only_quiet(2 << 20, total, HEADER_ONLY_QUIET_MS));
        assert!(!header_only_quiet(2 << 20, total, HEADER_ONLY_QUIET_MS - 1));
        // Nothing read yet is the no-request watchdog's case, not this one.
        assert!(!header_only_quiet(0, total, 60_000));
        // Past the header: a pause in a running transfer.
        assert!(!header_only_quiet(HEADER_READ_MAX + 1, total, 60_000));
        assert!(header_only_quiet(HEADER_READ_MAX, total, 60_000));
        // A small package more than half read is not "header only".
        assert!(!header_only_quiet(30 << 20, 40 << 20, 60_000));
        assert!(!header_only_quiet(1, 0, 60_000));
    }

    #[test]
    fn the_watch_says_quiet_once_and_again_when_reading_resumes() {
        use std::time::{Duration, Instant};
        let t0 = Instant::now();
        let at = |s: u64| t0 + Duration::from_secs(s);
        let total = 286 * GB;
        let mut w = HeaderQuiet::new(t0);
        // The header is read in the first second.
        assert_eq!(w.observe(1 << 20, 1 << 20, total, at(1)), None);
        assert_eq!(w.observe(1 << 20, 1 << 20, total, at(20)), None);
        // Twenty seconds after the last request: said once.
        assert_eq!(
            w.observe(1 << 20, 1 << 20, total, at(21)),
            Some((true, 20_000))
        );
        assert!(w.is_quiet());
        assert_eq!(w.observe(1 << 20, 1 << 20, total, at(60)), None);
        // A re-read of the header is movement too.
        assert_eq!(w.observe(2 << 20, 1 << 20, total, at(61)), Some((false, 0)));
        assert!(!w.is_quiet());
        // Past the header, a pause is not this.
        assert_eq!(w.observe(GB, GB, total, at(62)), None);
        assert_eq!(w.observe(GB, GB, total, at(200)), None);
    }

    #[test]
    fn nothing_read_is_never_header_quiet() {
        let t0 = std::time::Instant::now();
        let mut w = HeaderQuiet::new(t0);
        let later = t0 + std::time::Duration::from_secs(300);
        assert_eq!(w.observe(0, 0, 286 * GB, later), None);
    }
}
