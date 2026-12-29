//! Why a PS5 cannot reach this computer, on Windows (Discord 2026-10-04: F2.1, F2.3).
//!
//! The usual cause of "the PS5 never reached this computer" on Windows is the network category:
//! a cable straight to the console is an unidentified network, which Windows files as Public, and
//! the inbound rules the installer created allow Private only. "Firewall off" in the UI often
//! turns off a single profile. This module finds the local adapter on the console's subnet, reads
//! that adapter's category, and reads whether an inbound rule lets this engine in on it.
//!
//! Where it lives: in the engine. The engine is the process that listens on the port the console
//! connects to, wherever the UI runs (desktop sidecar, web UI, a remote browser), and it is the
//! one that knows the console's address when the stream fails. It needs no Windows crate: the
//! read is one PowerShell call (the same pattern `client/src-tauri/src/engine.rs` uses for port
//! owners). Everything that interprets the answer is plain Rust and is tested on every platform;
//! only the process spawning is `cfg(windows)`. Off Windows [`diagnose`] returns `None` and every
//! message stays as it was.
//!
//! The two fixes are never silent. "Make this network Private" only opens Windows Settings; the
//! person flips the switch. "Allow ps5upload on Public networks" adds a firewall rule through an
//! elevated `netsh`, which raises Windows' own consent prompt, and the engine refuses the request
//! unless it carries `confirm: true` (the UI asks first).
// The probe's interpretation is exercised on every platform; only Windows spawns the probe.
#![cfg_attr(not(windows), allow(dead_code))]

use std::collections::BTreeMap;
use std::net::Ipv4Addr;

use serde::{Deserialize, Serialize};

/// A Windows network category.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum NetCategory {
    Public,
    Private,
    Domain,
    Unknown,
}

impl NetCategory {
    fn from_windows(s: &str) -> Self {
        match s.trim().to_ascii_lowercase().as_str() {
            "public" | "0" => Self::Public,
            "private" | "1" => Self::Private,
            "domainauthenticated" | "domain" | "2" => Self::Domain,
            _ => Self::Unknown,
        }
    }

    /// The name Windows' firewall profiles use.
    fn profile(self) -> Option<&'static str> {
        match self {
            Self::Public => Some("Public"),
            Self::Private => Some("Private"),
            Self::Domain => Some("Domain"),
            Self::Unknown => None,
        }
    }

    fn word(self) -> &'static str {
        match self {
            Self::Public => "Public",
            Self::Private => "Private",
            Self::Domain => "Domain",
            Self::Unknown => "unidentified",
        }
    }
}

/// What was found about the link to the console.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct NetDiag {
    /// The local adapter on the console's subnet ("Ethernet 3").
    pub adapter: String,
    /// This computer's address on that adapter.
    pub local_ip: String,
    pub category: NetCategory,
    /// Whether Windows Firewall is on for that category's profile (`None` = not read).
    pub firewall_enabled: Option<bool>,
    /// Whether an enabled inbound Allow rule for this engine (by program, or by its port) covers
    /// that category's profile (`None` = not read).
    pub allowed_by_rule: Option<bool>,
    /// Whether an enabled inbound Block rule for this program's TCP covers that category's profile
    /// (`None` = not read). Windows writes one when its "allow this app?" question is cancelled,
    /// and it wins over any Allow rule.
    #[serde(default)]
    pub blocked_by_rule: Option<bool>,
}

impl NetDiag {
    /// The category is Public and ps5upload is not allowed on it: the case both fixes target.
    pub fn blocked_by_category(&self) -> bool {
        self.category == NetCategory::Public
            && self.firewall_enabled != Some(false)
            && (self.allowed_by_rule != Some(true) || self.blocked_by_rule == Some(true))
    }

