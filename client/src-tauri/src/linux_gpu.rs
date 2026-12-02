//! Linux WebKitGTK white-screen rescues, chosen per graphics stack.
//!
//! WebKitGTK rendered a blank/white window on several GPU + compositor
//! combinations, chiefly the proprietary NVIDIA driver: its DMA-BUF renderer
//! (WebKitGTK 2.42+) and GPU compositing on Wayland need explicit sync, which
//! NVIDIA only gained in driver 555, and WebKitGTK 2.46 reworked that path
//! (Skia, DMA-BUF buffers handed to the compositor). Two switches rescue it:
//! `WEBKIT_DISABLE_DMABUF_RENDERER=1` and `WEBKIT_DISABLE_COMPOSITING_MODE=1`.
//! Neither is free. With compositing off the whole page renders in software:
//! the long lists scroll heavily (it was a blanket default once and was
//! reverted for that), and WebKit reads a WebGL canvas back from the GPU every
//! frame, so Remote Play's picture lags. On a current stack (NVIDIA 595 +
//! WebKitGTK 2.52, Ubuntu 26.04) both switches off rendered fine and Remote
//! Play's latency was clearly lower.
//!
//! So the rescues are matched to the stack that needs them:
//!
//! - NVIDIA on Wayland with driver 555 or later and WebKitGTK 2.46 or later,
//!   not run from the AppImage — the stack measured to work without them:
//!   neither switch.
//! - Everything else exactly as before: the DMABUF renderer off on every
//!   Linux session (AMD and Intel included: the white windows on Bazzite and
//!   SteamOS were not NVIDIA-only), and on NVIDIA + Wayland compositing off
//!   too. That includes unreadable versions, X11, and every AppImage: it
//!   carries its own WebKitGTK and Wayland client libraries, and issue #285
//!   (CachyOS, a 2026 NVIDIA driver, the AppImage) still needed the switches.
//! - Safe graphics mode (Settings, `--safe-graphics` or
//!   `PS5UPLOAD_SAFE_GRAPHICS=1` for a window too white to reach Settings):
//!   both switches on any stack, and video decoded in software (see "Video
//!   decoding" below).
//!
//! Everything here is only applied when the variable is unset, so a user can
//! always override in either direction.
//!
//! The decision logic is deliberately platform-independent so it is tested on
//! every CI runner, not only the Linux one — it is compiled everywhere and
//! called only on Linux.
#![cfg_attr(not(target_os = "linux"), allow(dead_code))]

use std::path::PathBuf;
use std::sync::OnceLock;

/// What we could observe about the running graphics session.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct GraphicsSession {
    pub wayland: bool,
    /// The proprietary NVIDIA driver is loaded. Nouveau does not count: it
    /// does not show this failure and would pay the scrolling cost for
    /// nothing.
    pub nvidia: bool,
    /// The NVIDIA driver's major version (595 for 595.99.02), when readable.
    pub nvidia_driver: Option<u32>,
    /// The WebKitGTK library this process runs with (major, minor).
    pub webkit: Option<(u32, u32)>,
    /// Running from the AppImage, with its own bundled libraries.
    pub appimage: bool,
}

/// NVIDIA's first driver with explicit sync on Wayland.
pub const NVIDIA_EXPLICIT_SYNC: u32 = 555;
/// The first WebKitGTK whose DMA-BUF renderer and compositing hold up there.
pub const WEBKIT_CURRENT: (u32, u32) = (2, 46);

/// Whether this process runs on the stack shown to work without the rescues:
/// NVIDIA on Wayland, driver 555+ and WebKitGTK 2.46+, outside the AppImage.
/// Unknown versions count as old; other GPUs and X11 keep the rescues.
pub fn current_stack(s: GraphicsSession) -> bool {
    s.wayland
        && s.nvidia
        && !s.appimage
        && s.nvidia_driver.is_some_and(|v| v >= NVIDIA_EXPLICIT_SYNC)
        && s.webkit.is_some_and(|v| v >= WEBKIT_CURRENT)
}

/// Whether this is a Wayland session.
///
/// `XDG_SESSION_TYPE` is authoritative when set — a `WAYLAND_DISPLAY`
/// inherited from a parent shell can outlive the session it referred to, so
/// it is only trusted when the session type says nothing.
pub fn detect_wayland(xdg_session_type: Option<&str>, wayland_display: Option<&str>) -> bool {
    if let Some(t) = xdg_session_type {
        if !t.is_empty() {
            return t.eq_ignore_ascii_case("wayland");
        }
    }
    wayland_display.is_some_and(|d| !d.is_empty())
}

/// The environment variables to set for this session, in the order they
/// should be applied. Callers must only set a variable that is currently
/// unset, so an explicit user choice always wins. `safe`: Safe graphics mode,
/// the old rescues whatever the stack.
pub fn webkit_workarounds(
    session: GraphicsSession,
    safe: bool,
) -> Vec<(&'static str, &'static str)> {
    if !safe && current_stack(session) {
        return Vec::new();
    }
    let mut vars = vec![("WEBKIT_DISABLE_DMABUF_RENDERER", "1")];
    // Safe mode is for a machine whose window is still white, whatever it
    // was detected as: the whole set.
    if safe || (session.wayland && session.nvidia) {
        vars.push(("WEBKIT_DISABLE_COMPOSITING_MODE", "1"));
    }
    vars
}

/// The NVIDIA driver's major version from `/sys/module/nvidia/version`
/// ("595.99.02") or `/proc/driver/nvidia/version` ("NVRM version: NVIDIA UNIX
/// Open Kernel Module for x86_64  595.99.02  Release Build ...").
pub fn nvidia_major(text: &str) -> Option<u32> {
    let line = text
        .lines()
        .find(|l| l.contains("NVRM"))
        .or_else(|| text.lines().next())?;
    line.split_whitespace().find_map(|tok| {
        let mut parts = tok.split('.');
        let major = parts.next()?.parse::<u32>().ok()?;
        let minor = parts.next()?;
        (!minor.is_empty() && minor.chars().all(|c| c.is_ascii_digit())).then_some(major)
    })
}

/// How WebKitGTK reads its own switches: set to anything but "0" turns the
/// path off.
pub fn var_disables(value: Option<&str>) -> bool {
    value.is_some_and(|v| v != "0")
}

/// The launch flag for Safe graphics mode.
pub const SAFE_GRAPHICS_FLAG: &str = "--safe-graphics";

/// Safe graphics mode asked for: the `--safe-graphics` flag, then
/// `PS5UPLOAD_SAFE_GRAPHICS` (any value but "0"; "0" also overrides the saved
/// setting), then the saved setting.
pub fn safe_mode_wanted(flag: bool, env: Option<&str>, saved: bool) -> bool {
    if flag {
        return true;
    }
    match env {
        Some(v) if !v.is_empty() => v != "0",
        _ => saved,
    }
}

