import { invoke } from "@tauri-apps/api/core";
import { isTauriEnv } from "../lib/tauriEnv";

import { normalizeTheme, useThemeStore, type Theme } from "./theme";
import { useLangStore } from "./lang";
import { useKeepAwakeStore } from "./keepAwake";
import { useUploadSettingsStore } from "./uploadSettings";
import { useConnectionStore } from "./connection";
import { selectConsoleByAddress, useRosterStore } from "./roster";
import { useEngineStore, normalizeEngineUrl, setLiveEngineUrl } from "./engine";
import { useSaveSettingsStore, normalizeSavePath } from "./saveSettings";
import { useAccessibilityStore } from "./accessibility";
import { useNavSidebarStore } from "./navSidebar";
import { storedHidden } from "../layout/navItems";
import { navListsFromSettings, type NavSettings } from "./navSettings";
import { useBetaFeaturesStore } from "./betaFeatures";
import { safeGetItem, safeRemoveItem } from "../lib/safeStorage";
import { RESTORED_KEY } from "../lib/settingsBackup";
import { resetSharedPrefs } from "../lib/sharedPrefs";

/**
 * Mirror all persisted user settings to `~/.ps5upload/settings.json`.
 *
 * Architecture: localStorage stays the primary store (synchronous, used
 * during first paint for theme/lang). This module is a *mirror* — it
 * observes all the settings stores and writes a JSON snapshot to disk
 * via the Tauri `user_config_save` command. On startup, it reads the
 * file once and, if its values differ from localStorage, hydrates the
 * stores from disk (authoritative) so the user's hand-edits take
 * effect.
 *
 * Writes are debounced (300 ms) so a burst of setting changes collapses
 * to a single atomic file write.
 */

const DEBOUNCE_MS = 300;

interface SettingsSnapshot {
  // Top-level keys mirror the renderer's internal store names. Flat by
  // design — easy to hand-edit, easy to extend.
  theme?: Theme;
  lang?: string;
  /** PS5 IP address the Connection screen probes + sends payload to.
   *  Survives relaunch so users don't re-type it every session. */
  ps5_host?: string;
  /** Base URL of the engine the UI talks to. Default is the local
   *  sidecar; can point at a remote/self-hosted engine. */
  engine_url?: string;
  /** PS5-side base directory "Save to USB storage" backs up into —
   *  e.g. a USB stick plugged into the console. Default /mnt/usb0/savedata. */
  save_path?: string;
  keep_awake?: boolean;
  /** Reveals features that are still being finished. Off by default. */
  beta_features?: boolean;
  upload?: {
    always_overwrite?: boolean;
    reconcile_mode?: "fast" | "safe";
    show_transfer_files?: boolean;
    bandwidth_cap_mbps?: number;
  };
  /** The desktop sidebar: screens the user hid or pinned and sections they folded. Mirrored like every
   *  other preference so it survives a storage reset, a reinstall, or a hand-edit. */
  nav?: NavSettings;
  /** Older files may also hold density, screen_reader_hints and
   *  color_blind_palette: settings that never did anything, ignored on load. */
  accessibility?: {
    motion?: string;
    contrast?: string;
    dyslexia?: boolean;
    haptics_enabled?: boolean;
  };
}

function snapshotCurrent(): SettingsSnapshot {
  return {
    theme: useThemeStore.getState().theme,
    lang: useLangStore.getState().lang,
    ps5_host: useConnectionStore.getState().host,
    engine_url: useEngineStore.getState().engineUrl,
    save_path: useSaveSettingsStore.getState().savePath,
    keep_awake: useKeepAwakeStore.getState().enabled,
    beta_features: useBetaFeaturesStore.getState().enabled,
    upload: {
      always_overwrite: useUploadSettingsStore.getState().alwaysOverwrite,
      reconcile_mode: useUploadSettingsStore.getState().reconcileMode,
      show_transfer_files: useUploadSettingsStore.getState().showTransferFiles,
      bandwidth_cap_mbps: useUploadSettingsStore.getState().bandwidthCapMbps,
    },
    nav: {
      hidden: storedHidden(useNavSidebarStore.getState().hidden),
      closed_sections: useNavSidebarStore.getState().closedSections,
      pinned: useNavSidebarStore.getState().pinned,
    },
    accessibility: {
      motion: useAccessibilityStore.getState().motion,
      contrast: useAccessibilityStore.getState().contrast,
      dyslexia: useAccessibilityStore.getState().dyslexia,
      haptics_enabled: useAccessibilityStore.getState().hapticsEnabled,
    },
  };
}

