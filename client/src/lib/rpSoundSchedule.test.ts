import { describe, expect, it } from "vitest";

import * as worklet from "./rpAudioWorklet.js";
import { SoundSchedule, WORKLET_RULES } from "./rpSoundSchedule";

const FRAME = 0.01;
const HZ = 440;

/** Plays a 440 Hz tone, a 10 ms frame at each given time, into what the output would play.
 *  `clock`: how fast the output's clock runs against the system's. */
function run(s: SoundSchedule, times: number[], rate = 48000, clock = 1, from = 0) {
  const out: Array<{ t: number; at: number; x: Float32Array } | null> = times.map((wall, i) => {
    const x = Float32Array.from({ length: 480 }, (_, k) => 0.5 * Math.sin((2 * Math.PI * HZ * ((from + i) * 480 + k)) / 48000));
    const p = s.place(wall * clock, wall, [x, x], 48000);
    return p && { t: wall * clock, at: Math.round(p.at * rate), x: p.planes[0] };
  });
  return out;
}
const steady = (from: number, n: number) => Array.from({ length: n }, (_, i) => from + i * FRAME);

/** The furthest any sample is off a tone of `hz`, which obeys x[i+1] = 2cos(w)x[i] - x[i-1]. */
function offTone(pieces: Array<{ at: number; x: Float32Array } | null>, rate: number, hz: number): number {
  const all: number[] = [];
  let end = -1;
  for (const p of pieces) {
    if (!p) continue;
    if (end >= 0) expect(p.at).toBe(end); // back to back, on a whole sample
    end = p.at + p.x.length;
    all.push(...p.x);
  }
  const c = 2 * Math.cos((2 * Math.PI * hz) / rate);
  let worst = 0;
  for (let i = 1000; i < all.length - 1; i++) worst = Math.max(worst, Math.abs(all[i + 1] - c * all[i] + all[i - 1]));
  return worst;
}

describe("SoundSchedule", () => {
  it("goes by the worklet's numbers", () => {
    expect(worklet).toMatchObject(WORKLET_RULES);
  });

  it("steady sound plays back to back, sample for sample", () => {
    const s = new SoundSchedule();
    const out = run(s, steady(1, 500));
    expect(offTone(out, 48000, HZ)).toBeLessThan(1e-4);
    expect(out[100]!.x.length).toBe(480);
    expect(s.aheadMs(5.99)).toBeCloseTo(70, 1);
    expect(s.underruns).toBe(0);
  });

  it.each([44100, 22050, 48000])("no join clicks at %i Hz, while the speed is corrected too", (rate) => {
    const s = new SoundSchedule(rate);
    // The console a little fast: the speed goes up and down.
    const out = run(s, Array.from({ length: 3000 }, (_, i) => 1 + i * FRAME * 0.998), rate);
    expect(out.every(Boolean)).toBe(true);
    // A join that did not fit was 0.9 off.
    expect(offTone(out, rate, HZ)).toBeLessThan(0.02);
  });

  it("an output whose clock runs slow is matched, and nothing more is left out", () => {
    const s = new SoundSchedule();
    const clock = 44100 / 48000;
    run(s, steady(1, 1500), 48000, clock);
    expect(s.clock).toBeCloseTo(clock, 2);
    const left = s.trimmed;
    run(s, steady(16, 3000), 48000, clock);
    expect(s.trimmed).toBe(left);
    expect(s.underruns).toBe(0);
  });

  it("an output whose clock moves in large steps never runs dry or loses sound", () => {
    // iOS with a video playing: 4096 samples at a time.
    const rate = 22050;
    const step = 4096 / rate;
    const s = new SoundSchedule(rate);
    let end = 0;
    let gaps = 0;
    for (let i = 0; i < 3000; i++) {
      const wall = 1 + i * FRAME;
      const now = Math.floor(wall / step) * step;
      if (i > 100 && end < now) gaps++; // the output played past what was scheduled
      const p = s.place(now, wall, [new Float32Array(480)], 48000);
      if (i > 100) expect(p).not.toBeNull();
      if (p) end = p.at + p.planes[0].length / rate;
    }
    expect(gaps).toBe(0);
    expect(s.underruns).toBeLessThan(2);
    expect(s.clock).toBe(1);
  });

  // At 44100 Hz what folds back lands above 20 kHz, where nobody hears it.
  it("what 22050 Hz cannot carry is left out, not folded back", () => {
    const rate = 22050;
    const loud = (hz: number) => {
      const s = new SoundSchedule(rate);
      let sum = 0;
      let n = 0;
      for (let i = 0; i < 200; i++) {
        const x = Float32Array.from({ length: 480 }, (_, k) => Math.sin((2 * Math.PI * hz * (i * 480 + k)) / 48000));
        const p = s.place(1 + i * FRAME, 1 + i * FRAME, [x], 48000);
        if (p && i > 20) for (const v of p.planes[0]) { sum += v * v; n++; }
      }
      return Math.sqrt(sum / n);
    };
    expect(loud(1000)).toBeCloseTo(Math.SQRT1_2, 2);
    expect(loud(rate / 2 + 1800)).toBeLessThan(0.01);
  });

  it("a pause of the output does not change the speed", () => {
    const s = new SoundSchedule();
    run(s, steady(1, 300));
    const late = steady(5, 1500).map((wall) => s.place(wall - 1, wall, [new Float32Array(480)], 48000));
    expect(late.length).toBe(1500);
    expect(s.clock).toBe(1);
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
    expect(later.every(Boolean)).toBe(true);
    expect(s.trimmed).toBe(left);
    expect(s.aheadMs(later[999]!.t)).toBeLessThan(90);
  });

  it("fades in after a gap", () => {
    const s = new SoundSchedule();
    const [first] = [s.place(1, 1, [new Float32Array(480).fill(1)], 48000)!];
    expect(first.planes[0][0]).toBe(0);
    expect(first.planes[0][120]).toBeCloseTo(0.5, 1);
    expect(first.planes[0][479]).toBe(1);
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
    expect(s.place(9, 9, [new Float32Array(480)], 48000)!.at).toBeCloseTo(9.1, 4);
    expect(s.underruns).toBe(0);
  });
});
