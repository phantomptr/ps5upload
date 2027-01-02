//! PS5 Upload — Tauri desktop shell (Rust backend).
//!
//! The renderer (React + Vite) calls into Rust via `tauri::invoke`
//! against the `#[command]` handlers in `commands`. Engine lifecycle,
//! file dialogs, and app-data persistence live on this side.
//!
//! Architecture:
//!
//!   Tauri main (this crate) ── spawns ──> ps5upload-engine (Rust sibling)
//!        │                                       │
//!        ├ tauri::invoke commands                │ HTTP :19113
//!        │   (fs, config, dialogs, status)       │
//!        │                                       ▼
//!        └ WebView (React renderer) ── fetch ──> engine HTTP API
//!
//! We keep the engine as its own process so its HTTP surface stays a
//! stable, language-agnostic interface. A later phase can link
//! `ps5upload-core` directly and remove the HTTP hop entirely;
//! nothing in the command contract needs to change for that.

/// Fixed loopback URL the renderer talks to. Both the desktop sidecar
/// (`engine.rs`) and the mobile in-process server (`engine_mobile.rs`)
/// serve here.
pub(crate) const DEFAULT_ENGINE_URL: &str = "http://127.0.0.1:19113";

mod linux_gpu;
mod linux_va;
// Linux: a dead web process reloads the page instead of leaving a white window (#996).
mod linux_webview;
#[cfg(any(target_os = "ios", test))]
mod old_webkit;
// The Mac and Linux web views' 60 pictures a second limit, off (Remote Play).
#[cfg(target_os = "linux")]
mod quit_signals;
#[cfg(any(target_os = "macos", target_os = "linux", test))]
mod screen_rate;

mod commands;
// Every panic to a file and the app log; a failure to start to a message box (#672).
#[cfg_attr(mobile, allow(dead_code))]
mod crash_hook;
// The engine runs as a spawned sidecar binary on desktop, but in-process
// (linked library) on mobile, where Tauri has no sidecar model. Same
// `start`/`stop`/`url` surface either way; see engine.rs / engine_mobile.rs.
#[cfg(not(any(target_os = "android", target_os = "ios")))]
mod engine;
#[cfg(any(target_os = "android", target_os = "ios"))]
#[path = "engine_mobile.rs"]
mod engine;
// Why the engine inside a phone app is not answering, as the renderer words it (#950).
#[cfg(any(mobile, test))]
mod engine_in_app;
// HTTP client for talking to either engine. `pub` only so
// tests/engine_http_proxy.rs can drive it with proxy variables set.
pub mod engine_http;
// Desktop management calls ride the sidecar engine's AVA1 session (see the module doc).
#[cfg(not(any(target_os = "android", target_os = "ios")))]
mod mgmt_forward;
// One-time 6.0 upgrade clean-up of the app's data folder (see the module doc).
#[cfg(not(any(target_os = "android", target_os = "ios")))]
mod migrate_6;
// Background watcher: job notifications and, on Android, the transfer service (#457).
#[cfg(target_os = "android")]
mod android_bg;
mod bg_activity;
// The JavaVM / Application context every Android JNI caller shares.
#[cfg(target_os = "android")]
mod android_jni;
// Phones: stderr (the shell's and the engine's) to engine.log and logcat; panics to the same file.
#[cfg(any(mobile, test))]
mod mobile_log;
// Quitting never hangs: the exit clean-up is time-boxed, children killed past it.
#[cfg(desktop)]
mod exit_guard;
// Minimize / close to the system tray (#516); desktop only.
#[cfg(desktop)]
mod tray;
#[cfg(mobile)]
mod tray {
    /// No tray on a phone.
    #[tauri::command]
    pub fn tray_configure(
        _minimize: bool,
        _close: bool,
        _labels: serde_json::Value,
    ) -> serde_json::Value {
        serde_json::json!({ "available": false, "active": false })
    }
}
// "Open with PS5Upload" for .pkg files: paths from the launch, a second launch, or macOS.
mod open_links;
mod opened_files;
mod pip_window;
// The picture-in-picture window keeps the picture's shape and its place (desktop only).
#[cfg(desktop)]
mod pip_place;
// The main window opens at the size and place it was left (desktop only).
#[cfg(desktop)]
mod window_state;

/// Build and run the Tauri application. The desktop `main.rs` calls this
/// directly; on mobile the `tauri::mobile_entry_point` macro generates
/// the JNI/Obj-C entry symbol the Android/iOS harness invokes (without
/// it the built `.so` fails Tauri's "missing required runtime symbols"
/// validation).
/// Open the main window centred and fully on-screen, shrinking it first if it
/// would overflow a small / low-res display ("crappy computers"). The
/// tauri.conf centre/size hints are applied at window creation and are
/// unreliable in practice (notably on macOS and under `tauri dev`), leaving
/// the window off-screen / off-centre — re-centring at runtime is reliable.
///
/// Desktop-only: the monitor / `center` / `set_size` window APIs don't exist
/// on mobile (where the app is full-screen anyway), so the mobile build gets a
/// no-op stub. (A previous version called these unconditionally and broke the
/// Android cross-compile: `no method named 'center' found`.)
#[cfg(desktop)]
fn center_main_window<R: tauri::Runtime>(app: &tauri::AppHandle<R>) {
    use tauri::Manager;
    if let Some(win) = app.get_webview_window("main") {
        let monitor = win
            .current_monitor()
            .ok()
            .flatten()
            .or_else(|| win.primary_monitor().ok().flatten());
        if let (Some(monitor), Ok(size)) = (monitor, win.outer_size()) {
            let mon = monitor.size();
            let max_w = (mon.width as f64 * 0.95) as u32;
            let max_h = (mon.height as f64 * 0.90) as u32;
            if size.width > max_w || size.height > max_h {
                let _ = win.set_size(tauri::PhysicalSize::new(
                    size.width.min(max_w),
                    size.height.min(max_h),
                ));
            }
        }
        let _ = win.center();
    }
}

