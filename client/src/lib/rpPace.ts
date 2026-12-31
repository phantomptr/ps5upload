// How much work the graphics chip gets for each picture of the stream, by what it really took.
// A picture that takes too long is late, and late is worse than less sharp: the work goes down a
// step (the network, then FSR 1, then none), the canvas and its size stay as they are.

/** 2: the network. 1: FSR 1. 0: neither. */
export type Work = 0 | 1 | 2;

/** Pictures looked at before each decision (half a second at 60 a second). */
const LOOKED_AT = 30;
/** Pictures left out after a change of work: shaders are built and the chip's clock goes up. */
const SETTLES = 20;
/** Decisions in a row that must say "too slow": a moment of other work does not count. */
const AGREE = 2;
/** The share of the time between two pictures that a picture may take: the network adds delay to
 *  each one, so it must leave room; FSR 1 only has to keep up. */
const SHARE: Record<Work, number> = { 2: 0.6, 1: 1, 0: Infinity };
/** Pictures given up for a newer one, of those looked at, that also mean "too slow". */
const LATE = 6;
/** After this long at less work with plenty of room, the step back up is tried, once. */
const TRY_AGAIN_MS = 60_000;

export class Pace {
  private times: number[] = [];
  private late = 0;
  private skip = SETTLES;
  private slow = 0;
  private since = 0;
  private tried = false;
  /** The middle of the last times looked at, for the log and the stats. */
  middle: number | null = null;

  constructor(
    /** What was asked for. */
    readonly most: Work,
    /** Milliseconds from one picture to the next. */
    private readonly every: number,
    public work: Work = most,
  ) {}

  /** A picture drawn with `work` was ready after `ms`. Answers true when the work changed. */
  took(ms: number, work: Work, now: number): boolean {
    // Also those that were on their way at the change.
    if (work !== this.work || work === 0) return false;
    if (this.skip > 0) {
      this.skip--;
      return false;
    }
    this.times.push(ms);
    if (this.times.length < LOOKED_AT) return false;
    const sorted = [...this.times].sort((a, b) => a - b);
    this.middle = sorted[LOOKED_AT >> 1];
    const bad = this.middle > this.every * SHARE[this.work] || (this.late >= LATE && this.middle > this.every * 0.3);
    this.times = [];
    this.late = 0;
    this.slow = bad ? this.slow + 1 : 0;
    if (this.slow >= AGREE) return this.to((this.work - 1) as Work, now);
    if (this.work < this.most && !this.tried && now - this.since > TRY_AGAIN_MS && this.middle < this.every * 0.15) {
      this.tried = true;
      return this.to((this.work + 1) as Work, now);
    }
    return false;
  }

  /** A picture was given up because the chip was still busy with the one before. */
  gaveUp(): void {
    this.late++;
  }

  /** The page was hidden, or its box changed: what was measured says nothing now. */
  forget(): void {
    this.times = [];
    this.late = 0;
    this.slow = 0;
    this.skip = SETTLES;
  }

  /** This work cannot be done here at all (a shader that is not taken). */
  cannot(work: Work, now: number): void {
    this.tried = true;
    if (this.work >= work && work > 0) this.to((work - 1) as Work, now);
  }

  private to(work: Work, now: number): true {
    this.work = work;
    this.since = now;
    this.forget();
    return true;
  }
}
