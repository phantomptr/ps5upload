//! Linux: the graphics card's video decoders from inside the AppImage (#996), and a probe of
//! which GStreamer decoder Remote Play's picture really gets.
//!
//! WebKitGTK decodes WebCodecs video with GStreamer. The AppImage carries its own GStreamer,
//! including the VA plugin (`vah264dec`, `vah265dec`, ...) and the libva it was built with
//! (VA-API 1.20, from the build machine). That libva can't use the computer's own VA driver on
//! most systems:
//!
//! - it looks for drivers only where the build machine keeps them
//!   (`/usr/lib/x86_64-linux-gnu/dri`); Arch, CachyOS, SteamOS and Fedora keep them elsewhere;
//! - a driver built for a newer libva can't be loaded by an older one (Mesa names its entry point
//!   after the libva it was built with, and libva only looks for its own version and older).
//!
//! The VA plugin then registers no decoders, WebKit takes the software one, and nothing says so:
//! `prefer-hardware` is accepted whatever decoder ends up used.
//!
//! The fix keeps the AppImage's GStreamer but has it use the system's libva (and so the system's
//! driver, with the version it was built for): the app restarts once with the system's
//! `libva.so.2` and `libva-drm.so.2` preloaded, when the system has a libva at least as new as
//! ours. `LIBVA_DRIVERS_PATH` is set to the folders that libva itself searches, which changes
//! nothing for libva but makes GStreamer look at the VA plugin again rather than trust its cache
//! from runs that found no decoders. `PS5UPLOAD_SYSTEM_LIBVA=0` turns this off.
//!
//! The decisions are pure functions, compiled and tested on every runner; only Linux calls them.
#![cfg_attr(not(target_os = "linux"), allow(dead_code))]

use serde::Serialize;

/// The VA-API minor version of the libva the AppImage carries (Ubuntu 24.04's libva 2.20,
/// VA-API 1.20). An older system libva is left alone: our GStreamer was built against this one.
pub const BUNDLED_VA_MINOR: u32 = 20;
/// "0" keeps the AppImage's own libva.
pub const SYSTEM_LIBVA_ENV: &str = "PS5UPLOAD_SYSTEM_LIBVA";
/// Set on the restarted process: the system libva it preloaded.
pub const LIBVA_PRELOADED_ENV: &str = "PS5UPLOAD_SYSTEM_LIBVA_PRELOADED";
/// The child process that answers which decoders GStreamer has.
pub const GST_PROBE_ARG: &str = "--ps5upload-gst-probe";

/// The library for `soname` in `ldconfig -p` output, for this process's architecture (`tag`:
/// "x86-64", "AArch64"; a 32-bit copy is listed as plain "libc6"). None when not listed.
pub fn lib_from_ldconfig(output: &str, soname: &str, tag: &str) -> Option<String> {
    output.lines().find_map(|l| {
        let l = l.trim();
        let rest = l.strip_prefix(soname)?.strip_prefix(' ')?;
        let (flags, path) = rest.rsplit_once("=> ")?;
        let path = path.trim();
        (flags.contains(tag) && path.starts_with('/')).then(|| path.to_string())
    })
}

/// The ldconfig tag of this architecture.
pub fn ldconfig_tag() -> &'static str {
    if cfg!(target_arch = "aarch64") {
        "AArch64"
    } else {
        "x86-64"
    }
}

/// The VA-API minor version from libva's real file name: "libva.so.2.2200.0" -> 22.
pub fn libva_minor(file_name: &str) -> Option<u32> {
    let (_, rest) = file_name.split_once(".so.2.")?;
    let n: u32 = rest.split('.').next()?.parse().ok()?;
    Some(n / 100)
}

/// The driver folders a libva searches by default, read from the library file: a string of
/// absolute folders separated by ':', each ending in a folder named "dri..." ("/usr/lib/dri",
/// "/usr/lib64/dri-nonfree:/usr/lib64/dri-freeworld:/usr/lib64/dri").
pub fn libva_default_drivers_path(bytes: &[u8]) -> Option<String> {
    bytes
        .split(|&b| b == 0)
        .filter(|s| s.len() > 4 && s.len() < 512 && s[0] == b'/')
        .filter_map(|s| std::str::from_utf8(s).ok())
        .find(|s| {
            s.chars().all(|c| c.is_ascii_graphic())
                && s.split(':').all(|p| {
                    p.starts_with('/')
                        && !p.starts_with("/dev/")
                        && p.rsplit('/')
                            .next()
                            .is_some_and(|last| last.starts_with("dri"))
                })
        })
        .map(str::to_string)
}

