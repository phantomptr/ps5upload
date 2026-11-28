//! Lightweight self-update: check + download + reveal.
//!
//! Deliberately NOT using tauri-plugin-updater / NSIS / ed25519 signing.
//! The whole flow is:
//!
//!   1. `update_check` fetches `latest.json` from the GitHub Releases
//!      endpoint and reports version/notes/asset-url to the renderer.
//!   2. If the renderer decides to update, it calls `update_download`
//!      which streams the platform-appropriate archive into the app's own
//!      updates folder (`update_files`; since 10.5.1, #611), checked against
//!      the manifest's SHA-256. An already-downloaded file that matches is
//!      reused, not downloaded again, and a transfer that was cut off carries
//!      on where it stopped (`update_fetch`).
//!   3. Where this copy can replace itself (`self_install`), "Install and
//!      restart" does; the next launch deletes the download. Otherwise the
//!      download goes to the user's Downloads folder, which opens, and the
//!      user installs it by hand.
//!
//! Manifest shape (written by `scripts/gen-updater-manifest.py`):
//!
//!   {
//!     "version": "2.2.0",
//!     "notes": "…",
//!     "pub_date": "2026-05-01T00:00:00Z",
//!     "assets": {
//!       "darwin-aarch64": "https://.../PS5Upload-2.2.0-mac-arm64.dmg",
//!       "darwin-x86_64":  "https://.../PS5Upload-2.2.0-mac-x64.dmg",
//!       "windows-x86_64": "https://.../PS5Upload-2.2.0-win-x64.zip",
//!       "windows-aarch64":"https://.../PS5Upload-2.2.0-win-arm64.zip",
//!       "linux-x86_64":   "https://.../PS5Upload-2.2.0-linux-x64.zip",
//!       "linux-aarch64":  "https://.../PS5Upload-2.2.0-linux-arm64.zip",
//!       "android":        "https://.../PS5Upload-2.2.0-android.apk",
//!       "android-armv7":  "https://.../PS5Upload-2.2.0-android-armv7.apk"
//!     },
//!     "sha256": { "darwin-aarch64": "<64 hex>", … }
//!   }
//!
//! `sha256` (since 10.2) has the same keys as `assets`; `update_download` checks the file
//! against it before the update is offered for install, and deletes a file that does not
//! match. The URL and the hash are the ones `update_check` read from the manifest itself, not
//! what the renderer hands back; a file the manifest publishes no hash for is not downloaded,
//! and an install starts only a file that matched its hash and still does.
//!
//! Missing platforms → the renderer reports "up to date" to users on
//! that arch (same as if no new version exists for them).

use std::path::{Path, PathBuf};
use std::sync::Mutex;

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter, Manager};

use super::shell_error::{code_only, coded};

/// Where to fetch the manifest. Stable URL — GitHub redirects
/// `/releases/latest/download/<asset>` to the actual release's asset.
/// Overridable via env var so we can point at a staging release for QA.
const DEFAULT_MANIFEST_URL: &str =
    "https://github.com/phantomptr/ps5upload/releases/latest/download/latest.json";

/// Newest release INCLUDING pre-releases. The API lists newest-first and omits
/// drafts, so the first entry is what the pre-release channel wants.
const PRERELEASE_LIST_URL: &str =
    "https://api.github.com/repos/phantomptr/ps5upload/releases?per_page=10";

/// Which releases the updater is willing to offer.
///
/// Every release is published as a pre-release and promoted to a full release
/// by hand once it has been checked on real hardware (see publish.yml), so
/// "stable" means "a human has signed this off" rather than merely "newest".
/// Stable is the default; opting into pre-releases is a deliberate choice made
/// in Settings.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum UpdateChannel {
    Stable,
    Prerelease,
}

impl UpdateChannel {
    fn from_opt(raw: Option<&str>) -> Self {
        match raw.map(str::trim) {
            Some("prerelease") | Some("pre") | Some("beta") => Self::Prerelease,
            // Anything else — absent, empty, unrecognised — is stable. An
            // unknown value must never silently opt someone into pre-releases.
            _ => Self::Stable,
        }
    }
}

/// Result of a check. Flat shape so the renderer doesn't have to
/// pattern-match a tagged union. `download_url` is non-empty only when
/// `available == true` AND a bundle was published for the caller's
/// platform — that distinguishes "no update" from "update exists but
/// not for your arch yet." The renderer hides the Download button when
/// `download_url` is empty.
#[derive(Serialize)]
pub struct UpdateCheck {
    pub available: bool,
    pub current_version: String,
    pub latest_version: String,
    pub notes: String,
    pub pub_date: String,
    /// Empty string when this platform isn't represented in the
    /// release manifest (e.g., we only shipped mac + windows today,
    /// the user's on linux-arm64). Non-empty when the Download button
    /// has a target.
    pub download_url: String,
    /// Suggested on-disk filename (the last path segment of
    /// `download_url`). Used by `update_download` to pick the local
    /// save path in ~/Downloads.
    pub download_filename: String,
    /// Lowercase hex SHA-256 the manifest publishes for `download_url`, or empty when it
    /// publishes none (releases before 10.2). Handed back to `update_download`.
    pub sha256: String,
}

#[derive(Deserialize)]
struct Manifest {
    version: String,
    #[serde(default)]
    notes: String,
    #[serde(default)]
    pub_date: String,
    #[serde(default)]
    assets: std::collections::HashMap<String, String>,
    /// Same keys as `assets`. Absent before 10.2.
    #[serde(default)]
    sha256: std::collections::HashMap<String, String>,
}

/// The asset this copy should download: its URL and the manifest's SHA-256 for it (empty
/// when there is none). `keys` is `preferred_asset_keys()`, most specific first.
fn pick_asset(manifest: &Manifest, keys: &[String]) -> (String, String) {
    keys.iter()
        .find_map(|k| {
            manifest.assets.get(k).map(|url| {
                let sha = manifest.sha256.get(k).cloned().unwrap_or_default();
                (url.clone(), sha)
            })
        })
        .unwrap_or_default()
}

/// The checksum `update_download` was handed: None when the manifest had none, the
/// lowercase hex when it is well formed. A malformed one is an error, not "unchecked": a
/// manifest that tries to publish a hash and gets it wrong must not be waved through.
fn expected_sha256(raw: Option<&str>) -> Result<Option<String>, String> {
    let raw = raw.map(str::trim).unwrap_or("");
    if raw.is_empty() {
        return Ok(None);
    }
    if raw.len() == 64 && raw.chars().all(|c| c.is_ascii_hexdigit()) {
        Ok(Some(raw.to_ascii_lowercase()))
    } else {
        Err(coded(
            "update_bad_checksum",
            serde_json::json!({ "value": raw }),
        ))
    }
}

// ── what a check offered, and what a download checked ───────────────────

/// The release files `update_check` offered in this run, newest last: URL and the manifest's
/// SHA-256 for it (empty when it publishes none). The renderer hands the URL and the hash back
/// to `update_download`; taken at its word, a page script could point the updater at any file
/// on a pinned host (any GitHub release of anyone) with a hash to match, and have it installed.
static OFFERED: Mutex<Vec<(String, String)>> = Mutex::new(Vec::new());