#[cfg(mobile)]
fn center_main_window<R: tauri::Runtime>(_app: &tauri::AppHandle<R>) {}

/// Started as the one-shot screenshot decoder (a child of the app, see
/// commands::screenshot_convert): converts, then exits the process. False for a normal launch.
pub fn screenshot_decoder_child() -> bool {
    commands::screenshot_convert::child_mode()
}

/// Started as the Linux video decoder probe (a child of the app, see linux_va.rs): answers, then
/// exits the process. False for a normal launch and on other systems.
pub fn gst_probe_child() -> bool {
    linux_va::gst_probe_child()
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    // The app's uptime in a bug report counts from here.
    commands::host_platform::mark_started();
    // Before anything that can fail, so that it leaves a word behind (#672). Phones have theirs
    // in mobile_log.
    #[cfg(desktop)]
    crash_hook::install();

    // Linux WebKitGTK white-screen rescue, matched to the graphics stack.
    //
    // The shipped `PS5Upload.sh` launcher exports one of these too, but a user
    // who double-clicks the bare AppImage (or runs the .deb / .rpm / folder
    // build) never goes through that wrapper. Setting them here — at the top
    // of process startup, before the webview's child web process is spawned
    // and inherits our environment — covers every launch method.
    //
    // Which variables, and when none, is in linux_gpu.rs. Short version: they
    // cost scrolling and Remote Play's picture, so the stack measured to work
    // without them (NVIDIA 555+ on Wayland, WebKitGTK 2.46+, not the AppImage)
    // gets none; every other stack keeps them exactly as before, and Safe
    // graphics mode (Settings, --safe-graphics) forces them on. Only ever set
    // when unset, so an explicit user choice wins in either direction.
    // The bare AppImage on Wayland + NVIDIA: restart once with the system's libwayland-client
    // (what the .zip's PS5Upload.sh does before launch), and the AppImage on any computer with a
    // libva of its own, so GStreamer can open the graphics card's video decoder (#996, linux_va.rs).
    // Before anything else starts.
    #[cfg(target_os = "linux")]
    linux_gpu::restore_tmpdir();
    #[cfg(target_os = "linux")]
    linux_gpu::reexec_with_system_libs();
    #[cfg(target_os = "linux")]
    linux_gpu::apply();

    // Started by an update (Windows portable): the old version is still on its way out. Wait
    // for it before anything else, or its single-instance lock sends this launch away.
    #[cfg(not(any(target_os = "android", target_os = "ios")))]
    commands::self_install::wait_for_previous_instance();
    // The program file as it is now: an install still working from the last quit may replace
    // it under this launch (`update_wait_for_install` then starts the new one).
    #[cfg(not(any(target_os = "android", target_os = "ios")))]
    commands::self_install::note_program();

    let builder = tauri::Builder::default();
    // Single-instance MUST run before any other setup (window creation,
    // engine spawn). When a second launch hits, the runtime calls our
    // callback in the ORIGINAL process with the second instance's argv,
    // then exits the duplicate. This prevents the double-orphan-reap
    // race where launch #2's `engine::start()` would otherwise kill
    // launch #1's engine and leave its UI talking to a dead port.
    //
    // Desktop-only: a mobile app already has a single instance by
    // construction, and the plugin's `init` API isn't available on
    // Android/iOS. Rebinding `builder` behind a cfg keeps the fluent
    // chain below untouched.
    #[cfg(not(any(target_os = "android", target_os = "ios")))]
    let builder = builder.plugin(tauri_plugin_single_instance::init(|app, argv, cwd| {
        // A package opened while the app runs ("Open with", a double-click on
        // Windows / Linux) arrives as this second launch's arguments.
        if opened_files::push(opened_files::package_args(
            &argv,
            std::path::Path::new(&cwd),
        )) {
            use tauri::Emitter;
            let _ = app.emit(opened_files::EVENT, ());
        }
        // Focus the existing main window so the user sees something
        // happen rather than a silent no-op when they re-launch.
        // `get_webview_window("main")` matches the window label
        // declared in tauri.conf.json.
        // (From the tray too: its Dock icon comes back on macOS.)
        tray::show_main(app);
    }));
    // Drag a file from Files onto the desktop (desktop only; the renderer
    // stages the download first, see commands/dragout.rs).
    #[cfg(not(any(target_os = "android", target_os = "ios")))]
    let builder = builder.plugin(tauri_plugin_drag::init());
    #[allow(unused_mut)]
    let mut context = tauri::generate_context!();
    #[cfg(target_os = "ios")]
    old_webkit::allow_wasm(&mut context);
    let built = builder
        // ps5upload:// links (a Play Together invite's "Open in the PS5Upload app"), after
        // single-instance so a second launch's link reaches this one (open_links.rs).
        .plugin(tauri_plugin_deep_link::init())
        .plugin(tauri_plugin_dialog::init())
        // Opener: the cross-platform way to open external URLs / reveal files.
        // It uses an Android Intent rather than spawning a system opener
        // process, so in-app links AND the self-update "open the APK/release
        // in the browser" flow work on mobile.
        .plugin(tauri_plugin_opener::init())
        // Native OS notifications. The renderer mirrors important in-app
        // inbox entries to the system notification center / Android shade
        // (see lib/osNotify.ts). Works on every platform.
        .plugin(tauri_plugin_notification::init())
        .setup(|app| {
            // Before anything can call into core: management calls forward to the sidecar.
            #[cfg(not(any(target_os = "android", target_os = "ios")))]
            mgmt_forward::install();

            #[cfg(target_os = "linux")]
            crash_hook::optional("the desktop's title bar buttons", || {
                linux_gpu::use_desktop_title_buttons();
            });

            // A package this launch was asked to open (Windows / Linux pass it as an
            // argument; macOS sends RunEvent::Opened below). The page takes it on load.
            #[cfg(not(any(target_os = "android", target_os = "ios")))]
            crash_hook::optional("files this launch was asked to open", || {
                let argv: Vec<String> = std::env::args_os()
                    .map(|a| a.to_string_lossy().into_owned())
                    .collect();
                let cwd = std::env::current_dir().unwrap_or_default();
                opened_files::push(opened_files::package_args(&argv, &cwd));
            });

            // ps5upload:// links: the one this launch was opened with, and any that arrive later.
            // Installers register the scheme (bundle config); Windows and Linux also register it
            // at run time, for the portable zip and the AppImage.
            crash_hook::optional("ps5upload:// links", || {
                use tauri_plugin_deep_link::DeepLinkExt;
                #[cfg(any(windows, target_os = "linux"))]
                match app.deep_link().register_all() {
                    Ok(()) => open_links::set_registration(Ok(())),
                    Err(e) => {
                        eprintln!("[tauri] could not register ps5upload:// links: {e}");
                        open_links::set_registration(Err(e.to_string()));
                    }
                }
                if let Ok(Some(urls)) = app.deep_link().get_current() {
                    open_links::push(&urls);
                }
                let handle = app.handle().clone();
                app.deep_link().on_open_url(move |event| {
                    if open_links::push(&event.urls()) {
                        use tauri::Emitter;
                        let _ = handle.emit(open_links::EVENT, ());
                        #[cfg(not(any(target_os = "android", target_os = "ios")))]
                        tray::show_main(&handle);
                    }
                });
            });

            // The main window (built here, not from the config, so Remote Play's picture in
            // picture can open from it; see pip_window).
            // Tauri turns an error from setup into a panic with no explanation, and the app is
            // nothing without this window: end here and say why (#672).
            #[cfg(desktop)]
            if let Err(e) = pip_window::build_main(app.handle()) {
                crash_hook::fatal(crash_hook::Stage::Window, &e.to_string());
            }
            #[cfg(mobile)]
            pip_window::build_main(app.handle())?;

            // Mac and Linux: the page may draw as often as the screen shows (screen_rate.rs).
            #[cfg(any(target_os = "macos", target_os = "linux"))]
            {
                use tauri::Manager;
                if let Some(w) = app.get_webview_window("main") {
                    let app = app.handle().clone();
                    screen_rate::lift(&w, move |msg| {
                        commands::diag_log::append_now(&app, "info", "app", msg);
                    });
                }
            }

            // Linux: a web process that dies reloads the page, with the reason in the log,
            // instead of leaving the window white (#996).
            #[cfg(target_os = "linux")]
            {
                use tauri::Manager;
                if let Some(w) = app.get_webview_window("main") {
                    linux_webview::watch(app.handle(), &w);
                }
            }

            // Linux: SIGTERM / SIGINT / SIGHUP quit through the normal exit, so the
            // webview's processes shut down instead of crashing (quit_signals.rs).
            #[cfg(target_os = "linux")]
            quit_signals::spawn(app.handle().clone());

            // The main window is created hidden on desktop: placed where it was left (or
            // centred + fully on-screen the first time), then shown, so it never jumps. Mobile
            // has no window placement (see center_main_window).
            #[cfg(desktop)]
            window_state::place_main(app.handle(), |app| {
                crash_hook::optional("placing the window", || center_main_window(app));
            });
            #[cfg(mobile)]
            center_main_window(app.handle());

            // One-time 6.0 upgrade clean-up of this app's data folder (old files are moved
            // aside, never reset). Desktop-only: mobile installs start on 6.x.
            #[cfg(not(any(target_os = "android", target_os = "ios")))]
            crash_hook::optional("the 6.0 data clean-up", || {
                use tauri::Manager;
                if let Ok(dir) = app.path().app_data_dir() {
                    for line in migrate_6::run(&dir) {
                        eprintln!("[tauri] 6.0 upgrade: {line}");
                    }
                }
            });

            // Before the engine: its first lines go to the log file too.
            #[cfg(mobile)]
            mobile_log::start(app.handle());

            // Copies of screenshots and clips shared in an earlier run.
            #[cfg(mobile)]
            commands::share_sheet::sweep_at_start(app.handle());

            // Spawn the Rust engine binary as a sidecar. On failure we log and
            // keep the window open so the user can see diagnostic info — the
            // UI's passive status polling will flag the unreachable engine
            // without requiring a re-launch.
            let handle = app.handle().clone();
            tauri::async_runtime::spawn(async move {
                match engine::start(&handle).await {
                    Ok(url) => {
                        // Not `eprintln!`: with stderr gone it panics, and the renderer was never
                        // told where the engine is.
                        let _ = crash_hook::stderr_line(&format!("[tauri] engine ready at {url}"));
                        // Tell the renderer where the engine actually
                        // landed, so its DIRECT fetches (job polling,
                        // cover-art img-src, streaming) target the right
                        // port even when we fell back off 19113 because
                        // something was squatting it.
                        use tauri::Emitter;
                        let _ = handle.emit("ps5upload-engine-ready", &url);
                        // Watches the engine for running and finished jobs from here on,
                        // whatever the WebView is doing.
                        bg_activity::spawn(&handle);
                    }
                    Err(e) => {
                        // A coded failure goes as it is: the renderer words it.
                        let text = format!("{e:#}");
                        let message = if text.starts_with('{') {
                            text
                        } else {
                            format!("engine failed to start: {text}")
                        };
                        {
                            use tauri::Emitter;
                            let _ = handle.emit("ps5upload-engine-startup-error", &message);
                        }
                        eprintln!("[tauri] {message}");
                    }
                }
            });
            Ok(())
        })
        .on_window_event(|_window, _event| {
            #[cfg(desktop)]
            tray::on_window_event(_window, _event);
            #[cfg(desktop)]
            pip_window::on_window_event(_window, _event);
            #[cfg(desktop)]
            pip_place::on_window_event(_window, _event);
            #[cfg(desktop)]
            window_state::on_window_event(_window, _event);
        })
        .invoke_handler(tauri::generate_handler![
            // ── Engine proxies ──────────────────────────────────────
            // Thin wrappers over the ps5upload-engine HTTP API
            // (localhost:19113). Used by the Upload/Library/Volumes/
            // FileSystem/Hardware surfaces.
            commands::engine_url_set,
            commands::engine_url_get,
            commands::engine_diagnose,
            commands::engine_restart,
            commands::engine_running_work,
            commands::agent_mcp_status,
            commands::agent_mcp_add,
            commands::agent_mcp_remove,
            commands::agent_mcp_bridge_path,
            commands::ps5_volumes,
            commands::ps5_helper_stop,
            commands::ps5_helper_uninstall,
            commands::pkg_scan_external,
            commands::pkg_metadata_console,
            commands::ps5_list_dir,
            commands::ps5_disk_usage_start,
            commands::ps5_disk_usage_status,
            commands::ps5_disk_usage_cancel,
            commands::ps5_apps_installed,
            commands::ps5_readiness,
            commands::transfer_file,
            commands::transfer_dir,
            commands::transfer_file_list,
            commands::transfer_zip,
            commands::zip_inspect_stream,
            commands::transfer_7z,
            commands::sevenz_inspect_stream,
            commands::transfer_tar,
            commands::tar_inspect_stream,
            commands::transfer_rar,
            commands::rar_inspect,
            commands::profile_info,
            commands::profile_set_username,
            commands::profile_rename_user,
            commands::profile_activate,
            commands::profile_np_state,
            commands::profile_np_backup,
            commands::profile_np_restore,
            commands::profile_trophies_fix,
            commands::profile_trophies_backups,
            commands::profile_trophies_restore,
            commands::user_delete,
            commands::backup_snapshot,
            commands::backup_list,
            commands::backup_restore,
            commands::backup_delete,
            commands::remoteplay_request,
            commands::remoteplay_status,
            commands::health_scan,
            commands::health_junk,
            commands::health_fix,
            commands::remoteplay_readiness,
            commands::remoteplay_enable,
            commands::remoteplay_cancel,
            commands::notif_list,
            commands::notif_clear,
            commands::activity_reset,
            commands::local_image_attach,
            commands::local_image_detach,
            commands::local_image_status,
            commands::image_browse,
            commands::image_edit_check,
            commands::cheats_list,
            commands::cheats_get,
            commands::cheats_toggle,
            commands::cheats_delete,
            commands::cheats_delete_file,
            commands::cheats_reload,
            commands::cheats_status,
            commands::cheats_engine_set,
            commands::cheats_repos_list,
            commands::cheats_repos_search,
            commands::cheats_repos_download,
            commands::activity_get,
            commands::activity_db_query,
            commands::sdk_scan,
            commands::sdk_patch,
            commands::sdk_restore,
            commands::fw_spoof_status,
            commands::profile_avatar_preview,
            commands::profile_avatar_current,
            commands::profile_apply_avatar,
            commands::transfer_dir_reconcile,
            commands::transfer_dir_diff_preview,
            commands::transfer_download,
            commands::transfer_download_zip,
            commands::ps5_fs_delete,
            commands::ps5_fs_move,
            commands::ps5_fs_copy,
            commands::ps5_fs_op_status,
            commands::ps5_fs_op_cancel,
            commands::ps5_fs_mount,
            commands::ps5_fs_unmount,
            commands::ps5_fs_chmod,
            commands::ps5_fs_mkdir,
            commands::ps5_hw_info,
            commands::ps5_hw_temps,
            commands::ps5_hw_power,
            commands::ps5_focus,
            commands::cache_artwork_stats,
            commands::cache_artwork_clear,
            commands::ps5_app_icon_data,
            commands::ps5_game_icon_data,
            commands::collection_cover_data,
            commands::ps5_appinfo_query,
            commands::ps5_syslog_tail,
            commands::ps5_hw_storage,
            commands::ps5_hw_drive_sensors,
            commands::ps5_time_get,
            commands::ps5_time_sync,
            commands::ps5_hw_set_fan_threshold,
            commands::ps5_smp_meta_control,
            commands::ps5_smp_meta_stats,
            commands::ps5_app_launch,
            commands::ps5_app_register,
            commands::ps5_app_unregister,
            commands::ps5_app_restore,
            commands::fpkg_inspect,
            commands::game_inspect,
            commands::game_inspect_image,
            commands::game_inspect_files,
            commands::fpkg_build,
            commands::fpkg_delete,
            commands::fpkg_finish,
            commands::fpkg_unchecked,
            commands::fpkg_ampr_emu,
            commands::fpkg_zstd_runtime,
            commands::ps5_smp_emulator,
            commands::fpkg_ampr_index,
            commands::fpkg_estimate,
            commands::fpkg_languages,
            commands::ps5_elfldr_health,
            commands::ps5_elfldr_ensure,
            commands::ps5_payload_load_console,
            commands::workshop_jobs,
            commands::exfat_build,
            commands::folder_build,
            commands::fpkg_extract,
            commands::fpkg_extract_free_check,
            commands::fpkg_extract_cleanup,
            commands::job_status,
            commands::job_cancel,
            commands::job_pause,
            commands::job_resume,
            commands::workshop_settings_get,
            commands::workshop_settings_set,
            commands::engine_logs_tail,
            // ── PKG install (parse + host + install via BGFT) ─────────
            // Engine proxies for the new Install Package tab. Single
            // path: parse local .pkg → host over HTTP → tell payload to
            // call sceBgftService* → poll status.
            commands::pkg_metadata_split,
            // Read-only UFS2 image inspector (browse a local .ffpkg
            // before uploading). See ps5upload_pkg::ufs2.
            commands::ffpkg_inspect,
            commands::ffpkg_extract,
            commands::pkg_installed_inventory,
            commands::pkg_install_preflight,
            commands::pkg_remote_download_status,
            commands::pkg_remote_download_cancel,
            commands::pkg_remote_probe,
            commands::link_probe,
            commands::link_download,
            commands::rar_packages,
            commands::speed_test_prepare,
            commands::speed_test_cleanup,
            commands::pkg_console_probe,
            commands::pkg_install,
            commands::pkg_install_status_v2,
            commands::pkg_install_stop,
            commands::host_net_open_settings,
            commands::host_net_allow_firewall,
            // ── Scene-tool integration ──────────────────────────────
            // `companion_probe` checks which well-known scene tools
            // are alive on the PS5 host.
            commands::companion_probe,
            // ── LAN discovery (mDNS-SD + TCP probe) ─────────────────
            // `discover_ps5` browses well-known mDNS service types
            // and TCP-probes :9021/:9120 on each discovered host so
            // the Connection screen's "Find PS5s" button can populate
            // the IP field automatically. Read-only (we don't
            // advertise ourselves). See commands/discover.rs.
            commands::discover_ps5,
            // ── Payload Library (curated catalogue + GitHub fetch) ──
            // The Payloads tab uses these to list third-party
            // homebrew payloads (kstuff, SMP, etaHEN, …), read their
            // latest release information, and send the local copies
            // users got earlier. Nothing is downloaded. See
            // commands/payloads.rs.
            commands::payloads_catalog,
            commands::payloads_release,
            commands::payloads_releases,
            commands::payloads_local_inventory,
            commands::payloads_local_path,
            commands::payloads_remove_custom_repo,
            commands::payloads_sources,
            commands::payloads_remove_source,
            // ── ShadowMount+ awareness (read-only) ──────────────────
            // `smp_status` collects the on-console SMP state — config,
            // autotune, mounted images, debug-log tail — so the
            // Library tab can surface it without making the user FTP
            // into the console. We never write SMP's files. See
            // commands/smp.rs.
            commands::smp_status,
            commands::smp_rescan,
            commands::kraken_remove,
            // Edit sessions: check an image out of ShadowMount+ so its
            // contents can be changed, then put it back. See
            // `ps5upload_core::smp_checkout` for why an image has to be moved
            // out of SMP's scan folders rather than simply unmounted.
            commands::smp_checkout_status,
            commands::smp_checkout_begin,
            commands::smp_checkout_finish,
            commands::smp_image_rw_status,
            commands::smp_image_rw_begin,
            commands::smp_image_rw_finish,
            // ── USB autoloader wizard ───────────────────────────────
            // Enumerate removable drives + write a curated
            // ps5_autoloader/ folder to one. Cross-platform; pulls
            // payloads from the Phase 2 cache, never re-downloads
            // here. See commands/usb_autoloader.rs.
            commands::usb_list_removable,
            commands::usb_autoloader_install,
            // ── Game metadata healing ───────────────────────────────
            // `heal_appmeta` restores missing /user/appmeta/<TID>/
            // entries (icon0.png, param.json, snd0.at9) from the
            // game source's sce_sys/. See commands/heal_appmeta.rs.
            commands::heal_appmeta,
            // ── PS5 power control (reboot/shutdown/standby/tick) ────
            // Sends SYSTEM_CONTROL frames; the destructive actions
            // tear down the network so a connection-drop is treated
            // as success in core. See commands/system_power.rs.
            commands::power_reboot,
            commands::power_shutdown,
            commands::power_standby,
            commands::power_tick,
            commands::power_telemetry_get,
            commands::process_list_get,
            commands::process_kill_pid,
            // ── Save data + screenshot listing ──────────────────────
            commands::saves_list,
            commands::screenshots_list,
            commands::videos_list,
            commands::screenshot_convert,
            // ── Save data .zip backup/restore ───────────────────────
            // The Saves screen uses these to wrap a downloaded save
            // folder into <title_id>.zip (and reverse on restore). The
            // download/upload bytes themselves still go through the
            // engine's transfer jobs; these commands only manage the
            // temp scratch dir and the zip envelope around it.
            commands::save_archive_make_temp,
            commands::save_archive_cleanup_temp,
            commands::save_archive_zip,
            // Format-aware backup/restore: strip `sdimg_` prefix from
            // PS4-style images and drop Sony's nested bookkeeping so
            // backups are clean and cross-tool compatible.
            commands::save_archive_backup_finalize,
            // Generic text read/write at a user-picked path — backs the
            // bug-report bundle + settings export/import + search/stats
            // exports, which can't use plugin-fs read/writeTextFile
            // (dialog paths fall outside the fs scope). See
            // commands/save_text_file.rs.
            commands::save_text_file,
            // Remote Play screenshots and clips (raw bytes, not text).
            commands::save_binary_file,
            commands::save_to_photos,
            // Captures: a screenshot or clip to the phone's share sheet.
            commands::share_sheet_dir,
            commands::share_sheet_put,
            commands::share_sheet_open,
            commands::share_sheet_discard,
            commands::dragout_stage_dir,
            commands::read_text_file,
            // ── Automatic crash/error report collection ─────────────
            // See commands/crash_reports.rs + src/lib/crashReporter.ts.
            commands::crash_reports::crash_report_save,
            commands::crash_reports::crash_reports_zip,
            // ── Persistent on-disk app log (bug-report time windows) ─
            // The renderer batches its unified log to ~/.ps5upload/logs/
            // so "package the last N minutes" survives a crash. See
            // commands/diag_log.rs + src/state/logs.ts.
            commands::app_events::app_events_append,
            commands::app_events::app_events_read,
            commands::host_platform::host_platform,
            commands::host_platform::host_system_info,
            commands::diag_log::diag_log_append,
            commands::diag_log::diag_log_open_dir,
            // ── Bug-report bundle (zip: logs + ps5 snapshot + images) ─
            // Assembles the one-click bug report. See commands/bug_report.rs
            // + src/screens/BugReport.
            commands::bug_report::bug_report_build,
            // ── In-app screenshot capture (bug-report gallery) ──────
            commands::bug_screenshots::screenshot_save,
            commands::bug_screenshots::screenshot_list,
            commands::bug_screenshots::screenshot_delete,
            commands::bug_screenshots::screenshot_open_dir,
            // ── App lifecycle (suspend/resume/kill/list) + toast ────
            commands::app_suspend,
            commands::app_resume,
            commands::app_kill,
            commands::app_list_running,
            commands::toast_push,
            // ── Diagnostics: klog stream, net interfaces, peripheral
            //    control (disc, BD power, beep, LED), loaded modules ──
            commands::klog_chunk,
            commands::net_interfaces_get,
            commands::peripheral_eject,
            commands::peripheral_bd_off,
            commands::peripheral_bd_on,
            commands::peripheral_beep,
            commands::peripheral_led_off,
            commands::peripheral_led_dim,
            commands::proc_list_get,
            // Shell + CRC32 + app.db query
            commands::shell_run_cmd,
            commands::crc32_file_get,
            commands::appdb_query_get,
            commands::fs_write_bytes_run,
            commands::fs_read_preview,
            commands::fs_blake3_hash,
            // ── Persistence (Payloads → Send recent history) ────────
            commands::send_payload_history_load,
            commands::send_payload_history_add,
            commands::send_payload_history_clear,
            // ── Persistence (cross-session resume tx_ids) ───────────
            // The client generates a stable tx_id for each upload and
            // remembers it here; on Resume after a failed run (or even
            // after closing the app), the same tx_id is reused so the
            // payload's journal can surface last_acked_shard.
            commands::resume_txid_lookup,
            commands::resume_txid_remember,
            commands::resume_txid_forget,
            // ── Persistence (upload queue + payload playlists) ──────
            // Whole-document JSON stores. Renderer owns the shape.
            commands::upload_queue_load,
            commands::upload_queue_save,
            commands::payload_playlists_load,
            commands::payload_playlists_save,
            // ── FAQ + changelog content (bundled markdown) ──────────
            commands::faq_load,
            commands::changelog_load,
            // ── Host-local helpers (in-process, no HTTP hop) ────────
            commands::inspect_folder, // param.json + disk-footprint walk
            commands::path_kind,      // "file" | "folder" for drag-drop routing
            commands::payload_bundled_path, // resolve the bundled ps5upload.elf
            commands::keep_awake_set, // spawn/kill platform sleep inhibitor (manual toggle)
            commands::keep_awake_state,
            commands::keep_awake_acquire, // refcounted hold by reason (auto: active transfer)
            commands::keep_awake_release,
            commands::computer_shutdown_allowed,
            commands::computer_shutdown_soon,
            commands::computer_shutdown, // the convert queue's "when everything is done" (#1368)
            // Remote Play full screen on Android: hide the system bars, hold landscape.
            commands::android_system_ui,
            commands::focus_webview,
            commands::hold_controller_home,
            commands::set_status_bar_hidden,
            // Remote Play playing: the OS's game mode where an app can ask for one.
            commands::game_mode_set,
            // Remote Play's mouse capture: a way out that does not depend on the page.
            commands::capture_guard_set,
            // Remote Play playing: a DualSense's touchpad, which the Gamepad API never gives.
            commands::pad_touchpad_set,
            // ...and in DualSense mode its adaptive triggers and haptics.
            commands::pad_dualsense_info,
            commands::pad_dualsense_triggers,
            commands::pad_dualsense_intensity,
            commands::pad_dualsense_rumble,
            commands::pad_dualsense_light,
            commands::pad_dualsense_player,
            commands::pad_dualsense_reset,
            commands::pad_dualsense_stats,
            // A bug report: what the app's own controller path sees.
            commands::pad_controllers_report,
            // A DualSense on a USB cable in the Android app.
            commands::pad_usb::pad_usb_ask,
            commands::pad_usb::pad_usb_set,
            commands::pad_usb::pad_usb_state,
            commands::pad_haptics_look,
            commands::pad_haptics_set,
            commands::pad_haptics_push,
            // Linux: controllers read natively (WebKitGTK without libmanette sees none).
            commands::pad_native_start,
            commands::user_config_load, // ~/.ps5upload/settings.json read
            commands::user_config_save, // ~/.ps5upload/settings.json atomic write
            commands::user_config_path_resolved, // show-the-path for the Settings UI
            commands::app_data_reset,   // factory-reset: wipe all local data/metadata
            commands::app_close_after_reset,
            // ── Connectivity + payload lifecycle probes ─────────────
            // Used by the Connection + Send payload tabs for
            // reachability checks and payload delivery.
            commands::port_check,
            commands::payload_send,
            commands::payload_send_check,
            commands::payload_check,
            commands::payload_probe,
            // ── Self-update ─────────────────────────────────────────
            // Check the GitHub release manifest, download the
            // platform-specific archive, reveal it so the user can
            // install manually. No installer / no signing needed. See
            // commands/updates.rs for the full flow.
            commands::update_check,
            commands::update_download,
            commands::update_mirrors,
            commands::update_download_cancel,
            commands::update_install,
            commands::update_install_on_quit,
            commands::update_quit_for_manual_install,
            commands::update_last_install,
            commands::update_wait_for_install,
            commands::update_forget_failure,
            commands::update_old_downloads,
            commands::update_remove_old_downloads,
            commands::update_can_self_install,
            commands::update_open_log,
            commands::reveal::open_local_folder,
            // Android: the APK into the app cache with progress, for the system installer.
            commands::update_download_apk,
            tray::tray_configure,
            // Play's picture in picture: Keep on top on or off (no-op on phones).
            pip_window::pip_set_on_top,
            pip_window::pip_set_shape,
            // Linux: Safe graphics mode (WebKitGTK's rescues), read at the next launch.
            linux_gpu::linux_graphics_get,
            linux_gpu::linux_graphics_safe_mode_set,
            linux_gpu::linux_video_software_set,
            linux_gpu::linux_gpu_renderer_set,
            linux_gpu::linux_video_starting,
            linux_gpu::linux_video_hardware_seen,
            linux_va::linux_video_probe,
            // ── Title metadata fetch (cover art + display title) ────
            // Server-side fetch (Rust/reqwest) of the public PS5
            // title-info site, bypassing renderer CSP/CORS. Hostname
            // allowlist enforced in commands/title_meta.rs.
            commands::title_meta_fetch,
            // ── Local filesystem browse + Android all-files access ──
            // Backs the in-app file/folder picker used on Android (where
            // native dialogs return content:// URIs the engine can't
            // read). Harmless helpers on desktop.
            commands::local_list_dir,
            commands::local_storage_roots,
            commands::local_downloads_dir,
            commands::ios_inbox_sweep,
            commands::ios_inbox_release,
            commands::storage_access_granted,
            commands::request_storage_access,
            // ── Background work (#457) ──────────────────────────────
            // The renderer's queued-work hold, its visibility / language,
            // and whether the host posts job notifications itself.
            bg_activity::bg_work_hold,
            bg_activity::bg_configure,
            bg_activity::bg_capabilities,
            // ── Open with PS5Upload (.pkg file association) ─────────
            opened_files::opened_files_take,
            // ── ps5upload:// links (Play Together invites) ───────────
            open_links::open_links_take,
            open_links::open_links_status,
        ])
        .build(context);
    let app = match built {
        Ok(app) => app,
        #[cfg(desktop)]
        Err(e) => crash_hook::fatal(crash_hook::Stage::Start, &e.to_string()),
        #[cfg(mobile)]
        Err(e) => panic!("tauri runtime failed to build: {e}"),
    };

    // App-level run loop. We use `RunEvent::Exit` (fires once when the
    // Tauri runtime is about to leave its run loop, regardless of how
    // many windows are open / closed) instead of the previous
    // per-window `CloseRequested` so multi-window scenarios don't kill
    // the engine on first-window-close, and so the kill always runs
    // before the process exits. Combined with the engine's stdin-EOF
    // parent watcher (which catches the case where this process dies
    // without running to here at all — segfault, taskkill /F, OOM,
    // etc.), the engine never gets orphaned holding 19113.
    app.run(|_handle, event| {
        // macOS hands files opened with the app ("Open With", a double-click) to the
        // running process as an event, at launch and later alike.
        #[cfg(target_os = "macos")]
        if let tauri::RunEvent::Opened { urls } = &event {
            if opened_files::push(opened_files::package_urls(urls)) {
                use tauri::{Emitter, Manager};
                let _ = _handle.emit(opened_files::EVENT, ());
                if let Some(window) = _handle.get_webview_window("main") {
                    let _ = window.unminimize();
                    let _ = window.show();
                    let _ = window.set_focus();
                }
            }
        }
        // The Dock icon clicked (or the app opened again) while the window is in the menu bar.
        #[cfg(target_os = "macos")]
        if let tauri::RunEvent::Reopen { .. } = &event {
            tray::show_main(_handle);
        }
        // Back from the background: iOS may have reclaimed the engine's listening socket. iOS says
        // it on the window only; the app-level event never comes there.
        #[cfg(mobile)]
        if matches!(
            &event,
            tauri::RunEvent::Resumed
                | tauri::RunEvent::WindowEvent {
                    event: tauri::WindowEvent::Resumed,
                    ..
                }
        ) {
            tauri::async_runtime::spawn(engine::check_listener(_handle.clone()));
        }
        if let tauri::RunEvent::Exit = event {
            // A stream's mouse capture never outlives the app.
            commands::capture_guard::release_now();
            // Linux: this run with Faster video did not crash (linux_gpu.rs).
            #[cfg(target_os = "linux")]
            linux_gpu::gpu_renderer_clean_exit();
            // The window's last size and place, if the delayed save has not written it yet.
            #[cfg(desktop)]
            window_state::flush();
            // A downloaded update armed for the quit: its script waits for this process to end,
            // so it is started before the clean-up and never delays it.
            #[cfg(not(any(target_os = "android", target_os = "ios")))]
            commands::install_armed_on_quit();
            // The main thread, after the event loop ended: the clean-up runs on the async
            // runtime, which stays alive until this closure returns.
            let cleanup = async {
                // Release the keep-awake inhibitor first. Its handle lives
                // in a `static` that isn't dropped at process exit, so an
                // enabled caffeinate/systemd-inhibit child would otherwise
                // outlive the app and block the machine from idle-sleeping
                // until reboot.
                commands::game_mode_release_on_exit().await;
                commands::keep_awake_release_on_exit().await;
                engine::shell_note("stopping the engine: the app is closing");
                engine::stop().await;
            };
            // Desktop: never wait on it without a limit (exit_guard.rs: an 8.1.1 Mac froze
            // here after "Install and restart"). Past the limit the children are killed.
            // A DualSense left with a game's trigger resistance: let it go.
            commands::pad_touchpad_stop_on_exit();
            commands::pad_native_stop_on_exit();
            #[cfg(not(any(target_os = "android", target_os = "ios")))]
            exit_guard::set_exiting();
            #[cfg(not(any(target_os = "android", target_os = "ios")))]
            exit_guard::run_bounded(exit_guard::CLEANUP_LIMIT, cleanup);
            #[cfg(any(target_os = "android", target_os = "ios"))]
            tauri::async_runtime::block_on(cleanup);
        }
    });
}

