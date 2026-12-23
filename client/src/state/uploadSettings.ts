import { create } from "zustand";
import type { ReconcileMode } from "../api/ps5";
import {
  safeGetItem,
  safeSetItem,
  safeRemoveItem,
} from "../lib/safeStorage";
import { registerSettingReload } from "../lib/liveSettings";

/**
 * User preferences that govern the upload flow's defaults — what to do
 * when a destination already has content, and how strict the reconcile
 * should be when the user chooses "Resume".
 *
 * Persisted to localStorage so the settings survive restarts. Keyed on
 * a single namespace per concern — if the schema evolves, bump the key
 * (never silently migrate, the cost is one re-pick from the user).
 */

const KEY_ALWAYS_OVERWRITE = "ps5upload.always_overwrite";
const KEY_SHOW_FILES = "ps5upload.show_transfer_files";
const KEY_BANDWIDTH_CAP = "ps5upload.bandwidth_cap_mbps";
const KEY_AUTO_RESUME = "ps5upload.auto_resume";
const KEY_QUEUE_AUTO_START = "ps5upload.queue_auto_start";
const KEY_KEEP_PS5_AWAKE = "ps5upload.keep_ps5_awake";
const KEY_AUTO_REDEPLOY_ON_WAKE = "ps5upload.auto_redeploy_on_wake";
const KEY_AUTO_BRING_UP = "ps5upload.auto_bring_up";
const KEY_AUTO_UPDATE_HELPER = "ps5upload.auto_update_helper";
const KEY_SYSTEM_FILE_READ = "ps5upload.system_file_read";
const KEY_WAKE_FOR_UPLOADS = "ps5upload.wake_for_uploads";
const KEY_VERIFY_WRITES = "ps5upload.verify_writes";

// 6.0 upgrade: 5.x saved a user-picked stream count here. AVA1 sizes its lanes itself, so the
// setting is gone and its stale value is dropped once (every other setting carries over as is).
const RETIRED_KEYS = ["ps5upload.upload_streams"];
if (typeof window !== "undefined") {
  for (const k of RETIRED_KEYS) safeRemoveItem(k);
}

function loadAlwaysOverwrite(): boolean {
  if (typeof window === "undefined") return false;
  return safeGetItem(KEY_ALWAYS_OVERWRITE) === "true";
}

function loadReconcileMode(): ReconcileMode {
  // Safe mode was removed -- it hashed every remote file via BLAKE3
  // which took hours on large libraries and could destabilize the
  // payload. Per-shard BLAKE3 verification during actual upload
  // already catches mismatches, so size-only is a safe shortcut.
  // Ignore any stale "safe" in localStorage and always return "fast".
  return "fast";
}

function loadShowFiles(): boolean {
  if (typeof window === "undefined") return true;
  const v = safeGetItem(KEY_SHOW_FILES);
  // Default ON — most users want to see what's happening.
  return v === null ? true : v === "true";
}

function loadBandwidthCap(): number {
  if (typeof window === "undefined") return 0;
  const v = safeGetItem(KEY_BANDWIDTH_CAP);
  if (!v) return 0;
  const n = parseFloat(v);
  return isFinite(n) && n > 0 ? n : 0;
}

/** Keep-PS5-awake policy. The app periodically sends a power-tick
 *  (sceSystemServicePowerTick) that resets the console's auto-standby
 *  timer:
 *
 *    "off"       — never tick; the PS5 rests on its own schedule.
 *    "transfers" — tick only while an upload/queue item is running, so a
 *                  long transfer isn't killed by rest mode (the
 *                  spool_apply_failed failure). Default.
 *    "always"    — tick every connected console for as long as the app is
 *                  open and its helper is up, so the PS5 never auto-rests
 *                  while you're working with it. Manual rest from the
 *                  controller still works — the tick only resets the IDLE
 *                  timer, it doesn't block an explicit request.
 *
 *  Migration: the pre-v3 setting was a boolean under KEY_KEEP_PS5_AWAKE
 *  ("false" = disabled, absent = enabled). When the new mode key is absent
 *  we derive it from the old one so nobody's choice is lost. */
export type KeepPs5AwakeMode = "off" | "transfers" | "always";

const KEY_KEEP_PS5_AWAKE_MODE = "ps5upload.keep_ps5_awake_mode";

