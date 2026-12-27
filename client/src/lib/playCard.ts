// What the "Your play time" card says, worked out of the PS5's totals.

import type { PlayHistory } from "../api/playHistory";

/** Everything ever, or one calendar year. */
export type PlayPeriod = "all" | number;

export interface PlayCard {
  totalSecs: number;
  games: number;
  /** The most played first. */
  top: { titleId: string; name: string; secs: number; share: number }[];
  /** For a year only partly known: the day it counts from (ms). */
  from: number | null;
}

/** Shorter than this is a game that was only opened. */
const MIN_SECS = 60;

/** System apps and tools keep a play time too; they are not games. */
const notAGame = (id: string) => /^(NPXS|FAKE|ITEM|LAPY)/i.test(id);

/** The year's first day and the next one's, as the engine wants them (unix seconds). The end is
 *  left out for the year still running. */
export function yearRange(year: number, now = new Date()): { from: number; to?: number } {
  // The engine keeps its days in UTC, so this names the day and not a moment.
  const start = (y: number) => Date.UTC(y, 0, 1) / 1000;
  return year === now.getFullYear() ? { from: start(year) } : { from: start(year), to: start(year + 1) };
}

/** The periods offered: everything, this year, and early in a year the one just over. */
export function playPeriods(now = new Date()): PlayPeriod[] {
  const y = now.getFullYear();
  return now.getMonth() <= 1 ? [y - 1, y, "all"] : [y, "all"];
}

/** A day the engine names by its UTC start, as the same date here (ms): shown as an instant it
 *  read a day early anywhere west of London. */
function sameDayHere(utcSecs: number): number {
  const d = new Date(utcSecs * 1000);
  return new Date(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()).getTime();
}

/** Null when nothing is known of that period. */
export function playCard(h: PlayHistory, period: PlayPeriod, rows = 5): PlayCard | null {
  const secsOf = (t: PlayHistory["titles"][number]) => (period === "all" ? (t.total_secs ?? t.secs) : (t.since_secs ?? 0));
  if (period !== "all" && h.since == null) return null;
  const played = h.titles
    .filter((t) => !notAGame(t.title_id) && secsOf(t) >= MIN_SECS)
    .map((t) => ({ titleId: t.title_id, name: t.name?.trim() || t.title_id, secs: secsOf(t) }))
    .sort((a, b) => b.secs - a.secs || a.name.localeCompare(b.name));
  if (played.length === 0) return null;
  const most = played[0].secs;
  return {
    totalSecs: played.reduce((n, t) => n + t.secs, 0),
    games: played.length,
    top: played.slice(0, rows).map((t) => ({ ...t, share: t.secs / most })),
    from: period !== "all" && h.whole === false && h.since != null ? sameDayHere(h.since) : null,
  };
}

/** Whole hours once there are ten; one decimal below. */
export function cardHours(secs: number): number {
  const h = secs / 3600;
  return h >= 10 ? Math.round(h) : Math.round(h * 10) / 10;
}
