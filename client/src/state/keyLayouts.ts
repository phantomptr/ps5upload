// The person's key layouts for Touchpad & keyboard (#1200) and which one is on, kept on this device.

import { create } from "zustand";

import { readLayout, READY_MADE, type KeyLayout } from "../lib/keyLayouts";

const KEY = "ps5upload.keyLayouts";
const MAX_LAYOUTS = 50;

interface Kept {
  mine: KeyLayout[];
  /** The layout on the touchpad: one of `mine`, a ready-made one, or "" for none. */
  chosen: string;
}

/** What is kept, or nothing when it can't be read. */
export function readKept(text: string | null): Kept {
  try {
    const v = JSON.parse(text ?? "") as { mine?: unknown; chosen?: unknown };
    const mine = (Array.isArray(v.mine) ? v.mine : [])
      .slice(0, MAX_LAYOUTS)
      .map((l) => readLayout(l, String((l as { id?: unknown } | null)?.id ?? "")))
      .filter((l): l is KeyLayout => !!l && !!l.id);
    const chosen = typeof v.chosen === "string" ? v.chosen : "";
    return { mine, chosen: findLayout(mine, chosen) ? chosen : "" };
  } catch {
    return { mine: [], chosen: "" };
  }
}

export function findLayout(mine: readonly KeyLayout[], id: string): KeyLayout | null {
  return mine.find((l) => l.id === id) ?? READY_MADE.find((l) => l.id === id) ?? null;
}

export const newLayoutId = () => `my-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;

interface State extends Kept {
  choose: (id: string) => void;
  /** Adds it, or puts it in the place of the one with its id, and turns it on. */
  save: (l: KeyLayout) => void;
  remove: (id: string) => void;
}

const stored = () => {
  try {
    return window.localStorage.getItem(KEY);
  } catch {
    return null;
  }
};

export const useKeyLayouts = create<State>((set, get) => {
  const keep = (next: Kept) => {
    set(next);
    try {
      window.localStorage.setItem(KEY, JSON.stringify(next));
    } catch {
      // Kept for this session only.
    }
  };
  return {
    ...readKept(stored()),
    choose: (id) => keep({ mine: get().mine, chosen: id }),
    save: (l) => {
      const { mine } = get();
      const at = mine.findIndex((m) => m.id === l.id);
      keep({ mine: at < 0 ? [...mine, l].slice(-MAX_LAYOUTS) : mine.map((m) => (m.id === l.id ? l : m)), chosen: l.id });
    },
    remove: (id) => keep({ mine: get().mine.filter((l) => l.id !== id), chosen: get().chosen === id ? "" : get().chosen }),
  };
});
