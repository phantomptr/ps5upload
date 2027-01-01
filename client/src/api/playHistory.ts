// How long each game was played on a PS5: all of it (the console's own total), and since a day as
// far as it is known: from the PS5's own log of finished sessions, or from the totals this app
// has kept by day (engine play_history.rs, play_sessions.rs).

import { hostOf } from "../lib/addr";
import { engineFetch } from "../lib/engineFetch";
import { getEngineUrl } from "../state/engine";

export interface PlayedTitle {
  title_id: string;
  name?: string | null;
  /** What the PS5 says, in seconds; 0 for a game it no longer lists. */
  secs: number;
  /** What this app shows: with the hours from before a reinstall, or as the user set it. An older
   *  engine leaves it out. */
  total_secs?: number;
  /** The user set the total. */
  chosen?: boolean;
  /** Since the day asked about; null when nothing is known of it. */
  since_secs?: number | null;
}

/** One of the PS5's users, with the seconds its sessions give that user per game (by title ID). */
export interface PlayedBy {
  /** The user's ID on the PS5, as the profile list has it (`uid`). */
  id: number;
  secs: Record<string, number>;
}

/** One finished session. */
export interface PlaySession {
  title_id: string;
  /** When it ended (unix seconds). */
  end: number;
  /** Seconds in front. */
  secs: number;
  /** When it began, where the PS5's log tells. */
  start?: number;
  /** The users in it. */
  users: number[];
}

export interface PlayHistory {
  titles: PlayedTitle[];
  /** The totals are kept for this PS5, so one can be set. */
  kept?: boolean;
  /** Where `since_secs` counts from (unix seconds): the start asked for; else, by `days`, the first
   *  day kept, and by `sessions` the moment they begin. */
  since?: number | null;
  /** All of the time asked about is in it. */
  whole?: boolean | null;
  /** What `since_secs` is counted from: the PS5's own log of finished sessions, or the totals this
   *  app noted from day to day. An older engine leaves it out, and counts by days. */
  by?: "sessions" | "days" | null;
  /** By `sessions`: some after `since` may be missing (the PS5 had dropped them before they were
   *  read). */
  gaps?: boolean | null;
  /** By `sessions`: the PS5's users they name, the one who played most first. A session two played
   *  counts for both. */
  users?: PlayedBy[];
  /** By `sessions`, when asked for: the sessions counted, the oldest first. */
  sessions?: PlaySession[];
}

async function answer<T extends object>(r: Response): Promise<T> {
  const body = (await r.json().catch(() => null)) as (T & { error?: string }) | null;
  if (!r.ok || !body) throw new Error(body?.error ?? `HTTP ${r.status}`);
  return body;
}

/** `from`, `to`: the time asked about, named by its days (their UTC starts), which is what the
 *  daily totals know. `here`: the same time as it begins and ends on this device's clock, for the
 *  PS5's sessions, which know the moment each ended. `sessions`: list those too. */
export async function playHistory(
  host: string,
  from?: number,
  to?: number,
  here?: { from: number; to?: number },
  sessions = false,
): Promise<PlayHistory> {
  const q = new URLSearchParams({ addr: hostOf(host) });
  if (from !== undefined) q.set("from", String(from));
  if (to !== undefined) q.set("to", String(to));
  if (from !== undefined && here) {
    q.set("from_local", String(here.from));
    if (here.to !== undefined) q.set("to_local", String(here.to));
  }
  if (sessions) q.set("sessions", "true");
  const r = await engineFetch(`${getEngineUrl()}/api/play-history?${q}`, { timeoutMs: 30_000 });
  const body = await answer<PlayHistory>(r);
  return { ...body, titles: body.titles ?? [] };
}

/** Sets the total this app shows for a game (new play adds to it); null: what the PS5 says. */
export async function setPlayTotal(host: string, titleId: string, secs: number | null): Promise<PlayedTitle> {
  const r = await engineFetch(`${getEngineUrl()}/api/play-history/total`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ addr: hostOf(host), title_id: titleId, secs }),
    timeoutMs: 30_000,
  });
  return answer<PlayedTitle>(r);
}
