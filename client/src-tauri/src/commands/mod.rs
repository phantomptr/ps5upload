//! Tauri command modules. All `#[tauri::command]` fns are re-exported from
//! this module root so `lib.rs` can register them via `generate_handler!`
//! without needing to know which file they live in.
//!
//! Layout:
//!   ps5_engine  — HTTP proxies to the ps5upload-engine sidecar
//!   persistence — JSON file-backed send-payload history
//!   app_info    — FAQ + changelog bundled-markdown loaders
//!   probes      — payload send/check/probe, port probes
//!   folder_inspect — sce_sys / param.json walk for local folders
//!   keep_awake  — platform sleep inhibitor spawn/kill
//!   game_mode   — what each OS offers a game while Remote Play plays
//!   capture_guard — a way out of the stream's mouse capture that does not depend on the page
//!   pad_touchpad — a DualSense's touchpad read natively while Remote Play plays
//!   pad_dualsense — its adaptive triggers, rumble and light bar (written by pad_touchpad's reader)
//!   pad_haptics — its haptics, played on its USB audio device
//!   pad_native  — controllers read natively on Linux, where WebKitGTK may see none
//!   pad_usb     — a DualSense on a USB cable in the Android app (pad_usbfs: the kernel's calls)
//!   pad_xinput  — Xbox-style controllers on Windows, where WebView2 may see none
//!   pad_report  — what the app's own controller path sees, for a bug report
//!   user_config — ~/.ps5upload/settings.json read/write
//!   companions  — TCP probe of known scene-tool ports
//!   title_meta  — HTML scrape of public title-info site (cover art)

pub mod agent_mcp;
pub mod app_events;
pub mod app_info;
pub mod app_lifecycle;
pub mod bug_report;
pub mod bug_screenshots;
pub mod capture_guard;
pub mod companions;
pub mod computer_power;
pub mod crash_reports;
pub mod diag_log;
pub mod diagnostics;
pub mod discover;
pub mod dragout;
mod drive_checks;
pub mod folder_inspect;
pub mod game_mode;
pub mod heal_appmeta;
pub mod host_platform;
pub mod keep_awake;
pub mod local_fs;
pub mod pad_dualsense;
pub mod pad_haptics;
pub mod pad_native;
pub mod pad_report;
pub mod pad_touchpad;
pub mod pad_usb;
#[cfg(any(target_os = "android", all(test, target_os = "linux")))]
mod pad_usbfs;
pub mod pad_xinput;
pub mod payloads;
pub mod persistence;
pub mod probes;
pub mod process_mgr;
pub mod ps5_engine;
mod redact_json;
pub mod reveal;
pub mod save_archive;
pub mod save_dest;
pub mod save_photos;
pub mod save_text_file;
pub mod saves_screenshots;
pub mod screenshot_convert;
pub mod self_install;
pub mod share_sheet;
pub(crate) mod shell_error;
pub mod smp;
pub mod system_bars;
pub mod system_power;
pub mod title_meta;
pub mod update_android;
pub mod update_fetch;
pub mod update_files;
pub mod update_sources;
pub mod updates;
pub mod usb_autoloader;
pub mod user_config;

/// A console's reply as the JSON the renderer reads. One that cannot be serialised is an error,
/// never an empty success (`{}` read as "the console said nothing").
pub(crate) fn reply_json<T: serde::Serialize>(reply: T) -> Result<serde_json::Value, String> {
    serde_json::to_value(reply).map_err(|e| format!("serialize: {e}"))
}

pub(crate) fn replace_file(from: &std::path::Path, to: &std::path::Path) -> std::io::Result<()> {
    #[cfg(windows)]
    {
        match std::fs::rename(from, to) {
            Ok(()) => Ok(()),
            Err(first_err) if to.exists() => {
                std::fs::remove_file(to)?;
                std::fs::rename(from, to).map_err(|retry_err| {
                    std::io::Error::new(
                        retry_err.kind(),
                        format!(
                            "replace retry failed after removing existing destination: {retry_err}; initial rename failed: {first_err}"
                        ),
                    )
                })
            }
            Err(e) => Err(e),
        }
    }
    #[cfg(not(windows))]
    {
        std::fs::rename(from, to)
    }
}

/// A folder's entries flushed to the disk, so a file just renamed in it keeps its new name through a
/// power cut or a pulled USB drive. As far as it goes: Windows and some drives have no such flush.
pub(crate) fn sync_dir(dir: &std::path::Path) {
    #[cfg(unix)]
    if let Ok(d) = std::fs::File::open(dir) {
        let _ = d.sync_all();
    }
    #[cfg(not(unix))]
    let _ = dir;
}

// Glob imports pull in both the command fn and the `#[tauri::command]`-
// generated `__cmd__<name>` helper macros need to find via `commands::*`.
// Explicit lists break `generate_handler!`.
pub use agent_mcp::*;
pub use app_info::*;
pub use app_lifecycle::*;
pub use capture_guard::*;
pub use companions::*;
pub use computer_power::*;
pub use diagnostics::*;
pub use discover::*;
pub use dragout::*;
pub use folder_inspect::*;
pub use game_mode::*;
pub use heal_appmeta::*;
pub use keep_awake::*;
pub use local_fs::*;
pub use pad_dualsense::*;
pub use pad_haptics::*;
pub use pad_native::*;
pub use pad_report::*;
pub use pad_touchpad::*;
pub use payloads::*;
pub use persistence::*;
pub use probes::*;
pub use process_mgr::*;
pub use ps5_engine::*;
pub use save_archive::*;
pub use save_photos::*;
pub use save_text_file::*;
pub use saves_screenshots::*;
pub use screenshot_convert::*;
pub use self_install::*;
pub use share_sheet::*;
pub use smp::*;
pub use system_bars::*;
pub use system_power::*;
pub use title_meta::*;
pub use update_android::*;
pub use update_fetch::*;
pub use update_files::*;
pub use update_sources::*;
pub use updates::*;
pub use usb_autoloader::*;

pub(crate) fn default_true() -> bool {
    true
}
pub use user_config::*;