/// What the system offers: its libva and libva-drm (paths as ldconfig gives them) and libva's
/// real file name (for its version).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SystemLibva {
    pub libva: String,
    pub libva_drm: String,
    pub real_name: String,
}

/// The system libraries to preload so the AppImage's GStreamer uses the system's libva, or None:
/// outside the AppImage (the system's GStreamer already uses it), turned off with
/// `PS5UPLOAD_SYSTEM_LIBVA=0`, already in LD_PRELOAD, missing, or older than ours.
pub fn libva_preload(
    in_appimage: bool,
    opt_out: Option<&str>,
    ld_preload: Option<&str>,
    system: Option<&SystemLibva>,
) -> Option<Vec<String>> {
    if !in_appimage || opt_out == Some("0") {
        return None;
    }
    if ld_preload.is_some_and(|v| v.contains("libva.so") || v.contains("libva-drm.so")) {
        return None;
    }
    let s = system?;
    if libva_minor(&s.real_name)? < BUNDLED_VA_MINOR {
        return None;
    }
    Some(vec![s.libva.clone(), s.libva_drm.clone()])
}

/// LD_PRELOAD with `add` after what is there (separated by ':', which the dynamic linker reads
/// like a space). None when there is nothing to add.
pub fn preload_value(existing: Option<&str>, add: &[String]) -> Option<String> {
    if add.is_empty() {
        return None;
    }
    let mut parts: Vec<&str> = existing
        .unwrap_or("")
        .split([':', ' '])
        .filter(|p| !p.is_empty())
        .collect();
    for a in add {
        if !parts.contains(&a.as_str()) {
            parts.push(a);
        }
    }
    Some(parts.join(":"))
}

// ── The probe ───────────────────────────────────────────────────────────────

/// GStreamer's ranks: an element at NONE (0) is never picked.
pub const GST_RANK_NONE: u32 = 0;

/// One decoder GStreamer has, with its rank.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct ProbeDecoder {
    pub name: String,
    pub rank: u32,
    /// A graphics card decoder.
    pub hw: bool,
}

/// What the probe found, for the page and the bug report.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize)]
pub struct GstProbe {
    /// The decoders found for H.264 and HEVC.
    pub h264: Vec<ProbeDecoder>,
    pub h265: Vec<ProbeDecoder>,
    /// A graphics card decoder outranks every software one, so GStreamer picks it.
    pub hardware_h264: bool,
    pub hardware_h265: bool,
    /// The libva files GStreamer's VA plugin loaded ("<app>/" for the AppImage's own).
    pub libva: Vec<String>,
    /// The VA plugin is there (it registers decoders only for a card its libva can open).
    pub va_plugin: bool,
    /// The system libva preloaded at launch, if any.
    pub libva_preloaded: Option<String>,
    pub appimage: bool,
    pub error: Option<String>,
    /// The graphics cards' render nodes and their kernel drivers (WebKitGTK hides the card's name
    /// from the page's WebGL), with the VA driver libva picks for each.
    pub render_nodes: Vec<RenderNode>,
    /// LIBVA_DRIVER_NAME as this app runs with it (unset: libva picks by the kernel driver).
    pub libva_driver_name: Option<String>,
    /// The app ranked the graphics card's decoders out itself (software decoding on: the
    /// setting, Safe graphics mode, the variable or a crash), so a rank of 0 above is its own.
    pub ranked_out_by_app: bool,
}

/// One render node (`/dev/dri/renderD128`) and its card.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize)]
pub struct RenderNode {
    pub node: String,
    /// The kernel driver ("amdgpu", "i915", "nvidia"), when readable.
    pub driver: Option<String>,
    /// The VA driver libva loads for it ("radeonsi", "iHD"), when known.
    pub va_driver: Option<&'static str>,
}

/// The VA driver libva loads by default for a card with this kernel driver (libva's own table),
/// or None when there is none or it depends on the card.
pub fn va_driver_for(kernel_driver: &str) -> Option<&'static str> {
    match kernel_driver {
        "amdgpu" => Some("radeonsi"),
        "i915" | "xe" => Some("iHD"),
        "nouveau" => Some("nouveau"),
        "nvidia-drm" | "nvidia" => Some("nvidia"),
        _ => None,
    }
}