/// How many offers (and checked downloads) are kept: a check per channel, again after a while.
const OFFERS_KEPT: usize = 8;

fn remember_offer(url: &str, sha256: &str) {
    if url.is_empty() {
        return;
    }
    let mut offered = OFFERED.lock().unwrap_or_else(|e| e.into_inner());
    offered.retain(|(u, _)| u != url);
    offered.push((url.to_string(), sha256.to_string()));
    let over = offered.len().saturating_sub(OFFERS_KEPT);
    offered.drain(..over);
}

/// The SHA-256 a download of `url` must match: the one the release published for the file a
/// check offered. Refused: a URL no check offered (`update_unsafe_url`), a file the release
/// gives no checksum for (`update_no_checksum`; every release since 10.2 has one), a checksum
/// that is not one (`update_bad_checksum`).
pub(crate) fn offered_sha256(url: &str) -> Result<String, String> {
    let sha = OFFERED
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .iter()
        .rev()
        .find(|(u, _)| u == url)
        .map(|(_, sha)| sha.clone())
        .ok_or_else(|| coded("update_unsafe_url", serde_json::json!({ "url": url })))?;
    expected_sha256(Some(&sha))?
        .ok_or_else(|| coded("update_no_checksum", serde_json::json!({ "url": url })))
}

/// The file name a download of `url` is saved under: the last part of the URL, as
/// `update_check` gives it.
pub(crate) fn offered_file_name(url: &str) -> &str {
    url.rsplit('/').next().unwrap_or("")
}

/// Downloads that matched their release's SHA-256 in this run: path and hash. An install starts
/// only one of these, hashed again first ([`check_verified`]).
static VERIFIED: Mutex<Vec<(PathBuf, String)>> = Mutex::new(Vec::new());

pub(crate) fn remember_verified(path: &Path, sha256: &str) {
    let mut verified = VERIFIED.lock().unwrap_or_else(|e| e.into_inner());
    verified.retain(|(p, _)| p != path);
    verified.push((path.to_path_buf(), sha256.to_string()));
    let over = verified.len().saturating_sub(OFFERS_KEPT);
    verified.drain(..over);
}

/// Ok when `path` is a download that matched its release's SHA-256 and still does: what an
/// install may start. Reads the whole file, so not on an async worker.
pub(crate) fn check_verified(path: &Path) -> Result<(), String> {
    let want = VERIFIED
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .iter()
        .rev()
        .find(|(p, _)| p == path)
        .map(|(_, sha)| sha.clone())
        .ok_or_else(|| format!("{} was not checked against its release", path.display()))?;
    let got = super::update_fetch::sha256_file(path).map_err(|e| {
        coded(
            "update_disk",
            serde_json::json!({ "detail": format!("{}: {e}", path.display()) }),
        )
    })?;
    if got != want {
        return Err(coded(
            "update_checksum",
            serde_json::json!({ "expected": want, "actual": got }),
        ));
    }
    Ok(())
}

/// Platform key used in the manifest. Matches the format tauri-plugin-
/// updater historically uses, which keeps the `scripts/gen-updater-
/// manifest.py` output compatible with either consumer. This function
/// is the single source of truth for which of our supported (os, arch)
/// combinations we're running under.
fn current_platform_key() -> &'static str {
    // The cfg-gated returns compile down to a single string constant
    // per target — zero runtime cost.
    #[cfg(all(target_os = "macos", target_arch = "aarch64"))]
    {
        return "darwin-aarch64";
    }
    #[cfg(all(target_os = "macos", target_arch = "x86_64"))]
    {
        return "darwin-x86_64";
    }
    #[cfg(all(target_os = "windows", target_arch = "x86_64"))]
    {
        return "windows-x86_64";
    }
    #[cfg(all(target_os = "windows", target_arch = "aarch64"))]
    {
        return "windows-aarch64";
    }
    #[cfg(all(target_os = "linux", target_arch = "x86_64"))]
    {
        return "linux-x86_64";
    }
    #[cfg(all(target_os = "linux", target_arch = "aarch64"))]
    {
        return "linux-aarch64";
    }
    // Android ships one APK per ABI (publish.yml, --split-per-abi): arm64 as
    // `PS5Upload-<ver>-android.apk` under "android", 32-bit ARM as
    // `-android-armv7.apk` under "android-armv7". Keep in sync with
    // `scripts/gen-updater-manifest.py`.
    #[cfg(all(target_os = "android", target_arch = "arm"))]
    {
        return "android-armv7";
    }
    #[cfg(all(target_os = "android", not(target_arch = "arm")))]
    {
        return "android";
    }
    // iPhone: the unsigned .ipa (arm64 only), which the person sideloads again with their tool.
    // Keep in sync with the `-ios-unsigned.ipa` pattern in scripts/gen-updater-manifest.py.
    #[cfg(target_os = "ios")]
    {
        return "ios";
    }
    #[allow(unreachable_code)]
    {
        "unknown"
    }
}

/// How this Linux copy was installed, if we can tell: `"rpm"`, `"deb"`,
/// or `None` for a portable/unpacked copy.
///
/// We publish `.deb`, `.rpm` AND `.zip` for Linux, but the updater only
/// ever offered the `.zip`. Someone who installed the RPM was told to
/// download a tarball — they cannot `dnf update` it, and unpacking it
/// leaves a second copy alongside the packaged one. A user asked for this
/// directly.
///
/// The authoritative signal is the package database, not the distro: ask
/// which package owns our own executable. A user can perfectly well run
/// the portable zip on Fedora, so keying off `/etc/os-release` would
/// hand them an RPM they never installed. If neither package manager
/// claims the file, it is portable and the plain key is right.
#[cfg(target_os = "linux")]
pub(crate) fn linux_package_kind() -> Option<&'static str> {
    // Asked once: `dpkg -S` reads every package's file list (a good part of a second), and how
    // this copy was installed cannot change while it runs.
    static KIND: std::sync::OnceLock<Option<&'static str>> = std::sync::OnceLock::new();
    *KIND.get_or_init(ask_package_database)
}

#[cfg(target_os = "linux")]
fn ask_package_database() -> Option<&'static str> {
    fn owns(tool: &str, args: &[&str]) -> bool {
        std::process::Command::new(tool)
            .args(args)
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .status()
            .map(|st| st.success())
            .unwrap_or(false)
    }
    // Resolve symlinks: /usr/bin/ps5upload may point into /opt, and the
    // package database knows the real path.
    let exe = std::env::current_exe().ok()?;
    let exe = std::fs::canonicalize(&exe).unwrap_or(exe);
    let exe = exe.to_str()?;
    if owns("rpm", &["-qf", exe]) {
        return Some("rpm");
    }
    if owns("dpkg", &["-S", exe]) {
        return Some("deb");
    }
    None
}

/// Whether this Windows copy came from the setup installer. Tauri's NSIS
/// installer puts `uninstall.exe` beside the app; the portable zip has none.
/// An installed copy was being offered the portable zip, so "updating" left a
/// second, unmanaged copy in Downloads (a user report).
#[cfg(target_os = "windows")]
fn windows_installed() -> bool {
    std::env::current_exe()
        .ok()
        .and_then(|exe| exe.parent().map(|d| d.join("uninstall.exe")))
        .is_some_and(|u| u.is_file())
}

