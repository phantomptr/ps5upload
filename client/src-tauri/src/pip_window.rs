//! The main window, built here rather than from tauri.conf.json (`"create": false`) so it can
//! answer `window.open`: Remote Play's picture in picture is an always-on-top popup that shares
//! the page's JavaScript (the page moves the stream's canvas into it), the desktop app's
//! counterpart of the browser's Document Picture-in-Picture.
//!
//! Only a blank popup (`window.open("", …)`) becomes that window. Any other address a page tries
//! to open goes to the system browser, http(s) only, and never into a webview.

#[cfg(desktop)]
use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};

use tauri::{AppHandle, Runtime};

/// Labels of the picture-in-picture windows: `rp-pip-<n>`.
#[cfg(desktop)]
pub const PIP_PREFIX: &str = "rp-pip-";

/// Sent to the main window when a picture-in-picture window is gone (closed from its title bar).
#[cfg(desktop)]
pub const PIP_CLOSED_EVENT: &str = "rp-pip-closed";

#[cfg(desktop)]
static NEXT: AtomicU32 = AtomicU32::new(1);

/// Whether picture-in-picture windows stay on top of other windows (Play's Keep on top, on by
/// default). The page sends its saved choice before it opens a window and when it changes.
#[cfg(desktop)]
static ON_TOP: AtomicBool = AtomicBool::new(true);

/// Whether a window label is one of the picture-in-picture windows.
#[cfg(desktop)]
pub(crate) fn is_pip(label: &str) -> bool {
    label.starts_with(PIP_PREFIX)
}

/// Keep on top on or off: for the windows open now and the ones opened next.
#[cfg(desktop)]
#[tauri::command]
pub fn pip_set_on_top<R: Runtime>(app: AppHandle<R>, on: bool) {
    use tauri::Manager;
    ON_TOP.store(on, Ordering::SeqCst);
    for (label, w) in app.webview_windows() {
        if is_pip(&label) {
            if let Err(e) = w.set_always_on_top(on) {
                eprintln!("[tauri] picture in picture keep on top {on} failed: {e}");
            }
        }
    }
}

/// Phones have no such window (their picture in picture is the system's).
#[cfg(mobile)]
#[tauri::command]
pub fn pip_set_on_top(_on: bool) {}

/// Keep the picture's shape on or off, and the stream's shape (width / height): see pip_place.
#[cfg(desktop)]
#[tauri::command]
pub fn pip_set_shape<R: Runtime>(app: AppHandle<R>, keep: bool, shape: f64) {
    crate::pip_place::set_shape(&app, keep, shape);
}

#[cfg(mobile)]
#[tauri::command]
pub fn pip_set_shape(_keep: bool, _shape: f64) {}

/// Create the main window from its tauri.conf.json entry (the one Tauri would have created).
pub fn build_main<R: Runtime>(app: &AppHandle<R>) -> tauri::Result<()> {
    let Some(cfg) = app
        .config()
        .app
        .windows
        .iter()
        .find(|w| w.label == "main")
        .cloned()
    else {
        return Ok(());
    };
    // Desktop: hidden until window_state has put it where it was left, then shown there. Where that
    // fails, and on the Windows builds where it does, shown from the start: it may jump once.
    #[cfg(desktop)]
    {
        let with = |visible| tauri::utils::config::WindowConfig {
            visible,
            ..cfg.clone()
        };
        let hidden = hidden_window_works(windows_build());
        let Err(e) = build_main_from(app, &with(!hidden)) else {
            return Ok(());
        };
        if !cfg!(windows) {
            return Err(e);
        }
        eprintln!(
            "[tauri] the window failed (shown: {}): {e}; trying again, shown",
            !hidden
        );
        // The browser process of the failed try takes about half a second to go.
        std::thread::sleep(std::time::Duration::from_millis(800));
        build_main_from(app, &with(true))
    }
    #[cfg(mobile)]
    build_main_from(app, &cfg)
}

/// Whether a webview can be made in a window that was never shown. On Windows 11 build 26300 that
/// often ends in "invalid window handle" (0x80070578, #1329), and a window that is on screen works.
#[cfg(desktop)]
fn hidden_window_works(windows_build: Option<u32>) -> bool {
    windows_build.is_none_or(|b| b < 26300)
}

/// This Windows' build number; None on the other systems.
#[cfg(windows)]
fn windows_build() -> Option<u32> {
    Some(windows_version::OsVersion::current().build)
}

#[cfg(all(desktop, not(windows)))]
fn windows_build() -> Option<u32> {
    None
}