/// The software decoders worth naming per codec.
const SOFTWARE: [(&str, &[&str]); 2] = [
    ("h264", &["avdec_h264", "openh264dec"]),
    ("h265", &["avdec_h265", "libde265dec"]),
];

/// The names to look up for `codec` ("h264", "h265"): graphics card ones first.
pub fn candidates(codec: &str, render_nodes: &[String]) -> Vec<(String, bool)> {
    let mut out: Vec<(String, bool)> = crate::linux_gpu::hardware_decoders(render_nodes)
        .into_iter()
        .filter(|n| n.contains(codec))
        .map(|n| (n, true))
        .collect();
    if let Some((_, sw)) = SOFTWARE.iter().find(|(c, _)| *c == codec) {
        out.extend(sw.iter().map(|n| (n.to_string(), false)));
    }
    out
}

/// Whether GStreamer picks a graphics card decoder from `found`: the best one is ranked above
/// NONE and above every software decoder.
pub fn hardware_wins(found: &[ProbeDecoder]) -> bool {
    let best = |hw: bool| found.iter().filter(|d| d.hw == hw).map(|d| d.rank).max();
    match (best(true), best(false)) {
        (Some(h), _) if h == GST_RANK_NONE => false,
        (Some(h), Some(s)) => h > s,
        (Some(_), None) => true,
        (None, _) => false,
    }
}

/// A library path as the report shows it: the AppImage's folder as "<app>", the home folder
/// as "~".
pub fn tidy_path(path: &str, appdir: Option<&str>, home: Option<&str>) -> String {
    let strip = |base: Option<&str>, label: &str| {
        base.filter(|b| b.len() > 1)
            .and_then(|b| path.strip_prefix(b.trim_end_matches('/')))
            .filter(|rest| rest.starts_with('/'))
            .map(|rest| format!("{label}{rest}"))
    };
    strip(appdir, "<app>")
        .or_else(|| strip(home, "~"))
        .unwrap_or_else(|| path.to_string())
}

/// The libva files mapped in this process, from /proc/self/maps.
pub fn libva_in_maps(maps: &str) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    for l in maps.lines() {
        if let Some(p) = l.split_whitespace().nth(5) {
            let file = p.rsplit('/').next().unwrap_or("");
            if (file.starts_with("libva.so") || file.starts_with("libva-drm.so"))
                && !out.iter().any(|o| o == p)
            {
                out.push(p.to_string());
            }
        }
    }
    out
}

/// Started as the probe child (`<exe> GST_PROBE_ARG`): print what GStreamer has as JSON on
/// stdout and exit. False for a normal launch. Called first thing in `main`.
pub fn gst_probe_child() -> bool {
    #[cfg(target_os = "linux")]
    {
        let mut args = std::env::args_os();
        if args.nth(1).as_deref() == Some(std::ffi::OsStr::new(GST_PROBE_ARG)) {
            let probe = probe_here();
            println!("{}", serde_json::to_string(&probe).unwrap_or_default());
            std::process::exit(0);
        }
    }
    false
}