/// The app's identifier (tauri.conf.json), which names its config folder.
pub const APP_IDENTIFIER: &str = "com.phantomptr.ps5upload";

/// The Safe graphics mode file: present means on. In the app's config folder
/// (Tauri's app_config_dir on Linux: `$XDG_CONFIG_HOME` or `~/.config`, then
/// the identifier), read before the webview exists, so plain path rules.
pub fn safe_mode_path(xdg_config_home: Option<&str>, home: Option<&str>) -> Option<PathBuf> {
    config_file(xdg_config_home, home, "safe-graphics")
}

/// A file in the app's config folder (see `safe_mode_path`).
pub fn config_file(
    xdg_config_home: Option<&str>,
    home: Option<&str>,
    name: &str,
) -> Option<PathBuf> {
    let base = match xdg_config_home {
        Some(d) if d.starts_with('/') => PathBuf::from(d),
        _ => PathBuf::from(home.filter(|h| !h.is_empty())?).join(".config"),
    };
    Some(base.join(APP_IDENTIFIER).join(name))
}

// ── Video decoding (issue #610) ─────────────────────────────────────────────
//
// WebKitGTK decodes Remote Play's picture (WebCodecs) with GStreamer, which
// prefers the graphics card's decoders: GStreamer's VA elements rank above
// the software ones (PRIMARY + 1), and WebKit's own "prefer-software" still
// takes the highest-ranked decoder it finds. So the one switch that really
// keeps the graphics card out is GStreamer's rank override,
// GST_PLUGIN_FEATURE_RANK, read when the web process starts: the hardware
// decoders at NONE are never picked.
//
// Two files in the config folder drive it, read before the webview exists:
// `software-video` (present: software decoding, Settings › Window ›
// Graphics), and `video-starting`, which the page writes just before it asks
// WebKit for a decoder and removes once a picture came (or the stream ended).
// Found at startup, the last run died while a decoder was being made: this
// launch decodes in software and the page says so once. Saved for the next
// launches too, unless the graphics card's decoder has given a picture on this
// computer since the last such crash (`video-hw-seen`, written by the page):
// then one crash is not enough to give the card up (#996: one crash on a card
// that had decoded fine all evening turned hardware decoding off for good).
// A second crash before the card gives a picture again saves software.

/// Software decoding saved on.
pub const SOFTWARE_VIDEO_FILE: &str = "software-video";
/// A decoder was being made when the app last ran.
pub const VIDEO_STARTING_FILE: &str = "video-starting";
/// The graphics card's decoder gave a picture on this computer since the last crash.
pub const VIDEO_HW_SEEN_FILE: &str = "video-hw-seen";
/// The window's web process died while a decoder was being made, this run: the start marker,
/// moved aside (linux_webview.rs) so the reloaded page cannot clear it.
pub const VIDEO_CRASHED_FILE: &str = "video-crashed";
/// What the crash recovery writes into `software-video` (the setting writes "1"), so the page
/// can say why hardware decoding is off.
pub const SAVED_AFTER_CRASH: &str = "crash";
/// Forces the choice for one launch: "1" software, "0" the graphics card.
pub const SOFTWARE_VIDEO_ENV: &str = "PS5UPLOAD_SOFTWARE_VIDEO";
/// GStreamer's per-element rank override.
pub const GST_RANK_ENV: &str = "GST_PLUGIN_FEATURE_RANK";

/// Why this launch decodes video the way it does.
#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub enum VideoWhy {
    /// The default: the graphics card when GStreamer has a decoder for it.
    Default,
    /// PS5UPLOAD_SOFTWARE_VIDEO set.
    Variable,
    /// The saved setting.
    Setting,
    /// Safe graphics mode.
    SafeMode,
    /// The last run crashed while a decoder was being made.
    Recovered,
}

impl VideoWhy {
    pub fn as_str(self) -> &'static str {
        match self {
            VideoWhy::Default => "default",
            VideoWhy::Variable => "PS5UPLOAD_SOFTWARE_VIDEO",
            VideoWhy::Setting => "the setting",
            VideoWhy::SafeMode => "safe graphics mode",
            VideoWhy::Recovered => "the last Play crashed while starting the picture",
        }
    }
}

/// The decision for this launch.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct VideoDecision {
    pub software: bool,
    pub why: VideoWhy,
    /// Software decoding because of a crash (the crash recovery): the page tells the
    /// user once.
    pub recovered: bool,
    /// ...and saved for the next launches (false: this launch only).
    pub save: bool,
}

/// Software or hardware decoding for this launch. `env`: PS5UPLOAD_SOFTWARE_VIDEO
/// (empty says nothing); `saved`: the setting; `safe`: Safe graphics mode;
/// `crashed`: the start marker was left behind; `hw_seen`: the card's decoder
/// gave a picture here since the last crash. The variable wins; a crash
/// switches to software only when the card was in use, since otherwise there
/// is nothing left to switch, and saves that only when the card has not shown
/// it works since the last one.
pub fn video_decision(
    env: Option<&str>,
    saved: bool,
    safe: bool,
    crashed: bool,
    hw_seen: bool,
) -> VideoDecision {
    let d = |software, why| VideoDecision {
        software,
        why,
        recovered: false,
        save: false,
    };
    match env {
        Some(v) if !v.is_empty() => return d(v != "0", VideoWhy::Variable),
        _ => {}
    }
    if saved {
        return d(true, VideoWhy::Setting);
    }
    if safe {
        return d(true, VideoWhy::SafeMode);
    }
    if crashed {
        return VideoDecision {
            software: true,
            why: VideoWhy::Recovered,
            recovered: true,
            save: !hw_seen,
        };
    }
    d(false, VideoWhy::Default)
}

/// The codecs GStreamer's hardware decoders are named after.
const HW_CODECS: [&str; 6] = ["h264", "h265", "vp8", "vp9", "av1", "mpeg2"];

/// The graphics card's video decoders, by GStreamer element name: VA (`va`,
/// gst-plugins-bad; a second card's elements carry its render node, as in
/// `varenderD129h264dec`), the older VA-API plugin (`vaapi`), NVIDIA's
/// (`nv`) and the V4L2 stateless ones of ARM boards (`v4l2sl`). `render_nodes`:
/// the names in /dev/dri ("renderD128", ...).
pub fn hardware_decoders(render_nodes: &[String]) -> Vec<String> {
    let mut names = Vec::new();
    for prefix in ["va", "vaapi", "nv", "v4l2sl"] {
        for codec in HW_CODECS {
            names.push(format!("{prefix}{codec}dec"));
        }
    }
    names.push("vaapidecodebin".into());
    for node in render_nodes {
        for codec in HW_CODECS {
            names.push(format!("va{node}{codec}dec"));
        }
    }
    names
}