#[cfg(test)]
mod asset_scope_tests {
    use std::path::{Path, PathBuf};

    /// The asset protocol's scope from tauri.conf.json, `$TEMP` resolved as Tauri resolves it
    /// (`std::env::temp_dir`), each pattern also with its existing parent canonicalized, as
    /// Tauri adds it.
    fn scope() -> Vec<glob::Pattern> {
        let conf: serde_json::Value =
            serde_json::from_str(include_str!("../tauri.conf.json")).unwrap();
        let mut out = Vec::new();
        for p in conf["app"]["security"]["assetProtocol"]["scope"]
            .as_array()
            .expect("the asset protocol has a scope")
        {
            let p = p.as_str().unwrap();
            let raw = match p.strip_prefix("$TEMP/") {
                Some(rest) => crate::test_tmp::temp_path(rest),
                None => PathBuf::from(p),
            };
            out.push(glob::Pattern::new(&raw.to_string_lossy()).unwrap());
            let mut base = raw.clone();
            let mut tail = Vec::new();
            while let Some(name) = base.file_name().map(|n| n.to_os_string()) {
                if let Ok(c) = base.canonicalize() {
                    let full = tail.iter().rev().fold(c, |acc: PathBuf, t| acc.join(t));
                    out.push(glob::Pattern::new(&full.to_string_lossy()).unwrap());
                    break;
                }
                tail.push(name);
                base.pop();
            }
        }
        out
    }

