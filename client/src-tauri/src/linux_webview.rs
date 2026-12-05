//! Linux: when the window's web process (WebKitWebProcess) dies, reload the page instead of
//! leaving a white window (#996).
//!
//! WebKitGTK draws the page in a separate process. When it crashes or is killed for memory, the
//! window stays white until the app is restarted, and nothing said why. The main webview now
//! listens for WebKit's `web-process-terminated` signal: the reason (crashed, out of memory) goes
//! to the app log, the picture-in-picture windows (whose page lived in the dead process) close,
//! and the page reloads in a new web process. A process that keeps dying is not reloaded in a
//! loop: after `MAX_RELOADS` within `RELOAD_WINDOW_MS` the window is left as it is.
//!
//! When a video decoder was being made at that moment, the start marker is moved aside
//! (`linux_gpu::keep_marker_after_web_process_died`), so the next launch still counts the crash
//! even though the reloaded page clears its own marker.
//!
//! With Faster video on (linux_gpu.rs), a web process that dies counts as a crash toward turning
//! it back off (`linux_gpu::gpu_renderer_web_process_died`).
//!
//! The decisions are pure functions, compiled and tested everywhere; only Linux calls them.
#![cfg_attr(not(target_os = "linux"), allow(dead_code))]

/// Why the web process ended (WebKit's WebKitWebProcessTerminationReason).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Ended {
    Crashed,
    /// Killed for using more memory than WebKit allows.
    OutOfMemory,
    /// Ended by the app itself (closing the window, quitting).
    ByApp,
    Unknown(i32),
}

impl Ended {
    pub fn describe(self) -> String {
        match self {
            Ended::Crashed => "it crashed".into(),
            Ended::OutOfMemory => "it ran out of memory".into(),
            Ended::ByApp => "the app ended it".into(),
            Ended::Unknown(n) => format!("reason {n}"),
        }
    }
}

/// Terminations counted for the reload limit.
pub const RELOAD_WINDOW_MS: u64 = 120_000;
/// Reloads allowed within `RELOAD_WINDOW_MS`; past that the window is left alone.
pub const MAX_RELOADS: usize = 3;

/// Whether to reload after the web process ended: not when the app ended it or is quitting,
/// and not more than `MAX_RELOADS` times within `RELOAD_WINDOW_MS` (`reloads`: when the earlier
/// reloads happened, ms).
pub fn should_reload(ended: Ended, exiting: bool, reloads: &[u64], now_ms: u64) -> bool {
    if exiting || ended == Ended::ByApp {
        return false;
    }
    reloads
        .iter()
        .filter(|&&t| now_ms.saturating_sub(t) < RELOAD_WINDOW_MS)
        .count()
        < MAX_RELOADS
}

/// The log line. `gpu_off`: this was the second crash in a row with Faster video on, which
/// turned it off from the next launch.
pub fn message(ended: Ended, decoder_starting: bool, gpu_off: bool, reload: bool) -> String {
    format!(
        "the window's web process ended: {}{}{}; {}",
        ended.describe(),
        if decoder_starting {
            ", while a video decoder was starting (the next launch decodes in software)"
        } else {
            ""
        },
        if gpu_off {
            "; faster video turned off: second crash in a row with it on (from the next launch)"
        } else {
            ""
        },
        if reload {
            "reloading the page"
        } else if ended == Ended::ByApp {
            "not reloading"
        } else {
            "not reloading: it ended too often in the last two minutes"
        },
    )
}

/// Watch the main window's web process (Linux).
#[cfg(target_os = "linux")]
pub fn watch(app: &tauri::AppHandle, window: &tauri::WebviewWindow) {
    let app = app.clone();
    let watched = window.with_webview(move |pv| {
        use webkit2gtk::{WebProcessTerminationReason as R, WebViewExt};
        // The signal runs on the GTK main thread only.
        let reloads = std::rc::Rc::new(std::cell::RefCell::new(Vec::<u64>::new()));
        pv.inner()
            .connect_web_process_terminated(move |view, reason| {
                let ended = match reason {
                    R::Crashed => Ended::Crashed,
                    R::ExceededMemoryLimit => Ended::OutOfMemory,
                    R::TerminatedByApi => Ended::ByApp,
                    R::__Unknown(n) => Ended::Unknown(n),
                    _ => Ended::Unknown(-1),
                };
                let now = crate::commands::diag_log::now_ms();
                let reload = {
                    let mut r = reloads.borrow_mut();
                    r.retain(|t| now.saturating_sub(*t) < RELOAD_WINDOW_MS);
                    let reload = should_reload(ended, crate::exit_guard::exiting(), &r, now);
                    if reload {
                        r.push(now);
                    }
                    reload
                };
                let decoder =
                    ended != Ended::ByApp && crate::linux_gpu::keep_marker_after_web_process_died();
                // With Faster video on, a dead web process counts toward turning it off.
                let gpu_off =
                    ended != Ended::ByApp && crate::linux_gpu::gpu_renderer_web_process_died();
                let msg = message(ended, decoder, gpu_off, reload);
                let _ = crate::crash_hook::stderr_line(&format!("[linux] {msg}"));
                crate::commands::diag_log::append_now(
                    &app,
                    if ended == Ended::ByApp {
                        "info"
                    } else {
                        "error"
                    },
                    "app",
                    &msg,
                );
                if ended == Ended::ByApp {
                    return;
                }
                // Their page lived in the process that died.
                use tauri::Manager;
                for (label, w) in app.webview_windows() {
                    if label.starts_with(crate::pip_window::PIP_PREFIX) {
                        let _ = w.close();
                    }
                }
                if reload {
                    view.reload();
                }
            });
    });
    if let Err(e) = watched {
        let _ = crate::crash_hook::stderr_line(&format!(
            "[linux] could not watch the window's web process: {e}"
        ));
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_crash_or_running_out_of_memory_reloads() {
        assert!(should_reload(Ended::Crashed, false, &[], 1_000));
        assert!(should_reload(Ended::OutOfMemory, false, &[], 1_000));
        assert!(should_reload(Ended::Unknown(7), false, &[], 1_000));
    }

    #[test]
    fn the_app_ending_it_or_quitting_never_reloads() {
        assert!(!should_reload(Ended::ByApp, false, &[], 1_000));
        assert!(!should_reload(Ended::Crashed, true, &[], 1_000));
    }

    #[test]
    fn a_process_that_keeps_dying_is_not_reloaded_in_a_loop() {
        let now = 1_000_000;
        let three = [now - 10_000, now - 50_000, now - 100_000];
        assert!(!should_reload(Ended::Crashed, false, &three, now));
        // Two recent ones and one long ago: once more.
        let old = [now - 10_000, now - 50_000, now - 500_000];
        assert!(should_reload(Ended::Crashed, false, &old, now));
    }

    #[test]
    fn the_log_line_says_why_and_what_was_done() {
        let m = message(Ended::Crashed, false, false, true);
        assert!(
            m.contains("it crashed") && m.contains("reloading the page"),
            "{m}"
        );
        let m = message(Ended::OutOfMemory, true, false, true);
        assert!(
            m.contains("out of memory") && m.contains("video decoder"),
            "{m}"
        );
        let m = message(Ended::Crashed, false, false, false);
        assert!(m.contains("too often"), "{m}");
        let m = message(Ended::ByApp, false, false, false);
        assert!(
            m.contains("the app ended it") && !m.contains("too often"),
            "{m}"
        );
        let m = message(Ended::Crashed, false, true, true);
        assert!(m.contains("faster video turned off"), "{m}");
        assert!(!message(Ended::Crashed, false, false, true).contains("faster video"));
    }
}
