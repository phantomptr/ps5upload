// The PS button, the same way everywhere (the host's stream, a friend's page, the phone pad):
//
// - It always goes to the PS5 while the stream plays here and the page has the focus. The app
//   never uses it for itself (no menu, no leaving full screen), so it never does two things.
// - Held is held: the console reads a short press (the control center) and a long one (the home
//   screen) from how long the bit stays down, so it goes out as long as it is held.
// - A tap is never lost: a press goes out at least once and stays down at least PS_MIN_HOLD_MS,
//   however short the touch or click was (PressLatch).
// - Where a controller's own home button never reaches the page (Windows takes the Xbox button
//   for its Game Bar; a game launcher takes it while it runs), the page has a PS button of its own,
//   the keyboard has H, and Create + Options together can send it (off unless turned on).

// The bits as remotePlayStream.ts PadButton numbers them (that file uses this one, so they are
// written out here; psButton.test.ts checks they match).
const PS = 32768;
const SHARE = 8192;
const OPTIONS = 4096;

/** The shortest press the console is sent: a quicker tap is held this long. */
export const PS_MIN_HOLD_MS = 100;
/** Held about this long, PS is a long press on the PS5 (the home screen). */
export const PS_LONG_PRESS_MS = 1200;
/** The button's name on screen (the same in every language, as on the controller). */
export const PS_GLYPH = "PS";

/** Keeps `bit` down until it has been sent once and for at least `minMs`, so a press and release
 *  between two sends (or a tap too short for the console to see) still reaches it. */
export class PressLatch {
  private since: number | null = null;
  /** Let go while kept down: the press is being held out to its shortest length. */
  private kept = false;

  constructor(
    private readonly bit: number = PS,
    private readonly minMs: number = PS_MIN_HOLD_MS,
  ) {}

  /** The buttons to send now, and in how many ms to send again (when a kept press ends, or at
   *  once after the release that comes before a second press). */
  apply(buttons: number, now: number): { buttons: number; again: number | null } {
    if (buttons & this.bit) {
      if (this.kept) {
        // Pressed again while the last tap was still held out: let that one go first, or the
        // two would reach the console as one press.
        this.since = null;
        this.kept = false;
        return { buttons: buttons & ~this.bit, again: 0 };
      }
      if (this.since === null) this.since = now;
      return { buttons, again: null };
    }
    if (this.since === null) return { buttons, again: null };
    const left = this.since + this.minMs - now;
    if (left > 0) {
      this.kept = true;
      return { buttons: buttons | this.bit, again: left };
    }
    this.since = null;
    this.kept = false;
    return { buttons, again: null };
  }

  /** Let go at once (the pad goes neutral: hidden page, lost focus, stream stopped). */
  reset(): void {
    this.since = null;
    this.kept = false;
  }
}

/** Create + Options held together, sent as PS instead (both are taken while they are). */
export const PS_COMBO = SHARE | OPTIONS;

/** `buttons` with Create + Options held together sent as PS, when `on`. */
export function comboToPs(buttons: number, on: boolean): number {
  if (!on || (buttons & PS_COMBO) !== PS_COMBO) return buttons;
  return (buttons & ~PS_COMBO) | PS;
}

/** A controller whose home button the system may take before the page sees it: an Xbox pad (or
 *  one that says it is, as launchers' virtual pads do) on Windows. */
export function homeMayBeTaken(id: string, platform: string): boolean {
  if (!/win/i.test(platform)) return false;
  return /xinput|xbox|045e|steam/i.test(id);
}

/** The platform as the browser names it ("" when unknown). */
export function platformName(): string {
  if (typeof navigator === "undefined") return "";
  const n = navigator as Navigator & { userAgentData?: { platform?: string } };
  return n.userAgentData?.platform || n.platform || "";
}
