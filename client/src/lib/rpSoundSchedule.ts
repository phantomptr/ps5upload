// When each decoded frame of Remote Play's sound plays on a system with no audio worklet (iOS
// before 14.5), where the page schedules the frames one by one. The worklet's rules
// (rpAudioWorklet.js) with what the page can do: a frame starts at a time and at a speed.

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
const { MAX_SPEED_CHANGE, ENTER_MS, EXIT_MS, RAISE_MS, RAISE_WITHIN_S, MAX_TARGET_MS, CALM_S, LOWER_MS } = WORKLET_RULES;

/** Sound scheduled this far ahead (s) has piled up behind a page that was busy. */
const MOST_AHEAD = 0.25;
/** How fast the smoothed lead follows the real one, per frame. */
const AVG_PER_FRAME = 0.05;

export class SoundSchedule {
  /** When the next frame starts, on the sound output's clock (s). */
  private next = 0;
  private base = 0.06;
  private target = 0.06;
  private avg = 0;
  private speed = 1;
  /** Frames are left out until the lead is back at the target. */
  private trimming = false;
  private lastDry = -Infinity;
  private lastMove = -Infinity;
  /** Times it ran dry, and sound left out (s), since the start. */
  underruns = 0;
  trimmed = 0;

  /** The lead to keep, in ms. */
  setTarget(ms: number): void {
    this.base = this.target = ms / 1000;
  }

  /** A new stream: nothing is scheduled. The counts go on. */
  reset(): void {
    this.next = 0;
    this.speed = 1;
    this.trimming = false;
  }

  /** How far ahead sound is scheduled at `now` (ms). */
  aheadMs(now: number): number {
    return Math.max(0, this.next - now) * 1000;
  }

  /** Where a frame of `length` seconds that arrived at `now` goes; null: left out. */
  place(now: number, length: number): { at: number; speed: number } | null {
    if (this.next < now + 0.01) {
      // Ran dry (the page was busy), or the start: a gap, then the lead again.
      if (this.next > 0) this.ranDry(now);
      this.next = now + this.target;
      this.avg = this.target;
      this.speed = 1;
      this.trimming = false;
    }
    const ahead = this.next - now;
    // One jump back to the target. Left at the limit, a frame went missing at every small burst.
    if (ahead > Math.max(MOST_AHEAD, this.target + 0.05)) this.trimming = true;
    if (this.trimming) {
      if (ahead > this.target + length) {
        this.trimmed += length;
        return null;
      }
      this.trimming = false;
      this.avg = ahead;
    }
    this.calm(now);
    this.avg += (ahead - this.avg) * AVG_PER_FRAME;
    const off = (this.avg - this.target) * 1000;
    if (Math.abs(off) > ENTER_MS) this.speed = off > 0 ? 1 + MAX_SPEED_CHANGE : 1 - MAX_SPEED_CHANGE;
    else if (Math.abs(off) < EXIT_MS) this.speed = 1;
    const at = this.next;
    this.next += length / this.speed;
    return { at, speed: this.speed };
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