    /// The sentences that name the adapter and its category and say what Windows is doing about
    /// it. `None` when the category is unknown (the generic advice then stands alone).
    pub fn explain(&self) -> Option<String> {
        let p = self.category.profile()?;
        let net = format!(
            "\u{201c}{}\u{201d} ({}), the connection to the PS5,",
            self.adapter, self.local_ip
        );
        let cat = self.category.word();
        Some(if self.firewall_enabled == Some(false) {
            format!(
                "{net} is on a {cat} network and Windows Firewall is off for {p} networks, so Windows is not what blocks the connection: look for a third-party firewall or antivirus, or a VPN."
            )
        } else if self.blocked_by_rule == Some(true) {
            // Another Allow rule would change nothing here, so it is not offered.
            let or_private = if self.category == NetCategory::Public {
                " Or make this network Private."
            } else {
                ""
            };
            format!(
                "{net} is on a {cat} network, and a rule in Windows Firewall blocks ps5upload on {p} networks (Windows adds it when its question whether to allow the app is cancelled). In Windows Security \u{203a} Firewall & network protection \u{203a} Allow an app through firewall, tick ps5upload-engine for {p} networks.{or_private}"
            )
        } else if self.allowed_by_rule == Some(true) {
            format!(
                "{net} is on a {cat} network and Windows Firewall allows ps5upload on it, so look for a third-party firewall or antivirus, or a VPN."
            )
        } else if self.category == NetCategory::Public {
            format!(
                "{net} is on a Public network, and Windows Firewall blocks ps5upload on Public networks. Make this network Private, or allow ps5upload on Public networks."
            )
        } else {
            format!(
                "{net} is on a {cat} network, but no Windows Firewall rule allows ps5upload in on {p} networks. Allow ps5upload on {p} networks."
            )
        })
    }
}

// ---- parsing the probe's answer (all platforms) ---------------------------------------------

/// One local IPv4 address with its adapter and category, as the probe reports it.
#[derive(Debug, Clone, Deserialize)]
struct AdapterRow {
    #[serde(default)]
    alias: String,
    #[serde(default)]
    ip: String,
    #[serde(default)]
    prefix: u32,
    #[serde(default)]
    category: String,
}

/// PowerShell's `ConvertTo-Json` writes a one-item array as the bare item and an empty one as null.
#[derive(Debug, Deserialize)]
#[serde(untagged)]
enum OneOrMany<T> {
    Many(Vec<T>),
    One(T),
}

fn flat<T>(v: Option<OneOrMany<T>>) -> Vec<T> {
    match v {
        None => Vec::new(),
        Some(OneOrMany::Many(v)) => v,
        Some(OneOrMany::One(x)) => vec![x],
    }
}

#[derive(Debug, Deserialize)]
struct Probe {
    adapters: Option<OneOrMany<AdapterRow>>,
    /// The `Profile` of every enabled inbound Allow rule for this engine, as Windows prints it
    /// ("Any", "Public", "Private, Public", ...).
    rules: Option<OneOrMany<String>>,
    /// The same of every enabled inbound Block rule for this engine's program and TCP.
    #[serde(default)]
    blocks: Option<OneOrMany<String>>,
    #[serde(default)]
    firewall: BTreeMap<String, bool>,
}

/// Whether `a` and `b` are on one IPv4 subnet of `prefix` bits.
fn same_subnet(a: Ipv4Addr, b: Ipv4Addr, prefix: u32) -> bool {
    if prefix == 0 || prefix > 32 {
        return false;
    }
    let mask = u32::MAX << (32 - prefix);
    u32::from(a) & mask == u32::from(b) & mask
}

/// Whether a rule's `Profile` text covers `profile` ("Any" covers all).
fn rule_covers(rule_profile: &str, profile: &str) -> bool {
    rule_profile
        .split(',')
        .map(|p| p.trim().to_ascii_lowercase())
        .any(|p| p == "any" || p == "all" || p == profile.to_ascii_lowercase())
}

/// Reads the probe's JSON into a diagnosis for the adapter that shares a subnet with `console`.
/// `None` when the answer is unreadable or no adapter shares the console's subnet (a routed
/// console: nothing to say about a cable).
pub(crate) fn parse_probe(json: &str, console: Ipv4Addr) -> Option<NetDiag> {
    let probe: Probe = serde_json::from_str(json.trim().trim_start_matches('\u{feff}')).ok()?;
    let rows = flat(probe.adapters);
    let row = rows
        .iter()
        .filter(|r| !r.alias.is_empty())
        .filter_map(|r| Some((r, r.ip.parse::<Ipv4Addr>().ok()?)))
        // the most specific match: a /24 to the console beats a /8 that happens to contain it
        .filter(|(r, ip)| *ip != console && same_subnet(*ip, console, r.prefix))
        .max_by_key(|(r, _)| r.prefix)?
        .0;
    let category = NetCategory::from_windows(&row.category);
    let profile = category.profile();
    let rules = flat(probe.rules);
    let blocks = flat(probe.blocks);
    Some(NetDiag {
        adapter: row.alias.clone(),
        local_ip: row.ip.clone(),
        category,
        firewall_enabled: profile.and_then(|p| probe.firewall.get(p).copied()),
        allowed_by_rule: profile.map(|p| rules.iter().any(|r| rule_covers(r, p))),
        blocked_by_rule: profile.map(|p| blocks.iter().any(|r| rule_covers(r, p))),
    })
}