/// Manifest keys to try, most specific first.
///
/// On Linux a packaged install prefers its own format (`linux-x86_64-rpm`)
/// and falls back to the portable `.zip` key when the release predates
/// those entries — so an older manifest still updates rather than
/// reporting "no build for your platform".
fn preferred_asset_keys() -> Vec<String> {
    let base = current_platform_key();
    #[cfg(target_os = "linux")]
    {
        if let Some(kind) = linux_package_kind() {
            return vec![format!("{base}-{kind}"), base.to_string()];
        }
    }
    // An installed Windows copy wants the installer; a release that predates
    // the `-setup` entries still offers the zip rather than nothing.
    #[cfg(target_os = "windows")]
    {
        if windows_installed() {
            return vec![format!("{base}-setup"), base.to_string()];
        }
    }
    // Android: the APK for this device's ABI (a 32-bit copy on a 64-bit phone
    // moves to arm64), the running build's key as the fallback.
    #[cfg(target_os = "android")]
    let keys =
        super::update_android::asset_keys_for_abis(&super::update_android::device_abilist(), base);
    #[cfg(not(target_os = "android"))]
    let keys = vec![base.to_string()];
    keys
}

/// Minimal semver-ish comparison. Splits MAJOR.MINOR.PATCH numerics and
/// honours pre-release suffix order per semver: a pre-release version
/// (`2.2.0-rc1`) is LESS THAN the GA of the same numeric (`2.2.0`).
/// Without that, a user on `2.2.0-rc1` would never see `2.2.0` GA as
/// "available", which silently strands them on the rc.
///
/// Two pre-releases of the same numeric are ordered by their suffix:
/// text by text and number by number (`rc2` < `rc10`, `beta` < `rc`).
/// A leading `v` (`v2.2.0`, as in a tag name) is ignored.
///
/// Build metadata after `+` is ignored entirely (semver rule).
/// Returns true iff `latest` is strictly greater than `current`.
pub(crate) fn is_newer(current: &str, latest: &str) -> bool {
    use std::cmp::Ordering;

    /// One run of a pre-release suffix: digits as a number, anything else as text.
    #[derive(PartialEq, Eq, PartialOrd, Ord)]
    enum Tok {
        // Declared first so a number sorts before text, as semver has it.
        Num(u64),
        Text(String),
    }
    /// `rc10` → [Text("rc"), Num(10)]; `beta.2` → [Text("beta"), Num(2)]. Separators dropped.
    fn pre_tokens(pre: &str) -> Vec<Tok> {
        let mut out = Vec::new();
        let mut run = String::new();
        let mut run_digits = false;
        let mut flush = |run: &mut String, digits: bool| {
            if run.is_empty() {
                return;
            }
            out.push(if digits {
                Tok::Num(run.parse::<u64>().unwrap_or(u64::MAX))
            } else {
                Tok::Text(run.to_ascii_lowercase())
            });
            run.clear();
        };
        for ch in pre.chars() {
            if ch == '.' || ch == '-' || ch == '_' {
                flush(&mut run, run_digits);
                continue;
            }
            let d = ch.is_ascii_digit();
            if d != run_digits {
                flush(&mut run, run_digits);
                run_digits = d;
            }
            run.push(ch);
        }
        flush(&mut run, run_digits);
        out
    }
    /// Returns (numeric_parts, pre-release suffix if any). `2.2.0-rc1` →
    /// (`[2,2,0]`, Some("rc1")). `2.2.0+sha.abc` → (`[2,2,0]`, None).
    /// `v2.2.0-rc1+sha.abc` → (`[2,2,0]`, Some("rc1")).
    fn parts(s: &str) -> (Vec<u64>, Option<&str>) {
        let s = s.trim();
        let s = s.strip_prefix(['v', 'V']).unwrap_or(s);
        // Strip build-metadata first (`+...`), THEN check for `-`
        // pre-release. Order matters: `2.2.0+rc1` is build-metadata
        // (no pre-release) while `2.2.0-rc1` is a pre-release.
        let no_build = s.split('+').next().unwrap_or(s);
        let mut split = no_build.splitn(2, '-');
        let core = split.next().unwrap_or("");
        let pre = split.next();
        let nums: Vec<u64> = core
            .split('.')
            .map(|p| p.parse::<u64>().unwrap_or(0))
            .collect();
        (nums, pre)
    }
    let (c, c_pre) = parts(current);
    let (l, l_pre) = parts(latest);
    let len = c.len().max(l.len());
    for i in 0..len {
        let cv = c.get(i).copied().unwrap_or(0);
        let lv = l.get(i).copied().unwrap_or(0);
        if lv > cv {
            return true;
        }
        if lv < cv {
            return false;
        }
    }
    // Numerics equal — pre-release ordering decides:
    //   current GA, latest GA   → equal, return false
    //   current GA, latest pre  → latest is OLDER (pre < GA), return false
    //   current pre, latest GA  → latest is NEWER, return true
    //   current pre, latest pre → by suffix (rc1 < rc2 < rc10)
    match (c_pre, l_pre) {
        (Some(_), None) => true,
        (Some(cp), Some(lp)) => pre_tokens(lp).cmp(&pre_tokens(cp)) == Ordering::Greater,
        _ => false,
    }
}

#[cfg(test)]
mod is_newer_tests {
    use super::{
        install_command_for, is_newer, is_safe_update_url, UpdateChannel, DEFAULT_MANIFEST_URL,
        PRERELEASE_LIST_URL,
    };

    #[test]
    fn a_packaged_linux_install_gets_its_own_command() {
        let p = "/home/me/Downloads/PS5Upload-7.0.23-linux-x64.rpm";
        assert_eq!(
            install_command_for(p, Some("rpm"), true, Some("ps5-upload")).as_deref(),
            Some("rpm-ostree uninstall ps5-upload --install '/home/me/Downloads/PS5Upload-7.0.23-linux-x64.rpm' && systemctl reboot")
        );
        assert_eq!(
            install_command_for(p, Some("rpm"), false, None).as_deref(),
            Some("sudo dnf install '/home/me/Downloads/PS5Upload-7.0.23-linux-x64.rpm'")
        );
        assert_eq!(
            install_command_for("/tmp/it's.deb", Some("deb"), false, None).as_deref(),
            Some("sudo apt install '/tmp/it'\\''s.deb'")
        );
        assert_eq!(install_command_for(p, None, true, None), None);
    }

    #[test]
    fn higher_numeric_is_newer() {
        assert!(is_newer("2.2.0", "2.2.1"));
        assert!(is_newer("2.2.0", "2.3.0"));
        assert!(is_newer("2.2.0", "3.0.0"));
    }

    #[test]
    fn lower_numeric_is_not_newer() {
        assert!(!is_newer("2.2.1", "2.2.0"));
        assert!(!is_newer("3.0.0", "2.9.9"));
    }

    #[test]
    fn equal_numeric_is_not_newer() {
        assert!(!is_newer("2.2.0", "2.2.0"));
    }