/// Ask this process's GStreamer (the one WebKit uses: same libraries, same environment).
#[cfg(target_os = "linux")]
fn probe_here() -> GstProbe {
    use std::ffi::{c_char, c_int, c_uint, c_void, CString};
    type InitCheck = unsafe extern "C" fn(*mut c_int, *mut c_void, *mut c_void) -> c_int;
    type FactoryFind = unsafe extern "C" fn(*const c_char) -> *mut c_void;
    type GetRank = unsafe extern "C" fn(*mut c_void) -> c_uint;
    type Unref = unsafe extern "C" fn(*mut c_void);
    type LoadByName = unsafe extern "C" fn(*const c_char) -> *mut c_void;

    let mut probe = GstProbe {
        appimage: std::env::var_os("APPIMAGE").is_some(),
        libva_preloaded: std::env::var(LIBVA_PRELOADED_ENV).ok(),
        ..Default::default()
    };
    // SAFETY: looked up in the libraries already loaded (WebKit links GStreamer); each symbol is
    // checked before use and called with GStreamer's documented signature.
    let sym = |name: &str| -> *mut c_void {
        let c = CString::new(name).unwrap_or_default();
        unsafe { libc::dlsym(libc::RTLD_DEFAULT, c.as_ptr()) }
    };
    let (init, find, rank, unref, load) = (
        sym("gst_init_check"),
        sym("gst_element_factory_find"),
        sym("gst_plugin_feature_get_rank"),
        sym("gst_object_unref"),
        sym("gst_plugin_load_by_name"),
    );
    if [init, find, rank, unref, load].iter().any(|p| p.is_null()) {
        probe.error = Some("GStreamer not found in this process".into());
        return probe;
    }
    let (init, find, rank, unref, load): (InitCheck, FactoryFind, GetRank, Unref, LoadByName) = unsafe {
        (
            std::mem::transmute::<*mut c_void, InitCheck>(init),
            std::mem::transmute::<*mut c_void, FactoryFind>(find),
            std::mem::transmute::<*mut c_void, GetRank>(rank),
            std::mem::transmute::<*mut c_void, Unref>(unref),
            std::mem::transmute::<*mut c_void, LoadByName>(load),
        )
    };
    if unsafe {
        init(
            std::ptr::null_mut(),
            std::ptr::null_mut(),
            std::ptr::null_mut(),
        )
    } == 0
    {
        probe.error = Some("GStreamer did not start".into());
        return probe;
    }
    let nodes: Vec<String> = std::fs::read_dir("/dev/dri")
        .map(|d| {
            d.filter_map(|e| e.ok())
                .map(|e| e.file_name().to_string_lossy().into_owned())
                .filter(|n| n.starts_with("renderD"))
                .collect()
        })
        .unwrap_or_default();
    let look = |codec: &str| -> Vec<ProbeDecoder> {
        candidates(codec, &nodes)
            .into_iter()
            .filter_map(|(name, hw)| {
                let c = CString::new(name.as_str()).ok()?;
                let f = unsafe { find(c.as_ptr()) };
                if f.is_null() {
                    return None;
                }
                let r = unsafe { rank(f) };
                unsafe { unref(f) };
                Some(ProbeDecoder { name, rank: r, hw })
            })
            .collect()
    };
    probe.h264 = look("h264");
    probe.h265 = look("h265");
    probe.hardware_h264 = hardware_wins(&probe.h264);
    probe.hardware_h265 = hardware_wins(&probe.h265);
    // Load the VA plugin to see which libva it gets (bundled or the system's).
    let va = CString::new("va").unwrap_or_default();
    let plugin = unsafe { load(va.as_ptr()) };
    probe.va_plugin = !plugin.is_null();
    if !plugin.is_null() {
        unsafe { unref(plugin) };
    }
    let maps = std::fs::read_to_string("/proc/self/maps").unwrap_or_default();
    let appdir = std::env::var("APPDIR").ok();
    let home = std::env::var("HOME").ok();
    probe.libva = libva_in_maps(&maps)
        .iter()
        .map(|p| tidy_path(p, appdir.as_deref(), home.as_deref()))
        .collect();
    probe.libva_preloaded = probe
        .libva_preloaded
        .map(|p| tidy_path(&p, appdir.as_deref(), home.as_deref()));
    probe
}

/// The probe's answer, kept once it came.
#[cfg(target_os = "linux")]
static PROBED: std::sync::Mutex<Option<GstProbe>> = std::sync::Mutex::new(None);

/// How long the probe may take (a first GStreamer start scans every plugin).
#[cfg(target_os = "linux")]
const PROBE_DEADLINE: std::time::Duration = std::time::Duration::from_secs(20);

/// Run the probe in a child, so a driver that crashes takes only the child with it.
#[cfg(target_os = "linux")]
fn run_probe() -> Result<GstProbe, String> {
    use std::io::Read;
    let exe = std::env::current_exe().map_err(|e| format!("locate the app: {e}"))?;
    let mut child = std::process::Command::new(exe)
        .arg(GST_PROBE_ARG)
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::null())
        .spawn()
        .map_err(|e| format!("start the probe: {e}"))?;
    let mut pipe = child.stdout.take();
    let reader = std::thread::spawn(move || {
        let mut text = Vec::new();
        if let Some(p) = pipe.as_mut() {
            let _ = p.read_to_end(&mut text);
        }
        String::from_utf8_lossy(&text).into_owned()
    });
    let started = std::time::Instant::now();
    let status = loop {
        if let Some(s) = child.try_wait().map_err(|e| e.to_string())? {
            break s;
        }
        if started.elapsed() >= PROBE_DEADLINE {
            let _ = child.kill();
            let _ = child.wait();
            return Err("the probe took too long".into());
        }
        std::thread::sleep(std::time::Duration::from_millis(20));
    };
    let out = reader.join().unwrap_or_default();
    let line = out.lines().rev().find(|l| l.starts_with('{'));
    match line {
        Some(l) => parse_probe(l),
        None => Err(format!("the probe ended without an answer ({status})")),
    }
}

