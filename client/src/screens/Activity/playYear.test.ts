import { describe, expect, it } from "vitest";

import type { PlayHistory } from "../../api/playHistory";
import { slidesOf } from "../../yearReview/model";
import { trophiesFrom, unnamed, yearFrom } from "./playYear";

const H = 3600;
const end = (m: number, d: number, h: number, y = 2026) => new Date(y, m - 1, d, h).getTime() / 1000;
const ANN = 11;
const BEN = 0x1eadbeef;

const history: PlayHistory = {
  by: "sessions",
  since: end(9, 11, 12),
  whole: false,
  gaps: false,
  titles: [
    { title_id: "PPSA00001", name: "A long adventure", secs: 90 * H, since_secs: 8 * H },
    { title_id: "PPSA00002", name: "Kart night", secs: 10 * H, since_secs: 2 * H },
    // Deleted before its name was kept.
    { title_id: "PPSA02015", name: null, secs: 0, since_secs: 9 * H },
    { title_id: "NPXS40028", name: "Media player", secs: 99 * H, since_secs: 99 * H },
  ],
  users: [
    { id: ANN, secs: { PPSA00001: 8 * H, PPSA00002: 2 * H, NPXS40028: 99 * H } },
    { id: BEN, secs: { PPSA00002: 2 * H, PPSA02015: 9 * H } },
  ],
  sessions: [
    { title_id: "PPSA00001", end: end(10, 1, 2), secs: 5 * H, users: [ANN] },
    { title_id: "PPSA00001", end: end(10, 2, 22), secs: 3 * H, users: [ANN] },
    { title_id: "PPSA00001", end: end(10, 9, 22), secs: 10, users: [ANN] },
    { title_id: "PPSA00002", end: end(10, 3, 22), secs: 2 * H, users: [ANN, BEN] },
    { title_id: "PPSA02015", end: end(11, 5, 9), secs: 9 * H, users: [BEN] },
    { title_id: "NPXS40028", end: end(12, 5, 22), secs: 99 * H, users: [ANN] },
  ],
};
const label = (id: number) => (id === ANN ? "Ann" : `Other (${id})`);
const year = (h: PlayHistory, user: number | null = null, names = {}) => yearFrom(h, 2026, user, label, "192.0.2.5", names)!;