fn build_main_from<R: Runtime>(
    app: &AppHandle<R>,
    cfg: &tauri::utils::config::WindowConfig,
) -> tauri::Result<()> {
    let builder = tauri::WebviewWindowBuilder::from_config(app, cfg)?;
    #[cfg(desktop)]
    let builder = {
        let handle = app.clone();
        builder.on_new_window(move |url, features| open_popup(&handle, url, features))
    };
    // WebKitGTK refuses a page's microphone unless the app answers its permission request, so
    // Remote Play's mic (talking in party chat) failed on Linux with NotAllowedError. The
    // other platforms ask the user through the system as before. The camera likewise: Play's
    // picture from a capture device (#893) and Join a friend's QR scan read video inputs.
    #[cfg(target_os = "linux")]
    let builder = builder.on_permission_request(|_, kind| match kind {
        tauri::webview::PermissionKind::Microphone | tauri::webview::PermissionKind::Camera => {
            tauri::webview::PermissionResponse::Allow
        }
        _ => tauri::webview::PermissionResponse::Default,
    });
    // Whether WebKit's compositing is off this launch (linux_gpu.rs): Remote Play then draws
    // with the 2D canvas, as WebGL is read back from the GPU every frame there.
    #[cfg(target_os = "linux")]
    let builder = builder.initialization_script(crate::linux_gpu::page_flag_script());
    builder.build()?;
    Ok(())
}

#[cfg(desktop)]
fn open_popup<R: Runtime>(
    app: &AppHandle<R>,
    url: tauri::Url,
    features: tauri::webview::NewWindowFeatures,
) -> tauri::webview::NewWindowResponse<R> {
    use tauri::webview::NewWindowResponse;
    if url.as_str() != "about:blank" {
        if matches!(url.scheme(), "http" | "https") {
            use tauri_plugin_opener::OpenerExt;
            let _ = app.opener().open_url(url.as_str(), None::<&str>);
        }
        return NewWindowResponse::Deny;
    }
    let label = format!("{PIP_PREFIX}{}", NEXT.fetch_add(1, Ordering::SeqCst));
    // Where the last one was left on these monitors (pip_place): built hidden, moved there,
    // then shown, so it never jumps. Otherwise the page's size at the system's place.
    let saved =
        crate::crash_hook::optional("reading the picture-in-picture window's place", || {
            crate::pip_place::saved_place(app)
        })
        .flatten();
    crate::pip_place::opened();
    let built = tauri::WebviewWindowBuilder::new(
        app,
        label,
        tauri::WebviewUrl::External("about:blank".parse().expect("about:blank")),
    )
    // Size (from the page) and, per platform, the opener's webview configuration, so the
    // page gets this window back from window.open and can draw in it.
    .window_features(features)
    .title("Remote Play")
    .always_on_top(ON_TOP.load(Ordering::SeqCst))
    .resizable(true)
    .min_inner_size(crate::pip_place::MIN_SIZE.0, crate::pip_place::MIN_SIZE.1)
    .visible(saved.is_none() || !hidden_window_works(windows_build()))
    .on_document_title_changed(|w, title| {
        let _ = w.set_title(&title);
    })
    .build();
    match built {
        Ok(window) => {
            #[cfg(any(target_os = "macos", target_os = "linux"))]
            crate::screen_rate::lift(&window, |_| {});
            if let Some(p) = saved {
                crate::pip_place::show_at(&window, &p);
            }
            NewWindowResponse::Create { window }
        }
        Err(e) => {
            eprintln!("[tauri] picture in picture window failed: {e}");
            NewWindowResponse::Deny
        }
    }
}

/// Window events for picture in picture: tell the page when its popup is gone, and close the
/// popups with the main window (their page lives in the main window).
#[cfg(desktop)]
pub fn on_window_event<R: Runtime>(window: &tauri::Window<R>, event: &tauri::WindowEvent) {
    use tauri::{Emitter, Manager};
    if !matches!(event, tauri::WindowEvent::Destroyed) {
        return;
    }
    let label = window.label();
    let app = window.app_handle();
    if is_pip(label) {
        let _ = app.emit_to("main", PIP_CLOSED_EVENT, label);
    } else if label == "main" {
        for (l, w) in app.webview_windows() {
            if is_pip(&l) {
                let _ = w.close();
            }
        }
    }
}

#[cfg(all(test, desktop))]
mod tests {
    use super::*;

    #[test]
    fn the_window_is_shown_first_only_where_a_hidden_one_fails() {
        assert!(hidden_window_works(None)); // macOS, Linux
        assert!(hidden_window_works(Some(19045))); // Windows 10
        assert!(hidden_window_works(Some(26200)));
        assert!(!hidden_window_works(Some(26300))); // #1329
        assert!(!hidden_window_works(Some(28000)));
    }

    #[test]
    fn pip_labels() {
        assert!(is_pip("rp-pip-1"));
        assert!(is_pip("rp-pip-42"));
        assert!(!is_pip("main"));
        assert!(!is_pip("rp-pipe"));
    }
}