let pendingTimer: ReturnType<typeof setTimeout> | null = null;
/** What the file holds, as far as this page knows. A write that changes nothing is skipped: the
 *  file is synced to the drive each time, and the stores fire for much that it does not hold. */
let lastWritten: string | null = null;

async function writeIfChanged(): Promise<void> {
  const config = snapshotCurrent();
  const text = JSON.stringify(config);
  if (text === lastWritten) return;
  await invoke("user_config_save", { config });
  lastWritten = text;
}

/** Request a file-mirror write. Coalesces rapid changes into one write. */
function schedulePersist() {
  if (!isTauriEnv()) return; // browser dev/test contexts: no Tauri invoke
  if (pendingTimer) clearTimeout(pendingTimer);
  pendingTimer = setTimeout(async () => {
    pendingTimer = null;
    try {
      await writeIfChanged();
    } catch (e) {
      // Silent: file-mirror is best-effort. localStorage is still the
      // source of truth, so a failed disk write doesn't lose anything.
      // (Tauri dev mode without the command registered throws here —
      // that's noise, not a problem.)
      console.warn("[settings-mirror] persist failed:", e);
    }
  }, DEBOUNCE_MS);
}

/** Subscribe to every settings store and schedule a persist on any
 *  change. Called once at app startup.
 *
 *  Idempotent: Vite HMR re-evaluates modules without unloading the old
 *  module's side-effects, so without this guard each HMR cycle would
 *  stack a fresh subscription on top of the previous one and
 *  `schedulePersist` would fire N times per change where N is the HMR
 *  count. The guard doesn't capture the unsubscribe functions — we
 *  never need to tear the mirror down during the app's lifetime. */
let mirrorInstalled = false;
export function installUserConfigMirror() {
  if (mirrorInstalled) return;
  mirrorInstalled = true;
  useThemeStore.subscribe(schedulePersist);
  useLangStore.subscribe(schedulePersist);
  useKeepAwakeStore.subscribe(schedulePersist);
  useUploadSettingsStore.subscribe(schedulePersist);
  // `host` is the only field in useConnectionStore that persists across
  // launches. Status and step fields change on every poll and must not
  // mean a file write each time.
  useConnectionStore.subscribe((s, prev) => {
    if (s.host !== prev.host) schedulePersist();
  });
  // Engine URL: persist to disk AND push to the Rust shell so its command
  // proxies follow the change live (the spawn-mode switch still needs a
  // restart). Fires on any engine-store change.
  useEngineStore.subscribe((s, prev) => {
    schedulePersist();
    if (s.engineUrl !== prev.engineUrl) pushEngineUrl(s.engineUrl);
  });
  useSaveSettingsStore.subscribe(schedulePersist);
  useAccessibilityStore.subscribe(schedulePersist);
  useNavSidebarStore.subscribe(schedulePersist);
  useBetaFeaturesStore.subscribe(schedulePersist);
}

/** Tell the Rust shell which engine URL its proxies should hit. It answers where they hit now,
 *  which a running local engine keeps until it restarts: this page's direct fetches go there too. */
function pushEngineUrl(url: string): void {
  if (!isTauriEnv()) return;
  invoke<string>("engine_url_set", { url })
    .then((effective) => {
      if (typeof effective === "string" && effective) setLiveEngineUrl(effective);
    })
    .catch((e) => {
      console.warn("[settings-mirror] engine_url_set failed:", e);
    });
}

/** Force an immediate (non-debounced) write of the current snapshot.
 *  Used after first-launch hydration so the file always exists reflecting
 *  current state, not just after the user flips a toggle. */
async function persistNow(): Promise<void> {
  if (!isTauriEnv()) return;
  if (pendingTimer) {
    clearTimeout(pendingTimer);
    pendingTimer = null;
  }
  try {
    await writeIfChanged();
  } catch (e) {
    console.warn("[settings-mirror] initial persist failed:", e);
  }
}

/** Hydrate stores from `~/.ps5upload/settings.json` if it exists. Called
 *  once, async, after React has mounted. If the file differs from the
 *  localStorage values we loaded synchronously, disk wins — matches the
 *  expectation that editing the file by hand and relaunching should
 *  take effect. */
