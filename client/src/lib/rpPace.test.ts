import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { forgetWork, median, Pace, paceKey, rememberedWork, rememberWork, tooLong, type Work } from "./rpPace";

const EVERY = 1000 / 60;

/** Pictures the chip takes `ms` for; answers how often the work changed. */
function run(p: Pace, n: number, ms: number, work: Work = p.work): number {
  let changes = 0;
  for (let i = 0; i < n; i++) if (p.took(ms, work)) changes++;
  return changes;
}

describe("how much work the graphics chip gets", () => {
  it("leaves a device alone that has the time", () => {
    const p = new Pace(3, EVERY);
    expect(run(p, 2000, 5.9)).toBe(0);
    expect(p.work).toBe(3);
    expect(p.middle).toBe(5.9);
  });

  it("about 6 ms at 60 a second is the most for a network, twice that at 30", () => {
    expect(tooLong(6, 3, EVERY)).toBe(false);
    expect(tooLong(7, 3, EVERY)).toBe(true);
    expect(tooLong(12, 2, 2 * EVERY)).toBe(false);
    // FSR 1 only has to keep up.
    expect(tooLong(12, 1, EVERY)).toBe(false);
    expect(tooLong(15, 1, EVERY)).toBe(true);
    expect(median([9, 1, 5])).toBe(5);
  });

  it("steps down one at a time, stops at none, and never goes up again", () => {
    const p = new Pace(3, EVERY);
    expect(run(p, 80, 9)).toBe(1);
    expect(p.work).toBe(2);
    expect(run(p, 80, 9)).toBe(1);
    expect(run(p, 500, 9)).toBe(0);
    expect(p.work).toBe(1);
    run(p, 80, 25);
    expect(p.work).toBe(0);
    const q = new Pace(3, EVERY);
    run(q, 80, 9);
    run(q, 50_000, 0.5);
    expect(q.work).toBe(2);
  });

  it("does not mind the first pictures, nor one slow moment", () => {
    const p = new Pace(3, EVERY);
    run(p, 20, 80);
    run(p, 60, 5);
    run(p, 30, 40);
    run(p, 300, 5);
    expect(p.work).toBe(3);
  });

  it("counts only pictures drawn with the work it has now", () => {
    const p = new Pace(3, EVERY);
    run(p, 80, 14);
    run(p, 200, 90, 3); // still on their way at the change
    expect(p.work).toBe(2);
  });

  it("does not wait for a minute of measurements where a picture takes a second", () => {
    const p = new Pace(3, EVERY);
    let steps = 0;
    for (let i = 0; i < 60; i++) if (p.gaveUp()) steps++;
    expect(steps).toBe(1);
    expect(p.work).toBe(1);
    p.took(1000, 1);
    for (let i = 0; i < 60; i++) p.gaveUp();
    expect(p.work).toBe(0);
    // A hitch of a third of a second is not that.
    const hitch = new Pace(3, EVERY);
    run(hitch, 30, 5);
    for (let i = 0; i < 20; i++) hitch.gaveUp();
    run(hitch, 200, 5);
    expect(hitch.work).toBe(3);
  });
});

describe("what a device had time for is kept", () => {
  beforeEach(() => {
    const store = new Map<string, string>();
    const localStorage = {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => void store.set(k, v),
      removeItem: (k: string) => void store.delete(k),
    };
    vi.stubGlobal("localStorage", localStorage);
    vi.stubGlobal("window", { localStorage });
  });
  afterEach(() => vi.unstubAllGlobals());
  const key = paceKey("Some GPU", { w: 1920, h: 1080 }, { w: 3840, h: 2160 }, 60);

  it("for this chip and size, for two weeks", () => {
    const day = 24 * 3600 * 1000;
    expect(rememberedWork(key)).toBeNull();
    rememberWork(key, 2, 1000 * day);
    expect(rememberedWork(key, 1010 * day)).toBe(2);
    expect(rememberedWork(key, 1015 * day)).toBeNull();
    // A clock that was put back.
    expect(rememberedWork(key, 999 * day)).toBeNull();
    expect(rememberedWork(paceKey("Some GPU", { w: 1280, h: 720 }, { w: 3840, h: 2160 }, 60), 1001 * day)).toBeNull();
    // A few points more or less are the same screen.
    expect(paceKey("Some GPU", { w: 1920, h: 1080 }, { w: 3838, h: 2159 }, 60)).toBe(key);
  });

  it("until the person chooses again, never too many, and nonsense is nothing", () => {
    for (let i = 0; i < 50; i++) rememberWork(`k${i}`, 1);
    expect(Object.keys(JSON.parse(localStorage.getItem("ps5upload.rp_pace.v1")!) as object).length).toBeLessThanOrEqual(20);
    rememberWork(key, 1);
    forgetWork();
    expect(rememberedWork(key)).toBeNull();
    for (const odd of ["no", "[]", "null", `{"${key}":{"work":9,"at":1}}`]) {
      localStorage.setItem("ps5upload.rp_pace.v1", odd);
      expect(rememberedWork(key)).toBeNull();
    }
  });
});
