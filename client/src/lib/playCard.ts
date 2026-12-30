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
  /** Play after that day may be missing too: the PS5 had dropped sessions before they were read. */
  gaps: boolean;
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

/** The same year as it begins and ends here (unix seconds): the PS5's sessions know the moment
 *  each ended, so a session of New Year's Eve counts for the year it was in on this device. */
export function yearHere(year: number, now = new Date()): { from: number; to?: number } {
  const start = (y: number) => new Date(y, 0, 1).getTime() / 1000;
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

/** A game long enough to count: not a system app or a tool, and not just opened. */
const counts = (titleId: string, secs: number) => !notAGame(titleId) && secs >= MIN_SECS;

/** The PS5's users a year's card can be made for: the ones its sessions name with a game that
 *  counts, when that is more than one. The totals a PS5 keeps do not say who played, so "all time"
 *  has nobody to pick. */
export function cardUsers(h: PlayHistory, period: PlayPeriod): number[] {
  const users = period !== "all" && h.by === "sessions" ? (h.users ?? []) : [];
  const played = users.filter((u) => Object.entries(u.secs).some(([id, secs]) => counts(id, secs)));
  return played.length > 1 ? played.map((u) => u.id) : [];
}

/** The day a year's count begins, here (ms). By sessions it is a moment; by the daily totals a day
 *  the engine names by its UTC start, which is that date and no moment. */
function sinceHere(h: PlayHistory, since: number): number {
  return h.by === "sessions" ? since * 1000 : sameDayHere(since);
}

/** Null when nothing is known of that period. `user`: one of `cardUsers`, for that user's share. */
export function playCard(h: PlayHistory, period: PlayPeriod, rows = 5, user: number | null = null): PlayCard | null {
  const own = user !== null && cardUsers(h, period).includes(user) ? h.users?.find((u) => u.id === user)?.secs : undefined;
  const secsOf = (t: PlayHistory["titles"][number]) =>
    period === "all" ? (t.total_secs ?? t.secs) : own ? (own[t.title_id] ?? 0) : (t.since_secs ?? 0);
  if (period !== "all" && h.since == null) return null;
  const played = h.titles
    .filter((t) => counts(t.title_id, secsOf(t)))
    .map((t) => ({ titleId: t.title_id, name: t.name?.trim() || t.title_id, secs: secsOf(t) }))
    .sort((a, b) => b.secs - a.secs || a.name.localeCompare(b.name));
  if (played.length === 0) return null;
  const most = played[0].secs;
  return {
    totalSecs: played.reduce((n, t) => n + t.secs, 0),
    games: played.length,
    top: played.slice(0, rows).map((t) => ({ ...t, share: t.secs / most })),
    from: period !== "all" && h.whole === false && h.since != null ? sinceHere(h, h.since) : null,
    gaps: period !== "all" && h.by === "sessions" && h.gaps === true,
  };
}

/** Whole hours once there are ten; one decimal below. */
export function cardHours(secs: number): number {
  const h = secs / 3600;
  return h >= 10 ? Math.round(h) : Math.round(h * 10) / 10;
}