function loadKeepPs5AwakeMode(): KeepPs5AwakeMode {
  if (typeof window === "undefined") return "transfers";
  const v = safeGetItem(KEY_KEEP_PS5_AWAKE_MODE);
  if (v === "off" || v === "transfers" || v === "always") return v;
  // Legacy boolean: "false" meant disabled; absent/true meant
  // tick-during-transfers.
  return safeGetItem(KEY_KEEP_PS5_AWAKE) === "false"
    ? "off"
    : "transfers";
}

/** "Start the queue when you add something" (#536). On (default): Install, Upload now,
 *  Send and the like run the console's whole queue in order. Off: they only add, and the
 *  queue runs when Start is pressed. */
function loadQueueAutoStart(): boolean {
  if (typeof window === "undefined") return true;
  return safeGetItem(KEY_QUEUE_AUTO_START) !== "false";
}

/** Auto-resume after a failed upload. Default ON: when a job fails for a
 *  recoverable reason (payload crashed, connection dropped), the runner waits
 *  a short backoff, re-deploys the payload if it's down, and resumes — bounded
 *  to a few attempts. Fatal errors (out of space, etc.) still surface at once.
 *  Stored as the string "false" only when the user disables it, so the absence
 *  of the key (fresh install) means ON. */
function loadAutoResume(): boolean {
  if (typeof window === "undefined") return true;
  return safeGetItem(KEY_AUTO_RESUME) !== "false";
}

/** Wake a console in rest mode when an upload is waiting for it (lib/wakeForUpload). Default
 *  ON: it only acts on a console with a saved wake credential, which the user set up to wake it.
 *  Stored as the string "false" only when the user disables it. */
function loadWakeForUploads(): boolean {
  if (typeof window === "undefined") return true;
  return safeGetItem(KEY_WAKE_FOR_UPLOADS) !== "false";
}

/** "Check files on the console after writing" (#783): the console reads each large file back from
 *  its drive and checks it against what was sent; a file that does not match is sent again. The
 *  engine reads it from the shared settings (settings_api.rs `verify_writes`), so every upload
 *  honours it. Default ON; stored as "false" only when the user turns it off. */
function loadVerifyWrites(): boolean {
  if (typeof window === "undefined") return true;
  return safeGetItem(KEY_VERIFY_WRITES) !== "false";
}

/** Auto-redeploy the helper when a console goes offline and the app is
 *  open. Default OFF since 14.0.0: a PS5 shut down after a send nobody pressed
 *  (#903), so nothing goes to a console by itself unless the person asked for
 *  that. The payload dies every time the console rests (Sony tears down
 *  userspace on suspend), and the fan threshold is the console's own until the
 *  helper is back; the app says so and offers Send helper instead
 *  (lib/consoleNext, state/helperGoneNotice). With this on, the app
 *  periodically tries to push the bundled ELF to a console it has lost touch
 *  with, so both come back by themselves.
 *
 *  This is the app-wide value from before each console had its own. It is
 *  stored only when someone pressed the switch, so "true" is a choice. No-op
 *  in a browser session (the browser has no bundled ELF to push). */
export function loadAutoRedeployOnWake(): boolean {
  if (typeof window === "undefined") return false;
  return safeGetItem(KEY_AUTO_REDEPLOY_ON_WAKE) === "true";
}

/** Replace an older helper with this app's by itself, when nothing runs on the console
 *  (lib/helperAutoUpdate). Default ON: people kept having to send it after every app update. The
 *  app-wide default; each console has its own (Settings › This PS5). */
function loadAutoUpdateHelper(): boolean {
  if (typeof window === "undefined") return true;
  return safeGetItem(KEY_AUTO_UPDATE_HELPER) !== "false";
}

/** Bring a saved console up by itself (#479): once its loader (:9021) has settled and the
 *  helper is not running, run Quick bring-up (bring-up playlist → helper) unasked. Default
 *  OFF: it sends payloads nobody clicked. Stored as "true" only when the user opts in. */
function loadAutoBringUp(): boolean {
  if (typeof window === "undefined") return false;
  return safeGetItem(KEY_AUTO_BRING_UP) === "true";
}

