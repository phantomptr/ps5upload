import { create } from "zustand";
import { safeGetItem, safeSetItem } from "../lib/safeStorage";

/**
 * MRU list of remote PS5 filesystem paths the user has navigated to
 * in the FileSystem screen.
 *
 * Capped at 8 entries — beyond that the dropdown becomes scroll-y
 * and the value of "recent" diminishes (older entries are stale by
 * the time the user looks at them).
 *
 * Stored in localStorage so the list survives across launches. The
 * keying is global (not per-PS5): users tend to navigate to the same
 * filesystem layout (`/data/`, `/user/`, `/mnt/usb0/`) regardless of
 * which console they're on.
 */

const STORAGE_KEY = "ps5upload.recent_paths.v1";
const MAX_ENTRIES = 8;

/** A folder opened from inside another this soon after it: the other was a step on the way. */
export const STEP_MS = 10_000;

/** The folder pushed last, when, and whether that put it on the list (one that was on it before
 *  is a place the user goes back to, and is never taken off as a step). */
let last: { path: string; at: number; added: boolean } | null = null;

interface RecentPathsState {
  paths: string[];
  push: (p: string, now?: number) => void;
  remove: (p: string) => void;
  clear: () => void;
}

function loadStored(): string[] {
  if (typeof window === "undefined") return [];
  try {
    const raw = safeGetItem(STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((p): p is string => typeof p === "string").slice(0, MAX_ENTRIES);
  } catch {
    return [];
  }
}

function persist(paths: string[]) {
  if (typeof window === "undefined") return;
  try {
    safeSetItem(STORAGE_KEY, JSON.stringify(paths));
  } catch {
    // best-effort
  }
}

export const useRecentPathsStore = create<RecentPathsState>((set, get) => ({
  paths: loadStored(),
  push: (p, now = Date.now()) => {
    const trimmed = p.trim();
    if (!trimmed || trimmed === "/") return;
    // Opening one deep folder pushed every folder above it, and eight steps of the way pushed
    // out the places the list is for: a deeper folder takes its parent's place.
    const step =
      last?.added && now - last.at < STEP_MS && trimmed.startsWith(`${last.path}/`) ? last.path : null;
    const before = get().paths;
    last = { path: trimmed, at: now, added: last?.path === trimmed ? last.added : !before.includes(trimmed) };
    // Move-to-front semantics: dedupe + prepend.
    const next = [trimmed, ...before.filter((x) => x !== trimmed && x !== step)].slice(
      0,
      MAX_ENTRIES,
    );
    set({ paths: next });
    persist(next);
  },
  remove: (p) => {
    const next = get().paths.filter((x) => x !== p);
    set({ paths: next });
    persist(next);
  },
  clear: () => {
    set({ paths: [] });
    persist([]);
  },
}));
