// A real mouse and keyboard connected to a phone or tablet (Bluetooth, USB), used on the touchpad
// page (#1200): the mouse moves and clicks as a mouse rather than as a finger, and every key is
// the PS5's, held for as long as it is held.

import { HID_USAGE, MODIFIER_BITS } from "./kbmInput";

export interface MouseSink {
  move(dx: number, dy: number): void;
  /** MouseEvent.button numbering. */
  button(button: number, down: boolean): void;
  /** Pixels, as WheelEvent deltaY / deltaX. */
  scroll(dy: number, dx: number): void;
}

/** MouseEvent.buttons bit → MouseEvent.button. */
const BUTTONS: ReadonlyArray<readonly [number, number]> = [
  [1, 0],
  [2, 2],
  [4, 1],
  [8, 3],
  [16, 4],
];

/** The buttons held, told to `sink` as they change. */
export function mouseButtons(sink: Pick<MouseSink, "button">): { set: (bits: number) => void } {
  let held = 0;
  return {
    set: (bits) => {
      for (const [bit, button] of BUTTONS) if ((held ^ bits) & bit) sink.button(button, !!(bits & bit));
      held = bits;
    },
  };
}

/** A wheel turn in pixels, whatever unit it came in. */
export function wheelPx(delta: number, mode: number): number {
  return mode === 1 ? (delta * 100) / 3 : mode === 2 ? delta * 100 : delta;
}

export interface KeyLike {
  code: string;
  key: string;
  keyCode?: number;
  isComposing?: boolean;
}

/** The key a real keyboard pressed, or null: the on-screen keyboard's (no key position), one the
 *  PS5's keyboard doesn't have, or one that is writing text (`field`).
 *  `field`: "none" when no text box has the focus; "typing": the hidden box the phone's own
 *  keyboard types into, which a real keyboard may use too; "other": any other text box. */
export function hardwareKey(e: KeyLike, field: "none" | "typing" | "other", android: boolean): string | null {
  if (field === "other" || e.isComposing || e.keyCode === 229) return null;
  if (!HID_USAGE[e.code] && !MODIFIER_BITS[e.code]) return null;
  if (field === "none") return e.code;
  // Typing into the box: only Android's own keyboard says nothing of the key's place, and some
  // name these two.
  if (!android || e.code === "Enter" || e.code === "Backspace") return null;
  return e.code;
}

/** Which text box has the focus (hardwareKey). */
export function fieldFocused(el: Element | null): "none" | "typing" | "other" {
  if (!el) return "none";
  if (el.hasAttribute("data-rp-keys")) return "typing";
  if (el.tagName === "TEXTAREA" || (el as HTMLElement).isContentEditable) return "other";
  if (el.tagName !== "INPUT") return "none";
  return ["button", "checkbox", "radio", "range"].includes((el as HTMLInputElement).type) ? "none" : "other";
}

/** A real keyboard's keys go to `key` until the returned stop. `letGo` lifts every key held. */
export function takeHardwareKeys(
  key: (code: string, down: boolean) => void,
  android: boolean,
): { letGo: () => void; stop: () => void } {
  const held = new Set<string>();
  const down = (e: KeyboardEvent) => {
    const code = hardwareKey(e, fieldFocused(document.activeElement), android);
    if (!code) return;
    e.preventDefault();
    e.stopPropagation();
    if (held.has(code)) return; // a repeat: the PS5 repeats a held key by itself
    held.add(code);
    key(code, true);
  };
  const up = (e: KeyboardEvent) => {
    if (!held.delete(e.code)) return;
    e.preventDefault();
    e.stopPropagation();
    key(e.code, false);
  };
  const letGo = () => {
    for (const code of held) key(code, false);
    held.clear();
  };
  window.addEventListener("keydown", down, true);
  window.addEventListener("keyup", up, true);
  return {
    letGo,
    stop: () => {
      window.removeEventListener("keydown", down, true);
      window.removeEventListener("keyup", up, true);
      letGo();
    },
  };
}
