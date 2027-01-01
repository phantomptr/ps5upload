// The stream's live input (held keys, touch, the on-screen pad, motion) and who holds it back.
// A module of its own so the friend's page (join/session.ts) and the phone's (pad/PadApp.tsx) can
// read it without importing the host's whole Remote Play store (state/remotePlay.ts re-exports both).

import type { MotionReading } from "../lib/motion";
import { IDLE_PAD, type PadState } from "../lib/remotePlayStream";

/** Who holds the game's input back now (Settings, the passcode box, the keyboard box). */
const inputPauses = new Set<string>();

/** While any `owner` has it on, the console gets an idle pad. Each lets go only of its own: the
 *  keyboard box closing must not hand the pad back under open Settings. */
export function pauseRpInput(owner: "settings" | "passcode" | "keyboard", on: boolean): void {
  if (on) inputPauses.add(owner);
  else inputPauses.delete(owner);
}

/** Keys held on the picture and a finger on the touchpad: read by the stream every frame. */
export const rpInput = {
  held: new Set<string>(),
  touch: null as [number, number] | null,
  /** The on-screen controller. */
  touchPad: IDLE_PAD as PadState,
  /** The page's own PS button (the stream's bar, its menu, a friend's page) is held down. */
  ps: false,
  /** A controller is being mapped: its presses are answers, not play. */
  mapping: false,
  /** Remote Play's settings or a box are open over the stream: keys, controllers and touch are
   *  theirs, and the console gets an idle pad until they close ([`pauseRpInput`]). */
  get paused(): boolean {
    return inputPauses.size > 0;
  },
  /** The phone's latest motion reading, while motion controls are on. */
  motion: null as MotionReading | null,
  /** That reading has turning in it. Without, a controller's own gyro comes first. */
  motionTurns: true,
};

/** Whose motion the game gets: the phone's, except that a phone without a gyroscope leaves it to a
 *  controller that has one (#1435). */
export function chosenMotion(pad: MotionReading | null): MotionReading | null {
  const phone = rpInput.motion;
  return phone && (rpInput.motionTurns || !pad) ? phone : pad;
}

/** A key the stream should not take as a controller key: one pressed with Ctrl, Cmd or Alt held
 *  (a shortcut of this computer, as the Play Together guest page rules too). The modifier key
 *  itself still counts, so a keymap may use it. */
export function isShortcutKey(e: Pick<KeyboardEvent, "code" | "ctrlKey" | "metaKey" | "altKey">): boolean {
  return (
    (e.ctrlKey && !e.code.startsWith("Control")) ||
    (e.metaKey && !e.code.startsWith("Meta")) ||
    (e.altKey && !e.code.startsWith("Alt"))
  );
}

/** Command (macOS): the browser sends no key-up for a key let go while it is down, so a held
 *  key would stay held in the game. True when everything held was let go for that. */
export function releaseForCommand(code: string): boolean {
  if (code !== "MetaLeft" && code !== "MetaRight") return false;
  const had = rpInput.held.size > 0;
  rpInput.held.clear();
  return had;
}
