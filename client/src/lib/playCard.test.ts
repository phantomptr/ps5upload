import { describe, expect, it } from "vitest";

import { cardHours, cardUsers, playCard, playPeriods, yearHere, yearRange } from "./playCard";
import type { PlayHistory } from "../api/playHistory";

const h: PlayHistory = {
  since: Date.UTC(2026, 11, 22) / 1000,
  whole: false,
  titles: [
    { title_id: "PPSA1", name: "Long one", secs: 360_000, since_secs: 3_600 },
    { title_id: "PPSA2", name: "New one", secs: 7_200, since_secs: 7_200 },
    { title_id: "PPSA3", name: "", secs: 500, since_secs: 0 },
    { title_id: "PPSA4", name: "Opened once", secs: 20, since_secs: 20 },
    { title_id: "NPXS40028", name: "Media player", secs: 999_999, since_secs: 999_999 },
  ],
};

describe("the play time card", () => {
  it("counts everything, most played first, without system apps or a game only opened", () => {
    const c = playCard(h, "all")!;
    expect(c.top.map((t) => t.name)).toEqual(["Long one", "New one", "PPSA3"]);
    expect([c.games, c.totalSecs, c.from]).toEqual([3, 367_700, null]);
    expect(c.top[1].share).toBeCloseTo(0.02);
    expect(playCard(h, "all", 2)?.top).toHaveLength(2);
  });

  it("counts a year from what is known of it, and says when that starts late", () => {
    const c = playCard(h, 2026)!;
    expect(c.top.map((t) => t.name)).toEqual(["New one", "Long one"]);
    const from = new Date(c.from!);
    expect([from.getFullYear(), from.getMonth(), from.getDate()]).toEqual([2026, 11, 22]);
    expect(playCard({ ...h, whole: true }, 2026)?.from).toBeNull();
    expect(playCard({ ...h, since: null }, 2026)).toBeNull();
    expect(playCard({ titles: [] }, "all")).toBeNull();
  });

  it("shows the kept total for all time, and never counts it as this year's", () => {
    const kept: PlayHistory = {
      ...h,
      titles: [
        // Installed again: 100 h from before, one hour since. And a total set by hand.
        { title_id: "PPSA1", name: "Back again", secs: 3_600, total_secs: 363_600, since_secs: 3_600 },
        { title_id: "PPSA2", name: "Set", secs: 7_200, total_secs: 720_000, chosen: true, since_secs: 7_200 },
        { title_id: "PPSA3", name: "Removed", secs: 0, total_secs: 36_000, since_secs: 0 },
      ],
    };
    const all = playCard(kept, "all")!;
    expect(all.top.map((t) => [t.name, t.secs])).toEqual([
      ["Set", 720_000],
      ["Back again", 363_600],
      ["Removed", 36_000],
    ]);
    expect(playCard(kept, 2026)!.totalSecs).toBe(10_800);
  });

  it("has no gaps and nobody to pick when the year is counted from the daily totals", () => {
    const c = playCard(h, 2026)!;
    expect(c.gaps).toBe(false);
    expect(cardUsers(h, 2026)).toEqual([]);
    // An engine that says "days" and still lists users (it does not) offers none either.
    const days: PlayHistory = { ...h, by: "days", gaps: true, users: [{ id: 1, secs: { PPSA1: 900 } }, { id: 2, secs: { PPSA2: 900 } }] };
    expect([cardUsers(days, 2026), playCard(days, 2026)!.gaps]).toEqual([[], false]);
    expect(playCard(days, 2026, 5, 1)!.totalSecs).toBe(c.totalSecs);
  });

  it("offers last year only while it is fresh", () => {
    expect(playPeriods(new Date(2027, 0, 5))).toEqual([2026, 2027, "all"]);
    expect(playPeriods(new Date(2027, 5, 5))).toEqual([2027, "all"]);
    expect(yearRange(2026, new Date(2027, 0, 5))).toEqual({ from: 1_767_225_600, to: 1_798_761_600 });
    expect(yearRange(2027, new Date(2027, 0, 5))).toEqual({ from: 1_798_761_600 });
  });

  it("knows a year as it begins and ends on this device, for the PS5's sessions", () => {
    const here = (y: number) => new Date(y, 0, 1).getTime() / 1000;
    expect(yearHere(2026, new Date(2027, 0, 5))).toEqual({ from: here(2026), to: here(2027) });
    expect(yearHere(2027, new Date(2027, 0, 5))).toEqual({ from: here(2027) });
    // The same day as the one named by its UTC start, at most a day's half away from it.
    expect(Math.abs(here(2026) - yearRange(2026).from)).toBeLessThanOrEqual(14 * 3600);
  });

  it("rounds hours as people say them", () => {
    expect([cardHours(367_700), cardHours(5_400), cardHours(36_000)]).toEqual([102, 1.5, 10]);
  });

  // ── a year counted from the PS5's own sessions (#1433) ──
  const sessions: PlayHistory = {
    by: "sessions",
    // 11 September 2026, 18:00 UTC: where the PS5's log begins.
    since: Date.UTC(2026, 8, 11, 18) / 1000,
    whole: false,
    gaps: false,
    titles: [
      { title_id: "PPSA1", name: "Long one", secs: 360_000, since_secs: 108_000 },
      { title_id: "PPSA2", name: "New one", secs: 7_200, since_secs: 7_200 },
      // Gone from the PS5: only the sessions know it.
      { title_id: "PPSA3", name: "Gone", secs: 0, total_secs: 0, since_secs: 18_000 },
      { title_id: "NPXS40028", name: "Media player", secs: 0, since_secs: 999_999 },
    ],
    users: [
      { id: 11, secs: { PPSA1: 108_000, PPSA3: 30 } },
      // In one session with the first user, so both have it.
      { id: 22, secs: { PPSA1: 36_000, PPSA3: 18_000, NPXS40028: 999_999 } },
      // Only a system app, and a game that was just opened.
      { id: 33, secs: { NPXS40028: 999_999, PPSA2: 20 } },
    ],
  };

  it("counts a year from the PS5's own sessions, since the moment they begin", () => {
    const c = playCard(sessions, 2026)!;
    expect(c.top.map((t) => [t.name, t.secs])).toEqual([
      ["Long one", 108_000],
      ["Gone", 18_000],
      ["New one", 7_200],
    ]);
    expect([c.games, c.totalSecs, c.gaps]).toEqual([3, 133_200, false]);
    // The moment itself, so the day is the one it was here; not a day named by its UTC start.
    expect(c.from).toBe(sessions.since! * 1000);
    // All time is still the PS5's totals, whoever played.
    expect(playCard(sessions, "all", 5, 22)!.top.map((t) => t.name)).toEqual(["Long one", "New one"]);
  });

  it("says when sessions since that day may be missing, and nothing when the year is whole", () => {
    expect(playCard({ ...sessions, gaps: true }, 2026)!.gaps).toBe(true);
    // The year's start is known, a time after it is not: 1 January here, with gaps.
    const c = playCard({ ...sessions, since: yearHere(2026).from, gaps: true }, 2026)!;
    const from = new Date(c.from!);
    expect([from.getFullYear(), from.getMonth(), from.getDate(), c.gaps]).toEqual([2026, 0, 1, true]);
    const whole = playCard({ ...sessions, since: yearHere(2026).from, whole: true }, 2026)!;
    expect([whole.from, whole.gaps]).toEqual([null, false]);
  });

  it("offers the PS5's users who played, and counts one user's share", () => {
    expect(cardUsers(sessions, 2026)).toEqual([11, 22]);
    expect(cardUsers(sessions, "all")).toEqual([]);
    expect(cardUsers({ ...sessions, users: sessions.users!.slice(0, 1) }, 2026)).toEqual([]);
    expect(cardUsers({ ...sessions, users: [sessions.users![0], sessions.users![2]] }, 2026)).toEqual([]);
    expect(cardUsers({ ...sessions, users: undefined }, 2026)).toEqual([]);

    const second = playCard(sessions, 2026, 5, 22)!;
    expect(second.top.map((t) => [t.name, t.secs])).toEqual([
      ["Long one", 36_000],
      ["Gone", 18_000],
    ]);
    expect([second.games, second.totalSecs, second.from]).toEqual([2, 54_000, sessions.since! * 1000]);
    expect(second.top[1].share).toBeCloseTo(0.5);
    const first = playCard(sessions, 2026, 5, 11)!;
    expect([first.games, first.totalSecs]).toEqual([1, 108_000]);
    // Somebody who is not offered gets everyone's card, not an empty one.
    expect(playCard(sessions, 2026, 5, 33)!.totalSecs).toBe(133_200);
    expect(playCard(sessions, 2026, 5, 99)!.totalSecs).toBe(133_200);
  });
});
