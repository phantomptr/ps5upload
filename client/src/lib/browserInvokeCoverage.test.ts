/**
 * Coverage gate between the Tauri command surface and the browser shim.
 *
 * `browserInvoke.ts` is a hand-maintained switch with no compile-time link
 * to the `#[tauri::command]` list, so the two drift silently: a command
 * added on the Rust side simply falls through to `default:` and throws
 * BrowserUnsupportedError the first time a self-hosted user clicks the
 * button. That is how the whole Cheats/SMB/Backup/SDK surface came to be
 * dead in the web UI while the engine was serving every route (#300).
 *
 * This test makes that drift a CI failure: every command must be either
 * mapped in the shim or listed below with a reason it cannot be.
 */
import { describe, it, expect } from "vitest";

// Read both sides as raw text at transform time. `import.meta.glob` keeps
// this dependency-free — the client has no @types/node, and pulling it in
// just to stat two directories would be a poor trade.
const COMMAND_SOURCES = import.meta.glob("../../src-tauri/src/commands/*.rs", {
  query: "?raw",
  import: "default",
  eager: true,
}) as Record<string, string>;

const SHIM_SOURCE = Object.values(
  import.meta.glob("./browserInvoke.ts", {
    query: "?raw",
    import: "default",
    eager: true,
  }) as Record<string, string>,
)[0];

/**
 * Commands with no browser equivalent, and why. Two kinds live here:
 *
 *  - "native": touches the local machine (host filesystem, OS APIs, the
 *    desktop app's own data dirs). A browser has no such thing.
 *  - "direct-socket": the desktop client opens a TCP connection straight
 *    to the console rather than going through the engine. A browser cannot
 *    open raw sockets, so these need a NEW ENGINE ROUTE before they can
 *    ever be mapped — adding a shim case would not help.
 *
 * Adding a command here is a deliberate statement that the web UI must
 * hide the affordance (see `hideInBrowser` in `layout/navItems.ts` and the
 * `isTauriEnv()` guards at the call sites).
 */