    #[test]
    fn rc_user_sees_ga_as_newer() {
        // The Bug U fix: someone on the release candidate must see
        // the GA as available.
        assert!(is_newer("2.2.0-rc1", "2.2.0"));
        assert!(is_newer("2.2.0-beta", "2.2.0"));
    }

    #[test]
    fn a_later_pre_release_of_the_same_version_is_newer() {
        assert!(is_newer("2.2.0-rc1", "2.2.0-rc2"));
        assert!(!is_newer("2.2.0-rc2", "2.2.0-rc1"));
        assert!(!is_newer("2.2.0-rc1", "2.2.0-rc1"));
        // By number, not by text.
        assert!(is_newer("2.2.0-rc9", "2.2.0-rc10"));
        assert!(!is_newer("2.2.0-rc10", "2.2.0-rc9"));
        assert!(is_newer("2.2.0-rc.1", "2.2.0-rc.2"));
        assert!(is_newer("2.2.0-beta3", "2.2.0-rc1"));
        assert!(is_newer("2.2.0-rc", "2.2.0-rc1"));
        // The numeric version still decides first.
        assert!(!is_newer("2.2.1-rc1", "2.2.0-rc5"));
    }

    #[test]
    fn a_leading_v_is_ignored() {
        // "v13.0.2" used to read as 0.0.2, so the update was never offered.
        assert!(is_newer("13.0.1", "v13.0.2"));
        assert!(is_newer("v13.0.1", "13.0.2"));
        assert!(!is_newer("13.0.2", "v13.0.2"));
        assert!(!is_newer("13.0.2", "v13.0.1"));
        assert!(is_newer("13.0.2-rc1", "v13.0.2"));
    }

    #[test]
    fn ga_user_does_not_see_rc_as_newer() {
        // Conversely, GA users shouldn't be downgraded to a pre-release.
        assert!(!is_newer("2.2.0", "2.2.0-rc1"));
        assert!(!is_newer("2.2.0", "2.2.0-beta"));
    }

    #[test]
    fn unknown_channel_values_stay_on_stable() {
        // Getting this backwards would silently move people onto pre-releases,
        // which is the one direction that must never happen by accident.
        assert_eq!(UpdateChannel::from_opt(None), UpdateChannel::Stable);
        assert_eq!(UpdateChannel::from_opt(Some("")), UpdateChannel::Stable);
        assert_eq!(
            UpdateChannel::from_opt(Some("stable")),
            UpdateChannel::Stable
        );
        assert_eq!(
            UpdateChannel::from_opt(Some("nonsense")),
            UpdateChannel::Stable
        );
        assert_eq!(
            UpdateChannel::from_opt(Some("prerelease")),
            UpdateChannel::Prerelease
        );
        assert_eq!(
            UpdateChannel::from_opt(Some("  prerelease  ")),
            UpdateChannel::Prerelease
        );
    }

    #[test]
    fn the_releases_api_host_is_pinned() {
        // The pre-release channel resolves through api.github.com, so it has to
        // pass the production pin or the channel is dead on arrival.
        assert!(is_safe_update_url(PRERELEASE_LIST_URL));
        assert!(is_safe_update_url(DEFAULT_MANIFEST_URL));
        assert!(!is_safe_update_url("https://evil.example.com/latest.json"));
    }

    #[test]
    fn build_metadata_ignored() {
        // Per semver, +build-metadata doesn't affect ordering.
        assert!(!is_newer("2.2.0", "2.2.0+sha.abc"));
        assert!(!is_newer("2.2.0+sha.def", "2.2.0+sha.abc"));
    }
}

/// Hard cap on the manifest body size. A well-formed latest.json for
/// our six supported platforms is under 2 KiB; 64 KiB leaves headroom
/// for notes and future expansion without letting a misconfigured or
/// hostile endpoint wedge the app by dripping gigabytes into reqwest's
/// default-unlimited body buffer.
const MANIFEST_MAX_BYTES: usize = 64 * 1024;

/// Hard cap on the releases list the pre-release channel reads: ten releases with their notes
/// and asset lists come to some tens of KiB.
const RELEASE_LIST_MAX_BYTES: usize = 4 * 1024 * 1024;

/// A response body, refused past `max` bytes. The Content-Length check is only an early-out:
/// it is absent for chunked transfer-encoding, and `resp.bytes()` / `resp.json()` would then
/// buffer the entire body before any cap fires. The running total is what holds the limit.
async fn read_capped(resp: reqwest::Response, max: usize) -> Result<Vec<u8>, String> {
    if let Some(len) = resp.content_length() {
        if len > max as u64 {
            return Err(code_only("update_too_large"));
        }
    }
    let mut stream = resp.bytes_stream();
    use futures_util::StreamExt;
    let mut body: Vec<u8> = Vec::new();
    while let Some(chunk) = stream.next().await {
        let chunk = chunk.map_err(|e| network_error(&e))?;
        if body.len().saturating_add(chunk.len()) > max {
            return Err(code_only("update_too_large"));
        }
        body.extend_from_slice(&chunk);
    }
    Ok(body)
}

/// Ask the releases API for the newest release of any kind and return its
/// `latest.json` asset URL.
///
/// Only used by the pre-release channel. Any failure here is reported rather
/// than silently falling back to stable: a user who opted into pre-releases
/// and is quietly served a stable manifest has no way to tell.
async fn prerelease_manifest_url(client: &reqwest::Client) -> Result<String, String> {
    #[derive(serde::Deserialize)]
    struct Asset {
        name: String,
        browser_download_url: String,
    }
    #[derive(serde::Deserialize)]
    struct Release {
        draft: bool,
        assets: Vec<Asset>,
    }
    let resp = client
        .get(PRERELEASE_LIST_URL)
        // The API rejects requests without one.
        .header("User-Agent", "ps5upload-updater")
        .header("Accept", "application/vnd.github+json")
        .send()
        .await
        .map_err(|e| network_error(&e))?;
    if !resp.status().is_success() {
        return Err(http_error(&resp));
    }
    let body = read_capped(resp, RELEASE_LIST_MAX_BYTES).await?;
    let releases: Vec<Release> = serde_json::from_slice(&body).map_err(|e| {
        coded(
            "update_bad_manifest",
            serde_json::json!({ "detail": e.to_string() }),
        )
    })?;
    let url = releases
        .into_iter()
        .filter(|r| !r.draft)
        .find_map(|r| {
            r.assets
                .into_iter()
                .find(|a| a.name == "latest.json")
                .map(|a| a.browser_download_url)
        })
        .ok_or_else(|| code_only("update_no_manifest"))?;
    Ok(url)
}