/// The child's JSON line back into a probe.
pub fn parse_probe(line: &str) -> Result<GstProbe, String> {
    #[derive(serde::Deserialize)]
    struct D {
        name: String,
        rank: u32,
        hw: bool,
    }
    #[derive(serde::Deserialize)]
    struct P {
        #[serde(default)]
        h264: Vec<D>,
        #[serde(default)]
        h265: Vec<D>,
        #[serde(default)]
        libva: Vec<String>,
        #[serde(default)]
        va_plugin: bool,
        #[serde(default)]
        libva_preloaded: Option<String>,
        #[serde(default)]
        appimage: bool,
        #[serde(default)]
        error: Option<String>,
    }
    let p: P = serde_json::from_str(line).map_err(|e| format!("the probe's answer: {e}"))?;
    let conv = |v: Vec<D>| -> Vec<ProbeDecoder> {
        v.into_iter()
            .map(|d| ProbeDecoder {
                name: d.name,
                rank: d.rank,
                hw: d.hw,
            })
            .collect()
    };
    let (h264, h265) = (conv(p.h264), conv(p.h265));
    Ok(GstProbe {
        hardware_h264: hardware_wins(&h264),
        hardware_h265: hardware_wins(&h265),
        h264,
        h265,
        libva: p.libva,
        va_plugin: p.va_plugin,
        libva_preloaded: p.libva_preloaded,
        appimage: p.appimage,
        error: p.error,
        ..Default::default()
    })
}

/// The render nodes in /dev/dri and each card's kernel driver, read from sysfs.
#[cfg(target_os = "linux")]
fn render_nodes_here() -> Vec<RenderNode> {
    let mut nodes: Vec<RenderNode> = std::fs::read_dir("/dev/dri")
        .map(|d| {
            d.filter_map(|e| e.ok())
                .map(|e| e.file_name().to_string_lossy().into_owned())
                .filter(|n| n.starts_with("renderD"))
                .map(|node| {
                    let driver = std::fs::read_link(format!("/sys/class/drm/{node}/device/driver"))
                        .ok()
                        .and_then(|p| p.file_name().map(|f| f.to_string_lossy().into_owned()));
                    let va_driver = driver.as_deref().and_then(va_driver_for);
                    RenderNode {
                        node,
                        driver,
                        va_driver,
                    }
                })
                .collect()
        })
        .unwrap_or_default();
    nodes.sort_by(|a, b| a.node.cmp(&b.node));
    nodes
}

/// Which video decoders GStreamer has here and whether the graphics card's wins (Linux app;
/// asked once, then kept). Errors elsewhere.
#[tauri::command]
pub async fn linux_video_probe() -> Result<GstProbe, String> {
    #[cfg(target_os = "linux")]
    {
        if let Some(p) = PROBED.lock().ok().and_then(|g| g.clone()) {
            return Ok(p);
        }
        let mut p = tauri::async_runtime::spawn_blocking(run_probe)
            .await
            .map_err(|e| e.to_string())??;
        p.render_nodes = render_nodes_here();
        p.libva_driver_name = std::env::var("LIBVA_DRIVER_NAME")
            .ok()
            .filter(|v| !v.is_empty());
        p.ranked_out_by_app = crate::linux_gpu::launch().software_video;
        if p.error.is_none() {
            if let Ok(mut g) = PROBED.lock() {
                *g = Some(p.clone());
            }
        }
        eprintln!(
            "[linux] video decoders: H.264 {}, HEVC {}; VA plugin {}, VA decoders {}, libva {:?}; \
             cards {}; LIBVA_DRIVER_NAME {}{}",
            if p.hardware_h264 {
                "graphics card"
            } else {
                "software"
            },
            if p.hardware_h265 {
                "graphics card"
            } else {
                "software"
            },
            p.va_plugin,
            if va_registered(&p) {
                "registered"
            } else {
                "none"
            },
            p.libva,
            p.render_nodes
                .iter()
                .map(|n| format!(
                    "{} {} (VA {})",
                    n.node,
                    n.driver.as_deref().unwrap_or("?"),
                    n.va_driver.unwrap_or("?")
                ))
                .collect::<Vec<_>>()
                .join(", "),
            p.libva_driver_name.as_deref().unwrap_or("unset"),
            if p.ranked_out_by_app {
                "; ranked out by the app (software decoding on)"
            } else {
                ""
            },
        );
        Ok(p)
    }
    #[cfg(not(target_os = "linux"))]
    {
        Err("The video decoder probe is for the Linux app".into())
    }
}

