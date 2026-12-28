// Which consoles keep this device's set-up (Settings › This PS5 › "Keep my set-up on this PS5").
//
// A document on a console is read by every device that console lets in, and that can be a friend's.
// Off unless the person switched it on for a console, on this device: the choice is never shared,
// synced or restored from a backup.

import { create } from "zustand";

import { hostOf } from "./addr";
import { safeGetItem, safeSetItem } from "./safeStorage";

export const SETUP_KEY = "ps5upload.setup_on_console.v1";
/** Consoles it was switched off for, until it is taken out there: the console may be off now. */
export const SETUP_LEAVING_KEY = "ps5upload.setup_on_console.leaving.v1";

/** Which PS5 each of those addresses was when it was switched on: its own key, by address. */
export const SETUP_IDS_KEY = "ps5upload.setup_on_console.ids.v1";

function loadIds(): Record<string, string> {
  try {
    const v = JSON.parse(safeGetItem(SETUP_IDS_KEY) ?? "{}") as unknown;
    if (!v || typeof v !== "object" || Array.isArray(v)) return {};
    return Object.fromEntries(Object.entries(v).filter((e): e is [string, string] => typeof e[1] === "string"));
  } catch {
    return {};
  }
}

function load(key: string): string[] {
  try {
    const v = JSON.parse(safeGetItem(key) ?? "[]") as unknown;
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
  } catch {
    return [];
  }
}

/** `ids` of the addresses still in use, written down. */
function idsOf(ids: Record<string, string>, ...hosts: string[][]): Record<string, string> {
  const used = new Set(hosts.flat());
  const left = Object.fromEntries(Object.entries(ids).filter(([h]) => used.has(h)));
  safeSetItem(SETUP_IDS_KEY, JSON.stringify(left));
  return left;
}

interface ConsoleSetupStore {
  /** Addresses of the consoles it is on for. */
  on: string[];
  /** Addresses of the consoles that still have it from when it was on. */
  leaving: string[];
  /** The PS5 each of those is, once it said so (lib/setupConsole). */
  ids: Record<string, string>;
  set: (host: string, on: boolean) => void;
  /** `key` answers at `host`, where the set-up is kept or still to be taken out. */
  is: (host: string, key: string) => void;
  /** It is out of the console at `host`. */
  left: (host: string) => void;
  /** Another PS5 is at `host` now: the choice was made for the one before. That one can't be
   *  reached any more to take the set-up out, and this one must not be cleared in its place. */
  another: (host: string) => void;
}

export const useConsoleSetupStore = create<ConsoleSetupStore>((set, get) => ({
  on: load(SETUP_KEY),
  leaving: load(SETUP_LEAVING_KEY),
  ids: loadIds(),
  is: (host, key) => {
    const ids = { ...get().ids, [hostOf(host)]: key };
    safeSetItem(SETUP_IDS_KEY, JSON.stringify(ids));
    set({ ids });
  },
  set: (host, on) => {
    const h = hostOf(host);
    if (!h) return;
    const was = get().on.includes(h);
    const next = get().on.filter((x) => x !== h);
    const leaving = get().leaving.filter((x) => x !== h);
    if (on) next.push(h);
    else if (was || leaving.length < get().leaving.length) leaving.push(h);
    safeSetItem(SETUP_KEY, JSON.stringify(next));
    safeSetItem(SETUP_LEAVING_KEY, JSON.stringify(leaving));
    set({ on: next, leaving, ids: idsOf(get().ids, next, leaving) });
  },
  left: (host) => {
    const h = hostOf(host);
    if (!get().leaving.includes(h)) return;
    const leaving = get().leaving.filter((x) => x !== h);
    safeSetItem(SETUP_LEAVING_KEY, JSON.stringify(leaving));
    set({ leaving, ids: idsOf(get().ids, get().on, leaving) });
  },
  another: (host) => {
    const h = hostOf(host);
    const on = get().on.filter((x) => x !== h);
    const leaving = get().leaving.filter((x) => x !== h);
    safeSetItem(SETUP_KEY, JSON.stringify(on));
    safeSetItem(SETUP_LEAVING_KEY, JSON.stringify(leaving));
    set({ on, leaving, ids: idsOf(get().ids, on, leaving) });
  },
}));

/** Whether the console at `host` keeps this device's set-up. */
export function setupKeptOn(host: string | null | undefined): boolean {
  const h = hostOf(host ?? "");
  return !!h && useConsoleSetupStore.getState().on.includes(h);
}