async fn fetch_manifest(channel: UpdateChannel) -> Result<Manifest, String> {
    let env_override = std::env::var("PS5UPLOAD_UPDATE_MANIFEST_URL").ok();
    let resolver = reqwest::Client::builder()
        .timeout(std::time::Duration::from_secs(15))
        .build()
        .map_err(|e| network_error(&e))?;
    let url = match (&env_override, channel) {
        (Some(u), _) => u.clone(),
        (None, UpdateChannel::Prerelease) => prerelease_manifest_url(&resolver).await?,
        (None, UpdateChannel::Stable) => DEFAULT_MANIFEST_URL.to_string(),
    };
    // Production default URL requires HTTPS + a pinned GitHub host.
    // Env-overridden URL (dev/staging) gets a relaxed check that only
    // requires HTTPS or loopback HTTP — pinning would block a tester
    // from pointing at https://staging-internal.example.com/latest.json,
    // which the comment in this module's history has always promised
    // would work. The relaxation is acceptable because the env var is
    // set explicitly by the dev (not user input the way the manifest
    // contents are), so the threat model is different.
    let is_safe = if env_override.is_some() {
        is_safe_dev_url(&url)
    } else {
        is_safe_update_url(&url)
    };
    if !is_safe {
        return Err(coded(
            "update_unsafe_url",
            serde_json::json!({ "url": url }),
        ));
    }
    let resp = resolver
        .get(&url)
        .send()
        .await
        .map_err(|e| network_error(&e))?;
    if !resp.status().is_success() {
        return Err(http_error(&resp));
    }
    let body = read_capped(resp, MANIFEST_MAX_BYTES).await?;
    serde_json::from_slice::<Manifest>(&body).map_err(|e| {
        coded(
            "update_bad_manifest",
            serde_json::json!({ "detail": e.to_string() }),
        )
    })
}

/// A request that never got an answer, with every underlying cause for the log.
fn network_error(e: &reqwest::Error) -> String {
    coded(
        "update_network",
        serde_json::json!({ "detail": crate::engine_http::error_chain(e) }),
    )
}

/// A non-success answer from GitHub: said as a rate limit when it is one.
fn http_error(resp: &reqwest::Response) -> String {
    let header = |name: &str| {
        resp.headers()
            .get(name)
            .and_then(|v| v.to_str().ok())
            .map(str::to_owned)
    };
    let status = resp.status().as_u16();
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    match rate_limit_reset(
        status,
        header("x-ratelimit-remaining").as_deref(),
        header("x-ratelimit-reset").as_deref(),
        header("retry-after").as_deref(),
        now,
    ) {
        Some(reset_at) => coded(
            "update_rate_limited",
            serde_json::json!({ "reset_at": reset_at }),
        ),
        None => coded("update_http", serde_json::json!({ "status": status })),
    }
}

/// When an answer is GitHub's rate limit: Some(the time it lifts, seconds since the epoch, 0 when
/// not said). The pre-release channel asks api.github.com, which allows 60 requests an hour per
/// address, so a shared network meets this limit, and "HTTP 403" told nobody to simply wait.
fn rate_limit_reset(
    status: u16,
    remaining: Option<&str>,
    reset: Option<&str>,
    retry_after: Option<&str>,
    now: u64,
) -> Option<u64> {
    if status != 403 && status != 429 {
        return None;
    }
    let after = retry_after.and_then(|s| s.trim().parse::<u64>().ok());
    if remaining.map(str::trim) != Some("0") && after.is_none() {
        return None;
    }
    Some(
        reset
            .and_then(|s| s.trim().parse::<u64>().ok())
            .or_else(|| after.map(|secs| now + secs))
            .unwrap_or(0),
    )
}

#[tauri::command]
pub async fn update_check(app: AppHandle, channel: Option<String>) -> Result<UpdateCheck, String> {
    let current_version = app.package_info().version.to_string();
    let manifest = fetch_manifest(UpdateChannel::from_opt(channel.as_deref())).await?;
    let latest_version = manifest.version.clone();
    let available = is_newer(&current_version, &latest_version);
    // Most-specific-first: a packaged Linux install gets its own format,
    // everything else gets the single platform key. Off the async workers: on Linux the first
    // answer comes from the package database.
    let keys = tokio::task::spawn_blocking(preferred_asset_keys)
        .await
        .map_err(|e| {
            coded(
                "update_disk",
                serde_json::json!({ "detail": e.to_string() }),
            )
        })?;
    let (download_url, sha256) = pick_asset(&manifest, &keys);
    let download_filename = offered_file_name(&download_url).to_string();
    remember_offer(&download_url, &sha256);
    Ok(UpdateCheck {
        available,
        current_version,
        latest_version,
        notes: manifest.notes,
        pub_date: manifest.pub_date,
        download_url,
        download_filename,
        sha256,
    })
}

/// The user's Downloads folder, for a download they install by hand. If it is missing
/// (CI / sandboxed accounts), the app's config dir, so there is always somewhere writeable to
/// land the file.
fn resolve_downloads_dir(app: &AppHandle) -> Result<PathBuf, String> {
    if let Ok(p) = app.path().download_dir() {
        if p.exists() || std::fs::create_dir_all(&p).is_ok() {
            return Ok(p);
        }
    }
    // Fallback: ~/.config/PS5Upload/downloads (or platform equivalent).
    let cfg = app
        .path()
        .app_config_dir()
        .map_err(|e| format!("no writeable downloads path: {e}"))?;
    let out = cfg.join("downloads");
    std::fs::create_dir_all(&out).map_err(|e| format!("mkdir {out:?}: {e}"))?;
    Ok(out)
}