// ---- the Windows side -----------------------------------------------------------------------

/// Quotes `s` as a PowerShell single-quoted string.
pub(crate) fn ps_quote(s: &str) -> String {
    format!("'{}'", s.replace('\'', "''"))
}

/// The probe script: one JSON object with every local IPv4 address (adapter, prefix, category),
/// the profiles of the enabled inbound Allow rules for `exe` or for TCP `port` and of the Block
/// rules for `exe`'s TCP, and whether the firewall is on per profile.
pub(crate) fn probe_script(exe: &str, port: u16) -> String {
    format!(
        r#"$ErrorActionPreference = 'SilentlyContinue'
$exe = {exe}
$port = '{port}'
$adapters = @(Get-NetIPAddress -AddressFamily IPv4 | ForEach-Object {{
  $p = Get-NetConnectionProfile -InterfaceIndex $_.InterfaceIndex
  [pscustomobject]@{{ alias = [string]$_.InterfaceAlias; ip = [string]$_.IPAddress; prefix = [int]$_.PrefixLength; category = $(if ($p) {{ [string]$p.NetworkCategory }} else {{ '' }}) }}
}})
$allow = {{ $_.Direction -eq 'Inbound' -and [string]$_.Enabled -eq 'True' -and $_.Action -eq 'Allow' }}
$byProgram = @(Get-NetFirewallApplicationFilter -Program $exe | Get-NetFirewallRule | Where-Object $allow | ForEach-Object {{ [string]$_.Profile }})
$byPort = @(Get-NetFirewallPortFilter -Protocol TCP | Where-Object {{ $_.LocalPort -contains $port }} | Get-NetFirewallRule | Where-Object $allow | ForEach-Object {{ [string]$_.Profile }})
$blocks = @(Get-NetFirewallApplicationFilter -Program $exe | Get-NetFirewallRule | Where-Object {{ $_.Direction -eq 'Inbound' -and [string]$_.Enabled -eq 'True' -and $_.Action -eq 'Block' -and [string]($_ | Get-NetFirewallPortFilter).Protocol -in 'TCP', '6', 'Any' }} | ForEach-Object {{ [string]$_.Profile }})
$fw = @{{}}
foreach ($n in 'Domain', 'Private', 'Public') {{ $fw[$n] = ([string](Get-NetFirewallProfile -Name $n).Enabled -eq 'True') }}
[pscustomobject]@{{ adapters = $adapters; rules = @($byProgram + $byPort); blocks = $blocks; firewall = $fw }} | ConvertTo-Json -Depth 4 -Compress"#,
        exe = ps_quote(exe),
    )
}

/// The probe for Play Rooms' connection check (join_net/netcheck.rs): every enabled inbound rule
/// for `exe` with its action, profiles and protocol, whether the firewall is on per profile, and
/// the category of each network this computer is on. It only reads.
pub(crate) fn udp_probe_script(exe: &str) -> String {
    format!(
        r#"$ErrorActionPreference = 'SilentlyContinue'
$exe = {exe}
$rules = @(Get-NetFirewallApplicationFilter -Program $exe | Get-NetFirewallRule | Where-Object {{ $_.Direction -eq 'Inbound' -and [string]$_.Enabled -eq 'True' }} | ForEach-Object {{
  $pf = $_ | Get-NetFirewallPortFilter
  [pscustomobject]@{{ action = [string]$_.Action; profile = [string]$_.Profile; proto = [string]$pf.Protocol }}
}})
$fw = @{{}}
foreach ($n in 'Domain', 'Private', 'Public') {{ $fw[$n] = ([string](Get-NetFirewallProfile -Name $n).Enabled -eq 'True') }}
$cats = @(Get-NetConnectionProfile | ForEach-Object {{ [string]$_.NetworkCategory }})
[pscustomobject]@{{ rules = $rules; firewall = $fw; categories = $cats }} | ConvertTo-Json -Depth 4 -Compress"#,
        exe = ps_quote(exe),
    )
}

