// "Play my year": what the slides are made of, and the numbers worked out of when somebody played.
//
// This folder knows nothing of a particular console or how its data is read. It takes one plain
// object (YearData): whoever fills it says which console and app it is, and leaves out what that
// console does not know. A slide without its data is left out. What a PS5 gives is gathered in
// screens/Activity/playYear.ts.

/** A picture: its address, or a function that loads it (null: there is none). */
export type Art = string | (() => Promise<Blob | null>);

export interface YearGame {
  id: string;
  name: string;
  secs: number;
  sessions?: number;
  /** The first and the last time it was played that year (ms). */
  first?: number;
  last?: number;
  /** A square cover, and the large picture behind its slide. */
  cover?: Art;
  back?: Art;
}

export const GRADES = ["platinum", "gold", "silver", "bronze"] as const;
export type Grade = (typeof GRADES)[number];

export interface YearTrophies {
  counts: Record<Grade, number>;
  platinums: { game: string; at: number }[];
  /** What the numbers leave out, in the user's language. */
  note?: string;
}

/** A stretch of play (ms). One that is not known to the minute may be an hour's share: it then
 *  begins at the hour and is as long as what was played in it. */
export interface Span {
  start: number;
  end: number;
}

export interface YearPatterns {
  month?: { at: number; secs: number };
  day?: { at: number; secs: number };
  /** Days in a row with play, the longest run of them. */
  streak?: { days: number; first: number; last: number };
  /** Seconds played per hour of the day, 24 of them. */
  hours?: number[];
  /** Only where single sessions are known. */
  longest?: { at: number; secs: number; game?: string };
}

export interface YearUser {
  name: string;
  secs: number;
  /** The game this one played most. */
  most?: string;
}

export interface YearData {
  year: number;
  /** What the player calls the console ("PS5"), and the app that made this. */
  console: string;
  app: string;
  totalSecs: number;
  games: number;
  /** The most played first. */
  top: YearGame[];
  /** The day the count begins when the year is only partly known (ms). */
  from?: number | null;
  /** Play after that day may be missing too. */
  gaps?: boolean;
  trophies?: YearTrophies;
  patterns?: YearPatterns;
  /** Who played, the most first; shown when there is more than one. */
  users?: YearUser[];
}

export type Slide =
  | { kind: "cover" }
  | { kind: "game"; game: YearGame; rank: number }
  | { kind: "trophies"; trophies: YearTrophies }
  | { kind: "patterns"; patterns: YearPatterns }
  | { kind: "who"; users: YearUser[] };

/** What stays the same about a slide while more data comes in. */
export function slideKey(s: Slide): string {
  return s.kind === "game" ? `game-${s.game.id}` : s.kind;
}

const SLIDES_OF_GAMES = 5;

/** The slides there is something to say on, in order. */
export function slidesOf(d: YearData): Slide[] {
  const out: Slide[] = [{ kind: "cover" }];
  d.top.slice(0, SLIDES_OF_GAMES).forEach((game, i) => out.push({ kind: "game", game, rank: i + 1 }));
  if (d.trophies && GRADES.some((g) => d.trophies!.counts[g] > 0)) out.push({ kind: "trophies", trophies: d.trophies });
  const p = d.patterns;
  if (p && (p.month || p.day || p.longest || p.streak || p.hours?.some((h) => h > 0))) out.push({ kind: "patterns", patterns: p });
  if (d.users && d.users.length > 1) out.push({ kind: "who", users: d.users });
  return out;
}

const dayStart = (ms: number) => {
  const d = new Date(ms);
  return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
};
/** The next day's start: not 24 hours on, when the clocks change. */
const nextDay = (day: number) => {
  const d = new Date(day);
  return new Date(d.getFullYear(), d.getMonth(), d.getDate() + 1).getTime();
};

/** Less than this in a day is a game that was only opened. */
const MIN_DAY_SECS = 60;

/** Biggest month and day, the longest run of days and the time of day, by this device's clock.
 *  A span over midnight counts for each day what lies in it; what lies outside the year counts
 *  for none of its days. Two spans at the same time (two users' one session) are the caller's to
 *  give once. */
export function patternsOf(spans: readonly Span[], year: number): YearPatterns {
  const from = new Date(year, 0, 1).getTime();
  const to = new Date(year + 1, 0, 1).getTime();
  const days = new Map<number, number>();
  const months = new Map<number, number>();
  const hours = new Array<number>(24).fill(0);
  for (const s of spans) {
    let at = Math.max(s.start, from);
    const end = Math.min(s.end, to);
    while (at < end) {
      const d = new Date(at);
      // To the full hour; by elapsed time, which a change of the clocks cannot send backwards.
      const left = 3_600_000 - (d.getMinutes() * 60_000 + d.getSeconds() * 1000 + d.getMilliseconds());
      const day = dayStart(at);
      const until = Math.min(end, at + left, nextDay(day));
      const secs = (until - at) / 1000;
      const month = new Date(d.getFullYear(), d.getMonth(), 1).getTime();
      hours[d.getHours()] += secs;
      days.set(day, (days.get(day) ?? 0) + secs);
      months.set(month, (months.get(month) ?? 0) + secs);
      at = until;
    }
  }
  if (days.size === 0) return {};
  const most = (m: Map<number, number>) => {
    const [at, secs] = [...m].sort((a, b) => b[1] - a[1] || a[0] - b[0])[0];
    return { at, secs };
  };
  return { month: most(months), day: most(days), streak: streakOf(days), hours };
}

function streakOf(days: ReadonlyMap<number, number>): YearPatterns["streak"] {
  let best: YearPatterns["streak"];
  let run: YearPatterns["streak"];
  for (const day of [...days.keys()].sort((a, b) => a - b)) {
    if (days.get(day)! < MIN_DAY_SECS) continue;
    run = run && nextDay(run.last) === day ? { days: run.days + 1, first: run.first, last: day } : { days: 1, first: day, last: day };
    if (!best || run.days > best.days) best = run;
  }
  return best;
}

/** The three hours in a row with the most play in them, as the hours they begin and end at. */
export function usualHours(hours: readonly number[]): { from: number; to: number } | null {
  const sum = (h: number) => hours[h] + hours[(h + 1) % 24] + hours[(h + 2) % 24];
  let best = 0;
  for (let h = 1; h < 24; h++) if (sum(h) > sum(best)) best = h;
  return sum(best) > 0 ? { from: best, to: (best + 3) % 24 } : null;
}

/** Whole hours once there are ten; one decimal below. */
export function hoursOf(secs: number): number {
  const h = secs / 3600;
  return h >= 10 ? Math.round(h) : Math.round(h * 10) / 10;
}
