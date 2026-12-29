import { create } from "zustand";

import {
  serverBackupApi,
  type ServerBackupSettings,
  type ServerBackupStatus,
} from "../api/saveBackup";
import { saveBackupChanged } from "./saveBackupRuns";

/**
 * Save backups to a network share (#592): the engine backs up saves to a folder on a saved
 * server every few hours or when a game is closed, verifies each copy by reading it back, and
 * restores from it (engine save_backup_server.rs). This store mirrors its settings and last
 * result for the Saves screen.
 */

/** A choice where an empty list means "all of them": whether `item` is chosen. */
export function isChosen<T>(chosen: readonly T[], item: T): boolean {
  return chosen.length === 0 || chosen.includes(item);
}

/** Ticks or unticks `item` among `all`, keeping "every one ticked" as the empty list (so a
 *  console or user added later is included too). Never leaves nothing ticked: unticking the
 *  last one keeps it. */
export function toggleChosen<T>(chosen: readonly T[], item: T, on: boolean, all: readonly T[]): T[] {
  const current = chosen.length === 0 ? [...all] : chosen.filter((x) => all.includes(x));
  const next = on ? [...new Set([...current, item])] : current.filter((x) => x !== item);
  if (next.length === 0) return [...chosen];
  return all.every((x) => next.includes(x)) ? [] : next;
}

/**
 * Ticks or unticks the user `id` of the console shown (`shown`: its users). The list is the
 * engine's, for every console, so only `id` changes: other consoles' users stay as they were.
 * As {@link toggleChosen}: the empty list is every user, and the shown console never ends up
 * with nobody ticked. Back to "every user" only when the list names no other console's user
 * (then nobody anywhere was left out). From "every user", unticking one has to list who stays:
 * the shown console's others (the other consoles' users are not known here).
 */
export function toggleUser(chosen: readonly number[], id: number, on: boolean, shown: readonly number[]): number[] {
  if (chosen.length === 0) return toggleChosen(chosen, id, on, shown);
  const next = on ? [...new Set([...chosen, id])] : chosen.filter((x) => x !== id);
  if (!next.some((x) => shown.includes(x))) return [...chosen];
  const others = next.filter((x) => !shown.includes(x));
  return others.length === 0 && shown.every((x) => next.includes(x)) ? [] : next;
}

type UserChoice = Pick<ServerBackupSettings, "users" | "users_skip">;

/** Whether the console user `id` is backed up: picked (or every user is), and not left out. */
export function userChosen(s: UserChoice, id: number): boolean {
  return isChosen(s.users, id) && !(s.users_skip ?? []).includes(id);
}

/**
 * Ticks or unticks the user `id` of the console shown (`shown`: its users); what to save.
 * From "every user", unticking one puts it on the left-out list (`users_skip`) and nothing else
 * changes. It used to write the shown console's other users as the picked list, and every other
 * console's users (not known here) silently stopped being backed up. A picked list saved before
 * stays a picked list, changed by `id` only. The shown console never ends up with nobody
 * ticked. An engine without the left-out list gets the picked list, as {@link toggleUser}.
 */
export function toggleUserChoice(s: UserChoice, id: number, on: boolean, shown: readonly number[]): UserChoice {
  if (!Array.isArray(s.users_skip)) return { users: toggleUser(s.users, id, on, shown) };
  const same = { users: [...s.users], users_skip: [...s.users_skip] };
  let users = s.users;
  let skip = s.users_skip.filter((x) => x !== id);
  if (on) {
    if (users.length > 0 && !users.includes(id)) users = [...users, id];
  } else if (users.length === 0) {
    skip = [...skip, id];
  } else {
    users = users.filter((x) => x !== id);
    // An emptied list would read as "every user".
    if (users.length === 0) return same;
  }
  const next = { users, users_skip: skip };
  if (!shown.some((x) => userChosen(next, x))) return same;
  // A list that names every user of the shown console and nobody else is "every user".
  if (users.length > 0 && users.every((x) => shown.includes(x)) && shown.every((x) => users.includes(x))) next.users = [];
  return next;
}