/// The VA plugin registered a graphics card decoder for H.264 or HEVC: it registers them only
/// when its libva opened a card whose driver decodes that codec, so this says VA-API works,
/// whatever the ranks (the app's own software switch sets them to NONE).
pub fn va_registered(p: &GstProbe) -> bool {
    p.va_plugin
        && p.h264
            .iter()
            .chain(p.h265.iter())
            .any(|d| d.hw && d.name.starts_with("va") && !d.name.starts_with("vaapi"))
}

#[cfg(test)]
mod tests {
    use super::*;

    const LDCONFIG: &str = "\t1234 libs found in cache `/etc/ld.so.cache'\n\
        \tlibva.so.2 (libc6) => /usr/lib32/libva.so.2\n\
        \tlibva.so.2 (libc6,x86-64) => /usr/lib/libva.so.2\n\
        \tlibva-x11.so.2 (libc6,x86-64) => /usr/lib/libva-x11.so.2\n\
        \tlibva-drm.so.2 (libc6,x86-64) => /usr/lib/libva-drm.so.2\n";

    #[test]
    fn the_system_libva_is_read_for_this_architecture() {
        assert_eq!(
            lib_from_ldconfig(LDCONFIG, "libva.so.2", "x86-64").as_deref(),
            Some("/usr/lib/libva.so.2")
        );
        assert_eq!(
            lib_from_ldconfig(LDCONFIG, "libva-drm.so.2", "x86-64").as_deref(),
            Some("/usr/lib/libva-drm.so.2")
        );
        // Not libva-x11 for libva, and nothing for another architecture.
        assert_eq!(lib_from_ldconfig(LDCONFIG, "libva.so.2", "AArch64"), None);
        assert_eq!(lib_from_ldconfig("", "libva.so.2", "x86-64"), None);
        let debian = "\tlibva.so.2 (libc6,x86-64) => /lib/x86_64-linux-gnu/libva.so.2\n";
        assert_eq!(
            lib_from_ldconfig(debian, "libva.so.2", "x86-64").as_deref(),
            Some("/lib/x86_64-linux-gnu/libva.so.2")
        );
    }

    #[test]
    fn the_libva_version_comes_from_its_file_name() {
        assert_eq!(libva_minor("libva.so.2.2200.0"), Some(22));
        assert_eq!(libva_minor("libva.so.2.2000.0"), Some(20));
        assert_eq!(libva_minor("libva.so.2.1400.0"), Some(14));
        assert_eq!(libva_minor("libva-drm.so.2.2300.0"), Some(23));
        assert_eq!(libva_minor("libva.so.2"), None);
        assert_eq!(libva_minor("libva.so.2.x"), None);
    }

    #[test]
    fn the_driver_folders_are_read_from_libva_itself() {
        // The AppImage's own libva (Ubuntu): what was found in 13.0.7's.
        let ubuntu = b"\0LIBVA_DRIVERS_PATH\0/usr/lib/x86_64-linux-gnu/dri\0VA-API version %s\0";
        assert_eq!(
            libva_default_drivers_path(ubuntu).as_deref(),
            Some("/usr/lib/x86_64-linux-gnu/dri")
        );
        let arch = b"\0/dev/dri/renderD128\0/usr/lib/dri\0";
        assert_eq!(
            libva_default_drivers_path(arch).as_deref(),
            Some("/usr/lib/dri")
        );
        let fedora = b"x\0/usr/lib64/dri-nonfree:/usr/lib64/dri-freeworld:/usr/lib64/dri\0";
        assert_eq!(
            libva_default_drivers_path(fedora).as_deref(),
            Some("/usr/lib64/dri-nonfree:/usr/lib64/dri-freeworld:/usr/lib64/dri")
        );
        assert_eq!(
            libva_default_drivers_path(b"\0/dev/dri\0/usr/lib/x\0"),
            None
        );
    }

    fn system(real: &str) -> SystemLibva {
        SystemLibva {
            libva: "/usr/lib/libva.so.2".into(),
            libva_drm: "/usr/lib/libva-drm.so.2".into(),
            real_name: real.into(),
        }
    }

