//! Lets the page draw as often as the screen shows, not 60 times a second.
//!
//! WebKit (the Mac app's and the Linux app's web view) draws a page near 60 times a second, also on
//! a screen that shows 120 or 144. Remote Play waits for the page's next drawing to show a
//! picture, so that wait is up to 17 ms where the screen needs 8 or less. There is no documented
//! way to take the limit off: it is one of WebKit's feature switches. Everything is asked for
//! first, and where something is missing the page stays at 60. The log says which it was.
//!
//! The Windows app's web view (WebView2) and Android's draw at the screen's rate by themselves.

/// What came of it, for the log.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Rate {
    /// The switch was there and is off now.
    Screen,
    /// This web view does not have it (or no way to turn it off): as before.
    Stays60(&'static str),
}

pub fn message(rate: Rate) -> String {
    match rate {
        Rate::Screen => {
            "the page draws at the screen's own rate (WebKit's 60 a second limit is off)".into()
        }
        Rate::Stays60(why) => format!("the page draws at most 60 times a second: {why}"),
    }
}

/// Take the limit off `window`'s page. `note` gets the line for the log.
#[cfg(any(target_os = "macos", target_os = "linux"))]
pub fn lift<R: tauri::Runtime>(
    window: &tauri::WebviewWindow<R>,
    note: impl FnOnce(&str) + Send + 'static,
) {
    let label = window.label().to_string();
    let asked = window.with_webview(move |view| {
        #[cfg(target_os = "macos")]
        let rate = mac::lift(view.inner().cast());
        #[cfg(target_os = "linux")]
        let rate = linux::lift(&view.inner());
        let msg = message(rate);
        let _ = crate::crash_hook::stderr_line(&format!("[tauri] {label}: {msg}"));
        note(&msg);
    });
    if let Err(e) = asked {
        let _ = crate::crash_hook::stderr_line(&format!(
            "[tauri] could not ask the window for its drawing rate: {e}"
        ));
    }
}

#[cfg(target_os = "macos")]
mod mac {
    use super::Rate;
    use objc2::rc::Retained;
    use objc2::runtime::{AnyClass, AnyObject, Bool};
    use objc2::{msg_send, sel};

    const LIMIT: &[u8] = b"PreferPageRenderingUpdatesNear60FPSEnabled";

    pub fn lift(view: *mut AnyObject) -> Rate {
        let Some(kind) = AnyClass::get(c"WKPreferences") else {
            return Rate::Stays60("no WKPreferences");
        };
        // SAFETY: `view` is the window's WKWebView, on the main thread, and outlives this call. A
        // message is only sent to what says it answers to it, and nil answers end it.
        unsafe {
            let Some(view) = view.as_ref() else {
                return Rate::Stays60("no web view");
            };
            let lists: Bool = msg_send![kind, respondsToSelector: sel!(_features)];
            if !lists.as_bool() {
                return Rate::Stays60("this macOS does not list its switches");
            }
            let config: Option<Retained<AnyObject>> = msg_send![view, configuration];
            let Some(config) = config else {
                return Rate::Stays60("no configuration");
            };
            let prefs: Option<Retained<AnyObject>> = msg_send![&*config, preferences];
            let Some(prefs) = prefs else {
                return Rate::Stays60("no preferences");
            };
            let sets: Bool = msg_send![&*prefs, respondsToSelector: sel!(_setEnabled:forFeature:)];
            if !sets.as_bool() {
                return Rate::Stays60("this macOS does not let its switches be set");
            }
            let all: Option<Retained<AnyObject>> = msg_send![kind, _features];
            let Some(all) = all else {
                return Rate::Stays60("no list of switches");
            };
            let count: usize = msg_send![&*all, count];
            for n in 0..count {
                let one: Retained<AnyObject> = msg_send![&*all, objectAtIndex: n];
                let named: Bool = msg_send![&*one, respondsToSelector: sel!(key)];
                if named.as_bool() && is_the_limit(&one) {
                    let _: () = msg_send![&*prefs, _setEnabled: Bool::NO, forFeature: &*one];
                    return Rate::Screen;
                }
            }
        }
        Rate::Stays60("this macOS has no switch for it")
    }

