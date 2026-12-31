// How much work the graphics chip gets for each picture of the stream, by what it really takes there
// (PicturePass.watch times the chip, not the page: a page is done in half a millisecond whatever it
// asks for). A picture that takes too long is late, and late is worse than less sharp: the work goes
// down a step and stays there, the canvas and its size stay as they are. What was found is kept for
// this device and size, so the next stream starts right.
import { safeGetItem, safeSetItem } from "./safeStorage";

/** 3: the network. 2: a lighter one. 1: FSR 1. 0: none of them. */
export type Work = 0 | 1 | 2 | 3;

/** The share of the time between two pictures that the chip may take for one: 6.3 ms at 60 a second
 *  for the networks, which add that much delay. FSR 1, chosen by the person, only has to keep up. */
const SHARE: Record<Work, number> = { 3: 0.38, 2: 0.38, 1: 0.8, 0: Infinity };

/** Whether `ms` a picture is too long for this work, with `every` ms from one picture to the next. */
export function tooLong(ms: number, work: Work, every: number): boolean {
  return ms > every * SHARE[work];
}

/** The middle one. */
export function median(times: readonly number[]): number {
  return [...times].sort((a, b) => a - b)[times.length >> 1];
}

/** Pictures looked at before each decision (half a second at 60 a second). */
const LOOKED_AT = 30;
/** Pictures left out after a change of work: shaders are built and the chip's clock goes up. */
const SETTLES = 20;
/** Decisions in a row that must say "too long": a moment of other work does not count. */
const AGREE = 2;
/** So many pictures given up for newer ones, and more than were drawn (three quarters of a second at
 *  60 a second): this is far too much for the device. No more is looked at. */
const HOPELESS = 45;

export class Pace {
  private times: number[] = [];
  private skip = SETTLES;
  private slow = 0;
  /** Pictures given up, and drawn, since the last decision or change. */
  private lost = 0;
  private drawn = 0;
  /** The middle of the last times looked at, for the log and the stats. */
  middle: number | null = null;

  constructor(
    /** What was asked for. */
    readonly most: Work,
    /** Milliseconds from one picture to the next. */
    readonly every: number,
    public work: Work = most,
  ) {}

  /** The chip took `ms` for a picture drawn with `work`. Answers true when the work changed. */
  took(ms: number, work: Work): boolean {
    // Also those that were on their way at the change.
    if (work !== this.work || work === 0) return false;
    this.drawn++;
    if (this.skip > 0) {
      this.skip--;
      return false;
    }
    this.times.push(ms);
    if (this.times.length < LOOKED_AT) return false;
    this.middle = median(this.times);
    this.slow = tooLong(this.middle, work, this.every) ? this.slow + 1 : 0;
    this.times = [];
    this.lost = this.drawn = 0;
    return this.slow >= AGREE && this.down();
  }

  /** A picture was given up because the chip was still busy with the one before. Answers true when
   *  the work changed. */
  gaveUp(): boolean {
    if (++this.lost < HOPELESS || this.lost <= this.drawn || this.work === 0) return false;
    // From a network at once to FSR 1: another second for the lighter one would be too much.
    this.start(this.work > 1 ? 1 : 0);
    return true;
  }

  /** The page was hidden, or its box changed: what was measured says nothing now. */
  forget(): void {
    this.times = [];
    this.slow = this.lost = this.drawn = 0;
    this.skip = SETTLES;
  }

  /** One step less. */
  down(): boolean {
    if (this.work === 0) return false;
    this.start((this.work - 1) as Work);
    return true;
  }

  /** Go on with this much work. */
  start(work: Work): void {
    this.work = Math.min(work, this.most) as Work;
    this.forget();
  }
}

const KEY = "ps5upload.rp_pace.v1";
/** After this long it is measured again (a new driver, a new version of the app's networks). */
const KEEP_MS = 14 * 24 * 3600 * 1000;
const KEEP = 20;

/** What the work is measured for: this graphics chip, the stream's size, about how many points are
 *  drawn, and how many pictures a second. */
export function paceKey(chip: string, from: { w: number; h: number }, to: { w: number; h: number }, fps: number): string {
  return `${chip}|${from.w}x${from.h}|${Math.round((to.w * to.h) / 1e6)}|${fps}`;
}

type Kept = Record<string, { work: Work; at: number }>;
function kept(): Kept {
  try {
    const v = JSON.parse(safeGetItem(KEY) ?? "{}") as unknown;
    return v && typeof v === "object" ? (v as Kept) : {};
  } catch {
    return {};
  }
}

/** How much work this device had time for the last time, or null when that is not known. */
export function rememberedWork(key: string, now = Date.now()): Work | null {
  const v = kept()[key];
  return v && [0, 1, 2, 3].includes(v.work) && now - v.at < KEEP_MS && now >= v.at ? v.work : null;
}

export function rememberWork(key: string, work: Work, now = Date.now()): void {
  const all = Object.entries({ ...kept(), [key]: { work, at: now } }).sort((a, b) => b[1].at - a[1].at);
  safeSetItem(KEY, JSON.stringify(Object.fromEntries(all.slice(0, KEEP))));
}

/** The person chose the upscaling (again): it is measured anew. */
export function forgetWork(): void {
  safeSetItem(KEY, "{}");
}