/// Where an update download goes: the app's updates folder when this copy installs it itself
/// or the person runs a command on it (`can_install`, `has_command`), the Downloads folder when
/// they install it by hand and have to find it.
fn download_dir_for(can_install: bool, has_command: bool) -> DownloadPlace {
    if can_install || has_command {
        DownloadPlace::Updates
    } else {
        DownloadPlace::Downloads
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum DownloadPlace {
    Updates,
    Downloads,
}

#[derive(Serialize)]
pub struct UpdateDownload {
    /// Absolute path to where the file was saved.
    pub path: String,
    /// Total bytes written to disk.
    pub bytes: u64,
    /// For a packaged Linux install: the one command that installs the download, to copy into
    /// a terminal (#456: on Bazzite, `rpm-ostree uninstall ps5-upload --install <rpm>`).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub install_command: Option<String>,
    /// `update_install` can install this download and restart into it (commands/self_install).
    pub can_install: bool,
    /// That install asks for the user's password (a `.deb` / `.rpm` through pkexec), so it is
    /// never started on quit or by the automatic install; `install_command` is the fallback.
    pub needs_password: bool,
    /// The file matched the SHA-256 the release manifest published: always, since a file
    /// without one is not downloaded and a mismatch is an error. Kept for the renderer.
    pub verified: bool,
}

/// `path` quoted for a POSIX shell.
fn shell_quote(path: &str) -> String {
    format!("'{}'", path.replace('\'', "'\\''"))
}

/// The command that installs `path` over this packaged Linux copy, or None (portable copy,
/// another OS). An rpm-ostree system (Bazzite, Silverblue, Kinoite) cannot `dnf install`; its
/// layered package is swapped in one transaction that applies on the next boot.
fn install_command_for(
    path: &str,
    kind: Option<&str>,
    ostree: bool,
    package: Option<&str>,
) -> Option<String> {
    let q = shell_quote(path);
    match kind? {
        "rpm" if ostree => Some(format!(
            "rpm-ostree uninstall {} --install {q} && systemctl reboot",
            package.unwrap_or("ps5-upload")
        )),
        "rpm" => Some(format!("sudo dnf install {q}")),
        "deb" => Some(format!("sudo apt install {q}")),
        _ => None,
    }
}

#[cfg(target_os = "linux")]
fn install_command(path: &str) -> Option<String> {
    let kind = linux_package_kind();
    let ostree = std::path::Path::new("/run/ostree-booted").exists();
    let package = (kind == Some("rpm"))
        .then(|| {
            let exe = std::env::current_exe().ok()?;
            let exe = std::fs::canonicalize(&exe).unwrap_or(exe);
            let out = std::process::Command::new("rpm")
                .args(["-qf", "--qf", "%{NAME}"])
                .arg(&exe)
                .output()
                .ok()?;
            let name = String::from_utf8(out.stdout).ok()?;
            let name = name.trim();
            (out.status.success() && !name.is_empty() && !name.contains(char::is_whitespace))
                .then(|| name.to_string())
        })
        .flatten();
    install_command_for(path, kind, ostree, package.as_deref())
}

#[cfg(not(target_os = "linux"))]
fn install_command(path: &str) -> Option<String> {
    let _ = install_command_for;
    let _ = path;
    None
}

/// Event the page listens on while an update downloads: `{ received, total }` in bytes (`total`
/// 0 while the server has not said).
pub const DOWNLOAD_PROGRESS_EVENT: &str = "update-download-progress";

#[derive(Serialize, Clone)]
struct DownloadProgress {
    received: u64,
    total: u64,
}

/// Bigger than this is no release of ours: the largest bundle is about 200 MB. Stops a
/// misconfigured or hostile endpoint from dripping gigabytes onto the disk, with or without a
/// Content-Length.
const DOWNLOAD_MAX_BYTES: u64 = 500 * 1024 * 1024;

/// What the renderer gets for the update file now at `target`. `reveal` is best-effort: the file
/// is complete on disk, so a file manager that fails to open (a sandboxed session, no display
/// server) must not read as a failed download. A copy that installs the file itself shows
/// "Install and restart": opening the folder (or, on Windows, starting the setup, which then asks
/// to close the running app) only gets in the way.
async fn finished_download(
    target: PathBuf,
    bytes: u64,
    verified: bool,
) -> Result<UpdateDownload, String> {
    tokio::task::spawn_blocking(move || {
        let path = target.to_string_lossy().into_owned();
        let (can_install, needs_password) = super::self_install::install_ability(&path);
        if !can_install {
            reveal(&target);
        }
        UpdateDownload {
            install_command: install_command(&path),
            can_install,
            needs_password,
            verified,
            path,
            bytes,
        }
    })
    .await
    .map_err(|e| {
        coded(
            "update_disk",
            serde_json::json!({ "detail": e.to_string() }),
        )
    })
}

/// Download the platform-specific asset from the URL returned by
/// `update_check` into the updates folder (or, for an install by hand,
/// the Downloads folder, which is then revealed in the file manager). A complete copy already
/// there is reused when it matches the release; a transfer that was cut off carries on where it
/// stopped (`update_fetch`). Progress goes out as `DOWNLOAD_PROGRESS_EVENT`, and
/// `update_download_cancel` stops it.
///
/// `url` must be the file a check offered, and the file must match the SHA-256 the manifest
/// published for it ([`offered_sha256`]). `sha256`, the renderer's copy of that hash, is not
/// what counts.
#[tauri::command]
pub async fn update_download(
    app: AppHandle,
    url: String,
    filename: String,
    sha256: Option<String>,
) -> Result<UpdateDownload, String> {
    let _ = sha256;
    if url.is_empty() {
        return Err(code_only("update_no_bundle"));
    }
    let expected = offered_sha256(&url)?;
    // Mirror the manifest-fetch scheme requirement. The download URL
    // comes from the remote manifest and we verify TLS via rustls, but
    // if a future misconfiguration ever let a plain-http URL slip into
    // `assets`, we'd happily download it over the clear. Refuse up
    // front.
    if !is_allowed_download_url(&url) {
        return Err(coded(
            "update_unsafe_url",
            serde_json::json!({ "url": url }),
        ));
    }
    // Tight basename validation. The filename comes from the update
    // manifest's URL-last-segment, which we trust to be well-formed —
    // but since it's ultimately a remote input parsed by `update_check`,
    // defense in depth:
    //   - `/` `\` rule out path separators so we can't drop into another
    //     directory.
    //   - `.` `..` rule out directory references.
    //   - NUL rules out C-string early-terminators (would still fail on
    //     create, but the error would be confusing).
    //   - leading dot rules out hidden-file shenanigans.
    // The name the check gave for this URL, and nothing else: the install plan goes by it.
    if !is_plain_file_name(&filename) || filename != offered_file_name(&url) {
        return Err(coded(
            "update_bad_name",
            serde_json::json!({ "name": filename }),
        ));
    }
    let active = super::update_fetch::ActiveDownload::begin()?;
    // Whether this copy installs it is known from the name alone (`self_install::plan`), so the
    // folder is chosen before anything is downloaded. Off the async workers: the plan probes the
    // app's folder with a write, and on Linux asks the package database.
    let name = filename.clone();
    let place = tokio::task::spawn_blocking(move || {
        let (can_install_here, _) = super::self_install::install_ability(&name);
        download_dir_for(can_install_here, install_command(&name).is_some())
    })
    .await
    .map_err(|e| {
        coded(
            "update_disk",
            serde_json::json!({ "detail": e.to_string() }),
        )
    })?;
    let dl_dir = match place {
        DownloadPlace::Updates => super::update_files::updates_dir(&app)?,
        DownloadPlace::Downloads => resolve_downloads_dir(&app)?,
    };
    let target = dl_dir.join(&filename);
    let client = super::update_fetch::client()?;

    // A complete copy from a prior run: we stream to `<target>.part` and rename only after the
    // file checked out, so `target` existing at all means an earlier call finished. It is reused
    // when it matches the published checksum; one that does not (a different build under the
    // same name, a damaged file) is deleted and downloaded again.
    if let Ok(meta) = std::fs::metadata(&target) {
        let t = target.clone();
        let reuse = tokio::task::spawn_blocking(move || super::update_fetch::sha256_file(&t))
            .await
            .ok()
            .and_then(Result::ok)
            .is_some_and(|actual| actual == expected);
        if reuse {
            remember_verified(&target, &expected);
            return finished_download(target, meta.len(), true).await;
        }
        let _ = std::fs::remove_file(&target);
    }

    let part = target.with_extension("part");
    let progress_app = app.clone();
    let mut report = move |received: u64, total: u64| {
        let _ = progress_app.emit(
            DOWNLOAD_PROGRESS_EVENT,
            DownloadProgress { received, total },
        );
    };
    let done = super::update_fetch::download_verified(
        &client,
        &url,
        &part,
        DOWNLOAD_MAX_BYTES,
        Some(&expected),
        active.cancel_signal(),
        &mut report,
    )
    .await?;
    // In the updates folder this is now the one update waiting: earlier versions' downloads go.
    let in_updates_folder = super::update_files::updates_dir(&app).is_ok_and(|d| d == dl_dir);
    let (from, to) = (part, target.clone());
    tokio::task::spawn_blocking(move || -> std::io::Result<()> {
        super::replace_file(&from, &to)?;
        if in_updates_folder {
            super::update_files::clean_dir(&dl_dir, Some(&to), None);
        }
        Ok(())
    })
    .await
    .map_err(|e| e.to_string())
    .and_then(|r| r.map_err(|e| e.to_string()))
    .map_err(|detail| coded("update_disk", serde_json::json!({ "detail": detail })))?;
    remember_verified(&target, &done.sha256);
    finished_download(target, done.bytes, true).await
}

/// A bare file name to save an update as: no path separators, no `.` / `..`, no hidden file,
/// no NUL (the name comes from the remote manifest; see `update_download`).
pub(crate) fn is_plain_file_name(name: &str) -> bool {
    !(name.is_empty()
        || name == "."
        || name == ".."
        || name.starts_with('.')
        || name.contains('/')
        || name.contains('\\')
        || name.contains('\0'))
}

/// Shows the download where the person installs it by hand: the Windows setup is started, else
/// the folder opens in the file manager. Best effort, and never waited on: on macOS the `open`
/// crate waits for `/usr/bin/open`, which can sit for as long as Finder does (33 min with the
/// screen locked, measured) — awaited here it held the download, so the app showed
/// "Downloading…" with the file long saved.
fn reveal(path: &std::path::Path) {
    let setup = path
        .file_name()
        .and_then(|n| n.to_str())
        .is_some_and(|n| n.to_ascii_lowercase().ends_with("-setup.exe"));
    let Some(target) = (if setup { Some(path) } else { path.parent() }) else {
        return;
    };
    let target = target.to_path_buf();
    let _ = std::thread::Builder::new()
        .name("reveal-download".into())
        .spawn(move || {
            if let Err(e) = open::that_detached(&target) {
                let _ = std::io::Write::write_fmt(
                    &mut std::io::stderr(),
                    format_args!("[updates] could not show {target:?}: {e}\n"),
                );
            }
        });
}

/// Hosts allowed for production-grade update HTTPS URLs. We pin to
/// GitHub-owned origins because all releases ship through
/// `github.com/phantomptr/ps5upload/releases/` (manifest URL,
/// `latest.json`) and `*.githubusercontent.com` (release-asset
/// redirect target — `release-assets.githubusercontent.com` and
/// `objects.githubusercontent.com` are the actual CDN hostnames the
/// download follows). Without this pin, TLS alone is the integrity
/// boundary: a poisoned manifest published via a compromised release
/// pipeline could redirect downloads to attacker-controlled HTTPS
/// without our shell noticing. Pinning closes that gap as long as
/// the manifest itself is hosted on github.com.
const PINNED_PRODUCTION_HOSTS: &[&str] = &[
    "github.com",
    // The pre-release channel resolves its manifest through the releases API:
    // github.com/releases/latest/download/... deliberately skips pre-releases,
    // which is exactly what makes it the right default for the stable channel
    // and useless for the other one.
    "api.github.com",
    "release-assets.githubusercontent.com",
    "objects.githubusercontent.com",
    "raw.githubusercontent.com",
];

/// Whether an update asset may be downloaded from `url`: the pinned GitHub
/// hosts, or any HTTPS host once a developer pointed the manifest elsewhere.
pub(crate) fn is_allowed_download_url(url: &str) -> bool {
    if std::env::var("PS5UPLOAD_UPDATE_MANIFEST_URL").is_ok() {
        is_safe_dev_url(url)
    } else {
        is_safe_update_url(url)
    }
}

fn is_safe_update_url(raw: &str) -> bool {
    is_safe_update_url_for_host(raw, PINNED_PRODUCTION_HOSTS)
}

fn is_safe_update_url_for_host(raw: &str, allowed_hosts: &[&str]) -> bool {
    let Ok(url) = reqwest::Url::parse(raw) else {
        return false;
    };
    match url.scheme() {
        "https" => match url.host_str() {
            Some(host) => allowed_hosts.contains(&host),
            None => false,
        },
        "http" => matches!(
            url.host_str(),
            Some("127.0.0.1") | Some("localhost") | Some("::1") | Some("[::1]")
        ),
        _ => false,
    }
}

/// Relaxed safety check for the dev/staging env-override path. Allows
/// any HTTPS host (no pin) plus loopback HTTP. Used only when the
/// `PS5UPLOAD_UPDATE_MANIFEST_URL` env var is set explicitly — the
/// developer setting the variable is opting into a less-pinned
/// origin. The threat model here is "dev points at internal staging
/// server", which is fundamentally different from "user runs the
/// shipped binary against the GitHub default".
fn is_safe_dev_url(raw: &str) -> bool {
    let Ok(url) = reqwest::Url::parse(raw) else {
        return false;
    };
    match url.scheme() {
        "https" => url.host_str().is_some(),
        "http" => matches!(
            url.host_str(),
            Some("127.0.0.1") | Some("localhost") | Some("::1") | Some("[::1]")
        ),
        _ => false,
    }
}

#[cfg(test)]
mod checksum_tests {
    use super::*;

    fn manifest(json: &str) -> Manifest {
        serde_json::from_str(json).unwrap()
    }

    #[test]
    fn downloads_go_to_the_updates_folder_unless_installed_by_hand() {
        // #611: the copy installs it itself (or runs a command on it): never Downloads.
        assert_eq!(download_dir_for(true, false), DownloadPlace::Updates);
        assert_eq!(download_dir_for(true, true), DownloadPlace::Updates);
        assert_eq!(download_dir_for(false, true), DownloadPlace::Updates);
        // By hand: where the person can find it.
        assert_eq!(download_dir_for(false, false), DownloadPlace::Downloads);
    }

    #[test]
    fn a_manifest_without_checksums_still_parses_and_picks_its_asset() {
        // The shape every release before 10.2 published.
        let m = manifest(
            r#"{"version":"10.1.0","assets":{"linux-x86_64":"https://github.com/a/b.zip"}}"#,
        );
        assert_eq!(
            pick_asset(&m, &["linux-x86_64-deb".into(), "linux-x86_64".into()]),
            ("https://github.com/a/b.zip".to_string(), String::new())
        );
        assert_eq!(
            pick_asset(&m, &["darwin-aarch64".into()]),
            Default::default()
        );
    }

    #[test]
    fn the_checksum_comes_from_the_same_key_as_the_url() {
        let a = "a".repeat(64);
        let b = "B".repeat(64);
        let m = manifest(&format!(
            r#"{{"version":"10.2.0",
                "assets":{{"linux-x86_64":"https://github.com/z.zip","linux-x86_64-deb":"https://github.com/z.deb"}},
                "sha256":{{"linux-x86_64":"{a}","linux-x86_64-deb":"{b}"}}}}"#
        ));
        assert_eq!(
            pick_asset(&m, &["linux-x86_64-deb".into(), "linux-x86_64".into()]),
            ("https://github.com/z.deb".to_string(), b.clone())
        );
        assert_eq!(
            pick_asset(&m, &["linux-x86_64".into()]),
            ("https://github.com/z.zip".to_string(), a)
        );
    }

    fn code_of(e: &str) -> String {
        let v: serde_json::Value = serde_json::from_str(e).unwrap_or_default();
        v["code"].as_str().unwrap_or(e).to_string()
    }

    /// A download takes only the file a check offered, with the hash the manifest published for
    /// it: the renderer's word for the URL or the hash counts for nothing.
    #[test]
    fn a_download_is_only_of_a_file_a_check_offered_with_its_hash() {
        let url = "https://github.com/phantomptr/ps5upload/releases/download/v9/offered-a.zip";
        // Never offered: not downloaded, whatever hash comes with it.
        assert_eq!(
            code_of(&offered_sha256(url).unwrap_err()),
            "update_unsafe_url"
        );
        // Offered with no checksum (a release before 10.2): not downloaded unchecked.
        remember_offer(url, "");
        assert_eq!(
            code_of(&offered_sha256(url).unwrap_err()),
            "update_no_checksum"
        );
        // With a broken one: refused as that.
        remember_offer(url, "abc");
        assert_eq!(
            code_of(&offered_sha256(url).unwrap_err()),
            "update_bad_checksum"
        );
        // The newest offer for the URL is what counts, normalised.
        remember_offer(url, &"AB".repeat(32));
        assert_eq!(offered_sha256(url).unwrap(), "ab".repeat(32));
        assert_eq!(offered_file_name(url), "offered-a.zip");
        // Another release's file on the same host was never offered.
        let other = "https://github.com/someone/else/releases/download/v1/offered-a.zip";
        assert_eq!(
            code_of(&offered_sha256(other).unwrap_err()),
            "update_unsafe_url"
        );
    }

    /// An install starts only a download that matched its release's hash, and only while it
    /// still does: a file put or changed in the updates folder afterwards is refused.
    #[test]
    fn an_install_starts_only_a_checked_file_that_is_unchanged() {
        use sha2::Digest;
        let dir = crate::test_tmp::temp_path(format!("ps5upload-verified-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let file = dir.join("PS5Upload-9.9.9-mac-arm64.dmg");
        std::fs::write(&file, b"the release").unwrap();
        // Never checked.
        assert!(check_verified(&file).is_err());
        let sha: String = sha2::Sha256::digest(b"the release")
            .iter()
            .map(|b| format!("{b:02x}"))
            .collect();
        remember_verified(&file, &sha);
        assert_eq!(check_verified(&file), Ok(()));
        // Changed since: refused, as a checksum mismatch.
        std::fs::write(&file, b"something else").unwrap();
        assert_eq!(
            code_of(&check_verified(&file).unwrap_err()),
            "update_checksum"
        );
        // Another file in the same folder was never checked.
        let other = dir.join("PS5Upload-9.9.9-mac-x64.dmg");
        std::fs::write(&other, b"the release").unwrap();
        assert!(check_verified(&other).is_err());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn expected_checksums_are_normalised_or_refused() {
        assert_eq!(expected_sha256(None), Ok(None));
        assert_eq!(expected_sha256(Some("  ")), Ok(None));
        assert_eq!(
            expected_sha256(Some(&"AB".repeat(32))),
            Ok(Some("ab".repeat(32)))
        );
        assert!(expected_sha256(Some("abc")).is_err());
        assert!(expected_sha256(Some(&"g".repeat(64))).is_err());
    }

    #[test]
    fn a_rate_limit_says_when_it_lifts_and_any_other_refusal_stays_a_status() {
        let now = 1_000;
        // GitHub's own headers.
        assert_eq!(
            rate_limit_reset(403, Some("0"), Some("5000"), None, now),
            Some(5000)
        );
        // Secondary limit: Retry-After, 429 or 403.
        assert_eq!(
            rate_limit_reset(429, None, None, Some("60"), now),
            Some(1060)
        );
        assert_eq!(
            rate_limit_reset(403, None, None, Some(" 30 "), now),
            Some(1030)
        );
        // A limit that does not say when.
        assert_eq!(rate_limit_reset(403, Some("0"), None, None, now), Some(0));
        // A plain 403 (a blocked network, a proxy), or requests still left.
        assert_eq!(rate_limit_reset(403, None, None, None, now), None);
        assert_eq!(
            rate_limit_reset(403, Some("12"), Some("5000"), None, now),
            None
        );
        // Not the limit's statuses.
        assert_eq!(
            rate_limit_reset(404, Some("0"), Some("5000"), None, now),
            None
        );
        assert_eq!(rate_limit_reset(500, None, None, Some("60"), now), None);
    }
}

#[cfg(test)]
mod tests {
    use super::{is_plain_file_name, is_safe_update_url};

    /// A body with no Content-Length (chunked) that never ends is refused at the cap. The
    /// pre-release channel's release list was read whole with `resp.json()`.
    #[tokio::test]
    async fn an_endless_answer_is_refused_at_the_cap() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move {
            let (mut sock, _) = listener.accept().await.unwrap();
            let mut head = [0u8; 1024];
            let _ = sock.read(&mut head).await;
            let _ = sock
                .write_all(b"HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n")
                .await;
            let chunk = format!("4000\r\n{}\r\n", "x".repeat(0x4000));
            while sock.write_all(chunk.as_bytes()).await.is_ok() {}
        });
        let resp = reqwest::get(format!("http://{addr}/")).await.unwrap();
        let e = super::read_capped(resp, 64 * 1024).await.unwrap_err();
        assert!(e.contains("update_too_large"), "{e}");
    }

    #[test]
    fn update_file_names_are_bare_names() {
        assert!(is_plain_file_name("PS5Upload-10.7.4-win-x64.zip"));
        for bad in ["", ".", "..", ".hidden", "a/b.zip", "a\\b.zip", "a\0.zip"] {
            assert!(!is_plain_file_name(bad), "{bad:?}");
        }
    }

    #[test]
    fn update_urls_require_https_except_loopback_http() {
        // Pinned production hosts pass.
        assert!(is_safe_update_url(
            "https://github.com/phantomptr/ps5upload/latest.json"
        ));
        assert!(is_safe_update_url(
            "https://release-assets.githubusercontent.com/foo/bar"
        ));
        assert!(is_safe_update_url(
            "https://objects.githubusercontent.com/foo/bar"
        ));
        // Loopback http still passes (env-override staging tests).
        assert!(is_safe_update_url("http://127.0.0.1:8000/latest.json"));
        assert!(is_safe_update_url("http://localhost:8000/latest.json"));
        assert!(is_safe_update_url("http://[::1]:8000/latest.json"));

        // Plain http on github is rejected (TLS required for prod).
        assert!(!is_safe_update_url(
            "http://github.com/phantomptr/ps5upload/latest.json"
        ));
        // Hostnames that look-alike but aren't loopback are rejected.
        assert!(!is_safe_update_url(
            "http://127.0.0.1.evil.test/latest.json"
        ));
        // Non-HTTP(S) schemes rejected.
        assert!(!is_safe_update_url("ftp://github.com/latest.json"));
        assert!(!is_safe_update_url("not a url"));
        // HTTPS to a non-pinned host is rejected — this is the new
        // host-pinning protection: a poisoned manifest can't redirect
        // downloads to an attacker's HTTPS server.
        assert!(!is_safe_update_url(
            "https://attacker.example.com/PS5Upload-pwn.dmg"
        ));
        assert!(!is_safe_update_url(
            "https://github-attacker.com/latest.json"
        ));
    }
}
