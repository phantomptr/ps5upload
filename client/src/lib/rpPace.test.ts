import { describe, expect, it } from "vitest";
import { Pace, type Work } from "./rpPace";

const EVERY = 1000 / 60;

/** Pictures that all take `ms`; answers how often the work changed. */
function run(p: Pace, n: number, ms: number, work: Work = p.work, now = 0): number {
  let changes = 0;
  for (let i = 0; i < n; i++) if (p.took(ms, work, now)) changes++;
  return changes;
}

describe("how much work the graphics chip gets", () => {
  it("leaves a device alone that keeps up", () => {
    const p = new Pace(2, EVERY);
    expect(run(p, 2000, 6)).toBe(0);
    expect(p.work).toBe(2);
    expect(p.middle).toBe(6);
  });

  it("steps down one at a time when pictures take too long, and stops at none", () => {
    const p = new Pace(2, EVERY);
    expect(run(p, 100, 14)).toBe(1);
    expect(p.work).toBe(1);
    // FSR 1 at 14 ms still keeps up with 60 a second.
    run(p, 500, 14);
    expect(p.work).toBe(1);
    run(p, 100, 25);
    expect(p.work).toBe(0);
    expect(run(p, 500, 25)).toBe(0);
  });

  it("does not mind the first pictures, nor one slow moment", () => {
    const p = new Pace(2, EVERY);
    run(p, 20, 80); // shaders, a sleeping chip
    run(p, 60, 5);
    run(p, 30, 40); // half a second of something else
    run(p, 300, 5);
    expect(p.work).toBe(2);
  });

  it("counts only pictures drawn with the work it has now", () => {
    const p = new Pace(2, EVERY);
    run(p, 100, 14);
    expect(p.work).toBe(1);
    run(p, 200, 90, 2); // still on their way at the change
    expect(p.work).toBe(1);
  });

  it("steps down when pictures are given up for newer ones", () => {
    const p = new Pace(2, EVERY);
    run(p, 20, 7);
    for (let i = 0; i < 60; i++) {
      if (i % 4 === 0) p.gaveUp();
      p.took(7, 2, 0);
    }
    expect(p.work).toBe(1);
    // A burst from the network with a quick chip says nothing about the chip.
    const quick = new Pace(2, EVERY);
    for (let i = 0; i < 300; i++) {
      if (i % 4 === 0) quick.gaveUp();
      quick.took(2, 2, 0);
    }
    expect(quick.work).toBe(2);
  });

  it("tries the step back up once, after a minute with plenty of room", () => {
    const p = new Pace(2, EVERY);
    run(p, 100, 14);
    run(p, 200, 1.5, 1, 30_000);
    expect(p.work).toBe(1);
    run(p, 60, 1.5, 1, 61_000);
    expect(p.work).toBe(2);
    run(p, 100, 14, 2, 62_000);
    expect(p.work).toBe(1);
    run(p, 500, 1.5, 1, 900_000);
    expect(p.work).toBe(1);
  });

  it("a network that does not run here is never tried again", () => {
    const p = new Pace(2, EVERY);
    p.cannot(2, 0);
    expect(p.work).toBe(1);
    run(p, 500, 1, 1, 900_000);
    expect(p.work).toBe(1);
  });
});
