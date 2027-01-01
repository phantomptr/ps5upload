// What "Play my year" (src/yearReview) shows for a PS5: its sessions, trophies, users and pictures
// put into that folder's own plain form. Everything that is the PS5's is here.

import type { PlayHistory, PlaySession } from "../../api/playHistory";
import { trophiesEarned, type EarnedTrophies } from "../../api/trophies";
import { consoleAddr, hostOf } from "../../lib/addr";
import { playCard } from "../../lib/playCard";
import { fetchTitleInfo } from "../../lib/titleDetails";
import { getEngineUrl } from "../../state/engine";
import { patternsOf, type Art, type Grade, type YearData, type YearTrophies } from "../../yearReview/model";
import { userHex } from "../Saves/saveUsers";

/** Shorter than this is a game that was only opened. */
const MIN_SESSION_SECS = 60;
const TITLE_ID = /^[A-Z]{4}\d{5}$/;

/** A game's picture as the engine keeps it with the play history. `from`: where a title site has
 *  it, for a game that is gone from the PS5. */
export function playArtUrl(host: string, titleId: string, kind: "cover" | "back", from?: string | null): string {
  const q = new URLSearchParams({ addr: hostOf(host), title_id: titleId, kind });
  if (from) q.set("from", from);
  return `${getEngineUrl()}/api/play-history/art?${q}`;
}

function artOf(host: string, titleId: string, kind: "cover" | "back"): Art {
  const ask = async (from?: string) => {
    const r = await fetch(playArtUrl(host, titleId, kind, from), { signal: AbortSignal.timeout(40_000) });
    return r.ok ? await r.blob() : null;
  };
  return async () => {
    const own = await ask();
    if (own) return own;
    // Gone from the PS5 before its pictures were kept: the page the app gets names from.
    const cover = (await fetchTitleInfo(titleId))?.coverImageUrl;
    if (!cover) return null;
    // That page's large picture lies beside the cover.
    return ask(kind === "cover" ? cover : cover.replace(/\/icon0(\.\w+)$/, "/pic0$1"));
  };
}

/** Longer than this in one go is a game left open in rest mode. */
const LONGEST_GO_SECS = 16 * 3600;

/** The sessions whose days and hours are known: played from start to end. One that was open far longer
 *  than it was played (left open overnight, or in rest mode) says how long, not when. Where that
 *  would be most of them, the starts are not what they seem, and only the length is gone by. */
export function unbroken(sessions: readonly PlaySession[]): PlaySession[] {
  const short = sessions.filter((s) => s.secs <= LONGEST_GO_SECS);
  const known = short.filter((s) => s.start === undefined || s.end - s.start <= s.secs * 1.25 + 1800);
  return known.length * 2 >= short.length ? known : short;
}

/** The year as the slides want it. Null when nothing is known of it. `user`: one of the PS5's
 *  users, for that one's share. `names`: of games the PS5 no longer names, by title ID. */
export function yearFrom(
  h: PlayHistory,
  year: number,
  user: number | null,
  userLabel: (id: number) => string,
  host: string,
  names: Readonly<Record<string, string>> = {},
): YearData | null {
  const card = playCard(h, year, Infinity, user);
  if (!card) return null;
  const nameOf = new Map(card.top.map((t) => [t.titleId, (t.name === t.titleId && names[t.titleId]) || t.name]));
  // Only of games that count; a session of somebody else is not this user's.
  const sessions = (h.by === "sessions" ? (h.sessions ?? []) : []).filter(
    (s) => nameOf.has(s.title_id) && s.secs >= MIN_SESSION_SECS && (user === null || s.users.includes(user)),
  );
  // What lies before the year (a session over New Year) is not of it.
  const start = (s: PlaySession) => Math.max(new Date(year, 0, 1).getTime(), (s.start ?? s.end - s.secs) * 1000);
  const whole = unbroken(sessions);
  const of = new Map<string, PlaySession[]>();
  for (const s of sessions) of.set(s.title_id, [...(of.get(s.title_id) ?? []), s]);
  const longest = sessions.reduce<PlaySession | null>((a, s) => (a && a.secs >= s.secs ? a : s), null);
  const users = user === null ? (h.by === "sessions" ? (h.users ?? []) : []) : [];

  return {
    year,
    console: "PS5",
    app: "PS5Upload",
    totalSecs: card.totalSecs,
    games: card.games,
    from: card.from,
    gaps: card.gaps,
    top: card.top.slice(0, 5).map((t) => {
      const own = of.get(t.titleId) ?? [];
      return {
        id: t.titleId,
        name: nameOf.get(t.titleId)!,
        secs: t.secs,
        ...(own.length > 0 && {
          sessions: own.length,
          first: Math.min(...own.map(start)),
          last: Math.max(...own.map((s) => s.end * 1000)),
        }),
        cover: artOf(host, t.titleId, "cover"),
        back: artOf(host, t.titleId, "back"),
      };
    }),
    ...(sessions.length > 0 && {
      patterns: {
        ...patternsOf(
          whole.map((s) => ({ start: (s.end - s.secs) * 1000, end: s.end * 1000 })),
          year,
        ),
        longest: { at: start(longest!), secs: longest!.secs, game: nameOf.get(longest!.title_id) },
      },
    }),
    users: users
      .map((u) => {
        const own = Object.entries(u.secs).filter(([id]) => nameOf.has(id));
        own.sort((a, b) => b[1] - a[1]);
        return { name: userLabel(u.id), secs: own.reduce((n, [, secs]) => n + secs, 0), most: own[0] && nameOf.get(own[0][0]) };
      })
      .filter((u) => u.secs >= MIN_SESSION_SECS)
      .sort((a, b) => b.secs - a.secs),
  };
}

/** The title IDs the slides would show for want of a name. */
export function unnamed(d: YearData): string[] {
  const shown = [...d.top.map((g) => g.name), d.patterns?.longest?.game, ...(d.users ?? []).map((u) => u.most)];
  return [...new Set(shown.filter((n): n is string => !!n && TITLE_ID.test(n)))];
}

export async function lookUpNames(ids: readonly string[]): Promise<Record<string, string>> {
  const found = await Promise.all(ids.map(async (id) => [id, (await fetchTitleInfo(id))?.title ?? ""] as const));
  return Object.fromEntries(found.filter(([, name]) => name));
}

const isGrade = (g: string): g is Grade => g === "platinum" || g === "gold" || g === "silver" || g === "bronze";

/** `notes`: what to say of the PS5's numbers: only PS5 games have them, and some were not read. */
export function trophiesFrom(
  e: EarnedTrophies | null,
  user: number | null,
  notes: { ps5Only: string; part: string },
): YearTrophies | undefined {
  if (!e) return undefined;
  const own = e.users.filter((u) => user === null || u.user.toLowerCase() === userHex(user)).flatMap((u) => u.trophies);
  const counts: YearTrophies["counts"] = { platinum: 0, gold: 0, silver: 0, bronze: 0 };
  for (const t of own) if (isGrade(t.grade)) counts[t.grade] += 1;
  return {
    counts,
    platinums: own
      .filter((t) => t.grade === "platinum")
      .sort((a, b) => b.earned_at - a.earned_at)
      .map((t) => ({ game: t.game || t.name, at: t.earned_at * 1000 })),
    note: e.whole ? notes.ps5Only : `${notes.ps5Only} ${notes.part}`,
  };
}

export function yearTrophies(host: string, here: { from: number; to?: number }, lang: string): Promise<EarnedTrophies | null> {
  return trophiesEarned(consoleAddr(host), here.from, here.to, lang);
}
