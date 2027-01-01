// A PS5 game's trophies (engine GET /api/ps5/trophies): to look at, nothing on the console changes.

import { consoleAddr } from "../lib/addr";
import { getEngineUrl } from "../state/engine";
import { discardBody } from "../lib/discardBody";

export interface Trophy {
  id: string;
  grade: string;
  hidden: boolean;
  name: string;
  detail: string;
  earned: boolean;
  /** Unix seconds; null when the console kept no time. */
  earned_at: number | null;
}

export interface TrophySet {
  set: string;
  name: string;
  trophies: Trophy[];
  earned: number;
  /** false: the progress couldn't be read, so "not earned" isn't known either. */
  progress_known: boolean;
}

export interface TrophyView {
  sets: TrophySet[];
  /** Users with progress in this game (8 hex digits each). */
  users: string[];
  user: string | null;
}

/** null: the game has none here, or the engine or the console can't say. */
export async function gameTrophies(
  host: string,
  titleId: string,
  lang: string,
  user: string | null,
): Promise<TrophyView | null> {
  const q = new URLSearchParams({ addr: consoleAddr(host), title_id: titleId, lang });
  if (user) q.set("user", user);
  try {
    const res = await fetch(`${getEngineUrl()}/api/ps5/trophies?${q}`, { signal: AbortSignal.timeout(30_000) });
    if (!res.ok) {
      await discardBody(res);
      return null;
    }
    const v = (await res.json()) as TrophyView;
    return Array.isArray(v.sets) && v.sets.length > 0 ? v : null;
  } catch {
    return null;
  }
}

export function trophyIconUrl(host: string, set: string, id: string): string {
  return `${getEngineUrl()}/api/ps5/trophies/icon?${new URLSearchParams({ addr: consoleAddr(host), set, id })}`;
}

/** What the console's users earned in a time. */
export interface EarnedTrophies {
  users: {
    /** 8 hex digits. */
    user: string;
    trophies: { game: string; name: string; grade: string; earned_at: number }[];
  }[];
  /** false: some could not be read. */
  whole: boolean;
}

/** Every trophy earned between two moments (Unix seconds). null: the engine or the console can't
 *  say now (a transfer runs, for example). */
export async function trophiesEarned(
  addr: string,
  from: number,
  to: number | undefined,
  lang: string,
): Promise<EarnedTrophies | null> {
  const q = new URLSearchParams({ addr, from: String(from), lang });
  if (to !== undefined) q.set("to", String(to));
  try {
    const res = await fetch(`${getEngineUrl()}/api/ps5/trophies/earned?${q}`, { signal: AbortSignal.timeout(120_000) });
    if (!res.ok) {
      await discardBody(res);
      return null;
    }
    const v = (await res.json()) as Partial<EarnedTrophies>;
    return Array.isArray(v.users) ? { users: v.users, whole: v.whole !== false } : null;
  } catch {
    return null;
  }
}