const NATIVE_ONLY: Record<string, string> = {
  android_system_ui: "Android app only: hides the system bars and locks landscape for Remote Play full screen",
  focus_webview: "iOS and Mac apps only: makes the WKWebView the first responder so controllers reach the page",
  hold_controller_home: "iOS and Mac apps only: asks for the controller's PS button during a stream, instead of the system's Games overlay",
  set_status_bar_hidden: "iOS app only: hides the status bar while Remote Play fills the screen",
  game_mode_set: "the app asks its OS for game mode while Remote Play plays; a browser tab cannot (lib/gameMode.ts skips it)",
  capture_guard_set: "the app watches the stream's mouse capture from outside the page (Ctrl+Alt read from the system on Windows); a browser tab has no native side (lib/captureSafety.ts skips it)",
  pad_touchpad_set: "the app reads a DualSense's touchpad over HID while Remote Play plays; a browser uses WebHID instead (lib/padTouchpad.ts)",
  pad_dualsense_info: "the app looks for a DualSense over HID to start Remote Play in DualSense mode; a browser never does (lib/dualSense.ts)",
  pad_dualsense_triggers: "the app writes a DualSense's adaptive triggers over HID; browsers never start DualSense mode (lib/dualSense.ts)",
  pad_dualsense_intensity: "the app applies the console's DualSense effect strengths over HID; browsers never start DualSense mode",
  pad_dualsense_reset: "the app lets a DualSense's triggers go over HID; browsers never start DualSense mode",
  pad_dualsense_rumble: "the app writes the console's rumble to a DualSense over HID; browsers never start DualSense mode (lib/dualSense.ts)",
  pad_dualsense_light: "the app writes the console's light-bar colour to a DualSense over HID; a browser has no way to set a controller's light (lib/dualSense.ts)",
  pad_dualsense_player: "the app shows the console's player number on a DualSense's player lights over HID; a browser has no way to set them (lib/dualSense.ts)",
  pad_dualsense_stats: "the app counts what its controller readers did for a stream, for a bug report; a browser has no such reader",
  pad_controllers_report: "the app lists the Sony controllers its own reader sees and whether effects reach one, for a bug report; a browser has no such reader (lib/controllersReport.ts)",
  pad_usb_ask: "the Android app asks to use a DualSense on a USB cable; a browser has its own Gamepad API (lib/padUsb.ts)",
  pad_usb_set: "the Android app takes a DualSense on a USB cable for a stream and gives it back (lib/padUsb.ts)",
  pad_usb_state: "the Android app says how it stands with a DualSense on a USB cable, for a bug report (lib/controllersReport.ts)",
  pad_haptics_look: "the Android app looks for a PlayStation Portal controller's sound card (lib/padUsb.ts)",
  pad_haptics_set: "the app opens a DualSense's USB audio device for haptics; browsers never start DualSense mode (lib/dualSense.ts)",
  pad_haptics_push: "the app plays a DualSense's haptics on its USB audio device; browsers never start DualSense mode",
  pad_native_start: "the Linux app reads controllers from /dev/input for a WebKitGTK that sees none; a browser has its own Gamepad API (lib/nativePadDesktop.ts)",
  dragout_stage_dir: "stages a PS5 file for an OS drag out of the window; a browser tab has no OS drag",
  // Host filesystem / OS
  read_text_file: "native: reads a host path",
  save_text_file: "native: writes a host path",
  save_binary_file: "native: writes a Remote Play screenshot or clip to a host path (the browser downloads it)",
  save_to_photos: "native: adds a Remote Play screenshot or clip to the phone's photo library (a phone browser uses the share sheet)",
  share_sheet_dir: "native: a folder in the phone app's cache for a clip to share",
  share_sheet_put: "native: writes a picture to share into the phone app's cache",
  share_sheet_open: "native: opens the phone's share sheet (a phone's browser has its own, lib/captureView.ts)",
  share_sheet_discard: "native: removes a clip that is not shared from the phone app's cache",
  save_archive_zip: "native: host temp-dir staging",
  save_archive_make_temp: "native: host temp-dir staging",
  save_archive_cleanup_temp: "native: host temp-dir staging",
  save_archive_backup_finalize: "native: host temp-dir staging",
  screenshot_save: "native: writes to the app's screenshot dir",
  screenshot_list: "native: reads the app's screenshot dir",
  screenshot_delete: "native: deletes from the app's screenshot dir",
  screenshot_open_dir: "native: opens the screenshot dir in the file manager",
  screenshot_convert: "native: host image transcode into a temp dir",
  usb_list_removable: "native: enumerates host block devices",
  usb_autoloader_install: "native: writes to a host USB volume",

  // Desktop app data / lifecycle
  user_config_load: "native: desktop config file mirror (localStorage in browser)",
  user_config_save: "native: desktop config file mirror (localStorage in browser)",
  user_config_path_resolved: "native: desktop config file path",
  app_data_reset: "native: wipes the desktop app data dir",
  app_close_after_reset: "native: a phone app ends its process to finish a reset",
  open_local_folder: "native: opens a folder of this computer in its file manager",
  agent_mcp_status: "native: asks the coding agents installed on this computer",
  agent_mcp_add: "native: runs a coding agent's CLI on this computer",
  agent_mcp_remove: "native: runs a coding agent's CLI on this computer",
  agent_mcp_bridge_path: "native: the desktop sidecar's program path",
  engine_url_get: "native: desktop sidecar URL",
  engine_url_set: "native: desktop sidecar URL",
  engine_diagnose: "native: inspects the desktop sidecar process and port",
  engine_restart: "native: restarts the desktop sidecar",
  engine_running_work: "native: asked before a sidecar restart, which the browser cannot do",
  local_downloads_dir: "native: Android's public Downloads folder for the phone app's exports",
  ios_inbox_sweep: "native: clears the iPhone app's own Files-sheet copies",
  ios_inbox_release: "native: removes one of the iPhone app's own Files-sheet copies",
  keep_awake_set: "native: OS power assertion",
  keep_awake_state: "native: OS power assertion",
  keep_awake_acquire: "native: OS power assertion",
  keep_awake_release: "native: OS power assertion",
  computer_shutdown: "native: turns the computer the desktop app runs on off",
  computer_shutdown_allowed: "native: a Mac asks once whether the desktop app may turn it off",
  computer_shutdown_soon: "native: brings the desktop window up for the countdown",
  update_check: "native: desktop self-update",
  update_download: "native: desktop self-update",
  update_mirrors: "native: desktop self-update",
  update_install: "native: desktop self-update",
  update_install_on_quit: "native: desktop self-update",
  update_quit_for_manual_install: "native: desktop self-update",
  update_download_cancel: "native: desktop self-update",
  update_last_install: "native: desktop self-update",
  update_wait_for_install: "native: desktop self-update",
  update_forget_failure: "native: desktop self-update",
  update_old_downloads: "native: desktop self-update",
  update_remove_old_downloads: "native: desktop self-update",
  update_can_self_install: "native: desktop self-update",
  update_open_log: "native: desktop self-update (opens a local file)",
  update_download_apk: "native: Android self-update (APK into the app cache)",
  changelog_load: "native: reads a bundled resource",
  faq_load: "native: reads a bundled resource",

  // Diagnostics / crash reporting (all host-side files)
  crash_report_save: "native: writes the crash-report dir",
  crash_reports_zip: "native: zips the crash-report dir",
  bug_report_build: "native: assembles a host-side bundle",
  diag_log_append: "native: writes the host diag log",
  app_events_append: "native: the app event journal file; the browser keeps it in IndexedDB",
  app_events_read: "native: the app event journal file; the browser keeps it in IndexedDB",
  host_platform: "native: the OS and CPU the desktop app was built for; the browser reports the web UI",
  host_system_info: "native: the OS version, model, CPU, memory and web view version of the computer the app runs on; the browser report takes the engine's host instead",
  diag_log_open_dir: "native: opens a host file manager",

  // Desktop-side persistence (browser uses localStorage)
  // These two DO run in the browser — api/ps5.ts falls back to
  // localStorage before it ever reaches the shim, so the Tauri command
  // stays desktop-only while the feature still works in a browser.
  upload_queue_load: "native: desktop queue file (browser uses localStorage)",
  upload_queue_save: "native: desktop queue file (browser uses localStorage)",
  payload_playlists_load: "native: desktop playlist file",
  payload_playlists_save: "native: desktop playlist file",
  send_payload_history_load: "native: desktop history file",
  send_payload_history_add: "native: desktop history file",
  send_payload_history_clear: "native: desktop history file",

  payload_bundled_path: "native: path of an ELF bundled in the desktop app",

  // Direct TCP to the console — need an engine route before they can work
  payload_probe: "direct-socket: probes the console's mgmt port",
  payload_send_check: "direct-socket: asks before payload_send (the browser's own send is checked by the engine)",
};

