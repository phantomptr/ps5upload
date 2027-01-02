//! iOS before 16: its web view does not know `'wasm-unsafe-eval'` in a page's policy and compiles
//! WebAssembly only under `'unsafe-eval'`. Nothing else there decodes the PS5's Opus sound, so
//! Remote Play was silent. Only those versions get the wider word; scripts still come from the app
//! alone.

/// The policy for a web view without `'wasm-unsafe-eval'`.
#[cfg_attr(not(target_os = "ios"), allow(dead_code))]
fn with_eval_for_wasm(csp: &str) -> String {
    csp.replace("'wasm-unsafe-eval'", "'wasm-unsafe-eval' 'unsafe-eval'")
}

/// Widen the app's policy where this iOS needs it.
#[cfg(target_os = "ios")]
pub fn allow_wasm<R: tauri::Runtime>(context: &mut tauri::Context<R>) {
    use tauri::utils::config::Csp;
    if ios_major() >= 16 {
        return;
    }
    let security = &mut context.config_mut().app.security;
    for csp in [&mut security.csp, &mut security.dev_csp] {
        if let Some(Csp::Policy(policy)) = csp {
            *policy = with_eval_for_wasm(policy);
        }
    }
}

#[cfg(target_os = "ios")]
fn ios_major() -> isize {
    use objc2::encode::{Encode, Encoding};
    use objc2::runtime::AnyObject;
    use objc2::{class, msg_send};

    /// NSOperatingSystemVersion.
    #[repr(C)]
    struct Version {
        major: isize,
        minor: isize,
        patch: isize,
    }
    // SAFETY: three NSIntegers, as Foundation declares it.
    unsafe impl Encode for Version {
        const ENCODING: Encoding = Encoding::Struct("?", &[isize::ENCODING; 3]);
    }
    // SAFETY: NSProcessInfo is usable from any thread, before the app runs too.
    let version: Version = unsafe {
        let info: *mut AnyObject = msg_send![class!(NSProcessInfo), processInfo];
        msg_send![info, operatingSystemVersion]
    };
    version.major
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn eval_joins_wasm_in_the_script_policy_alone() {
        let conf: serde_json::Value =
            serde_json::from_str(include_str!("../tauri.conf.json")).unwrap();
        let csp = conf["app"]["security"]["csp"].as_str().unwrap();
        let wide = with_eval_for_wasm(csp);
        assert!(wide.contains("script-src 'self' 'wasm-unsafe-eval' 'unsafe-eval';"));
        assert_eq!(wide.replace(" 'unsafe-eval'", ""), csp);
    }
}
