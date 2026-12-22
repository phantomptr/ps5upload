// How long each game was played on a PS5: all of it (the console's own total), and since a day as
// far as this app has kept the totals (engine play_history.rs).

import { hostOf } from "../lib/addr";
import { engineFetch } from "../lib/engineFetch";
import { getEngineUrl } from "../state/engine";

export interface PlayedTitle {
  title_id: string;
  name?: string | null;
  /** Everything, in seconds. */
  secs: number;
  /** Since the day asked about; null when nothing is known of it. */
  since_secs?: number | null;
}

export interface PlayHistory {
  titles: PlayedTitle[];
  /** The day `since_secs` counts from (unix seconds): the one asked for, or the first day kept. */
  since?: number | null;
  /** All of the time asked about is in it. */
  whole?: boolean | null;
}

export async function playHistory(host: string, from?: number, to?: number): Promise<PlayHistory> {
  const q = new URLSearchParams({ addr: hostOf(host) });
  if (from !== undefined) q.set("from", String(from));
  if (to !== undefined) q.set("to", String(to));
  const r = await engineFetch(`${getEngineUrl()}/api/play-history?${q}`, { timeoutMs: 30_000 });
  const body = (await r.json().catch(() => null)) as (PlayHistory & { error?: string }) | null;
  if (!r.ok) throw new Error(body?.error ?? `HTTP ${r.status}`);
  return { ...body, titles: body?.titles ?? [] };
}