export async function hydrateFromUserConfig(): Promise<void> {
  // This start follows a settings restore or import (lib/settingsBackup applyBundle).
  const restored = safeGetItem(RESTORED_KEY) !== null;
  if (restored) safeRemoveItem(RESTORED_KEY);
  let data: SettingsSnapshot | null;
  try {
    data = await invoke<SettingsSnapshot | null>("user_config_load");
  } catch {
    // Command not available, or the file is damaged: stay on localStorage. The Rust shell still
    // gets the engine address (its own commands otherwise talk to the local engine while the page
    // talks to a remote one), and the file is rewritten from these values.
    pushEngineUrl(useEngineStore.getState().engineUrl);
    await persistNow();
    return;
  }
  // The restored settings are the ones asked for. The file still holds the ones from before the
  // restore, and applying it put the theme, the language, the engine address, the save folder,
  // keep-awake and the accessibility choices back: the restore seemed to skip them. The file
  // is written from what was restored instead.
  if (restored) {
    pushEngineUrl(useEngineStore.getState().engineUrl);
    await persistNow();
    return;
  }
  // No file yet → write one now so the user can see where it lives and
  // what the schema looks like. Everything else in this function only
  // runs when a pre-existing file needs to override localStorage.
  if (!data) {
    await persistNow();
    return;
  }

  // Skip-when-matches: only apply disk values that actually differ
  // from the live store state. Avoids spurious setter calls (which
  // re-fire mirror writes and cascade through subscribers).
  //
  // The previous shape included an additional `store === seed` guard
  // intended as race protection — but `seed` was snapshotted from the
  // store one statement above, so the equality always held in practice.
  // Drop the no-op guard and rely on the value-inequality check.
  const liveTheme = useThemeStore.getState().theme;
  // A settings file from an older version may still say "oled" or "rose".
  const diskTheme = normalizeTheme(data.theme);
  if (diskTheme && diskTheme !== liveTheme) {
    useThemeStore.getState().setTheme(diskTheme);
  }
  const liveLang = useLangStore.getState().lang;
  if (typeof data.lang === "string" && data.lang !== liveLang) {
    // setLang narrows to the valid LanguageCode set; unknown codes
    // fall back to "en" inside the store — no throw.
    useLangStore.getState().setLang(data.lang as never);
  }
  // The roster's active profile decides which console is selected. A file that differs from it
  // (a settings restore, a quit inside the mirror's debounce) must not move connection.host away
  // from it, or the tab strip shows one console while screens read another. It only says
  // something when there is no roster yet, and only then does a host not reconciled later stick.
  if (
    typeof data.ps5_host === "string" &&
    data.ps5_host.trim() &&
    useRosterStore.getState().profiles.length === 0
  ) {
    selectConsoleByAddress(data.ps5_host);
  }
  const liveEngineUrl = useEngineStore.getState().engineUrl;
  if (
    typeof data.engine_url === "string" &&
    data.engine_url.trim() &&
    normalizeEngineUrl(data.engine_url) !== liveEngineUrl
  ) {
    useEngineStore.getState().setEngineUrl(data.engine_url);
  }
  // Push the resolved engine URL to the Rust shell regardless of whether
  // it changed here — the shell read settings.json at startup, but a
  // localStorage-only value (no file) wouldn't have reached it.
  pushEngineUrl(useEngineStore.getState().engineUrl);
  const liveSavePath = useSaveSettingsStore.getState().savePath;
  if (
    typeof data.save_path === "string" &&
    data.save_path.trim() &&
    normalizeSavePath(data.save_path) !== liveSavePath
  ) {
    useSaveSettingsStore.getState().setSavePath(data.save_path);
  }
  const liveKeepAwake = useKeepAwakeStore.getState().enabled;
  if (
    typeof data.keep_awake === "boolean" &&
    data.keep_awake !== liveKeepAwake
  ) {
    await useKeepAwakeStore.getState().setEnabled(data.keep_awake);
  }
  // Settings shared through the consoles (lib/sharedPrefs MESH_KEYS) are only filled in from the
  // file when this app has no value yet: the stored one may be newer (synced from another
  // device), and writing the file's older one back would sync it out as a fresh change.
  const unset = (key: string) => safeGetItem(key) === null;
  const liveBeta = useBetaFeaturesStore.getState().enabled;
  if (typeof data.beta_features === "boolean" && data.beta_features !== liveBeta && unset("ps5upload.beta_features")) {
    useBetaFeaturesStore.getState().setEnabled(data.beta_features);
  }
  if (data.upload) {
    const u = data.upload;
    const us = useUploadSettingsStore.getState();
    if (
      typeof u.always_overwrite === "boolean" &&
      u.always_overwrite !== us.alwaysOverwrite &&
      unset("ps5upload.always_overwrite")
    ) {
      us.setAlwaysOverwrite(u.always_overwrite);
    }
    // reconcile_mode is intentionally not hydrated: "safe" was retired
    // (it ran BLAKE3 on every remote file, which destabilized the
    // payload on large libraries). The store always reports "fast";
    // hand-edited "safe" in settings.json gets ignored.
    if (
      typeof u.show_transfer_files === "boolean" &&
      u.show_transfer_files !== us.showTransferFiles &&
      unset("ps5upload.show_transfer_files")
    ) {
      us.setShowTransferFiles(u.show_transfer_files);
    }
    if (
      typeof u.bandwidth_cap_mbps === "number" &&
      Number.isFinite(u.bandwidth_cap_mbps) &&
      u.bandwidth_cap_mbps >= 0 &&
      u.bandwidth_cap_mbps !== us.bandwidthCapMbps &&
      // Like the two above: the stored limit is what the user (or the settings API) set last; the
      // file can be older (a quit inside the mirror's debounce, a change made while the app was
      // closed), and applying it put the old limit back.
      unset("ps5upload.bandwidth_cap_mbps")
    ) {
      us.setBandwidthCapMbps(u.bandwidth_cap_mbps);
    }
  }
  // Rewrite once after hydration. If we applied anything the setters
  // already scheduled a debounced persist; this ensures the file
  // converges to the authoritative (merged) snapshot without waiting
  // for the debounce window.
  const nav = navListsFromSettings(data.nav);
  // Shared through the consoles too: the file fills in a sidebar this app has never stored.
  if (nav && unset("ps5upload.desktop-sidebar.pinned.v1") && unset("ps5upload.desktop-sidebar.hidden.v1")) {
    const ns = useNavSidebarStore.getState();
    // Compare by content, not identity — a no-op hydrate would re-fire the
    // mirror write on every launch.
    const same = (a: string[], b: string[]) => a.length === b.length && a.every((p, i) => p === b[i]);
    if (
      !same(nav.hidden, storedHidden(ns.hidden)) ||
      !same(nav.closedSections, ns.closedSections) ||
      (nav.pinned !== undefined && !same(nav.pinned, ns.pinned))
    ) {
      ns.setAll(nav.hidden, nav.closedSections, nav.pinned);
    }
  }
  if (data.accessibility) {
    const a = data.accessibility;
    const as = useAccessibilityStore.getState();
    const motionVals = ["auto", "full", "reduced", "none"];
    if (
      typeof a.motion === "string" &&
      motionVals.includes(a.motion) &&
      a.motion !== as.motion
    ) {
      as.setMotion(a.motion as never);
    }
    const contrastVals = ["normal", "high"];
    if (
      typeof a.contrast === "string" &&
      contrastVals.includes(a.contrast) &&
      a.contrast !== as.contrast
    ) {
      as.setContrast(a.contrast as never);
    }
    if (typeof a.dyslexia === "boolean" && a.dyslexia !== as.dyslexia) {
      as.setDyslexia(a.dyslexia);
    }
    if (
      typeof a.haptics_enabled === "boolean" &&
      a.haptics_enabled !== as.hapticsEnabled
    ) {
      as.setHapticsEnabled(a.haptics_enabled);
    }
  }
  await persistNow();
}

