// Touchpad swipes from a button or key, for a controller with no touchpad (an Xbox one, say) in a
// game that asks for one. A press plays one swipe, a finger drawn across the touchpad, whatever
// happens to the button meanwhile: holding it does not repeat it, letting go does not cut it short.
// Pure: read every frame with the directions held and the time (state/remotePlay.ts for the host,
// join/session.ts for a friend).

import { touchAt } from "./remotePlayStream";

export type SwipeDir = "up" | "down" | "left" | "right";

export const SWIPE_DIRS: readonly SwipeDir[] = ["up", "down", "left", "right"];

/** How long the finger takes across, about a person's flick. */
export const SWIPE_MS = 180;
/** The finger stays up at least this long between two swipes, so a game sees two. */
export const SWIPE_GAP_MS = 80;
/** Not read for this long (settings open, the page hidden): a swipe under way is dropped, not
 *  finished late as a stray tap. */
const STALE_MS = 500;
/** Where the finger starts, across or down the pad; it ends as far from the other side. */
const FROM = 0.2;

function point(dir: SwipeDir, k: number): [number, number] {
  const along = FROM + (1 - 2 * FROM) * k;
  switch (dir) {
    case "up":
      return touchAt(0.5, 1 - along);
    case "down":
      return touchAt(0.5, along);
    case "left":
      return touchAt(1 - along, 0.5);
    case "right":
      return touchAt(along, 0.5);
  }
}

export class SwipePlayer {
  private held = new Set<SwipeDir>();
  /** The press waiting for the swipe before it. */
  private wanted: SwipeDir | null = null;
  private cur: { dir: SwipeDir; t0: number; ended: boolean } | null = null;
  private restUntil = -Infinity;
  private lastRead = -Infinity;

  /** The finger now, or null. `dirs`: the directions whose button or key is down. */
  read(dirs: Iterable<SwipeDir>, now: number): [number, number] | null {
    if (now - this.lastRead > STALE_MS) {
      this.cur = null;
      this.wanted = null;
    }
    this.lastRead = now;
    const down = new Set(dirs);
    for (const d of down) if (!this.held.has(d)) this.wanted = d;
    this.held = down;

    if (this.cur?.ended) {
      this.cur = null;
      this.restUntil = now + SWIPE_GAP_MS;
    }
    if (!this.cur && this.wanted && now >= this.restUntil) {
      this.cur = { dir: this.wanted, t0: now, ended: false };
      this.wanted = null;
    }
    if (!this.cur) return null;
    const k = Math.min(1, (now - this.cur.t0) / SWIPE_MS);
    // The far end is always reached before the finger lifts, however far apart the reads are.
    if (k >= 1) this.cur.ended = true;
    return point(this.cur.dir, k);
  }
}