#[derive(Debug, Deserialize)]
struct UdpRule {
    #[serde(default)]
    action: String,
    #[serde(default)]
    profile: String,
    #[serde(default)]
    proto: String,
}

#[derive(Debug, Deserialize)]
struct UdpProbe {
    rules: Option<OneOrMany<UdpRule>>,
    #[serde(default)]
    firewall: BTreeMap<String, bool>,
    categories: Option<OneOrMany<String>>,
}

/// What Windows Firewall does with UDP coming in for this engine, on the networks the computer
/// is on now: `off` (the firewall is off for each of them), `blocked` (a Block rule for the
/// program covers one: what Windows writes when its "allow this app?" prompt is cancelled),
/// `no_rule` (on, and no rule lets the program in on one of them: Windows drops it), `allowed`,
/// or `unknown` (the answer cannot be read, or the computer is on no network).
pub(crate) fn parse_udp_probe(json: &str) -> &'static str {
    let Ok(probe) = serde_json::from_str::<UdpProbe>(json.trim().trim_start_matches('\u{feff}'))
    else {
        return "unknown";
    };
    let rules = flat(probe.rules);
    let mut profiles: Vec<&'static str> = flat(probe.categories)
        .iter()
        .filter_map(|c| NetCategory::from_windows(c).profile())
        .collect();
    profiles.sort();
    profiles.dedup();
    if profiles.is_empty() {
        return "unknown";
    }
    // A rule for every protocol, or for UDP (17).
    let udp = |r: &&UdpRule| {
        let p = r.proto.trim().to_ascii_lowercase();
        p.is_empty() || p == "any" || p == "udp" || p == "17"
    };
    let mut worst = "off";
    for p in profiles {
        if probe.firewall.get(p) == Some(&false) {
            continue;
        }
        let covering: Vec<&UdpRule> = rules
            .iter()
            .filter(udp)
            .filter(|r| rule_covers(&r.profile, p))
            .collect();
        let state = if covering
            .iter()
            .any(|r| r.action.eq_ignore_ascii_case("block"))
        {
            "blocked"
        } else if covering
            .iter()
            .any(|r| r.action.eq_ignore_ascii_case("allow"))
        {
            "allowed"
        } else {
            "no_rule"
        };
        // The worst network decides: blocked, then no rule, then allowed.
        let rank = |s: &str| match s {
            "blocked" => 3,
            "no_rule" => 2,
            "allowed" => 1,
            _ => 0,
        };
        if rank(state) > rank(worst) {
            worst = state;
        }
    }
    worst
}

/// Reads what Windows Firewall does with this engine's UDP (blocking: one PowerShell call, a
/// second or two). `None` when the read failed.
#[cfg(windows)]
pub(crate) fn udp_firewall_state() -> Option<&'static str> {
    let exe = std::env::current_exe().ok()?.to_string_lossy().into_owned();
    let (out, code) = win::powershell(&udp_probe_script(&exe), std::time::Duration::from_secs(7))?;
    (code == 0).then(|| parse_udp_probe(&out))
}

/// The `netsh` arguments of the rule "Allow ps5upload on `profile` networks": inbound TCP for
/// this engine's program only (not the whole firewall, not every program).
pub(crate) fn allow_rule_args(exe: &str, profile: &str) -> String {
    format!(
        "advfirewall firewall add rule name=\"ps5upload engine ({profile})\" dir=in action=allow program=\"{exe}\" profile={} protocol=TCP enable=yes",
        profile.to_ascii_lowercase()
    )
}

/// The script that runs `netsh` elevated (Windows' own consent prompt) and exits with its code.
pub(crate) fn elevate_script(exe: &str, profile: &str) -> String {
    format!(
        "$p = Start-Process -FilePath 'netsh.exe' -ArgumentList {} -Verb RunAs -Wait -PassThru; exit $p.ExitCode",
        ps_quote(&allow_rule_args(exe, profile))
    )
}

/// The profile names the engine will add a rule for. Anything else is refused.
pub fn allowed_profile(p: &str) -> Option<&'static str> {
    match p.trim().to_ascii_lowercase().as_str() {
        "public" => Some("Public"),
        "private" => Some("Private"),
        _ => None,
    }
}