    #[test]
    fn the_appimage_uses_a_system_libva_as_new_as_its_own() {
        let s = system("libva.so.2.2200.0");
        assert_eq!(
            libva_preload(true, None, None, Some(&s)),
            Some(vec![
                "/usr/lib/libva.so.2".to_string(),
                "/usr/lib/libva-drm.so.2".to_string()
            ])
        );
        // The same version is fine too.
        assert!(libva_preload(true, None, None, Some(&system("libva.so.2.2000.0"))).is_some());
        // Older than ours: our GStreamer may need what it lacks.
        assert_eq!(
            libva_preload(true, None, None, Some(&system("libva.so.2.1400.0"))),
            None
        );
        // A version we can't read counts as too old.
        assert_eq!(
            libva_preload(true, None, None, Some(&system("libva.so.2"))),
            None
        );
    }

    #[test]
    fn the_system_libva_is_left_alone_where_it_must_be() {
        let s = system("libva.so.2.2200.0");
        // The .deb / .rpm already use the system's GStreamer and libva.
        assert_eq!(libva_preload(false, None, None, Some(&s)), None);
        // Turned off.
        assert_eq!(libva_preload(true, Some("0"), None, Some(&s)), None);
        assert!(libva_preload(true, Some("1"), None, Some(&s)).is_some());
        // Already preloaded by the user.
        assert_eq!(
            libva_preload(true, None, Some("/opt/libva.so.2"), Some(&s)),
            None
        );
        // Another preload (PS5Upload.sh's libwayland-client) does not stop it.
        assert!(libva_preload(
            true,
            None,
            Some("/usr/lib/libwayland-client.so.0"),
            Some(&s)
        )
        .is_some());
        // None on the system.
        assert_eq!(libva_preload(true, None, None, None), None);
    }

    #[test]
    fn the_preload_is_added_after_what_is_set() {
        let add = vec!["/a/libva.so.2".to_string(), "/a/libva-drm.so.2".to_string()];
        assert_eq!(
            preload_value(None, &add).as_deref(),
            Some("/a/libva.so.2:/a/libva-drm.so.2")
        );
        assert_eq!(
            preload_value(Some("/w/libwayland-client.so.0"), &add).as_deref(),
            Some("/w/libwayland-client.so.0:/a/libva.so.2:/a/libva-drm.so.2")
        );
        assert_eq!(
            preload_value(Some("/x.so /a/libva.so.2"), &add).as_deref(),
            Some("/x.so:/a/libva.so.2:/a/libva-drm.so.2")
        );
        assert_eq!(preload_value(Some("/x.so"), &[]), None);
    }

    fn d(name: &str, rank: u32, hw: bool) -> ProbeDecoder {
        ProbeDecoder {
            name: name.into(),
            rank,
            hw,
        }
    }

    #[test]
    fn the_graphics_card_wins_only_when_it_outranks_software() {
        // What #996's report looked like: only the software decoder.
        assert!(!hardware_wins(&[d("avdec_h265", 256, false)]));
        assert!(!hardware_wins(&[]));
        // The VA decoder ranked above it.
        assert!(hardware_wins(&[
            d("vah265dec", 257, true),
            d("avdec_h265", 256, false)
        ]));
        // Software decoding chosen: the VA decoder ranked out.
        assert!(!hardware_wins(&[
            d("vah265dec", 0, true),
            d("avdec_h265", 256, false)
        ]));
        assert!(!hardware_wins(&[d("vah265dec", 0, true)]));
        // A hardware decoder below the software one is not used.
        assert!(!hardware_wins(&[
            d("vaapih264dec", 128, true),
            d("avdec_h264", 256, false)
        ]));
        assert!(hardware_wins(&[d("nvh264dec", 256, true)]));
    }

    #[test]
    fn candidates_put_the_graphics_card_first_and_cover_software() {
        let c = candidates("h265", &["renderD128".to_string()]);
        assert!(c.iter().any(|(n, hw)| n == "vah265dec" && *hw));
        assert!(c.iter().any(|(n, hw)| n == "varenderD128h265dec" && *hw));
        assert!(c.iter().any(|(n, hw)| n == "avdec_h265" && !*hw));
        assert!(!c.iter().any(|(n, _)| n.contains("h264")));
        let first_sw = c.iter().position(|(_, hw)| !hw).unwrap();
        assert!(c[first_sw..].iter().all(|(_, hw)| !hw));
    }

