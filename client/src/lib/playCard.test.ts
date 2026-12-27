import { describe, expect, it } from "vitest";

import { cardHours, playCard, playPeriods, yearRange } from "./playCard";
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

  it("offers last year only while it is fresh", () => {
    expect(playPeriods(new Date(2027, 0, 5))).toEqual([2026, 2027, "all"]);
    expect(playPeriods(new Date(2027, 5, 5))).toEqual([2027, "all"]);
    expect(yearRange(2026, new Date(2027, 0, 5))).toEqual({ from: 1_767_225_600, to: 1_798_761_600 });
    expect(yearRange(2027, new Date(2027, 0, 5))).toEqual({ from: 1_798_761_600 });
  });

  it("rounds hours as people say them", () => {
    expect([cardHours(367_700), cardHours(5_400), cardHours(36_000)]).toEqual([102, 1.5, 10]);
  });
});
