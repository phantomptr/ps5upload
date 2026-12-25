// Backup & Restore › Match another PS5: the saves being copied across. Kept outside the screen, so
// opening another page (or console) doesn't end it after the save it is at.
import { create } from "zustand";

import { copySaveToConsole } from "../api/saveShare";
import { hostOf } from "../lib/addr";
import { humanizeCaught } from "../lib/humanizeError";

export interface SaveToCopy {
  titleId: string;
  name: string;
  path: string;
}

export interface SaveCopyRun {
  toUser: number;
  done: number;
  total: number;
  /** Paths copied to `toUser` by this run. */
  copied: string[];
  failed: { titleId: string; name: string; why: string }[];
  stopping: boolean;
  over: boolean;
}

/** By `saveCopyKey`: one run for each pair of consoles. */
export const useSaveCopyRuns = create<{ byPair: Record<string, SaveCopyRun> }>(() => ({ byPair: {} }));

export const saveCopyKey = (from: string, to: string) => `${hostOf(from)}>${hostOf(to)}`;

const put = (key: string, p: Partial<SaveCopyRun>) =>
  useSaveCopyRuns.setState((s) => ({ byPair: { ...s.byPair, [key]: { ...s.byPair[key], ...p } } }));

/** Copies `saves` one after another. Does nothing while a run between the two is going. */
export async function copySaves(from: string, to: string, toUser: number, saves: readonly SaveToCopy[]): Promise<void> {
  const key = saveCopyKey(from, to);
  const run = () => useSaveCopyRuns.getState().byPair[key];
  if (run() && !run().over) return;
  put(key, { toUser, done: 0, total: saves.length, copied: [], failed: [], stopping: false, over: false });
  for (const s of saves) {
    if (run().stopping) break;
    try {
      await copySaveToConsole({ from: hostOf(from), to: hostOf(to), from_path: s.path, to_user: toUser });
      put(key, { copied: [...run().copied, s.path] });
    } catch (e) {
      put(key, { failed: [...run().failed, { titleId: s.titleId, name: s.name, why: humanizeCaught(e) }] });
    }
    put(key, { done: run().done + 1 });
  }
  put(key, { over: true });
}

/** Stops after the save being copied. */
export function stopSaveCopy(from: string, to: string): void {
  const key = saveCopyKey(from, to);
  if (useSaveCopyRuns.getState().byPair[key]) put(key, { stopping: true });
}

/** Forgets how the last run went; one still going stays. */
export function clearSaveCopy(from: string, to: string): void {
  const key = saveCopyKey(from, to);
  if (!useSaveCopyRuns.getState().byPair[key]?.over) return;
  useSaveCopyRuns.setState((s) => {
    const byPair = { ...s.byPair };
    delete byPair[key];
    return { byPair };
  });
}