    #[test]
    fn report_paths_hide_the_app_folder_and_home() {
        assert_eq!(
            tidy_path(
                "/tmp/.mount_PS5UpX/usr/lib/libva.so.2",
                Some("/tmp/.mount_PS5UpX"),
                None
            ),
            "<app>/usr/lib/libva.so.2"
        );
        assert_eq!(
            tidy_path(
                "/home/u/x/usr/lib/libva.so.2",
                Some("/other"),
                Some("/home/u")
            ),
            "~/x/usr/lib/libva.so.2"
        );
        assert_eq!(
            tidy_path(
                "/usr/lib/libva.so.2.2200.0",
                Some("/tmp/a"),
                Some("/home/u")
            ),
            "/usr/lib/libva.so.2.2200.0"
        );
        // A prefix that is not a whole folder is not stripped.
        assert_eq!(
            tidy_path("/tmp/ab/libva.so.2", Some("/tmp/a"), None),
            "/tmp/ab/libva.so.2"
        );
    }

    #[test]
    fn mapped_libva_files_are_listed_once() {
        let maps = "7f0-7f1 r--p 0 08:01 1 /usr/lib/libva.so.2.2200.0\n\
            7f1-7f2 r-xp 0 08:01 1 /usr/lib/libva.so.2.2200.0\n\
            7f3-7f4 r--p 0 08:01 2 /tmp/.mount_x/usr/lib/libva-drm.so.2\n\
            7f5-7f6 r--p 0 08:01 3 /usr/lib/libvala.so\n\
            7f7-7f8 rw-p 0 00:00 0\n";
        assert_eq!(
            libva_in_maps(maps),
            vec![
                "/usr/lib/libva.so.2.2200.0".to_string(),
                "/tmp/.mount_x/usr/lib/libva-drm.so.2".to_string()
            ]
        );
    }

    #[test]
    fn the_probe_answer_round_trips() {
        let p = GstProbe {
            h265: vec![d("vah265dec", 257, true), d("avdec_h265", 256, false)],
            h264: vec![d("avdec_h264", 256, false)],
            va_plugin: true,
            libva: vec!["/usr/lib/libva.so.2.2200.0".into()],
            appimage: true,
            ..Default::default()
        };
        let back = parse_probe(&serde_json::to_string(&p).unwrap()).unwrap();
        assert!(back.hardware_h265 && !back.hardware_h264);
        assert_eq!(back.h265, p.h265);
        assert!(parse_probe("not json").is_err());
    }

    #[test]
    fn the_va_driver_follows_the_kernel_driver() {
        // #996's RX 560.
        assert_eq!(va_driver_for("amdgpu"), Some("radeonsi"));
        assert_eq!(va_driver_for("i915"), Some("iHD"));
        assert_eq!(va_driver_for("xe"), Some("iHD"));
        assert_eq!(va_driver_for("nvidia"), Some("nvidia"));
        // The old radeon driver serves cards of two VA drivers: not guessed.
        assert_eq!(va_driver_for("radeon"), None);
        assert_eq!(va_driver_for(""), None);
    }

    #[test]
    fn va_works_when_its_decoders_are_registered_whatever_their_rank() {
        // #996's 13.0.19 report: software decoding saved on, so the app ranked the VA decoders
        // to NONE itself; they are registered, so VA-API with the card's driver works.
        let p = GstProbe {
            h264: vec![
                d("vah264dec", 0, true),
                d("vaapih264dec", 0, true),
                d("avdec_h264", 256, false),
            ],
            h265: vec![d("vah265dec", 0, true), d("avdec_h265", 256, false)],
            va_plugin: true,
            ..Default::default()
        };
        assert!(va_registered(&p));
        assert!(!hardware_wins(&p.h264));
        // Only the old VA-API plugin's elements: not the VA plugin.
        let old = GstProbe {
            h264: vec![d("vaapih264dec", 0, true), d("avdec_h264", 256, false)],
            va_plugin: true,
            ..Default::default()
        };
        assert!(!va_registered(&old));
        // No VA plugin, or only software decoders.
        assert!(!va_registered(&GstProbe {
            va_plugin: false,
            ..p.clone()
        }));
        assert!(!va_registered(&GstProbe {
            h264: vec![d("avdec_h264", 256, false)],
            h265: vec![],
            va_plugin: true,
            ..Default::default()
        }));
        // A second card's elements count too.
        assert!(va_registered(&GstProbe {
            h265: vec![d("varenderD129h265dec", 0, true)],
            va_plugin: true,
            ..Default::default()
        }));
    }
}
