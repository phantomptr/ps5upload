// Which consoles keep this device's set-up (Settings › This PS5 › "Keep my set-up on this PS5").
//
// A document on a console is read by every device that console lets in, and that can be a friend's.
// Off unless the person switched it on for a console, on this device: the choice is never shared,
// synced or restored from a backup.

import { create } from "zustand";

import { hostOf } from "./addr";
import { safeGetItem, safeSetItem } from "./safeStorage";

export const SETUP_KEY = "ps5upload.setup_on_console.v1";

function load(): string[] {
  try {
    const v = JSON.parse(safeGetItem(SETUP_KEY) ?? "[]") as unknown;
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
  } catch {
    return [];
  }
}

interface ConsoleSetupStore {
  /** Addresses of the consoles it is on for. */
  on: string[];
  set: (host: string, on: boolean) => void;
}

export const useConsoleSetupStore = create<ConsoleSetupStore>((set, get) => ({
  on: load(),
  set: (host, on) => {
    const h = hostOf(host);
    if (!h) return;
    const next = get().on.filter((x) => x !== h);
    if (on) next.push(h);
    safeSetItem(SETUP_KEY, JSON.stringify(next));
    set({ on: next });
  },
}));

/** Whether the console at `host` keeps this device's set-up. */
export function setupKeptOn(host: string | null | undefined): boolean {
  const h = hostOf(host ?? "");
  return !!h && useConsoleSetupStore.getState().on.includes(h);
}
