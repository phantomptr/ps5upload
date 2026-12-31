import { create } from "zustand";

import { saveBackupApi, type SaveBackupSettings, type SaveBackupStatus } from "../api/saveBackup";
import { hostOf } from "../lib/addr";
import { safeGetItem, safeRemoveItem } from "../lib/safeStorage";
import { log } from "./logs";
import { useRosterStore } from "./roster";
import { saveBackupChanged } from "./saveBackupRuns";
import { NOOP_RELOAD, registerSettingReload } from "../lib/liveSettings";

/**
 * Automatic save backups: the engine copies saves that changed since their last backup into a
 * folder it can write, a few versions of each kept (engine save_backup.rs). The engine runs them,
 * so they carry on with no window open: around the clock in Docker, while the app runs on a
 * computer. This store mirrors the engine's settings and last result for the Saves screen, and
 * takes a console the app forgets off the engine's list. A console added to the app is not backed
 * up until the person turns it on (#1047).
 */

export const DEFAULT_KEEP = 5;

/** Where versions before 7.4.4 kept the settings, in this browser or app. */
const LEGACY_KEY = "ps5upload.auto_save_backup";

export function clampKeep(n: unknown): number {
  const v = typeof n === "number" && Number.isFinite(n) ? Math.round(n) : DEFAULT_KEEP;
  return Math.max(1, Math.min(50, v));
}

/**
 * A number box left (blur): what to save and what the box shows. A box left empty, or holding no
 * number, is not a choice: nothing is saved and it goes back to `current`. An emptied "Versions
 * to keep" was read as 0 and saved as 1, and the next backup kept one version of every save.
 * A number out of range is saved as the nearest allowed one, and the box shows that.
 */
export function numberBoxLeft(
  text: string,
  current: number,
  clamp: (n: number) => number,
): { save: number | null; show: string } {
  const t = text.trim();
  const n = t ? Number(t) : Number.NaN;
  if (!Number.isFinite(n)) return { save: null, show: String(current) };
  const v = clamp(n);
  return { save: v === current ? null : v, show: String(v) };
}

/** How often the engine backs up when nothing else is chosen, in minutes. */
export const DEFAULT_INTERVAL_MINUTES = 10;
/** The intervals offered: 5 min, 10 min, 30 min, 1 hour, 6 hours, 1 day. */
export const INTERVAL_CHOICES = [5, 10, 30, 60, 360, 1440] as const;

/** The intervals to list: the offered ones, and `current` in its place if the engine has
 *  another (set through the API). */
export function intervalChoices(current: number | undefined): number[] {
  const now = current ?? DEFAULT_INTERVAL_MINUTES;
  const list: number[] = [...INTERVAL_CHOICES];
  if (!list.includes(now)) list.push(now);
  return list.sort((a, b) => a - b);
}

/** Whether the engine lets the interval be chosen: one before 12.5.1 leaves `interval_minutes`
 *  out and ignores a new one, so a picker would only snap back. */
export function intervalSupported(settings: Pick<SaveBackupSettings, "interval_minutes"> | null): boolean {
  return typeof settings?.interval_minutes === "number";
}

/** Whether the engine can keep a copy of each backup on a PS5 drive: one before 12.6.5 leaves
 *  `console_drive` out and ignores it. */
export function consoleCopySupported(settings: Pick<SaveBackupSettings, "console_drive"> | null): boolean {
  return typeof settings?.console_drive === "string";
}

/** The settings an older version kept here, if it had a folder set. */
export function legacySettings(raw: string | null): Pick<SaveBackupSettings, "enabled" | "dir" | "keep"> | null {
  try {
    const v = JSON.parse(raw ?? "null") as Partial<SaveBackupSettings> | null;
    if (!v || typeof v.dir !== "string" || !v.dir.trim()) return null;
    return { enabled: v.enabled === true, dir: v.dir, keep: clampKeep(v.keep) };
  } catch {
    return null;
  }
}

/** Every console in the app's list, once, by bare IP. */
export function backupHosts(profiles: readonly { host: string }[]): string[] {
  return [...new Set(profiles.map((p) => hostOf(p.host)).filter(Boolean))].sort();
}

/** Whether the engine keeps a per-console choice (#1047): one before 13.0.17 leaves
 *  `skipped_hosts` out and backs up every console it is given. */
export function perConsoleSupported(settings: Pick<SaveBackupSettings, "skipped_hosts"> | null): boolean {
  return Array.isArray(settings?.skipped_hosts);
}

/** Consoles in the app's list the automatic backups have no answer for yet: not backed up and
 *  not left out on purpose. They are not backed up until turned on (#1047); the ones the engine
 *  had before stay included. None with an older engine (it can't keep a "no"). */
export function newConsoles(
  roster: readonly string[],
  settings: Pick<SaveBackupSettings, "hosts" | "skipped_hosts"> | null,
): string[] {
  if (!settings || !perConsoleSupported(settings)) return [];
  const skipped = settings.skipped_hosts ?? [];
  return roster.filter((h) => !settings.hosts.includes(h) && !skipped.includes(h));
}

/** The change that turns one console's automatic backups on or off. On: `include_hosts`, which
 *  starts its first backup at once (and `add_hosts`, all an older engine knows). Off:
 *  `skip_hosts`, kept so the console stays off (`remove_hosts` with an older engine). */