/** Allow reading/downloading system files outside the normal allow-list
 *  (/data, /user, /mnt). Default OFF: reading /system, /system_data, etc.
 *  is useful for power users (dumping fonts, examining configs) but
 *  surfaces Sony-critical paths the user should be cautious around.
 *  When enabled, the download path sends an "unsafe_read" flag that the
 *  engine and payload honor for read-only operations only. Destructive
 *  ops (delete, move, chmod, etc.) are never affected by this toggle.
 *  Stored as "true" only when the user opts in. */
function loadSystemFileRead(): boolean {
  if (typeof window === "undefined") return false;
  return safeGetItem(KEY_SYSTEM_FILE_READ) === "true";
}

interface UploadSettingsState {
  /** When true, the Upload flow skips the Override/Resume/Cancel
   *  dialog and always overwrites the destination. Useful for
   *  iterating on dev builds. */
  alwaysOverwrite: boolean;
  /** Default mode for "Resume": Fast (size-only) or Safe (hash). */
  reconcileMode: ReconcileMode;
  /** When true, the Upload screen renders the per-file scroll panel
   *  during a transfer. Off hides the panel (keeps the progress bar +
   *  summary counters). Useful on low-end displays or when the list
   *  feels noisy for folders with thousands of files. */
  showTransferFiles: boolean;
  /** Outbound bandwidth cap in MB/s. 0 = no cap (use the engine's
   *  env-var default, also typically 0). Persisted to localStorage. */
  bandwidthCapMbps: number;
  /** When true (default), a failed upload auto-recovers: backoff, re-deploy
   *  the payload if it crashed, then resume. Bounded retries; fatal errors
   *  still surface. */
  autoResume: boolean;
  /** Adding something starts the console's whole queue. See loadQueueAutoStart. */
  queueAutoStart: boolean;
  /** Wake a sleeping console for a waiting upload. See loadWakeForUploads. */
  wakeForUploads: boolean;
  /** The console checks each large file on its drive after writing it. See loadVerifyWrites. */
  verifyWrites: boolean;
  /** Keep-PS5-awake policy — see KeepPs5AwakeMode. */
  keepPs5AwakeMode: KeepPs5AwakeMode;
  /** Auto-redeploy the bundled helper to a console after it goes offline
   *  (rest-mode wake, network change, payload crash). Restores the fan
   *  threshold and the upload port without a manual click. See
   *  loadAutoRedeployOnWake. */
  autoRedeployOnWake: boolean;
  /** Replace an older helper by itself when it is safe. See loadAutoUpdateHelper. */
  autoUpdateHelper: boolean;
  /** Run Quick bring-up by itself on a saved console whose loader is up and whose helper is
   *  not running, once per console boot (#479). See loadAutoBringUp. */
  autoBringUp: boolean;
  /** Allow reading/downloading system files (/system, /system_data, etc.)
   *  that are normally outside the payload's path allow-list. Opt-in,
   *  read-only — destructive operations are never affected. See
   *  loadSystemFileRead. */
  systemFileRead: boolean;
  setAlwaysOverwrite: (on: boolean) => void;
  setShowTransferFiles: (on: boolean) => void;
  setBandwidthCapMbps: (n: number) => void;
  setAutoResume: (on: boolean) => void;
  setQueueAutoStart: (on: boolean) => void;
  setWakeForUploads: (on: boolean) => void;
  setVerifyWrites: (on: boolean) => void;
  setKeepPs5AwakeMode: (mode: KeepPs5AwakeMode) => void;
  setAutoRedeployOnWake: (on: boolean) => void;
  setAutoBringUp: (on: boolean) => void;
  setAutoUpdateHelper: (on: boolean) => void;
  setSystemFileRead: (on: boolean) => void;
}

