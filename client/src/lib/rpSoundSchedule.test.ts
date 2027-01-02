import { describe, expect, it } from "vitest";

import * as worklet from "./rpAudioWorklet.js";
import { SoundSchedule, WORKLET_RULES } from "./rpSoundSchedule";

const FRAME = 0.01;

/** Frames of 10 ms arriving at the given times: what was placed. */
function run(s: SoundSchedule, times: number[]) {
  return times.map((t) => ({ t, p: s.place(t, FRAME) }));
}
const steady = (from: number, n: number) => Array.from({ length: n }, (_, i) => from + i * FRAME);

describe("SoundSchedule", () => {
  it("goes by the worklet's numbers", () => {
    expect(worklet).toMatchObject(WORKLET_RULES);
  });

  it("plays steady sound back to back at the target, at normal speed", () => {
    const s = new SoundSchedule();
    const out = run(s, steady(1, 500));
    expect(out.every((o) => o.p?.speed === 1)).toBe(true);
    out.slice(1).forEach((o, i) => expect(o.p!.at - out[i].p!.at).toBeCloseTo(FRAME, 6));
    expect(s.aheadMs(out[499].t)).toBeCloseTo(70, 3);
    expect(s.underruns).toBe(0);
  });

  it("after the page was busy it jumps back once, then loses nothing more", () => {
    const s = new SoundSchedule();
    run(s, steady(1, 100));
    // Busy for a second: its 100 frames come at once.
    run(s, Array.from({ length: 100 }, () => 3));
    expect(s.underruns).toBe(1);
    run(s, steady(3.01, 30));
    const left = s.trimmed;
    expect(left).toBeGreaterThan(0);
    // Arriving in small bursts from here on: two frames every 20 ms.
    const later = run(s, steady(3.31, 1000).map((t, i) => t - (i % 2 ? FRAME : 0)));
    expect(later.every((o) => o.p)).toBe(true);
    expect(s.trimmed).toBe(left);
    expect(s.aheadMs(later[999].t)).toBeLessThan(90);
  });

  it("follows a console clock that runs a little fast without leaving sound out", () => {
    const s = new SoundSchedule();
    const out = Array.from({ length: 30_000 }, (_, i) => s.place(1 + i * FRAME * 0.9995, FRAME));
    expect(out.every(Boolean)).toBe(true);
    expect(s.underruns).toBe(0);
    expect(s.aheadMs(1 + 29_999 * FRAME * 0.9995)).toBeLessThan(100);
  });

  it("keeps a longer lead after running dry twice, and comes back once calm", () => {
    const s = new SoundSchedule();
    run(s, steady(1, 100));
    run(s, steady(2.5, 100));
    run(s, steady(4, 100));
    expect(s.underruns).toBe(2);
    expect(s.aheadMs(4.99)).toBeGreaterThan(85);
    run(s, steady(5, 6000));
    expect(s.aheadMs(64.99)).toBeLessThan(85);
    expect(s.underruns).toBe(2);
  });

  it("a new stream starts afresh and is not counted as running dry", () => {
    const s = new SoundSchedule();
    s.setTarget(100);
    run(s, steady(1, 10));
    s.reset();
    expect(s.place(9, FRAME)).toEqual({ at: 9.1, speed: 1 });
    expect(s.underruns).toBe(0);
  });
});
