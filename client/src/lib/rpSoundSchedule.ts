// When each decoded frame of Remote Play's sound plays on a system with no audio worklet (iOS
// before 14.5), where the page schedules the frames one by one. The worklet's rules
// (rpAudioWorklet.js) with what the page can do: a piece of sound starts at a time.
//
// Each frame is brought to the output's own rate here, as one unbroken sound, and starts on a
// whole sample. Left to the browser, which converts each 10 ms piece on its own, every join
// clicked: a buzz.

/** The worklet's numbers, which say why. Not imported: its whole player would come along into
 *  the guest page. The test keeps them the same. */
export const WORKLET_RULES = {
  MAX_SPEED_CHANGE: 0.005,
  ENTER_MS: 10,
  EXIT_MS: 2,
  RAISE_MS: 20,
  RAISE_WITHIN_S: 10,
  MAX_TARGET_MS: 200,
  CALM_S: 30,
  LOWER_MS: 20,
} as const;
/** The output's clock this far off the system's is running at another rate than it says (iOS after
 *  the device's rate changed): the sound is sped up to match, which also puts its pitch right. */
const CLOCK_OFF = 0.03;
/** How long the clocks are compared for (s): the output's moves in steps of up to 0.1 s. Two such
 *  spans must agree, or one pause of the output would change the pitch. */
const CLOCK_OVER = 5;
/** Fade in after a gap or a jump (s). */
const FADE_IN = 0.005;
const { MAX_SPEED_CHANGE, ENTER_MS, EXIT_MS, RAISE_MS, RAISE_WITHIN_S, MAX_TARGET_MS, CALM_S, LOWER_MS } = WORKLET_RULES;

/** Sound scheduled this far ahead (s) has piled up behind a page that was busy. */
const MOST_AHEAD = 0.25;
/** How fast the smoothed lead follows the real one, per frame. */
const AVG_PER_FRAME = 0.05;

export class SoundSchedule {
  /** When the next piece starts, in samples on the output's clock. */
  private next = 0;
  private base = 0.06;
  private target = 0.06;
  private avg = 0;
  private speed = 1;
  /** Frames are left out until the lead is back at the target. */
  private trimming = false;
  private lastDry = -Infinity;
  private lastMove = -Infinity;
  /** Where the next output sample is read, in the coming frame (-1: the last one's end). */
  private pos = 0;
  private last: number[] = [];
  /** Output samples of a fade in still to come. */
  private fade = 0;
  /** The output's clock and the system's when their comparison began. */
  private since: [number, number] | null = null;
  private seen = 1;
  /** The output's clock against the system's: 1 unless it is far off. */
  clock = 1;
  /** Times it ran dry, and sound left out (s), since the start. */
  underruns = 0;
  trimmed = 0;

  /** `rate`: the output's samples a second. */
  constructor(private rate = 48000) {}

  /** The lead to keep, in ms. */
  setTarget(ms: number): void {
    this.base = this.target = ms / 1000;
  }

  /** A new stream: nothing is scheduled. The counts go on. */
  reset(rate = this.rate): void {
    this.rate = rate;
    this.next = 0;
    this.trimming = false;
    this.since = null;
    this.clock = this.seen = 1;
  }

  /** How far ahead sound is scheduled at `now` (ms). */
  aheadMs(now: number): number {
    return Math.max(0, this.next / this.rate - now) * 1000;
  }

  /** Where a frame of `from` samples a second goes, and its sound at the output's rate; null: left
   *  out. `now`: the output's clock, `wall`: the system's (s). */
  place(now: number, wall: number, planes: Float32Array[], from: number): { at: number; planes: Float32Array<ArrayBuffer>[] } | null {
    const length = planes[0].length / from;
    this.compare(now, wall);
    if (this.next / this.rate < now + 0.01) {
      // Ran dry (the page was busy), or the start: a gap, then the lead again.
      if (this.next > 0) this.ranDry(now);
      this.next = Math.ceil((now + this.target) * this.rate);
      this.avg = this.target;
      this.speed = 1;
      this.trimming = false;
      this.fresh();
    }
    const ahead = this.next / this.rate - now;
    // One jump back to the target. Left at the limit, a frame went missing at every small burst.
    if (ahead > Math.max(MOST_AHEAD, this.target + 0.05)) this.trimming = true;
    if (this.trimming) {
      if (ahead > this.target + length) {
        this.trimmed += length;
        return null;
      }
      this.trimming = false;
      this.avg = ahead;
      this.fresh();
    }
    this.calm(now);
    this.avg += (ahead - this.avg) * AVG_PER_FRAME;
    const off = (this.avg - this.target) * 1000;
    if (Math.abs(off) > ENTER_MS) this.speed = off > 0 ? 1 + MAX_SPEED_CHANGE : 1 - MAX_SPEED_CHANGE;
    else if (Math.abs(off) < EXIT_MS) this.speed = 1;
    const at = this.next / this.rate;
    const out = this.convert(planes, ((from / this.rate) * this.speed) / this.clock);
    this.next += out[0].length;
    return { at, planes: out };
  }

  /** The frame read every `step` samples, going on where the one before ended. */
  private convert(planes: Float32Array[], step: number): Float32Array<ArrayBuffer>[] {
    const n = planes[0].length;
    const count = Math.floor((n - 1 - this.pos) / step + 1e-9) + 1;
    const fadeLen = Math.round(FADE_IN * this.rate);
    const out = planes.map((p, c) => {
      const o = new Float32Array(count);
      const before = this.last[c] ?? 0;
      for (let i = 0; i < count; i++) {
        const x = this.pos + i * step;
        const k = Math.floor(x);
        const a = k < 0 ? before : p[k];
        o[i] = a + ((k + 1 < n ? p[k + 1] : a) - a) * (x - k);
        if (i < this.fade) o[i] *= 1 - (this.fade - i) / fadeLen;
      }
      return o;
    });
    this.fade = Math.max(0, this.fade - count);
    this.pos += count * step - n;
    this.last = planes.map((p) => p[n - 1]);
    return out;
  }

  /** What comes next does not follow on: it fades in. */
  private fresh(): void {
    this.pos = 0;
    this.last = [];
    this.fade = Math.round(FADE_IN * this.rate);
  }

  private compare(now: number, wall: number): void {
    if (!this.since || now <= this.since[0]) {
      this.since = [now, wall];
      return;
    }
    const over = wall - this.since[1];
    if (over < CLOCK_OVER) return;
    const ratio = (now - this.since[0]) / over;
    this.since = [now, wall];
    if (Math.abs(ratio - this.seen) < CLOCK_OFF) this.clock = Math.abs(ratio - 1) > CLOCK_OFF ? ratio : 1;
    this.seen = ratio;
  }

  /** Dry again soon after the last time: a longer lead from now on. */
  private ranDry(now: number): void {
    this.underruns++;
    if (now - this.lastDry < RAISE_WITHIN_S) {
      this.target = Math.max(this.base, Math.min(MAX_TARGET_MS / 1000, this.target + RAISE_MS / 1000));
      this.lastMove = now;
    }
    this.lastDry = now;
  }

  /** Long without running dry: a step back toward the lead that was set. */
  private calm(now: number): void {
    if (this.target <= this.base || now - Math.max(this.lastDry, this.lastMove) < CALM_S) return;
    this.target = Math.max(this.base, this.target - LOWER_MS / 1000);
    this.lastMove = now;
  }
}