/// GST_PLUGIN_FEATURE_RANK with `names` at NONE added after what is set
/// already. An element the user ranked themselves keeps their rank; None when
/// there is nothing to add.
pub fn gst_rank_value(existing: Option<&str>, names: &[String]) -> Option<String> {
    let existing = existing.unwrap_or("").trim().trim_end_matches(',');
    let theirs: Vec<&str> = existing
        .split(',')
        .filter_map(|e| e.split(':').next())
        .map(str::trim)
        .filter(|n| !n.is_empty())
        .collect();
    let ours: Vec<String> = names
        .iter()
        .filter(|n| !theirs.contains(&n.as_str()))
        .map(|n| format!("{n}:NONE"))
        .collect();
    if ours.is_empty() {
        return None;
    }
    let ours = ours.join(",");
    Some(if existing.is_empty() {
        ours
    } else {
        format!("{existing},{ours}")
    })
}

/// What a start marker found at startup means: a crash during a picture start,
/// unless it is older than a day (a run that was killed long after, say by a
/// shutdown with the marker never cleared, is not evidence of anything).
pub fn marker_means_crash(age_secs: Option<u64>) -> bool {
    age_secs.is_some_and(|a| a < 24 * 60 * 60)
}

/// What this launch ended up with, for the page and Settings.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LaunchGraphics {
    /// WebKit's GPU compositing is off for this launch (whoever set it).
    pub compositing_off: bool,
    pub dmabuf_off: bool,
    /// Safe graphics mode was on at launch (the setting or the variable).
    pub safe_mode: bool,
    /// The stack was judged current (no rescue needed).
    pub current_stack: bool,
    /// The app set at least one of the variables itself.
    pub set_by_app: bool,
    /// Video is decoded without the graphics card this launch.
    pub software_video: bool,
    /// ...because the last run crashed while starting a picture (say so once).
    pub video_recovered: bool,
    /// ...for this launch only: the graphics card had given pictures here before.
    pub video_recovered_once: bool,
    /// Software decoding is saved on because of an earlier crash, not by the user.
    pub software_video_after_crash: bool,
}

static LAUNCH: OnceLock<LaunchGraphics> = OnceLock::new();

/// What this launch decided (the default before `apply`).
pub fn launch() -> LaunchGraphics {
    LAUNCH.get().copied().unwrap_or_default()
}

/// The page's flag (an init script on the main window): whether WebGL is read
/// back each frame here, so Remote Play draws with the 2D canvas.
pub fn page_flag_script() -> String {
    let l = LAUNCH.get().copied().unwrap_or_default();
    format!(
        "window.__PS5UPLOAD_LINUX_GRAPHICS__={};",
        serde_json::json!({
            "compositingOff": l.compositing_off,
            "softwareVideo": l.software_video,
            "videoRecovered": l.video_recovered,
            "videoRecoveredOnce": l.video_recovered_once,
            "softwareVideoAfterCrash": l.software_video_after_crash,
        })
    )
}

/// Decide and set the WebKit variables for this launch. Single-threaded at
/// this point (no Tauri runtime, no engine thread yet), so set_var is sound.
#[cfg(target_os = "linux")]
pub fn apply() {
    let session = probe();
    let saved = saved_path().is_some_and(|p| p.exists());
    let flag = std::env::args_os().skip(1).any(|a| a == SAFE_GRAPHICS_FLAG);
    let safe = safe_mode_wanted(
        flag,
        std::env::var("PS5UPLOAD_SAFE_GRAPHICS").ok().as_deref(),
        saved,
    );
    let mut set_by_app = false;
    let mut done = Vec::new();
    for (key, value) in webkit_workarounds(session, safe) {
        if std::env::var_os(key).is_none() {
            std::env::set_var(key, value);
            set_by_app = true;
            done.push(format!("{key}={value}"));
        } else {
            done.push(format!("{key} left as set"));
        }
    }
    let video = apply_video(safe);
    let env = |k: &str| std::env::var(k).ok();
    let launch = LaunchGraphics {
        compositing_off: var_disables(env("WEBKIT_DISABLE_COMPOSITING_MODE").as_deref()),
        dmabuf_off: var_disables(env("WEBKIT_DISABLE_DMABUF_RENDERER").as_deref()),
        safe_mode: safe,
        current_stack: current_stack(session),
        set_by_app,
        software_video: video.software,
        video_recovered: video.recovered,
        video_recovered_once: video.recovered_once,
        software_video_after_crash: video.after_crash,
    };
    // In every log and bug report: what was read and what was decided.
    eprintln!(
        "[linux] graphics: webkitgtk {}, nvidia {} (driver {}), {}, appimage {}, safe mode {} \
         (flag {flag}, saved {saved}) -> {} [{}]; WEBKIT_DISABLE_COMPOSITING_MODE={:?} \
         WEBKIT_DISABLE_DMABUF_RENDERER={:?}",
        session
            .webkit
            .map_or("unknown".into(), |(a, b)| format!("{a}.{b}")),
        session.nvidia,
        session
            .nvidia_driver
            .map_or("unknown".into(), |v| v.to_string()),
        if session.wayland { "wayland" } else { "x11" },
        session.appimage,
        safe,
        if launch.current_stack && !safe {
            "current stack, no rescues"
        } else {
            "rescues"
        },
        done.join(", "),
        env("WEBKIT_DISABLE_COMPOSITING_MODE"),
        env("WEBKIT_DISABLE_DMABUF_RENDERER"),
    );
    let _ = LAUNCH.set(launch);
}

/// What `apply_video` decided, for the page.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
struct VideoLaunch {
    software: bool,
    recovered: bool,
    recovered_once: bool,
    after_crash: bool,
}

/// Whether a saved `software-video` file was written by the crash recovery.
pub fn saved_after_crash(contents: Option<&str>) -> bool {
    contents.is_some_and(|c| c.trim() == SAVED_AFTER_CRASH)
}