export function consoleChoicePatch(
  host: string,
  on: boolean,
  supported: boolean,
): { add_hosts?: string[]; include_hosts?: string[]; skip_hosts?: string[]; remove_hosts?: string[] } {
  if (on) return { add_hosts: [host], include_hosts: [host] };
  return supported ? { skip_hosts: [host] } : { remove_hosts: [host] };
}

interface AutoSaveBackupState {
  settings: SaveBackupSettings | null;
  status: SaveBackupStatus | null;
  /** The folder the engine offers while none is chosen; null from an engine that offers none
   *  (before 14.0.0, which also can't make a backup asked for with only a network share set). */
  suggestedDir: string | null;
  /** The last error talking to the engine (a refused folder, an engine that is down). */
  error: string | null;
  refresh: () => Promise<void>;
  set: (
    patch: Partial<
      Pick<
        SaveBackupSettings,
        | "enabled"
        | "dir"
        | "keep"
        | "interval_minutes"
        | "console_drive"
        | "layout"
        | "game_names"
        | "decrypted_copy"
        | "asked_openable"
        | "folders"
      >
    >,
  ) => Promise<void>;
  runNow: () => Promise<void>;
  /** Turn one console's automatic backups on (its first backup starts at once) or off. */
  chooseConsole: (host: string, on: boolean) => Promise<void>;
}

export const useAutoSaveBackupStore = create<AutoSaveBackupState>((set, get) => ({
  settings: null,
  status: null,
  suggestedDir: null,
  error: null,
  refresh: async () => {
    try {
      const v = await saveBackupApi.view();
      set({ settings: v.settings, status: v.status, suggestedDir: v.suggested_dir ?? null, error: null });
    } catch (e) {
      set({ error: e instanceof Error ? e.message : String(e) });
    }
  },
  set: async (patch) => {
    try {
      const v = await saveBackupApi.set(patch);
      set({ settings: v.settings, status: v.status, error: null });
    } catch (e) {
      set({ error: e instanceof Error ? e.message : String(e) });
    }
  },
  runNow: async () => {
    try {
      const v = await saveBackupApi.runNow();
      set({ settings: v.settings, status: { ...v.status, running: true }, error: null });
      saveBackupChanged();
    } catch (e) {
      set({ error: e instanceof Error ? e.message : String(e) });
    }
  },
  chooseConsole: async (host, on) => {
    try {
      const v = await saveBackupApi.set(consoleChoicePatch(host, on, perConsoleSupported(get().settings)));
      set({ settings: v.settings, status: v.status, error: null });
    } catch (e) {
      set({ error: e instanceof Error ? e.message : String(e) });
    }
  },
}));

/** The wait before sending the removals again after a failure, doubling up to the limit. */
const RETRY_FIRST_MS = 5_000;
const RETRY_MAX_MS = 5 * 60_000;

/**
 * Takes a console the app forgets off the engine's list, and hands over the settings an older
 * version kept in this app (once, when the engine has no folder yet). Returns a stop.
 *
 * It no longer gives the engine every console in the app's list: adding a console (a friend's
 * PS5) started a full backup of every save on it at once (#1047). A console is backed up once the
 * person turns it on in Saves › Automatic backups; the ones the engine had before stay.
 */
export function startSaveBackupSync(): () => void {
  let stopped = false;
  let retry: ReturnType<typeof setTimeout> | null = null;
  let failures = 0;
  // The app's consoles as last seen: one gone from it is taken off the engine's list. Several
  // clients can share one engine, so only a console this client knew is taken off.
  let seen = backupHosts(useRosterStore.getState().profiles);
  // Consoles to take off, kept until the engine has them.
  const pending = new Set<string>();
  // One request on its way at a time.
  let inFlight = false;
  const push = () => {
    if (stopped || inFlight || retry || pending.size === 0) return;
    const removed = [...pending].sort();
    inFlight = true;
    void saveBackupApi
      .set({ remove_hosts: removed })
      .then(
        () => {
          for (const h of removed) pending.delete(h);
          failures = 0;
        },
        (e) => {
          // The engine may not be up yet, and the roster may never change again: try again.
          if (failures++ === 0) {
            log.warn("saves", "could not take a console off the automatic save backups", e);
          }
          if (stopped) return;
          retry = setTimeout(
            () => {
              retry = null;
              push();
            },
            Math.min(RETRY_MAX_MS, RETRY_FIRST_MS * 2 ** Math.min(failures, 8)),
          );
        },
      )
      .finally(() => {
        inFlight = false;
        // Removals that came in while this one was on its way.
        push();
      });
  };
  const onRoster = (profiles: readonly { host: string }[]) => {
    const hosts = backupHosts(profiles);
    for (const h of seen) if (!hosts.includes(h)) pending.add(h);
    // A console back in the app before its removal reached the engine stays as it was.
    for (const h of hosts) pending.delete(h);
    seen = hosts;
    push();
  };
  void (async () => {
    try {
      const legacy = legacySettings(safeGetItem(LEGACY_KEY));
      if (legacy) {
        const v = await saveBackupApi.view();
        if (!v.settings.dir.trim()) await saveBackupApi.set(legacy);
        safeRemoveItem(LEGACY_KEY);
      }
    } catch (e) {
      log.warn("saves", "could not move the automatic backup settings to the engine", e);
    }
  })();
  const unsubscribe = useRosterStore.subscribe((s) => onRoster(s.profiles));
  return () => {
    stopped = true;
    if (retry) clearTimeout(retry);
    unsubscribe();
  };
}

// Only a pre-engine leftover: the engine keeps the live setting (lib/liveSettings).
registerSettingReload([LEGACY_KEY], NOOP_RELOAD);
