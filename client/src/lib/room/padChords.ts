// Room shortcuts on a controller (the same on every device and in PS5Upload Play): the TOUCHPAD
// button plus one more. TOUCHPAD + L1 turns the mic on or off, TOUCHPAD + R1 held is push to
// talk, TOUCHPAD + △ opens the chat. A controller with no touchpad uses its Back / View / Select
// button (Create here) as the TOUCHPAD key.
//
// The TOUCHPAD press alone still reaches the game, ~100 ms late: it is held back while this waits
// to see whether L1, R1 or △ follows. When one does, none of the chord's buttons reach the game
// (each is kept back until it is let go). Pure logic: the pad loops feed it their button bits.

import { PadButton } from "../remotePlayStream";

/** How long a TOUCHPAD press is held back to see whether a chord follows. */
export const CHORD_WAIT_MS = 100;
/** A TOUCHPAD tap shorter than the wait still reaches the game, for this long. */
export const CHORD_TAP_MS = 60;

const PARTS = PadButton.L1 | PadButton.R1 | PadButton.TRIANGLE;

export type ChordEvent = "mic" | "talk_down" | "talk_up" | "chat";

export interface ChordOut {
  /** The buttons that go to the game. */
  buttons: number;
  /** What happened on this read (in order). */
  events: ChordEvent[];
}

export class PadChords {
  /** When the key went down and is still being watched (null: up, or decided). */
  private pendingSince: number | null = null;
  /** The key is down and goes to the game (the wait ended with no chord). */
  private passed = false;
  /** A chord fired during this hold of the key: the key stays back until it is let go. */
  private chord = false;
  /** Chord buttons kept from the game until each is let go. */
  private heldBack = 0;
  /** A short tap: the key goes to the game until then. */
  private tapUntil = 0;
  private talking = false;
  private last = 0;
  private lastKey: number = PadButton.TOUCHPAD;

  /** `key`: the TOUCHPAD bit, or Create on a controller without a touchpad. `now` in ms. */
  update(buttons: number, now: number, key: number = PadButton.TOUCHPAD): ChordOut {
    const events: ChordEvent[] = [];
    // The key changed (another controller): start clean, nothing held back.
    if (key !== this.lastKey) {
      this.reset();
      this.lastKey = key;
    }
    const down = (buttons & key) !== 0;
    const wasDown = (this.last & key) !== 0;
    const pressed = buttons & ~this.last;
    if (down && !wasDown) {
      this.pendingSince = now;
      this.passed = false;
      this.chord = false;
    }
    if (down) {
      // L1 / R1 / △ pressed while the key is down: a chord (once each press).
      const part = pressed & PARTS;
      if (part) {
        this.chord = true;
        this.passed = false;
        this.pendingSince = null;
        this.heldBack |= part;
        if (part & PadButton.L1) events.push("mic");
        if (part & PadButton.TRIANGLE) events.push("chat");
        if (part & PadButton.R1 && !this.talking) {
          this.talking = true;
          events.push("talk_down");
        }
      }
      if (!this.chord && this.pendingSince != null && now - this.pendingSince >= CHORD_WAIT_MS) {
        this.pendingSince = null;
        this.passed = true;
      }
    } else if (wasDown) {
      // Let go while still waiting: a tap, which the game still gets (briefly).
      if (this.pendingSince != null && !this.chord) this.tapUntil = now + CHORD_TAP_MS;
      this.pendingSince = null;
      this.passed = false;
      this.chord = false;
    }
    // Push to talk ends when R1 is let go.
    if (this.talking && !(buttons & PadButton.R1)) {
      this.talking = false;
      events.push("talk_up");
    }
    this.heldBack &= buttons;
    let out = buttons & ~this.heldBack;
    if (down && !this.passed) out &= ~key;
    if (!down && now < this.tapUntil) out |= key;
    if (now >= this.tapUntil) this.tapUntil = 0;
    this.last = buttons;
    return { buttons: out, events };
  }

  /** Something is being waited on: the pad loop should read again soon. */
  get waiting(): boolean {
    return this.pendingSince != null || this.tapUntil !== 0;
  }

  reset(): void {
    this.pendingSince = null;
    this.passed = false;
    this.chord = false;
    this.heldBack = 0;
    this.tapUntil = 0;
    this.talking = false;
    this.last = 0;
  }
}

/** The chord key for the connected controllers: TOUCHPAD when one has a touchpad button
 *  (button 17 in the browser's standard layout), else Back / View / Select (Create here). */
export function chordKey(pads: ArrayLike<Gamepad | null>): number {
  const list = Array.from(pads).filter((g): g is Gamepad => !!g?.connected);
  if (!list.length || list.some((g) => g.buttons.length > 17)) return PadButton.TOUCHPAD;
  return PadButton.SHARE;
}

type Listener = (e: ChordEvent) => void;

/** Where the pad loops say a chord happened, and the room's views listen. */
export class ChordBus {
  private listeners = new Set<Listener>();
  on(fn: Listener): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }
  get listening(): boolean {
    return this.listeners.size > 0;
  }
  emit(e: ChordEvent): void {
    for (const l of this.listeners) l(e);
  }
}

/** Runs a pad read through the chords while someone listens (a room's view is up), and sends the
 *  events there; with nobody listening the pad is passed as it is (no delay). */
export function chordFilter(chords: PadChords, bus: ChordBus, buttons: number, now: number, key: number): number {
  if (!bus.listening) {
    chords.reset();
    return buttons;
  }
  const o = chords.update(buttons, now, key);
  for (const e of o.events) bus.emit(e);
  return o.buttons;
}