/// Which Settings page lists the adapter's network profile.
pub(crate) fn settings_uri(adapter: &str) -> &'static str {
    let a = adapter.to_ascii_lowercase();
    if a.contains("wi-fi") || a.contains("wifi") || a.contains("wireless") || a.contains("wlan") {
        "ms-settings:network-wifi"
    } else {
        "ms-settings:network-ethernet"
    }
}

#[cfg(windows)]
pub(crate) mod win {
    use std::os::windows::process::CommandExt;
    use std::process::{Command, Stdio};
    use std::time::{Duration, Instant};

    /// No console window flashes when the engine runs under the GUI shell.
    const CREATE_NO_WINDOW: u32 = 0x0800_0000;

    /// Runs `script` in Windows PowerShell and returns its stdout and exit code; `None` when it
    /// cannot start or does not finish within `limit`.
    pub(crate) fn powershell(script: &str, limit: Duration) -> Option<(String, i32)> {
        let mut child = Command::new("powershell.exe")
            // In plain text: a hidden PowerShell with `-EncodedCommand` and `-ExecutionPolicy Bypass`
            // is what malware does, and an antivirus that watches behaviour may stop the app for it
            // (#1359). Neither is needed: Windows' own modules load under the default policy, and
            // the quotes in the scripts get through as std escapes them (scripts/win-powershell.test.mjs
            // runs the same on Windows).
            .args(["-NoProfile", "-NonInteractive", "-Command", script])
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .creation_flags(CREATE_NO_WINDOW)
            .spawn()
            .ok()?;
        let started = Instant::now();
        loop {
            match child.try_wait().ok()? {
                Some(status) => {
                    let mut out = String::new();
                    if let Some(mut s) = child.stdout.take() {
                        use std::io::Read;
                        let _ = s.read_to_string(&mut out);
                    }
                    return Some((out, status.code().unwrap_or(-1)));
                }
                None if started.elapsed() > limit => {
                    let _ = child.kill();
                    let _ = child.wait();
                    return None;
                }
                None => std::thread::sleep(Duration::from_millis(50)),
            }
        }
    }

    pub(super) fn open(uri: &str) -> bool {
        Command::new("explorer.exe")
            .arg(uri)
            .creation_flags(CREATE_NO_WINDOW)
            .spawn()
            .is_ok()
    }
}

/// Diagnoses the link to `console` (an IPv4 address). Blocking: it runs PowerShell, a second or
/// two; call it from a blocking task and only once something has already failed. `None` off
/// Windows, for a console that is not IPv4 or not on a local subnet, or when the read failed.
#[cfg(windows)]
pub fn diagnose(console: &str, engine_port: u16) -> Option<NetDiag> {
    let console: Ipv4Addr = console.trim().parse().ok()?;
    let exe = std::env::current_exe().ok()?.to_string_lossy().into_owned();
    let (out, code) = win::powershell(
        &probe_script(&exe, engine_port),
        std::time::Duration::from_secs(12),
    )?;
    if code != 0 {
        return None;
    }
    parse_probe(&out, console)
}

#[cfg(not(windows))]
pub fn diagnose(_console: &str, _engine_port: u16) -> Option<NetDiag> {
    None
}

/// Opens Windows Settings at the network page for `adapter`. The person changes the category;
/// nothing is changed here.
#[cfg(windows)]
pub fn open_network_settings(adapter: &str) -> Result<(), String> {
    if win::open(settings_uri(adapter)) {
        Ok(())
    } else {
        Err("could not open Windows Settings".into())
    }
}

#[cfg(not(windows))]
pub fn open_network_settings(_adapter: &str) -> Result<(), String> {
    Err("this computer is not running Windows".into())
}

/// Adds the inbound rule through an elevated `netsh` (Windows' consent prompt appears; declining
/// it is an `Err`). Only ever called after the person confirmed in the UI.
#[cfg(windows)]
pub fn allow_on_profile(profile: &str) -> Result<(), String> {
    let profile = allowed_profile(profile).ok_or("unknown network profile")?;
    let exe = std::env::current_exe()
        .map_err(|e| e.to_string())?
        .to_string_lossy()
        .into_owned();
    match win::powershell(
        &elevate_script(&exe, profile),
        // the prompt waits for a person
        std::time::Duration::from_secs(120),
    ) {
        Some((_, 0)) => Ok(()),
        Some((_, _)) => {
            Err("the firewall rule was not added (the prompt was declined, or netsh failed)".into())
        }
        None => Err("Windows did not answer in time".into()),
    }
}