    /// SAFETY: `feature` answers to `key`, with an NSString.
    unsafe fn is_the_limit(feature: &AnyObject) -> bool {
        let key: Option<Retained<AnyObject>> = msg_send![feature, key];
        let Some(key) = key else { return false };
        let text: *const std::ffi::c_char = msg_send![&*key, UTF8String];
        !text.is_null() && std::ffi::CStr::from_ptr(text).to_bytes() == LIMIT
    }
}

#[cfg(target_os = "linux")]
mod linux {
    use super::Rate;
    use std::ffi::{c_char, c_int, c_void, CStr};
    use webkit2gtk::glib::translate::ToGlibPtr;
    use webkit2gtk::WebViewExt;

    const LIMIT: &[u8] = b"PreferPageRenderingUpdatesNear60FPS";

    /// A function of the WebKitGTK that is loaded, or None (they came with 2.42; the app also runs
    /// with older ones, so it must not need them to start).
    fn find(name: &CStr) -> Option<*mut c_void> {
        // SAFETY: dlsym with a C string, among the libraries already loaded.
        let at = unsafe { libc::dlsym(libc::RTLD_DEFAULT, name.as_ptr()) };
        (!at.is_null()).then_some(at)
    }

    pub fn lift(view: &webkit2gtk::WebView) -> Rate {
        const OLD: Rate = Rate::Stays60("this WebKitGTK does not list its switches");
        // With compositing off every drawing is copied on the processor: no more of them.
        if crate::linux_gpu::launch().compositing_off {
            return Rate::Stays60("safe graphics are on");
        }
        let Some(settings) = WebViewExt::settings(view) else {
            return Rate::Stays60("no settings");
        };
        let (Some(all), Some(len), Some(get), Some(name), Some(set), Some(unref)) = (
            find(c"webkit_settings_get_all_features"),
            find(c"webkit_feature_list_get_length"),
            find(c"webkit_feature_list_get"),
            find(c"webkit_feature_get_identifier"),
            find(c"webkit_settings_set_feature_enabled"),
            find(c"webkit_feature_list_unref"),
        ) else {
            return OLD;
        };
        // SAFETY: the six functions as WebKitSettings.h and WebKitFeature.h declare them. The list
        // is ours until unref; what `get` and `name` answer belongs to it.
        unsafe {
            let all: extern "C" fn() -> *mut c_void = std::mem::transmute(all);
            let len: extern "C" fn(*mut c_void) -> usize = std::mem::transmute(len);
            let get: extern "C" fn(*mut c_void, usize) -> *mut c_void = std::mem::transmute(get);
            let name: extern "C" fn(*mut c_void) -> *const c_char = std::mem::transmute(name);
            let set: extern "C" fn(*mut c_void, *mut c_void, c_int) = std::mem::transmute(set);
            let unref: extern "C" fn(*mut c_void) = std::mem::transmute(unref);
            let list = all();
            if list.is_null() {
                return OLD;
            }
            let raw: *mut webkit2gtk::ffi::WebKitSettings = settings.to_glib_none().0;
            let mut rate = Rate::Stays60("this WebKitGTK has no switch for it");
            for n in 0..len(list) {
                let one = get(list, n);
                if one.is_null() {
                    continue;
                }
                let id = name(one);
                if !id.is_null() && CStr::from_ptr(id).to_bytes() == LIMIT {
                    set(raw.cast(), one, 0);
                    rate = Rate::Screen;
                    break;
                }
            }
            unref(list);
            rate
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_log_says_which_it_was() {
        assert!(message(Rate::Screen).contains("screen's own rate"));
        let m = message(Rate::Stays60("this macOS has no switch for it"));
        assert!(m.contains("at most 60") && m.contains("no switch"), "{m}");
    }
}