    /// Whether the asset protocol serves `path`: Tauri matches the canonical path, and a path
    /// that does not exist is never served.
    fn served(scope: &[glob::Pattern], path: &Path) -> bool {
        let Ok(path) = path.canonicalize() else {
            return false;
        };
        let opts = glob::MatchOptions {
            case_sensitive: true,
            require_literal_separator: true,
            require_literal_leading_dot: !cfg!(windows),
        };
        scope.iter().any(|p| p.matches_path_with(&path, opts))
    }

    /// The asset protocol serves what the app shows from disk, and nothing else: the previews
    /// and thumbnails it downloads into its own scratch folders, and a game folder's cover.
    /// With `**` the page could read any file on the computer (a key, a browser profile).
    #[test]
    fn the_asset_protocol_serves_only_what_the_app_shows() {
        let scope = scope();
        assert!(
            !scope.iter().any(|p| p.as_str() == "**"),
            "the scope must not be every file"
        );
        // Previews (Screenshots, Videos, Captures) land in a scratch dir of `make_temp_dir`.
        let scratch = ps5upload_core::save_archive::make_temp_dir("ss-preview").unwrap();
        let shot = scratch.join("shot.png");
        std::fs::write(&shot, b"png").unwrap();
        std::fs::create_dir_all(scratch.join("sub")).unwrap();
        let clip = scratch.join("sub").join("clip.mp4");
        std::fs::write(&clip, b"mp4").unwrap();
        // A game folder's cover (Upload), wherever the folder is.
        let other = crate::test_tmp::temp_path(format!("ps5upload-scope-{}", std::process::id()));
        let game = other.join("My Game").join("sce_sys");
        std::fs::create_dir_all(&game).unwrap();
        let icon = game.join("icon0.png");
        let param = game.join("param.json");
        let loose = other.join("notes.txt");
        for f in [&icon, &param, &loose] {
            std::fs::write(f, b"x").unwrap();
        }

        assert!(served(&scope, &shot), "{}", shot.display());
        assert!(served(&scope, &clip), "{}", clip.display());
        assert!(served(&scope, &icon), "{}", icon.display());
        assert!(!served(&scope, &param), "{}", param.display());
        assert!(!served(&scope, &loose), "{}", loose.display());
        assert!(!served(&scope, &std::env::current_exe().unwrap()));
        #[cfg(unix)]
        assert!(!served(&scope, Path::new("/etc/hosts")));

        let _ = std::fs::remove_dir_all(&scratch);
        let _ = std::fs::remove_dir_all(&other);
    }