#[cfg(not(windows))]
pub fn allow_on_profile(_profile: &str) -> Result<(), String> {
    Err("this computer is not running Windows".into())
}

#[cfg(test)]
mod tests {
    use super::*;

    const CONSOLE: Ipv4Addr = Ipv4Addr::new(192, 168, 88, 2);

    fn probe(adapters: &str, rules: &str, fw: &str) -> String {
        format!(r#"{{"adapters":{adapters},"rules":{rules},"firewall":{fw}}}"#)
    }

    const WIFI: &str = r#"{"alias":"Wi-Fi","ip":"192.168.1.20","prefix":24,"category":"Private"}"#;
    const CABLE_PUBLIC: &str =
        r#"{"alias":"Ethernet 3","ip":"192.168.88.1","prefix":24,"category":"Public"}"#;
    const FW_ON: &str = r#"{"Domain":true,"Private":true,"Public":true}"#;

    #[test]
    fn the_cable_on_the_consoles_subnet_is_named_with_its_category() {
        let j = probe(&format!("[{WIFI},{CABLE_PUBLIC}]"), r#"["Private"]"#, FW_ON);
        let d = parse_probe(&j, CONSOLE).unwrap();
        assert_eq!(d.adapter, "Ethernet 3");
        assert_eq!(d.local_ip, "192.168.88.1");
        assert_eq!(d.category, NetCategory::Public);
        assert_eq!(d.allowed_by_rule, Some(false), "the rule is Private only");
        assert_eq!(d.firewall_enabled, Some(true));
        assert!(d.blocked_by_category());
        let e = d.explain().unwrap();
        assert!(
            e.contains("Ethernet 3") && e.contains("192.168.88.1"),
            "{e}"
        );
        assert!(e.contains("Public network"), "{e}");
        assert!(e.contains("Make this network Private"), "{e}");
        assert!(e.contains("allow ps5upload on Public networks"), "{e}");
    }

    #[test]
    fn powershell_writes_a_single_item_as_a_bare_object_and_nothing_as_null() {
        let j = probe(CABLE_PUBLIC, "null", FW_ON);
        let d = parse_probe(&j, CONSOLE).unwrap();
        assert_eq!(d.allowed_by_rule, Some(false));
        let j = probe(CABLE_PUBLIC, r#""Any""#, FW_ON);
        assert_eq!(
            parse_probe(&j, CONSOLE).unwrap().allowed_by_rule,
            Some(true)
        );
        // a byte-order mark from a redirected console is tolerated
        let j = format!("\u{feff}{}", probe(CABLE_PUBLIC, "[]", FW_ON));
        assert!(parse_probe(&j, CONSOLE).is_some());
    }

    #[test]
    fn a_rule_covers_the_profiles_windows_lists() {
        assert!(rule_covers("Any", "Public"));
        assert!(rule_covers("Private, Public", "Public"));
        assert!(rule_covers("public", "Public"));
        assert!(!rule_covers("Private", "Public"));
        assert!(!rule_covers("Domain, Private", "Public"));
    }

    #[test]
    fn a_firewall_that_is_off_for_the_profile_is_not_blamed() {
        let j = probe(
            CABLE_PUBLIC,
            "[]",
            r#"{"Domain":true,"Private":true,"Public":false}"#,
        );
        let d = parse_probe(&j, CONSOLE).unwrap();
        assert!(!d.blocked_by_category());
        let e = d.explain().unwrap();
        assert!(e.contains("off for Public networks"), "{e}");
        assert!(e.contains("third-party firewall"), "{e}");
        assert!(!e.contains("Make this network Private"), "{e}");
    }

    #[test]
    fn a_private_network_with_no_rule_offers_the_rule_and_not_the_category_change() {
        let j = probe(
            r#"{"alias":"Ethernet","ip":"192.168.88.1","prefix":24,"category":"Private"}"#,
            "[]",
            FW_ON,
        );
        let d = parse_probe(&j, CONSOLE).unwrap();
        assert!(!d.blocked_by_category());
        let e = d.explain().unwrap();
        assert!(e.contains("Private network"), "{e}");
        assert!(e.contains("Allow ps5upload on Private networks"), "{e}");
    }

    #[test]
    fn a_private_network_with_a_rule_points_elsewhere() {
        let j = probe(
            r#"{"alias":"Ethernet","ip":"192.168.88.1","prefix":24,"category":"Private"}"#,
            r#"["Private"]"#,
            FW_ON,
        );
        let e = parse_probe(&j, CONSOLE).unwrap().explain().unwrap();
        assert!(e.contains("allows ps5upload on it"), "{e}");
    }

    /// Who presses Cancel at Windows' "allow this app?" gets a Block rule, against which one more
    /// Allow rule does nothing.
    #[test]
    fn a_block_rule_wins_over_an_allow_and_is_named_as_the_thing_to_change() {
        let private =
            r#"{"alias":"Ethernet","ip":"192.168.88.1","prefix":24,"category":"Private"}"#;
        let with = |adapter: &str, rules: &str, blocks: &str| {
            let j = format!(
                r#"{{"adapters":{adapter},"rules":{rules},"blocks":{blocks},"firewall":{FW_ON}}}"#
            );
            parse_probe(&j, CONSOLE).unwrap()
        };
        let d = with(private, r#"["Private"]"#, r#""Private""#);
        assert_eq!(d.blocked_by_rule, Some(true));
        let e = d.explain().unwrap();
        assert!(e.contains("blocks ps5upload on Private networks"), "{e}");
        assert!(e.contains("Allow an app through firewall"), "{e}");
        assert!(!e.contains("third-party"), "{e}");
        let d = with(CABLE_PUBLIC, "null", r#"["Public"]"#);
        assert!(d.blocked_by_category());
        assert!(d.explain().unwrap().contains("make this network Private"));
        // A Block rule for another kind of network says nothing about this one.
        let d = with(private, r#"["Private"]"#, r#"["Public"]"#);
        assert_eq!(d.blocked_by_rule, Some(false));
        assert!(d.explain().unwrap().contains("allows ps5upload on it"));
    }

    #[test]
    fn the_most_specific_subnet_wins_and_a_routed_console_has_no_adapter() {
        let wide = r#"{"alias":"VPN","ip":"192.168.0.9","prefix":16,"category":"Public"}"#;
        let j = probe(&format!("[{wide},{CABLE_PUBLIC}]"), "[]", FW_ON);
        assert_eq!(parse_probe(&j, CONSOLE).unwrap().adapter, "Ethernet 3");
        let far = probe(WIFI, "[]", FW_ON);
        assert!(parse_probe(&far, CONSOLE).is_none());
        assert!(parse_probe("not json", CONSOLE).is_none());
    }

    #[test]
    fn an_unidentified_category_says_nothing_rather_than_guess() {
        let j = probe(
            r#"{"alias":"Ethernet","ip":"192.168.88.1","prefix":24,"category":""}"#,
            "[]",
            FW_ON,
        );
        let d = parse_probe(&j, CONSOLE).unwrap();
        assert_eq!(d.category, NetCategory::Unknown);
        assert!(d.explain().is_none());
        assert!(!d.blocked_by_category());
        // PowerShell 5.1 writes the enum as a number when it is not cast to a string
        assert_eq!(NetCategory::from_windows("0"), NetCategory::Public);
        assert_eq!(
            NetCategory::from_windows("DomainAuthenticated"),
            NetCategory::Domain
        );
    }

    #[test]
    fn the_subnet_arithmetic_is_exact() {
        let a = Ipv4Addr::new(192, 168, 88, 1);
        assert!(same_subnet(a, CONSOLE, 24));
        assert!(!same_subnet(a, Ipv4Addr::new(192, 168, 89, 2), 24));
        assert!(same_subnet(a, Ipv4Addr::new(192, 168, 89, 2), 16));
        assert!(!same_subnet(a, CONSOLE, 0));
        assert!(!same_subnet(a, CONSOLE, 33));
        assert!(same_subnet(a, a, 32));
    }

    #[test]
    fn quoting_survives_an_apostrophe_in_the_path() {
        assert_eq!(
            ps_quote(r"C:\Users\O'Neil\x.exe"),
            r"'C:\Users\O''Neil\x.exe'"
        );
        let s = probe_script(r"C:\Users\O'Neil\ps5upload-engine.exe", 19113);
        assert!(
            s.contains(r"$exe = 'C:\Users\O''Neil\ps5upload-engine.exe'"),
            "{s}"
        );
        assert!(s.contains("$port = '19113'"));
    }

    #[test]
    fn the_rule_is_for_this_program_and_one_profile_only() {
        let a = allow_rule_args(r"C:\App\ps5upload-engine.exe", "Public");
        assert!(
            a.contains(r#"program="C:\App\ps5upload-engine.exe""#),
            "{a}"
        );
        assert!(a.contains("profile=public") && a.contains("dir=in") && a.contains("action=allow"));
        assert!(a.contains("protocol=TCP"));
        assert!(
            !a.contains("profile=any") && !a.contains("profile=public,"),
            "{a}"
        );
        let e = elevate_script(r"C:\App\ps5upload-engine.exe", "Public");
        assert!(e.contains("-Verb RunAs") && e.contains("-Wait") && e.contains("exit $p.ExitCode"));
    }

    #[test]
    fn only_public_and_private_may_be_allowed() {
        assert_eq!(allowed_profile("public"), Some("Public"));
        assert_eq!(allowed_profile(" Private "), Some("Private"));
        assert_eq!(allowed_profile("any"), None);
        assert_eq!(allowed_profile("Public,Private"), None);
        assert_eq!(allowed_profile("public\" & calc"), None);
    }

    #[test]
    fn settings_opens_at_the_adapters_page() {
        assert_eq!(settings_uri("Wi-Fi"), "ms-settings:network-wifi");
        assert_eq!(settings_uri("Ethernet 3"), "ms-settings:network-ethernet");
    }

    /// Play Rooms' connection check: what the firewall does with the engine's UDP on the networks
    /// the computer is on.
    #[test]
    fn the_udp_probe_reads_allowed_blocked_no_rule_and_off() {
        let probe = |rules: &str, fw: &str, cats: &str| {
            parse_udp_probe(&format!(
                r#"{{"rules":{rules},"firewall":{fw},"categories":{cats}}}"#
            ))
        };
        let on = r#"{"Domain":true,"Private":true,"Public":true}"#;
        // Windows' own prompt, allowed on Private: a rule for UDP and one for TCP.
        let allowed = r#"[{"action":"Allow","profile":"Private","proto":"UDP"},{"action":"Allow","profile":"Private","proto":"TCP"}]"#;
        assert_eq!(probe(allowed, on, r#"["Private"]"#), "allowed");
        // The same rules on a Public network let nothing in.
        assert_eq!(probe(allowed, on, r#""Public""#), "no_rule");
        // On both a Private and a Public network: the worse one decides.
        assert_eq!(probe(allowed, on, r#"["Private","Public"]"#), "no_rule");
        // The prompt was cancelled: Windows wrote Block rules, which win over an Allow.
        let blocked = r#"[{"action":"Block","profile":"Public","proto":"UDP"},{"action":"Allow","profile":"Any","proto":"Any"}]"#;
        assert_eq!(probe(blocked, on, r#"["Public"]"#), "blocked");
        assert_eq!(probe(blocked, on, r#"["Private"]"#), "allowed");
        // A rule for TCP only says nothing about UDP.
        let tcp = r#"{"action":"Allow","profile":"Any","proto":"TCP"}"#;
        assert_eq!(probe(tcp, on, r#"["Private"]"#), "no_rule");
        // No rule at all (a single object and `null` are how PowerShell prints one and none).
        assert_eq!(probe("null", on, r#"["Private"]"#), "no_rule");
        // The firewall is off for the network the computer is on.
        let off = r#"{"Domain":true,"Private":false,"Public":true}"#;
        assert_eq!(probe("null", off, r#"["Private"]"#), "off");
        assert_eq!(probe("null", off, r#"["Private","Public"]"#), "no_rule");
        // On no network, or an answer that is not one: nothing is claimed.
        assert_eq!(probe(allowed, on, "null"), "unknown");
        assert_eq!(parse_udp_probe("not json"), "unknown");
        assert_eq!(parse_udp_probe(""), "unknown");
        // The script only reads: it names no command that changes a rule.
        let script = udp_probe_script(r"C:\Users\it's me\ps5upload-engine.exe");
        assert!(script.contains("'C:\\Users\\it''s me\\ps5upload-engine.exe'"));
        for word in ["New-", "Set-", "Remove-", "netsh", "Enable-", "Disable-"] {
            assert!(!script.contains(word), "{word}");
        }
    }

    #[cfg(not(windows))]
    #[test]
    fn off_windows_there_is_no_diagnosis_and_no_fix() {
        assert!(diagnose("192.168.88.2", 19113).is_none());
        assert!(open_network_settings("Ethernet").is_err());
        assert!(allow_on_profile("Public").is_err());
    }
}