describe("a PS5's year for the slides", () => {
  it("counts games and sessions, without system apps and what was only opened", () => {
    const d = year(history);
    expect([d.totalSecs, d.games, d.from]).toEqual([19 * H, 3, end(9, 11, 12) * 1000]);
    const long = d.top.find((g) => g.id === "PPSA00001")!;
    expect([long.sessions, long.first, long.last]).toEqual([2, end(9, 30, 21) * 1000, end(10, 2, 22) * 1000]);
    expect(d.patterns!.longest).toEqual({ at: end(11, 5, 0) * 1000, secs: 9 * H, game: "PPSA02015" });
    // 30 September 21:00 until 3 October: the one over midnight counts for both of its days.
    expect(d.patterns!.streak!.days).toBe(4);
    expect(new Date(d.patterns!.month!.at).getMonth()).toBe(10);
  });

  it("keeps a session over midnight whole as the longest one", () => {
    const d = year(history, ANN);
    expect(d.patterns!.longest).toEqual({ at: end(9, 30, 21) * 1000, secs: 5 * H, game: "A long adventure" });
  });

  it("does not guess the days of a game that was left open for days", () => {
    // Four evenings of 5 h, closed on Friday morning: one row of 20 h in the PS5's log.
    const open = { title_id: "PPSA00001", start: end(10, 5, 19), end: end(10, 9, 8), secs: 20 * H, users: [ANN] };
    const shorter = { ...open, start: end(10, 12, 19), end: end(10, 14, 8), secs: 6 * H };
    const evening = { ...open, start: end(10, 20, 19), end: end(10, 20, 22), secs: 3 * H };
    const d = year({ ...history, sessions: [open, shorter, evening, { ...evening, start: end(10, 21, 19), end: end(10, 21, 22) }] });
    expect(d.patterns!.day!.secs).toBe(3 * H);
    expect(d.patterns!.streak!.days).toBe(2);
    expect(d.patterns!.hours!.slice(0, 19)).toEqual(new Array(19).fill(0));
    expect([d.patterns!.longest!.secs, d.top.find((g) => g.id === "PPSA00001")!.sessions]).toEqual([20 * H, 4]);
  });

  it("goes by the length where the log's starts make no sense", () => {
    const odd = (day: number) => ({ title_id: "PPSA00001", start: end(10, day, 8), end: end(10, day, 22), secs: 2 * H, users: [ANN] });
    const d = year({ ...history, sessions: [odd(1), odd(2), odd(3)] });
    expect([d.patterns!.streak!.days, d.patterns!.hours![21], d.patterns!.hours![9]]).toEqual([3, 3 * H, 0]);
  });

  it("begins a session over New Year with the year", () => {
    const d = year({ ...history, sessions: [{ title_id: "PPSA00001", end: end(1, 1, 2), secs: 5 * H, users: [ANN] }] });
    const first = new Date(2026, 0, 1).getTime();
    expect([d.top.find((g) => g.id === "PPSA00001")!.first, d.patterns!.longest!.at]).toEqual([first, first]);
  });

  it("shows who played, and nobody else once one is picked", () => {
    expect(year(history).users).toEqual([
      { name: `Other (${BEN})`, secs: 11 * H, most: "PPSA02015" },
      { name: "Ann", secs: 10 * H, most: "A long adventure" },
    ]);
    const ben = year(history, BEN);
    expect([ben.totalSecs, ben.users, ben.top.map((g) => g.id)]).toEqual([11 * H, [], ["PPSA02015", "PPSA00002"]]);
    expect(ben.patterns!.streak!.days).toBe(1);
  });

  it("gives a deleted game the name it was looked up by", () => {
    const d = year(history);
    expect(unnamed(d)).toEqual(["PPSA02015"]);
    const named = year(history, null, { PPSA02015: "On the beach", PPSA00001: "not this one" });
    expect(unnamed(named)).toEqual([]);
    expect(named.top.map((g) => g.name)).toEqual(["On the beach", "A long adventure", "Kart night"]);
    expect(named.users![0].most).toBe("On the beach");
    expect(named.patterns!.longest!.game).toBe("On the beach");
  });

  it("has the games alone when the year is counted from the daily totals", () => {
    const d = year({ ...history, by: "days", users: [], sessions: undefined });
    expect(d.top[0].sessions).toBeUndefined();
    expect(slidesOf(d).map((s) => s.kind)).toEqual(["cover", "game", "game", "game"]);
    expect(yearFrom({ titles: [] }, 2026, null, label, "h")).toBeNull();
  });

  it("counts trophies by grade for everyone or one user", () => {
    const t = (grade: string, earned_at: number, game = "G") => ({ game, name: "n", grade, earned_at });
    const earned = {
      whole: true,
      users: [
        { user: "0000000b", trophies: [t("platinum", 50, "First"), t("bronze", 40), t("odd", 1)] },
        { user: "1EADBEEF", trophies: [t("platinum", 90, "Second"), t("gold", 2)] },
      ],
    };
    const notes = { ps5Only: "PS5 only.", part: "Not all." };
    expect(trophiesFrom(null, null, notes)).toBeUndefined();
    const all = trophiesFrom(earned, null, notes)!;
    expect(all.counts).toEqual({ platinum: 2, gold: 1, silver: 0, bronze: 1 });
    expect(all.platinums.map((p) => p.game)).toEqual(["Second", "First"]);
    expect(all.note).toBe("PS5 only.");
    const ben = trophiesFrom({ ...earned, whole: false }, BEN, notes)!;
    expect([ben.counts.platinum, ben.counts.bronze, ben.note]).toEqual([1, 0, "PS5 only. Not all."]);
  });
});
