// When a finger on an on-screen touchpad presses the touchpad's button. A real DualSense only
// clicks when pushed in, so touching must not press: a finger that slides is a swipe only, a
// quick tap that doesn't move is a short press when it lifts, and a finger held still is a held
// press (for combos such as L1 + R1 + touchpad). Pressing at touch-down made games read every
// swipe as a tap.

/** How far (CSS px) a finger moves before it is a swipe, not a tap. */
export const TOUCHPAD_SLIDE = 12;
/** A finger still this long (ms) without sliding holds the touchpad pressed. */
export const TOUCHPAD_HOLD_MS = 500;
/** How long (ms) a tap's press lasts after the finger lifts. */
export const TOUCHPAD_TAP_MS = 80;

export type TapFinger = { x0: number; y0: number; at: number; mode: "wait" | "press" | "swipe" };

export function tapStart(x: number, y: number, at: number): TapFinger {
  return { x0: x, y0: y, at, mode: "wait" };
}

/** The finger moved (or time passed: call with its last point). Returns the new state. */
export function tapMove(f: TapFinger, x: number, y: number, now: number): TapFinger {
  if (f.mode !== "wait") return f;
  if (Math.hypot(x - f.x0, y - f.y0) > TOUCHPAD_SLIDE) return { ...f, mode: "swipe" };
  if (now - f.at >= TOUCHPAD_HOLD_MS) return { ...f, mode: "press" };
  return f;
}

/** Whether the touchpad button is down for this finger now. */
export function tapPressed(f: TapFinger): boolean {
  return f.mode === "press";
}

/** The finger lifted: true when it was a tap (send a short press). */
export function tapEnded(f: TapFinger): boolean {
  return f.mode === "wait";
}