/// Decide software or hardware video decoding (before the webview exists) and
/// set GST_PLUGIN_FEATURE_RANK for software.
/// Called on Linux only; compiled everywhere so every CI runner checks it.
fn apply_video(safe: bool) -> VideoLaunch {
    let path = user_config_file;
    let saved = path(SOFTWARE_VIDEO_FILE).is_some_and(|p| p.exists());
    // The start marker left by a run that died, or the one this app moved aside when its
    // window's web process died while a decoder was being made.
    let mut crashed = false;
    for name in [VIDEO_STARTING_FILE, VIDEO_CRASHED_FILE] {
        let marker = path(name);
        let age = marker
            .as_ref()
            .and_then(|p| std::fs::metadata(p).ok())
            .and_then(|m| m.modified().ok())
            .map(|t| t.elapsed().map_or(0, |d| d.as_secs()));
        crashed |= marker_means_crash(age);
        if let Some(m) = marker.as_ref().filter(|_| age.is_some()) {
            let _ = std::fs::remove_file(m);
        }
    }
    let hw_seen = path(VIDEO_HW_SEEN_FILE).is_some_and(|p| p.exists());
    let decision = video_decision(
        std::env::var(SOFTWARE_VIDEO_ENV).ok().as_deref(),
        saved,
        safe,
        crashed,
        hw_seen,
    );
    if decision.recovered && decision.save {
        // Saved, so the next launches keep it until the user turns it back on.
        if let Err(e) = write_file(path(SOFTWARE_VIDEO_FILE), SAVED_AFTER_CRASH) {
            eprintln!("[linux] could not save software decoding: {e}");
        }
    } else if decision.recovered {
        // One crash forgiven: the next one before the card gives a picture again is saved.
        let _ = set_flag_file(path(VIDEO_HW_SEEN_FILE), false);
    }
    let after_crash = saved_after_crash(
        path(SOFTWARE_VIDEO_FILE)
            .and_then(|p| std::fs::read_to_string(p).ok())
            .as_deref(),
    );
    let mut detail = String::new();
    if decision.software {
        let nodes: Vec<String> = std::fs::read_dir("/dev/dri")
            .map(|d| {
                d.filter_map(|e| e.ok())
                    .map(|e| e.file_name().to_string_lossy().into_owned())
                    .filter(|n| n.starts_with("renderD"))
                    .collect()
            })
            .unwrap_or_default();
        let existing = std::env::var(GST_RANK_ENV).ok();
        if let Some(v) = gst_rank_value(existing.as_deref(), &hardware_decoders(&nodes)) {
            std::env::set_var(GST_RANK_ENV, v);
        }
        if existing.is_some() {
            detail = format!("; added to your {GST_RANK_ENV}");
        }
    }
    if decision.recovered && !decision.save {
        detail.push_str(
            "; this launch only: the graphics card had given pictures here since the last crash",
        );
    }
    if decision.why == VideoWhy::Setting && after_crash {
        detail.push_str("; saved after an earlier crash while the picture started");
    }
    if crashed && !decision.recovered {
        detail.push_str("; the last Play crashed while starting the picture");
    }
    eprintln!(
        "[linux] video decoding: {} ({}){detail}",
        if decision.software {
            "software"
        } else {
            "hardware"
        },
        decision.why.as_str(),
    );
    VideoLaunch {
        software: decision.software,
        recovered: decision.recovered,
        recovered_once: decision.recovered && !decision.save,
        after_crash: decision.software && decision.why == VideoWhy::Setting && after_crash,
    }
}

/// Settings › Graphics: what this launch uses, and the saved switch.
#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GraphicsStatus {
    /// The Linux app (the only one with these switches).
    pub linux: bool,
    /// Safe graphics mode is saved on (takes effect at the next launch).
    pub saved: bool,
    /// Software video decoding is saved on (takes effect at the next launch).
    pub software_video_saved: bool,
    pub launch: LaunchGraphics,
}

/// Where Safe graphics mode is saved for this user.
fn saved_path() -> Option<PathBuf> {
    safe_mode_path(
        std::env::var("XDG_CONFIG_HOME").ok().as_deref(),
        std::env::var("HOME").ok().as_deref(),
    )
}

/// A file in this user's config folder.
fn user_config_file(name: &str) -> Option<PathBuf> {
    config_file(
        std::env::var("XDG_CONFIG_HOME").ok().as_deref(),
        std::env::var("HOME").ok().as_deref(),
        name,
    )
}

/// Write a small file in the config folder (made if missing).
fn write_file(path: Option<PathBuf>, contents: &str) -> Result<(), String> {
    let path = path.ok_or("no home folder")?;
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir).map_err(|e| format!("{}: {e}", dir.display()))?;
    }
    std::fs::write(&path, format!("{contents}\n")).map_err(|e| format!("{}: {e}", path.display()))
}

/// Create (`on`) or remove a flag file.
fn set_flag_file(path: Option<PathBuf>, on: bool) -> Result<(), String> {
    if on {
        return write_file(path, "1");
    }
    let path = path.ok_or("no home folder")?;
    if let Err(e) = std::fs::remove_file(&path) {
        if e.kind() != std::io::ErrorKind::NotFound {
            return Err(format!("{}: {e}", path.display()));
        }
    }
    Ok(())
}

#[tauri::command]
pub fn linux_graphics_get() -> GraphicsStatus {
    GraphicsStatus {
        linux: cfg!(target_os = "linux"),
        saved: saved_path().is_some_and(|p| p.exists()),
        software_video_saved: user_config_file(SOFTWARE_VIDEO_FILE).is_some_and(|p| p.exists()),
        launch: LAUNCH.get().copied().unwrap_or_default(),
    }
}

/// Save software video decoding on or off. Read at the next launch: GStreamer
/// reads its rank override when the web process starts.
#[tauri::command]
pub fn linux_video_software_set(on: bool) -> Result<GraphicsStatus, String> {
    if !cfg!(target_os = "linux") {
        return Err("Software video decoding is set here for the Linux app only".into());
    }
    set_flag_file(user_config_file(SOFTWARE_VIDEO_FILE), on)?;
    Ok(linux_graphics_get())
}

/// The page is about to ask WebKit for a video decoder (`on`), or has its
/// picture / stopped (`!on`). Left behind by a crash, the next launch decodes
/// in software. Nothing outside Linux.
#[tauri::command]
pub fn linux_video_starting(on: bool) -> Result<(), String> {
    if !cfg!(target_os = "linux") {
        return Ok(());
    }
    set_flag_file(user_config_file(VIDEO_STARTING_FILE), on)
}

/// The graphics card's decoder gave a picture (the page saw NV12 frames with hardware
/// decoding on): one later crash while a picture starts then switches to software for one
/// launch only. Nothing outside Linux; written once.
#[tauri::command]
pub fn linux_video_hardware_seen() -> Result<(), String> {
    if !cfg!(target_os = "linux") {
        return Ok(());
    }
    let path = user_config_file(VIDEO_HW_SEEN_FILE);
    if path.as_ref().is_some_and(|p| p.exists()) {
        return Ok(());
    }
    eprintln!("[linux] video decoding: the graphics card gave a picture");
    set_flag_file(path, true)
}

/// The window's web process died: move the start marker aside when a decoder was being made,
/// so the reloaded page cannot clear it and the next launch still sees the crash. True when it
/// was there.
pub fn keep_marker_after_web_process_died() -> bool {
    let (Some(from), Some(to)) = (
        user_config_file(VIDEO_STARTING_FILE),
        user_config_file(VIDEO_CRASHED_FILE),
    ) else {
        return false;
    };
    from.exists() && std::fs::rename(&from, &to).is_ok()
}