function tauriCommands(): string[] {
  const names: string[] = [];
  for (const src of Object.values(COMMAND_SOURCES)) {
    const lines = src.split("\n");
    for (let i = 0; i < lines.length; i++) {
      if (!lines[i].includes("#[tauri::command]")) continue;
      // The attribute and the fn can be separated by doc comments or
      // other attributes; the fn is always within a few lines.
      for (let j = i + 1; j < Math.min(i + 5, lines.length); j++) {
        const m = /(?:pub\s+)?(?:async\s+)?fn\s+(\w+)/.exec(lines[j]);
        if (m) {
          names.push(m[1]);
          break;
        }
      }
    }
  }
  return [...new Set(names)].sort();
}

function mappedCommands(): Set<string> {
  return new Set(
    [...SHIM_SOURCE.matchAll(/^\s+case "([a-z0-9_]+)":/gm)].map((m) => m[1]),
  );
}

describe("browser shim covers the Tauri command surface", () => {
  const commands = tauriCommands();
  const mapped = mappedCommands();

  it("finds both sides (guards against a broken parse)", () => {
    expect(commands.length).toBeGreaterThan(200);
    expect(mapped.size).toBeGreaterThan(100);
  });

  it("every command is either mapped or documented as native-only", () => {
    const undeclared = commands.filter(
      (c) => !mapped.has(c) && !(c in NATIVE_ONLY),
    );
    expect(
      undeclared,
      `These Tauri commands are unreachable from the browser and undocumented.\n` +
        `Either add a case to browserInvoke.ts (if the engine serves a route for it)\n` +
        `or add it to NATIVE_ONLY with a reason:\n  ${undeclared.join("\n  ")}`,
    ).toEqual([]);
  });

  it("the native-only list has no stale entries", () => {
    const known = new Set(commands);
    // A command that is both mapped and listed native-only is a
    // contradiction; one that no longer exists is dead weight.
    const stale = Object.keys(NATIVE_ONLY).filter(
      (c) => !known.has(c) || mapped.has(c),
    );
    expect(
      stale,
      `Stale NATIVE_ONLY entries (command gone, or now mapped): ${stale.join(", ")}`,
    ).toEqual([]);
  });
});