    /// A game folder's cover in any letter case. Windows and macOS file systems ignore case,
    /// so the app finds `sce_sys/icon0.png` in a dump that names it `SCE_SYS/ICON0.PNG`, and
    /// Tauri checks the scope against the name as it is on disk. Still only that one file.
    #[test]
    fn a_cover_is_served_in_any_letter_case_and_nothing_else_is() {
        let scope = scope();
        let root =
            crate::test_tmp::temp_path(format!("ps5upload-scope-case-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        for (game, dir, icon) in [
            ("Upper", "SCE_SYS", "ICON0.PNG"),
            ("Mixed", "Sce_Sys", "Icon0.png"),
            ("LowerDir", "sce_sys", "ICON0.PNG"),
            ("UpperDir", "SCE_SYS", "icon0.png"),
        ] {
            let sys = root.join(game).join(dir);
            std::fs::create_dir_all(&sys).unwrap();
            let cover = sys.join(icon);
            std::fs::write(&cover, b"png").unwrap();
            assert!(served(&scope, &cover), "{}", cover.display());
            // The path the app asks for is always lower case (`game_meta::inspect_folder`);
            // it exists only where the file system ignores case, and there it is served too.
            let asked = root.join(game).join("sce_sys").join("icon0.png");
            if asked.is_file() {
                assert!(served(&scope, &asked), "{}", asked.display());
            }
            // Its neighbours, in any case, are not.
            for other in [
                "PARAM.SFO",
                "param.json",
                "ICON1.PNG",
                "ICON0.PNG.BAK",
                "PIC0.PNG",
            ] {
                let f = sys.join(other);
                std::fs::write(&f, b"x").unwrap();
                assert!(!served(&scope, &f), "{}", f.display());
            }
        }
        // The same file name outside an sce_sys folder is not a cover.
        let loose = root.join("Upper").join("ICON0.PNG");
        std::fs::write(&loose, b"x").unwrap();
        assert!(!served(&scope, &loose), "{}", loose.display());
        let near = root.join("Upper").join("XSCE_SYS");
        std::fs::create_dir_all(&near).unwrap();
        let near_icon = near.join("ICON0.PNG");
        std::fs::write(&near_icon, b"x").unwrap();
        assert!(!served(&scope, &near_icon), "{}", near_icon.display());
        let _ = std::fs::remove_dir_all(&root);
    }
}

#[cfg(test)]
mod profile_tests {
    /// `panic = "abort"` in this package's release profile switches off every `catch_unwind` in
    /// shipped builds, and `cargo test` ignores the setting, so no other test can notice.
    #[test]
    fn release_profile_keeps_unwinding() {
        let manifest = include_str!("../Cargo.toml");
        let profile = manifest
            .split("[profile.release]")
            .nth(1)
            .expect("Cargo.toml has a release profile")
            .split("\n[")
            .next()
            .unwrap();
        assert!(
            !profile
                .lines()
                .any(|l| l.trim_start().starts_with("panic") && l.contains("abort")),
            "the release profile must not set panic = \"abort\""
        );
    }
}

// Test scratch paths removed when the test process exits (engine/test-support/test_tmp.rs).
#[cfg(test)]
#[path = "../../../engine/test-support/test_tmp.rs"]
mod test_tmp;