/// Save Safe graphics mode on or off. Read at the next launch: the variables
/// must be set before the webview starts.
#[tauri::command]
pub fn linux_graphics_safe_mode_set(on: bool) -> Result<GraphicsStatus, String> {
    if !cfg!(target_os = "linux") {
        return Err("Safe graphics mode is for the Linux app".into());
    }
    set_flag_file(saved_path(), on)?;
    Ok(linux_graphics_get())
}

/// The environment variable a re-exec carries so it never happens twice.
pub const PRELOADED_MARK: &str = "PS5UPLOAD_WAYLAND_PRELOADED";

/// The system's `libwayland-client.so.0` from `ldconfig -p` output, or None.
pub fn system_wayland_from_ldconfig(output: &str) -> Option<String> {
    output
        .lines()
        .find(|l| l.contains("libwayland-client.so.0"))
        .and_then(|l| l.rsplit_once("=> "))
        .map(|(_, p)| p.trim().to_string())
        .filter(|p| p.starts_with('/'))
}

/// Whether to restart this process once with the system's libwayland-client preloaded, and
/// with which library. The AppImage carries its own copy; on Wayland + NVIDIA one older than the
/// compositor leaves the window white (issue #285). The Linux .zip's PS5Upload.sh does this
/// before launch; doing it here makes the bare .AppImage (and launchers that run it directly,
/// such as Shelly) the same. Never when the user set LD_PRELOAD, and never twice.
pub fn wayland_preload(
    session: GraphicsSession,
    in_appimage: bool,
    ld_preload_set: bool,
    already: bool,
    system_lib: Option<&str>,
) -> Option<String> {
    if !(session.wayland && session.nvidia && in_appimage) || ld_preload_set || already {
        return None;
    }
    system_lib.map(str::to_string)
}

/// Restart once with system libraries preloaded (the same process: exec replaces it, so the
/// AppImage runtime still waits for it): the system's libwayland-client when `wayland_preload`
/// says so, and the system's libva when `linux_va::libva_preload` does (#996: the AppImage's own
/// libva can't open the computer's video driver, so video was decoded without the graphics
/// card). Returns only when nothing needed doing or the exec failed.
#[cfg(target_os = "linux")]
pub fn reexec_with_system_libs() {
    use crate::linux_va;
    use std::os::unix::process::CommandExt;
    let ld = std::env::var("LD_PRELOAD").ok().filter(|v| !v.is_empty());
    let already = std::env::var_os(PRELOADED_MARK).is_some();
    let in_appimage = std::env::var_os("APPIMAGE").is_some();
    if already || !in_appimage {
        return;
    }
    let session = probe();
    let ldconfig = ["ldconfig", "/sbin/ldconfig", "/usr/sbin/ldconfig"]
        .iter()
        .find_map(|ldc| {
            let o = std::process::Command::new(ldc).arg("-p").output().ok()?;
            o.status
                .success()
                .then(|| String::from_utf8_lossy(&o.stdout).into_owned())
        })
        .unwrap_or_default();
    let mut add = Vec::new();
    if let Some(lib) = wayland_preload(
        session,
        in_appimage,
        ld.is_some(),
        already,
        system_wayland_from_ldconfig(&ldconfig).as_deref(),
    ) {
        add.push(lib);
    }
    let tag = linux_va::ldconfig_tag();
    let system = linux_va::lib_from_ldconfig(&ldconfig, "libva.so.2", tag).and_then(|libva| {
        let real = std::fs::canonicalize(&libva).ok()?;
        Some(linux_va::SystemLibva {
            libva_drm: linux_va::lib_from_ldconfig(&ldconfig, "libva-drm.so.2", tag)?,
            real_name: real.file_name()?.to_string_lossy().into_owned(),
            libva,
        })
    });
    let va = linux_va::libva_preload(
        in_appimage,
        std::env::var(linux_va::SYSTEM_LIBVA_ENV).ok().as_deref(),
        ld.as_deref(),
        system.as_ref(),
    );
    if let Some(v) = &va {
        add.extend(v.iter().cloned());
    }
    let Some(value) = linux_va::preload_value(ld.as_deref(), &add) else {
        return;
    };
    let Ok(exe) = std::env::current_exe() else {
        return;
    };
    let mut cmd = std::process::Command::new(exe);
    cmd.args(std::env::args_os().skip(1))
        .env("LD_PRELOAD", &value)
        .env(PRELOADED_MARK, "1");
    if let (Some(_), Some(s)) = (&va, &system) {
        cmd.env(linux_va::LIBVA_PRELOADED_ENV, &s.real_name);
        // The folders the system libva searches anyway. Set, GStreamer looks at its VA plugin
        // again instead of trusting a cache from runs that found no decoder.
        if std::env::var_os("LIBVA_DRIVERS_PATH").is_none() {
            if let Some(p) = std::fs::read(&s.libva)
                .ok()
                .and_then(|b| linux_va::libva_default_drivers_path(&b))
            {
                cmd.env("LIBVA_DRIVERS_PATH", p);
            }
        }
    }
    let err = cmd.exec();
    eprintln!("[linux] could not restart with {value} preloaded: {err}");
}

/// Probe the real session. Kept apart from the decision logic above so the
/// decisions stay testable without a Linux box, an NVIDIA card and a
/// compositor.
#[cfg(target_os = "linux")]
pub fn probe() -> GraphicsSession {
    GraphicsSession {
        wayland: detect_wayland(
            std::env::var("XDG_SESSION_TYPE").ok().as_deref(),
            std::env::var("WAYLAND_DISPLAY").ok().as_deref(),
        ),
        nvidia: nvidia_driver_loaded(),
        nvidia_driver: ["/sys/module/nvidia/version", "/proc/driver/nvidia/version"]
            .iter()
            .find_map(|p| {
                std::fs::read_to_string(p)
                    .ok()
                    .as_deref()
                    .and_then(nvidia_major)
            }),
        webkit: webkit_version(),
        appimage: std::env::var_os("APPIMAGE").is_some(),
    }
}

/// The WebKitGTK this process is linked with, asked of the library itself (so
/// the AppImage's bundled copy reports its own version). Needs no GTK init.
#[cfg(target_os = "linux")]
fn webkit_version() -> Option<(u32, u32)> {
    // SAFETY: plain getters of constants in the already-loaded library.
    let (major, minor) = unsafe {
        (
            webkit2gtk_sys::webkit_get_major_version(),
            webkit2gtk_sys::webkit_get_minor_version(),
        )
    };
    (major > 0).then_some((major, minor))
}

