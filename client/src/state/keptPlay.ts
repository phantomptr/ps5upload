import { useEffect } from "react";
import { create } from "zustand";

import { playHistory, setPlayTotal, type PlayedTitle } from "../api/playHistory";
import { hostOf } from "../lib/addr";
import { useConnectionStore } from "./connection";
import { runningOn, useRunningAppsStore } from "./runningApps";

/** A game's whole play time on one PS5, as the engine keeps it (engine play_totals.rs). */
export interface KeptTitle {
  /** What the PS5 says; 0 when it no longer lists the game. */
  secs: number;
  /** With the hours from before a reinstall, or as the user set it. */
  total: number;
  chosen: boolean;
}

export interface KeptPlay {
  titles: ReadonlyMap<string, KeptTitle>;
  /** A total can be set for this PS5. */
  canSet: boolean;
}

const keptTitle = (t: PlayedTitle): KeptTitle => ({
  secs: t.secs,
  total: t.total_secs ?? t.secs,
  chosen: t.chosen ?? false,
});

/**
 * The play time to show: the kept total. A game the helper saw played for longer than the PS5 says
 * (it was installed again before this app kept the totals) shows that, unless the user set the
 * total. `seen` alone when nothing is kept of it.
 */
export function shownSeconds(kept: KeptTitle | undefined, seen: number | undefined): number | undefined {
  if (!kept) return seen;
  return kept.chosen ? kept.total : Math.max(kept.total, seen ?? 0);
}

export const useKeptPlayStore = create<{ byHost: Record<string, KeptPlay> }>(() => ({ byHost: {} }));

/** Counts the totals set per PS5, so an answer asked for before one does not put the old total back. */
const sets = new Map<string, number>();
const loading = new Map<string, Promise<void>>();

/** Reads one PS5's play time; what is shown stays when it cannot be read. */
export function loadKeptPlay(host: string): Promise<void> {
  const key = hostOf(host);
  const now = loading.get(key);
  if (now) return now;
  const before = sets.get(key);
  const p = playHistory(key)
    .then((h) => {
      if (sets.get(key) !== before) return;
      const read: KeptPlay = {
        titles: new Map(h.titles.map((t) => [t.title_id, keptTitle(t)])),
        canSet: h.kept ?? false,
      };
      useKeptPlayStore.setState((s) => ({ byHost: { ...s.byHost, [key]: read } }));
    })
    .catch(() => {})
    .finally(() => loading.delete(key));
  loading.set(key, p);
  return p;
}

/** Sets a game's total, everywhere it is shown; null: what the PS5 says. */
export async function saveKeptTotal(host: string, titleId: string, secs: number | null): Promise<void> {
  const key = hostOf(host);
  const set = await setPlayTotal(key, titleId, secs);
  sets.set(key, (sets.get(key) ?? 0) + 1);
  useKeptPlayStore.setState((s) => {
    const was = s.byHost[key];
    const titles = new Map(was?.titles);
    titles.set(set.title_id, keptTitle(set));
    return { byHost: { ...s.byHost, [key]: { titles, canSet: was?.canSet ?? true } } };
  });
}

/**
 * The connected console's kept play time; null until it was read once. Read again whenever the
 * running set changes, so a game that was just closed shows its new total.
 */
export function useKeptPlay(host: string | null | undefined): KeptPlay | null {
  const up = useConnectionStore((s) => s.payloadStatus === "up");
  const runningKey = useRunningAppsStore((s) => Array.from(runningOn(s, host)).sort().join(","));
  const key = host?.trim() ? hostOf(host) : "";
  const kept = useKeptPlayStore((s) => s.byHost[key]);

  useEffect(() => {
    if (key && up) void loadKeptPlay(key);
  }, [key, up, runningKey]);

  return kept ?? null;
}