/** Resolve the on-disk path so the Settings screen can show users
 *  where their mirror lives. Safe to call without the Tauri shell. */
export async function userConfigPath(): Promise<string | null> {
  try {
    return await invoke<string>("user_config_path_resolved");
  } catch {
    return null;
  }
}

/**
 * Factory-reset: wipe ALL local ps5upload data + metadata and the renderer's
 * own storage. The caller should reload the window afterwards so every store
 * re-initialises from defaults.
 *
 * Order matters: cancel any queued settings-mirror write FIRST, so the
 * debounced `user_config_save` can't recreate `settings.json` right after the
 * backend deletes it. Then wipe the filesystem (backend) + localStorage
 * (renderer). Returns the count of filesystem entries removed.
 */
export async function resetAllAppData(): Promise<number> {
  if (pendingTimer) {
    clearTimeout(pendingTimer);
    pendingTimer = null;
  }
  let removed = 0;
  if (isTauriEnv()) {
    removed = await invoke<number>("app_data_reset");
  } else {
    // Before this browser's own copy goes: a failure here is told, with nothing cleared yet.
    await resetSharedPrefs();
  }
  // localStorage.clear() drops every ps5upload.* key the renderer owns in one
  // shot (the app owns its origin's storage). Best-effort.
  try {
    window.localStorage.clear();
  } catch {
    // private-mode / sandbox: nothing more we can do
  }
  return removed;
}