/// Whether the proprietary NVIDIA kernel module is loaded.
///
/// Both paths are created by the proprietary driver and by nothing else, and
/// reading them needs no libraries, no X/Wayland connection and no GPU query
/// — this runs before the window exists.
#[cfg(target_os = "linux")]
fn nvidia_driver_loaded() -> bool {
    std::path::Path::new("/proc/driver/nvidia/version").exists()
        || std::path::Path::new("/sys/module/nvidia").exists()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_appimage_preloads_the_system_wayland_only_where_it_must() {
        let nv_wl = GraphicsSession {
            wayland: true,
            nvidia: true,
            ..Default::default()
        };
        let lib = Some("/usr/lib/libwayland-client.so.0");
        assert_eq!(
            wayland_preload(nv_wl, true, false, false, lib).as_deref(),
            lib
        );
        // Not an AppImage (deb, rpm): its own libraries are the system's.
        assert_eq!(wayland_preload(nv_wl, false, false, false, lib), None);
        // The user's own LD_PRELOAD wins; and never twice.
        assert_eq!(wayland_preload(nv_wl, true, true, false, lib), None);
        assert_eq!(wayland_preload(nv_wl, true, false, true, lib), None);
        // Other stacks, or no system copy found.
        assert_eq!(
            wayland_preload(
                GraphicsSession {
                    wayland: true,
                    nvidia: false,
                    ..Default::default()
                },
                true,
                false,
                false,
                lib
            ),
            None
        );
        assert_eq!(
            wayland_preload(
                GraphicsSession {
                    wayland: false,
                    nvidia: true,
                    ..Default::default()
                },
                true,
                false,
                false,
                lib
            ),
            None
        );
        assert_eq!(wayland_preload(nv_wl, true, false, false, None), None);
    }

    #[test]
    fn the_system_wayland_is_read_from_ldconfig() {
        let out = "\t1234 libs found in cache `/etc/ld.so.cache'\n\
            \tlibwayland-cursor.so.0 (libc6,x86-64) => /usr/lib/libwayland-cursor.so.0\n\
            \tlibwayland-client.so.0 (libc6,x86-64) => /usr/lib/libwayland-client.so.0\n";
        assert_eq!(
            system_wayland_from_ldconfig(out).as_deref(),
            Some("/usr/lib/libwayland-client.so.0")
        );
        assert_eq!(system_wayland_from_ldconfig("nothing here"), None);
    }

    #[test]
    fn wayland_detected_from_session_type() {
        assert!(detect_wayland(Some("wayland"), None));
        assert!(!detect_wayland(Some("x11"), None));
    }

    #[test]
    fn wayland_session_type_is_case_insensitive() {
        // Set by the display manager; casing is not guaranteed.
        assert!(detect_wayland(Some("Wayland"), None));
    }

    #[test]
    fn wayland_detected_from_display_socket_alone() {
        // A session started outside a display manager may leave
        // XDG_SESSION_TYPE unset while WAYLAND_DISPLAY is present.
        assert!(detect_wayland(None, Some("wayland-0")));
    }

    #[test]
    fn empty_wayland_display_does_not_count() {
        // An exported-but-empty var means no socket, not a Wayland session.
        assert!(!detect_wayland(None, Some("")));
    }

    #[test]
    fn no_wayland_signals_means_x11() {
        assert!(!detect_wayland(None, None));
    }

    #[test]
    fn session_type_x11_wins_over_a_stale_wayland_display() {
        // XDG_SESSION_TYPE is the authoritative answer when present; a
        // leftover WAYLAND_DISPLAY inherited from a parent shell is not.
        assert!(!detect_wayland(Some("x11"), Some("wayland-0")));
    }

    /// An old stack: the WebKitGTK and NVIDIA versions unknown.
    fn old(wayland: bool, nvidia: bool) -> GraphicsSession {
        GraphicsSession {
            wayland,
            nvidia,
            ..Default::default()
        }
    }

    /// The user's Ubuntu 26.04 PC: NVIDIA 595 on Wayland, WebKitGTK 2.52, from the .deb.
    fn current_nvidia_wayland() -> GraphicsSession {
        GraphicsSession {
            wayland: true,
            nvidia: true,
            nvidia_driver: Some(595),
            webkit: Some((2, 52)),
            appimage: false,
        }
    }

    #[test]
    fn an_old_or_unknown_stack_disables_the_dmabuf_renderer() {
        // The old default, kept wherever the stack is not known to be current.
        for &(wayland, nvidia) in &[(false, false), (true, false), (false, true), (true, true)] {
            let vars = webkit_workarounds(old(wayland, nvidia), false);
            assert!(
                vars.iter()
                    .any(|&(k, v)| k == "WEBKIT_DISABLE_DMABUF_RENDERER" && v == "1"),
                "missing DMABUF rescue for wayland={wayland} nvidia={nvidia}"
            );
        }
    }

    #[test]
    fn old_nvidia_on_wayland_also_disables_compositing() {
        // Issue #285: DMABUF alone was not enough on CachyOS + NVIDIA +
        // Wayland; the window stayed white until compositing was off too.
        let vars = webkit_workarounds(old(true, true), false);
        assert!(vars
            .iter()
            .any(|&(k, v)| k == "WEBKIT_DISABLE_COMPOSITING_MODE" && v == "1"));
        // A driver before explicit sync on a current WebKitGTK: still old.
        let s = GraphicsSession {
            nvidia_driver: Some(550),
            ..current_nvidia_wayland()
        };
        assert_eq!(webkit_workarounds(s, false).len(), 2);
        // A current driver on a WebKitGTK before 2.46: still old.
        let s = GraphicsSession {
            webkit: Some((2, 44)),
            ..current_nvidia_wayland()
        };
        assert_eq!(webkit_workarounds(s, false).len(), 2);
    }

    #[test]
    fn compositing_stays_on_for_everyone_else() {
        // Disabling it drops the whole page to software rendering, which
        // this app feels on scrolling — its main screens are long lists.
        // That regression is why it is not a blanket default, so it must
        // stay off for stacks that do not need it.
        for &(wayland, nvidia) in &[(false, false), (true, false), (false, true)] {
            let vars = webkit_workarounds(old(wayland, nvidia), false);
            assert!(
                !vars
                    .iter()
                    .any(|&(k, _)| k == "WEBKIT_DISABLE_COMPOSITING_MODE"),
                "compositing must not be disabled for wayland={wayland} nvidia={nvidia}"
            );
        }
    }

    const DMABUF: (&str, &str) = ("WEBKIT_DISABLE_DMABUF_RENDERER", "1");
    const COMPOSITING: (&str, &str) = ("WEBKIT_DISABLE_COMPOSITING_MODE", "1");
    type Vars = Vec<(&'static str, &'static str)>;

    #[test]
    fn a_current_stack_needs_no_rescue() {
        assert!(webkit_workarounds(current_nvidia_wayland(), false).is_empty());
        // Exactly the thresholds.
        let s = GraphicsSession {
            nvidia_driver: Some(NVIDIA_EXPLICIT_SYNC),
            webkit: Some(WEBKIT_CURRENT),
            ..current_nvidia_wayland()
        };
        assert!(webkit_workarounds(s, false).is_empty());
    }

    #[test]
    fn only_the_measured_stack_changes_the_old_default() {
        // (session, expected) for every stack the app meets. Only NVIDIA
        // 555+ on Wayland with WebKitGTK 2.46+ outside the AppImage was shown
        // to work without the rescues; everything else keeps them exactly.
        let new_webkit = Some((2, 52));
        let old_webkit = Some((2, 44));
        let s = |wayland, nvidia, nvidia_driver, webkit| GraphicsSession {
            wayland,
            nvidia,
            nvidia_driver,
            webkit,
            appimage: false,
        };
        let matrix: Vec<(&str, GraphicsSession, Vars)> = vec![
            (
                "nvidia new, wayland",
                s(true, true, Some(595), new_webkit),
                vec![],
            ),
            (
                "nvidia 555, wayland",
                s(true, true, Some(555), new_webkit),
                vec![],
            ),
            (
                "nvidia 550, wayland",
                s(true, true, Some(550), new_webkit),
                vec![DMABUF, COMPOSITING],
            ),
            (
                "nvidia old webkit",
                s(true, true, Some(595), old_webkit),
                vec![DMABUF, COMPOSITING],
            ),
            (
                "nvidia driver unread",
                s(true, true, None, new_webkit),
                vec![DMABUF, COMPOSITING],
            ),
            (
                "nvidia webkit unread",
                s(true, true, Some(595), None),
                vec![DMABUF, COMPOSITING],
            ),
            (
                "nvidia new, x11",
                s(false, true, Some(595), new_webkit),
                vec![DMABUF],
            ),
            (
                "nvidia old, x11",
                s(false, true, Some(535), old_webkit),
                vec![DMABUF],
            ),
            // AMD / Intel (Mesa): no NVIDIA driver, whatever the WebKitGTK.
            (
                "mesa wayland, new webkit",
                s(true, false, None, new_webkit),
                vec![DMABUF],
            ),
            (
                "mesa x11, new webkit",
                s(false, false, None, new_webkit),
                vec![DMABUF],
            ),
            (
                "mesa wayland, old webkit",
                s(true, false, None, old_webkit),
                vec![DMABUF],
            ),
            (
                "mesa, nothing read",
                s(true, false, None, None),
                vec![DMABUF],
            ),
        ];
        for (name, session, want) in matrix {
            assert_eq!(webkit_workarounds(session, false), want, "{name}");
            assert_eq!(current_stack(session), want.is_empty(), "{name}");
            // Safe graphics mode: both, on every one of them.
            assert_eq!(
                webkit_workarounds(session, true),
                vec![DMABUF, COMPOSITING],
                "{name} safe"
            );
        }
    }

    #[test]
    fn the_appimage_keeps_the_rescues() {
        // Its bundled libraries: #285 needed them on a current NVIDIA driver.
        let s = GraphicsSession {
            appimage: true,
            ..current_nvidia_wayland()
        };
        assert_eq!(
            webkit_workarounds(s, false),
            vec![
                ("WEBKIT_DISABLE_DMABUF_RENDERER", "1"),
                ("WEBKIT_DISABLE_COMPOSITING_MODE", "1")
            ]
        );
    }

    #[test]
    fn safe_mode_sets_both_on_any_stack() {
        let both = vec![
            ("WEBKIT_DISABLE_DMABUF_RENDERER", "1"),
            ("WEBKIT_DISABLE_COMPOSITING_MODE", "1"),
        ];
        assert_eq!(webkit_workarounds(current_nvidia_wayland(), true), both);
        assert_eq!(webkit_workarounds(old(false, false), true), both);
    }

    #[test]
    fn safe_mode_from_the_flag_the_variable_or_the_setting() {
        assert!(!safe_mode_wanted(false, None, false));
        assert!(safe_mode_wanted(false, None, true));
        assert!(safe_mode_wanted(false, Some("1"), false));
        // "0" turns a saved setting off for this launch; empty says nothing.
        assert!(!safe_mode_wanted(false, Some("0"), true));
        assert!(safe_mode_wanted(false, Some(""), true));
        // The flag always turns it on.
        assert!(safe_mode_wanted(true, None, false));
        assert!(safe_mode_wanted(true, Some("0"), false));
    }

    #[test]
    fn webkit_reads_anything_but_zero_as_disable() {
        assert!(!var_disables(None));
        assert!(!var_disables(Some("0")));
        assert!(var_disables(Some("1")));
        assert!(var_disables(Some("")));
    }

    #[test]
    fn nvidia_version_is_read_from_either_file() {
        assert_eq!(nvidia_major("595.99.02\n"), Some(595));
        let proc_open = "NVRM version: NVIDIA UNIX Open Kernel Module for x86_64  595.99.02  Release Build  (dvs-builder@U22-I3-AE18-23-3)  Thu Oct  2 2026\nGCC version:  gcc version 15.2.0 (Ubuntu 15.2.0-4ubuntu4)\n";
        assert_eq!(nvidia_major(proc_open), Some(595));
        let proc_old = "NVRM version: NVIDIA UNIX x86_64 Kernel Module  535.183.01  Sun May 12 19:39:15 UTC 2024\nGCC version:  gcc version 12.3.0\n";
        assert_eq!(nvidia_major(proc_old), Some(535));
        assert_eq!(nvidia_major(""), None);
        assert_eq!(nvidia_major("NVRM version: garbage x86_64"), None);
    }

    #[test]
    fn safe_mode_file_lives_in_the_app_config_folder() {
        assert_eq!(
            safe_mode_path(None, Some("/home/u")),
            Some(PathBuf::from(
                "/home/u/.config/com.phantomptr.ps5upload/safe-graphics"
            ))
        );
        assert_eq!(
            safe_mode_path(Some("/x/cfg"), Some("/home/u")),
            Some(PathBuf::from(
                "/x/cfg/com.phantomptr.ps5upload/safe-graphics"
            ))
        );
        // A relative XDG_CONFIG_HOME is invalid by the spec: ignored.
        assert_eq!(
            safe_mode_path(Some("cfg"), Some("/home/u")),
            Some(PathBuf::from(
                "/home/u/.config/com.phantomptr.ps5upload/safe-graphics"
            ))
        );
        assert_eq!(safe_mode_path(None, None), None);
        // The folder is named after the app's identifier.
        assert!(include_str!("../tauri.conf.json")
            .contains(&format!("\"identifier\": \"{APP_IDENTIFIER}\"")));
    }

    fn names(v: &[&str]) -> Vec<String> {
        v.iter().map(|s| s.to_string()).collect()
    }

    #[test]
    fn video_decoding_defaults_to_the_graphics_card() {
        let d = video_decision(None, false, false, false, false);
        assert!(!d.software);
        assert_eq!(d.why, VideoWhy::Default);
        assert!(!d.recovered);
        // An empty variable says nothing.
        assert!(!video_decision(Some(""), false, false, false, false).software);
    }

    #[test]
    fn software_video_from_the_setting_or_safe_mode() {
        let d = video_decision(None, true, false, false, false);
        assert!(d.software && d.why == VideoWhy::Setting && !d.recovered);
        let d = video_decision(None, false, true, false, false);
        assert!(d.software && d.why == VideoWhy::SafeMode && !d.recovered);
    }

    #[test]
    fn a_crash_while_starting_the_picture_switches_to_software_once() {
        let d = video_decision(None, false, false, true, false);
        assert!(d.software && d.recovered && d.save);
        assert_eq!(d.why, VideoWhy::Recovered);
        // Already in software: nothing to switch, nothing to announce.
        assert!(!video_decision(None, true, false, true, false).recovered);
        assert!(!video_decision(None, false, true, true, false).recovered);
    }

    #[test]
    fn one_crash_after_the_card_gave_pictures_is_for_this_launch_only() {
        // #996: hardware decoding had worked all evening, then one crash while a picture
        // started saved software for good. Now that crash costs one launch.
        let d = video_decision(None, false, false, true, true);
        assert!(d.software && d.recovered && !d.save);
        assert_eq!(d.why, VideoWhy::Recovered);
        // No crash: the card, whatever was seen.
        let d = video_decision(None, false, false, false, true);
        assert!(!d.software && !d.recovered && !d.save);
        // The setting still wins over a forgiven crash.
        let d = video_decision(None, true, false, true, true);
        assert!(d.software && !d.recovered && d.why == VideoWhy::Setting);
        // So does the variable.
        let d = video_decision(Some("0"), false, false, true, true);
        assert!(!d.software && !d.recovered);
    }

    #[test]
    fn the_recovery_marks_its_own_save() {
        assert!(saved_after_crash(Some("crash\n")));
        assert!(saved_after_crash(Some("crash")));
        // What the setting writes, an empty file and an unreadable one.
        assert!(!saved_after_crash(Some("1\n")));
        assert!(!saved_after_crash(Some("")));
        assert!(!saved_after_crash(None));
    }

    #[test]
    fn the_variable_wins_both_ways() {
        let d = video_decision(Some("1"), false, false, false, false);
        assert!(d.software && d.why == VideoWhy::Variable);
        // "0": the graphics card, over the setting, safe mode and a crash.
        let d = video_decision(Some("0"), true, true, true, false);
        assert!(!d.software && !d.recovered && d.why == VideoWhy::Variable);
    }

    #[test]
    fn only_a_fresh_marker_counts_as_a_crash() {
        assert!(!marker_means_crash(None));
        assert!(marker_means_crash(Some(0)));
        assert!(marker_means_crash(Some(3600)));
        assert!(!marker_means_crash(Some(2 * 24 * 3600)));
    }

    #[test]
    fn the_hardware_decoders_cover_va_vaapi_and_every_card() {
        let n = hardware_decoders(&names(&["renderD128", "renderD129"]));
        for want in [
            "vah264dec",
            "vah265dec",
            "vaav1dec",
            "vavp9dec",
            "vaapih264dec",
            "vaapih265dec",
            "vaapidecodebin",
            "nvh264dec",
            "nvh265dec",
            "v4l2slh264dec",
            "varenderD129h264dec",
            "varenderD129h265dec",
        ] {
            assert!(n.iter().any(|x| x == want), "{want}");
        }
        // The software decoders are never touched.
        assert!(!n
            .iter()
            .any(|x| x.starts_with("avdec") || x.contains("openh264")));
    }

    #[test]
    fn the_rank_override_keeps_the_users_own_value() {
        let ours = names(&["vah264dec", "vah265dec"]);
        assert_eq!(
            gst_rank_value(None, &ours).as_deref(),
            Some("vah264dec:NONE,vah265dec:NONE")
        );
        assert_eq!(
            gst_rank_value(Some(""), &ours).as_deref(),
            Some("vah264dec:NONE,vah265dec:NONE")
        );
        // Appended after theirs, never instead of it.
        assert_eq!(
            gst_rank_value(Some("avdec_h264:MAX"), &ours).as_deref(),
            Some("avdec_h264:MAX,vah264dec:NONE,vah265dec:NONE")
        );
        assert_eq!(
            gst_rank_value(Some("avdec_h264:MAX,"), &ours).as_deref(),
            Some("avdec_h264:MAX,vah264dec:NONE,vah265dec:NONE")
        );
        // An element they ranked keeps their rank.
        assert_eq!(
            gst_rank_value(Some("vah264dec:PRIMARY"), &ours).as_deref(),
            Some("vah264dec:PRIMARY,vah265dec:NONE")
        );
        // All theirs already: nothing to set.
        assert_eq!(
            gst_rank_value(Some("vah264dec:NONE,vah265dec:256"), &ours),
            None
        );
    }

    #[test]
    fn the_video_files_live_beside_safe_graphics() {
        assert_eq!(
            config_file(None, Some("/home/u"), SOFTWARE_VIDEO_FILE),
            Some(PathBuf::from(
                "/home/u/.config/com.phantomptr.ps5upload/software-video"
            ))
        );
        assert_eq!(
            config_file(Some("/x"), None, VIDEO_STARTING_FILE),
            Some(PathBuf::from("/x/com.phantomptr.ps5upload/video-starting"))
        );
    }

    #[test]
    fn the_page_flag_carries_the_video_decision() {
        let s = page_flag_script();
        assert!(s.contains("\"softwareVideo\""), "{s}");
        assert!(s.contains("\"videoRecovered\""), "{s}");
        assert!(s.contains("\"videoRecoveredOnce\""), "{s}");
        assert!(s.contains("\"softwareVideoAfterCrash\""), "{s}");
    }

    #[test]
    fn the_new_video_files_live_beside_the_marker() {
        assert_eq!(
            config_file(None, Some("/home/u"), VIDEO_HW_SEEN_FILE),
            Some(PathBuf::from(
                "/home/u/.config/com.phantomptr.ps5upload/video-hw-seen"
            ))
        );
        assert_eq!(
            config_file(Some("/x"), None, VIDEO_CRASHED_FILE),
            Some(PathBuf::from("/x/com.phantomptr.ps5upload/video-crashed"))
        );
    }
}