export const useUploadSettingsStore = create<UploadSettingsState>((set) => ({
  alwaysOverwrite: loadAlwaysOverwrite(),
  reconcileMode: loadReconcileMode(),
  showTransferFiles: loadShowFiles(),
  bandwidthCapMbps: loadBandwidthCap(),
  autoResume: loadAutoResume(),
  queueAutoStart: loadQueueAutoStart(),
  wakeForUploads: loadWakeForUploads(),
  verifyWrites: loadVerifyWrites(),
  keepPs5AwakeMode: loadKeepPs5AwakeMode(),
  autoRedeployOnWake: loadAutoRedeployOnWake(),
  autoUpdateHelper: loadAutoUpdateHelper(),
  autoBringUp: loadAutoBringUp(),
  systemFileRead: loadSystemFileRead(),
  setAlwaysOverwrite: (alwaysOverwrite) => {
    safeSetItem(
      KEY_ALWAYS_OVERWRITE,
      alwaysOverwrite ? "true" : "false",
    );
    set({ alwaysOverwrite });
  },
  setShowTransferFiles: (showTransferFiles) => {
    safeSetItem(
      KEY_SHOW_FILES,
      showTransferFiles ? "true" : "false",
    );
    set({ showTransferFiles });
  },
  setBandwidthCapMbps: (bandwidthCapMbps) => {
    // "No limit" is stored as "0", not removed: a removed key reads as "never set", and the
    // settings file's older limit was then filled back in at the next launch (state/userConfig).
    safeSetItem(KEY_BANDWIDTH_CAP, bandwidthCapMbps > 0 ? bandwidthCapMbps.toString() : "0");
    set({ bandwidthCapMbps });
  },
  setAutoResume: (autoResume) => {
    safeSetItem(KEY_AUTO_RESUME, autoResume ? "true" : "false");
    set({ autoResume });
  },
  setQueueAutoStart: (queueAutoStart) => {
    safeSetItem(KEY_QUEUE_AUTO_START, queueAutoStart ? "true" : "false");
    set({ queueAutoStart });
  },
  setWakeForUploads: (wakeForUploads) => {
    safeSetItem(KEY_WAKE_FOR_UPLOADS, wakeForUploads ? "true" : "false");
    set({ wakeForUploads });
  },
  setVerifyWrites: (verifyWrites) => {
    safeSetItem(KEY_VERIFY_WRITES, verifyWrites ? "true" : "false");
    set({ verifyWrites });
  },
  setKeepPs5AwakeMode: (keepPs5AwakeMode) => {
    safeSetItem(KEY_KEEP_PS5_AWAKE_MODE, keepPs5AwakeMode);
    // Mirror into the legacy boolean so a downgrade to an older build
    // still respects an explicit "off".
    safeSetItem(
      KEY_KEEP_PS5_AWAKE,
      keepPs5AwakeMode === "off" ? "false" : "true",
    );
    set({ keepPs5AwakeMode });
  },
  setAutoRedeployOnWake: (autoRedeployOnWake) => {
    safeSetItem(
      KEY_AUTO_REDEPLOY_ON_WAKE,
      autoRedeployOnWake ? "true" : "false",
    );
    set({ autoRedeployOnWake });
  },
  setAutoUpdateHelper: (autoUpdateHelper) => {
    safeSetItem(KEY_AUTO_UPDATE_HELPER, autoUpdateHelper ? "true" : "false");
    set({ autoUpdateHelper });
  },
  setAutoBringUp: (autoBringUp) => {
    safeSetItem(KEY_AUTO_BRING_UP, autoBringUp ? "true" : "false");
    set({ autoBringUp });
  },
  setSystemFileRead: (systemFileRead) => {
    safeSetItem(
      KEY_SYSTEM_FILE_READ,
      systemFileRead ? "true" : "false",
    );
    set({ systemFileRead });
  },
}));

// A change synced from another device shows at once (lib/liveSettings).
registerSettingReload(
  [KEY_ALWAYS_OVERWRITE, KEY_SHOW_FILES, KEY_BANDWIDTH_CAP, KEY_AUTO_RESUME, KEY_QUEUE_AUTO_START, KEY_KEEP_PS5_AWAKE, KEY_AUTO_BRING_UP, KEY_SYSTEM_FILE_READ, KEY_WAKE_FOR_UPLOADS, KEY_VERIFY_WRITES, "ps5upload.keep_ps5_awake_mode"],
  () =>
    useUploadSettingsStore.setState({
      alwaysOverwrite: loadAlwaysOverwrite(),
      showTransferFiles: loadShowFiles(),
      bandwidthCapMbps: loadBandwidthCap(),
      autoResume: loadAutoResume(),
      queueAutoStart: loadQueueAutoStart(),
      wakeForUploads: loadWakeForUploads(),
      verifyWrites: loadVerifyWrites(),
      keepPs5AwakeMode: loadKeepPs5AwakeMode(),
      autoBringUp: loadAutoBringUp(),
      systemFileRead: loadSystemFileRead(),
    }),
);
