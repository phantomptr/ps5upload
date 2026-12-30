/**
 * Speed, time left and "stalled" for anything that counts bytes up (#981): one computation for
 * every surface, the app's task list and transfer readouts and the console's own page (Minion),
 * so the same copy reads the same speed wherever it is watched. No imports: the console page
 * bundles this file too.
 *
 * - Bytes are the source: the caller feeds (time, bytes done, bytes total) as it polls; nothing
 *   here polls or sets a timer.
 * - Speed is the bytes moved over the last {@link RATE_WINDOW_MS}, measured from one move of the
 *   count to another: a count read every five seconds, or written in 32 MiB blocks, moves in steps,
 *   and measured up to `now` a steady copy swung between half and double its speed with every step
 *   (#1017). Once a step is overdue the time since counts too, so the figure falls when bytes stop.
 * - Time left only after {@link ETA_AFTER_MS} of data, and only when the total is known and not
 *   yet reached (at the total the job is finishing, and "0 s left" would be a lie).
 * - Stalled: nothing moved for {@link STALL_MS} while bytes are still to come; speed and time left
 *   are then hidden.
 * - After a pause the speed starts from where the bytes move again: the pause is not part of it.
 * - Bytes going down (a new item, or a job restarted after a resume) start the window again; the
 *   elapsed time keeps counting from the first sample.
 */

/** The speed is averaged over this much time. */
export const RATE_WINDOW_MS = 8000;
/** A time left is shown once the window has held data this long. */
export const ETA_AFTER_MS = 3000;
/** No bytes for this long, with bytes still to come: stalled. */
export const STALL_MS = 15_000;
/** A step is overdue once nothing moved for this many times the usual time between two. */
const OVERDUE = 1.5;
/** Under a kilobyte a second there is no speed worth showing (a step that only hashes or settles). */
export const MIN_SHOWN_RATE = 1024;

interface Sample {
  at: number;
  done: number;
}

export interface RateTracker {
  /** The first sample since the window started, then each one where the count had moved. */
  samples: Sample[];
  /** First sample ever (elapsed counts from here). */
  startAt: number;
  /** First sample since the window last started again. */
  windowAt: number;
  /** Last time the bytes went up (or the window started). */
  lastMoveAt: number;
  /** The bytes ever went up while watched. */
  moved: boolean;
  /** The usual time between two moves of the count; 0 while unknown. */
  usual: number;
}

export interface RateView {
  /** Bytes a second over the window; 0 when there is no speed to show (or stalled). */
  bytesPerSec: number;
  /** Seconds left, or null when it would be a guess. */
  etaSeconds: number | null;
  /** Nothing has moved for {@link STALL_MS} and bytes are still to come. */
  stalled: boolean;
  /** Seconds since the first sample. */
  elapsedSeconds: number;
}

export function newRateTracker(): RateTracker {
  return { samples: [], startAt: NaN, windowAt: NaN, lastMoveAt: NaN, moved: false, usual: 0 };
}

/** The bytes move again after a pause (paused, connecting again, checking what is there): the time
 *  nothing moved is no part of the speed, or it read a small part of the real one, and hours too
 *  much time left, until the window had passed. */
function afterPause(t: RateTracker, now: number, last: Sample): void {
  const gap = now - t.lastMoveAt;
  if (gap < STALL_MS && !(t.usual > 0 && gap > RATE_WINDOW_MS && gap > 3 * t.usual)) return;
  // As if this step had taken as long as the ones before it (a second, when there were none).
  const step = Math.min(gap, t.usual || 1000);
  t.samples = [{ at: now - step, done: last.done }];
  t.windowAt = NaN;
}

/** One poll: record `(now, done)` and read the speed, time left and stalled state. `minRate`: under
 *  this the speed reads 0 (a count of files or items passes 0: any pace is worth showing). */
export function trackRate(t: RateTracker, now: number, done: number, total: number, minRate = MIN_SHOWN_RATE): RateView {
  const d = Number.isFinite(done) && done > 0 ? done : 0;
  const tot = Number.isFinite(total) && total > 0 ? total : 0;
  const last = t.samples[t.samples.length - 1];
  if (Number.isNaN(t.startAt)) t.startAt = now;
  if (!last || d < last.done) {
    // The first sample, or the count went back: the speed starts again from here.
    t.samples = [{ at: now, done: d }];
    t.windowAt = now;
    t.lastMoveAt = now;
  } else if (d > last.done) {
    afterPause(t, now, last);
    t.lastMoveAt = now;
    t.moved = true;
    if (now > last.at) t.samples.push({ at: now, done: d });
    else last.done = d;
    // The first move only ends a step that began before the window did.
    if (t.samples.length > 2) t.usual = (now - t.samples[1].at) / (t.samples.length - 2);
    // The first sample fell somewhere within a step: measure from a move once two are far enough apart.
    if (t.samples.length > 2 && t.samples[0].at === t.windowAt && now - t.samples[1].at >= ETA_AFTER_MS) t.samples.shift();
  }
  const newest = t.samples[t.samples.length - 1];
  const steps = t.samples.length - 1;
  // Up to where the bytes are counted. With one step there is no usual time between two yet.
  const grace = steps > 1 || t.samples[0].at !== t.windowAt ? (OVERDUE * (newest.at - t.samples[0].at)) / Math.max(1, steps) : 0;
  const end = Math.max(newest.at, now - grace);
  // Keep one sample at or before the window's start, so the window spans all of it.
  while (t.samples.length > 1 && t.samples[1].at <= end - RATE_WINDOW_MS) t.samples.shift();
  const elapsedSeconds = Math.max(0, (now - t.startAt) / 1000);
  const remaining = tot > 0 ? tot - d : 0;
  const pending = tot > 0 ? remaining > 0 : t.moved;
  const stalled = pending && now - t.lastMoveAt >= STALL_MS;
  const anchor = t.samples[0];
  const span = end - anchor.at;
  let bytesPerSec = span > 0 ? ((d - anchor.done) * 1000) / span : 0;
  if (stalled || !(bytesPerSec > 0) || bytesPerSec < minRate) bytesPerSec = 0;
  const etaSeconds =
    bytesPerSec > 0 && remaining > 0 && newest.at - anchor.at >= ETA_AFTER_MS ? remaining / bytesPerSec : null;
  return { bytesPerSec, etaSeconds, stalled, elapsedSeconds };
}

/** Trackers by key (a job id), for code that watches several at once. Forgets keys not seen in
 *  the last {@link prune} call so a long session does not keep every finished job. */
export class RateTrackers {
  private readonly map = new Map<string, RateTracker>();

  track(key: string, now: number, done: number, total: number): RateView {
    let t = this.map.get(key);
    if (!t) {
      t = newRateTracker();
      this.map.set(key, t);
    }
    return trackRate(t, now, done, total);
  }

  /** Drop every tracker whose key is not in `keep`. */
  prune(keep: Iterable<string>): void {
    const k = new Set(keep);
    for (const key of Array.from(this.map.keys())) if (!k.has(key)) this.map.delete(key);
  }

  delete(key: string): void {
    this.map.delete(key);
  }
}
