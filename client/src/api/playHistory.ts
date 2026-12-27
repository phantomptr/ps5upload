// How long each game was played on a PS5: all of it (the console's own total), and since a day as
// far as this app has kept the totals (engine play_history.rs).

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

export interface PlayHistory {
  titles: PlayedTitle[];
  /** The totals are kept for this PS5, so one can be set. */
  kept?: boolean;
  /** The day `since_secs` counts from (unix seconds): the one asked for, or the first day kept. */
  since?: number | null;
  /** All of the time asked about is in it. */
  whole?: boolean | null;
}

async function answer<T extends object>(r: Response): Promise<T> {
  const body = (await r.json().catch(() => null)) as (T & { error?: string }) | null;
  if (!r.ok || !body) throw new Error(body?.error ?? `HTTP ${r.status}`);
  return body;
}

export async function playHistory(host: string, from?: number, to?: number): Promise<PlayHistory> {
  const q = new URLSearchParams({ addr: hostOf(host) });
  if (from !== undefined) q.set("from", String(from));
  if (to !== undefined) q.set("to", String(to));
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