export const MIN_HOURS = 1;
export const MAX_HOURS = 168;

export function clampHours(n: unknown): number {
  const v = typeof n === "number" && Number.isFinite(n) ? Math.round(n) : 6;
  return Math.max(MIN_HOURS, Math.min(MAX_HOURS, v));
}

/** The share's intervals offered, in minutes: 10 min, 30 min, 1 hour, 6 hours, 1 day. */
export const SERVER_INTERVAL_CHOICES = [10, 30, 60, 360, 1440] as const;

/** Whether the engine takes the share's interval in minutes (`every_minutes`); an older one
 *  leaves it out and takes whole hours only. */
export function serverMinutesSupported(
  settings: Pick<ServerBackupSettings, "every_minutes"> | null,
): boolean {
  return typeof settings?.every_minutes === "number";
}

/** The interval the engine uses, in minutes: `every_minutes` when set, else `every_hours`. */
export function serverIntervalMinutes(
  settings: Pick<ServerBackupSettings, "every_hours" | "every_minutes">,
): number {
  const m = settings.every_minutes ?? 0;
  return m > 0 ? m : clampHours(settings.every_hours) * 60;
}

/** The intervals to list: the offered ones, and `current` in its place when it is another
 *  (3 hours set before, say). */
export function serverIntervalChoices(current: number): number[] {
  const list: number[] = [...SERVER_INTERVAL_CHOICES];
  if (!list.includes(current)) list.push(current);
  return list.sort((a, b) => a - b);
}

/** Whether the engine can also keep a copy of each network-share backup on a PS5 drive (#885):
 *  an engine before 12.6.16 leaves `console_drive` out of its settings. */
/** Whether the engine knows the PS5 notice after a game is closed (#1187). */
export function serverCloseNoticeSupported(
  settings: Pick<ServerBackupSettings, "close_notice"> | null,
): boolean {
  return typeof settings?.close_notice === "boolean";
}

export function serverConsoleCopySupported(
  settings: Pick<ServerBackupSettings, "console_drive"> | null,
): boolean {
  return typeof settings?.console_drive === "string";
}

/** Versions of each save kept on the PS5 drive: its own number, or (0, unset) the share's. */
export function driveKeep(settings: Pick<ServerBackupSettings, "keep" | "console_keep">): number {
  return settings.console_keep && settings.console_keep > 0 ? settings.console_keep : settings.keep;
}

interface ServerBackupState {
  settings: ServerBackupSettings | null;
  status: ServerBackupStatus | null;
  nextAt: number | null;
  error: string | null;
  /** A settings change is being checked by the engine (a new folder is test-written). */
  saving: boolean;
  refresh: () => Promise<void>;
  set: (patch: Partial<ServerBackupSettings>) => Promise<boolean>;
  runNow: () => Promise<void>;
}

const message = (e: unknown) => (e instanceof Error ? e.message : String(e));

export const useServerBackupStore = create<ServerBackupState>((set) => ({
  settings: null,
  status: null,
  nextAt: null,
  error: null,
  saving: false,
  refresh: async () => {
    try {
      const v = await serverBackupApi.view();
      set({ settings: v.settings, status: v.status, nextAt: v.next_at, error: null });
    } catch (e) {
      set({ error: message(e) });
    }
  },
  set: async (patch) => {
    set({ saving: true });
    try {
      const v = await serverBackupApi.set(patch);
      set({ settings: v.settings, status: v.status, nextAt: v.next_at, error: null, saving: false });
      return true;
    } catch (e) {
      set({ error: message(e), saving: false });
      return false;
    }
  },
  runNow: async () => {
    try {
      const v = await serverBackupApi.runNow();
      set({ settings: v.settings, status: { ...v.status, running: true }, nextAt: v.next_at, error: null });
      saveBackupChanged();
    } catch (e) {
      set({ error: message(e) });
    }
  },
}));
