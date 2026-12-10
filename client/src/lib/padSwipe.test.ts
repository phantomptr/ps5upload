import { describe, expect, it } from "vitest";

import { SWIPE_GAP_MS, SWIPE_MS, SwipePlayer, type SwipeDir } from "./padSwipe";

/** Every read from `from` on, one each `step` ms. */
function play(p: SwipePlayer, dirs: (t: number) => SwipeDir[], to: number, step = 16): Array<[number, number] | null> {
  const out: Array<[number, number] | null> = [];
  for (let t = 0; t <= to; t += step) out.push(p.read(dirs(t), 1000 + t));
  return out;
}
const points = (a: Array<[number, number] | null>) => a.filter((x): x is [number, number] => !!x);

describe("SwipePlayer", () => {
  it("draws a finger all the way down, once, however long the button is held", () => {
    const got = play(new SwipePlayer(), () => ["down"], 1000);
    const pts = points(got);
    expect(pts[0][1]).toBeLessThan(941 * 0.25);
    expect(pts[pts.length - 1][1]).toBeGreaterThan(941 * 0.75);
    for (let i = 1; i < pts.length; i++) expect(pts[i][1]).toBeGreaterThanOrEqual(pts[i - 1][1]);
    expect(new Set(pts.map((x) => x[0])).size).toBe(1);
    // Up again after it, and it stays up.
    expect(got.slice(Math.ceil(SWIPE_MS / 16) + 2).every((x) => x === null)).toBe(true);
  });

  it("goes the way it says", () => {
    const ends = (d: SwipeDir) => {
      const pts = points(play(new SwipePlayer(), () => [d], 400));
      const [a, b] = [pts[0], pts[pts.length - 1]];
      return [Math.sign(b[0] - a[0]), Math.sign(b[1] - a[1])];
    };
    expect(ends("up")).toEqual([0, -1]);
    expect(ends("down")).toEqual([0, 1]);
    expect(ends("left")).toEqual([-1, 0]);
    expect(ends("right")).toEqual([1, 0]);
  });

  it("finishes after a quick tap", () => {
    const pts = points(play(new SwipePlayer(), (t) => (t < 30 ? ["right"] : []), 400));
    expect(pts[pts.length - 1][0]).toBeGreaterThan(1919 * 0.75);
  });

  it("reaches the far end even when read rarely", () => {
    const pts = points(play(new SwipePlayer(), () => ["up"], 1200, 300));
    expect(pts).toHaveLength(2);
    expect(pts[1][1]).toBeLessThan(941 * 0.25);
  });

  it("lifts the finger between two swipes", () => {
    const p = new SwipePlayer();
    const got = play(p, (t) => (t < 40 || (t > 80 && t < 120) ? ["down"] : []), 1000, 8);
    const lifted = got.map((x) => !!x);
    const starts = lifted.filter((on, i) => on && !lifted[i - 1]).length;
    expect(starts).toBe(2);
    const firstUp = lifted.indexOf(false);
    const again = lifted.indexOf(true, firstUp);
    expect((again - firstUp) * 8).toBeGreaterThanOrEqual(SWIPE_GAP_MS - 8);
  });

  it("drops a swipe the stream stopped reading, with no stray tap later", () => {
    const p = new SwipePlayer();
    expect(p.read(["down"], 0)).not.toBeNull();
    expect(p.read(["down"], 5000)).toBeNull();
    expect(p.read([], 5016)).toBeNull();
    expect(p.read(["down"], 5032)).not.toBeNull();
  });
});
