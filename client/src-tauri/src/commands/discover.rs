//! The Connection screen's "Find PS5s on the network". See `ps5upload_core::discover`.

use std::time::Duration;

use ps5upload_ava1::helper_probe::find_consoles;
use ps5upload_core::discover::{DiscoverOptions, DiscoverResult};

/// `timeout_secs` is clamped to 1..=10; 0 or absent is the default. `ask_consoles`: the person
/// asked for this search, so the PS5s themselves are asked too.
#[tauri::command]
pub async fn discover_ps5(
    timeout_secs: Option<u64>,
    ask_consoles: Option<bool>,
) -> Result<DiscoverResult, String> {
    // Android filters multicast frames (224.0.0.251:5353) unless a MulticastLock is held, and
    // discovery then finds nothing by mDNS. Best effort: the LAN sweep still works without it.
    #[cfg(target_os = "android")]
    {
        if let Err(e) = crate::commands::acquire_multicast_lock().await {
            eprintln!("[discover] multicast lock acquire failed: {e}");
        }
    }

    let opts = DiscoverOptions {
        timeout: timeout_secs.map(Duration::from_secs),
        extra_subnets: Vec::new(),
        ask_consoles: ask_consoles.unwrap_or(false),
    };
    let result = tokio::task::spawn_blocking(move || find_consoles(&opts))
        .await
        .map_err(|e| format!("discover task: {e}"))
        .and_then(|r| r.map_err(|e| e.to_string()));

    #[cfg(target_os = "android")]
    {
        if let Err(e) = crate::commands::release_multicast_lock().await {
            eprintln!("[discover] multicast lock release failed: {e}");
        }
    }

    result
}
