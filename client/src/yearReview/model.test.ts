import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { patternsOf, slidesOf, usualHours, type Span, type YearData } from "./model";

// Node reads TZ again whenever it is set.
const env = (globalThis as unknown as { process: { env: Record<string, string | undefined> } }).process.env;
const before = env.TZ;
const zone = (tz: string) => {
  env.TZ = tz;
};
beforeEach(() => zone("America/Los_Angeles"));
afterEach(() => {
  if (before === undefined) delete env.TZ;
  else env.TZ = before;
});

const H = 3_600_000;
const at = (m: number, d: number, h = 0, min = 0, y = 2026) => new Date(y, m - 1, d, h, min).getTime();
const played = (start: number, hours: number): Span => ({ start, end: start + hours * H });
const ymd = (ms: number) => {
  const d = new Date(ms);
  return [d.getFullYear(), d.getMonth() + 1, d.getDate()];
};

describe("when somebody played", () => {
  it("gives each day its own part of a session over midnight", () => {
    const p = patternsOf([played(at(3, 31, 22), 5), played(at(4, 1, 20), 1)], 2026);
    expect([ymd(p.day!.at), p.day!.secs]).toEqual([[2026, 4, 1], 4 * 3600]);
    expect([new Date(p.month!.at).getMonth(), p.month!.secs]).toEqual([3, 4 * 3600]);
    expect(p.hours![23]).toBe(3600);
    expect(p.hours![0]).toBe(3600);
    expect(p.hours!.reduce((a, b) => a + b)).toBe(6 * 3600);
    expect([p.streak!.days, ymd(p.streak!.first), ymd(p.streak!.last)]).toEqual([2, [2026, 3, 31], [2026, 4, 1]]);
  });

  it("leaves out what lies in another year", () => {
    const p = patternsOf([played(at(12, 31, 22, 0, 2025), 3)], 2026);
    expect([ymd(p.day!.at), p.day!.secs]).toEqual([[2026, 1, 1], 3600]);
    expect(p.streak!.days).toBe(1);
    expect(patternsOf([played(at(12, 31, 20, 0, 2025), 2)], 2026)).toEqual({});
    expect(patternsOf([], 2026)).toEqual({});
  });

  it("goes by the clock of this device", () => {
    const s = [played(Date.UTC(2026, 6, 2, 3), 1)];
    expect(ymd(patternsOf(s, 2026).day!.at)).toEqual([2026, 7, 1]);
    zone("Asia/Tokyo");
    expect(ymd(patternsOf(s, 2026).day!.at)).toEqual([2026, 7, 2]);
    expect(patternsOf(s, 2026).hours![12]).toBe(3600);
  });

  it("finds the longest run of days, over a month's end and a change of the clocks", () => {
    const days = [at(3, 6), at(3, 7), at(3, 8), at(3, 9), at(3, 10), at(5, 1), at(5, 2)];
    const p = patternsOf(
      days.map((d) => played(d + 12 * H, 0.5)),
      2026,
    );
    expect([p.streak!.days, ymd(p.streak!.first), ymd(p.streak!.last)]).toEqual([5, [2026, 3, 6], [2026, 3, 10]]);
    // The night the clocks go back has two hours from 1 to 2, and both count.
    const night = patternsOf([{ start: at(11, 1, 0), end: at(11, 1, 3) }], 2026);
    expect(night.day!.secs).toBe(4 * 3600);
    expect(night.hours![1]).toBe(2 * 3600);
  });

  it("does not count a day on which a game was only opened", () => {
    const p = patternsOf([played(at(2, 1, 12), 1), { start: at(2, 2, 12), end: at(2, 2, 12) + 30_000 }], 2026);
    expect(p.streak!.days).toBe(1);
  });

  it("names the three hours played most, also over midnight", () => {
    const p = patternsOf([played(at(2, 1, 22), 3), played(at(2, 5, 9), 1)], 2026);
    expect(usualHours(p.hours!)).toEqual({ from: 22, to: 1 });
    expect(usualHours(new Array(24).fill(0))).toBeNull();
  });
});

describe("the slides", () => {
  const bare: YearData = {
    year: 2026,
    console: "PS4",
    app: "App",
    totalSecs: 7200,
    games: 6,
    top: ["A", "B", "C", "D", "E", "F"].map((id) => ({ id, name: id, secs: 1200 })),
  };
  const kinds = (d: YearData) => slidesOf(d).map((s) => s.kind);

  it("needs no more than the seconds per game", () => {
    expect(kinds(bare)).toEqual(["cover", "game", "game", "game", "game", "game"]);
  });

  it("shows only what there is something to say on", () => {
    const none = { platinum: 0, gold: 0, silver: 0, bronze: 0 };
    const one = { name: "Ann", secs: 60 };
    const top = bare.top.slice(0, 1);
    expect(kinds({ ...bare, top, trophies: { counts: none, platinums: [] }, patterns: {}, users: [one] })).toEqual(["cover", "game"]);
    expect(
      kinds({
        ...bare,
        top,
        trophies: { counts: { ...none, bronze: 1 }, platinums: [] },
        // Seconds per hour are enough for this one: no single session has to be known.
        patterns: patternsOf([played(at(2, 1, 12), 0.2)], 2026),
        users: [one, { name: "Ben", secs: 60 }],
      }),
    ).toEqual(["cover", "game", "trophies", "patterns", "who"]);
  });
});
