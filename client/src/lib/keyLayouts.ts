// Keys placed by the person on Touchpad & keyboard (#1200): which keys, where and how large, upright
// and sideways apart, kept as named layouts and shared as a line of text. Places are whole percents
// of the area the keys may use, so a layout fits any phone or tablet.

import { HID_USAGE } from "./kbmInput";

export interface LayoutKey {
  /** The text on it. */
  label: string;
  /** What it holds down, in order: KeyboardEvent codes, or a mouse button (MOUSE_CODES). */
  press: string[];
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface KeyLayout {
  id: string;
  name: string;
  /** Phone held upright. */
  up: LayoutKey[];
  /** Held sideways. */
  side: LayoutKey[];
}

export type Way = "up" | "side";

/** Mouse buttons as a key presses them: MouseEvent.button. */
export const MOUSE_CODES: Readonly<Record<string, number>> = { MouseLeft: 0, MouseRight: 2 };
const MODIFIERS = ["ControlLeft", "ShiftLeft", "AltLeft", "MetaLeft"];

const MAX_KEYS = 80;
const MAX_TOGETHER = 5;
const MAX_LABEL = 14;
const MAX_NAME = 40;
export const MIN_SIZE = 6;
/** Keys snap to this many percent. */
export const GRID = 2;

const has = (o: object, k: string) => Object.prototype.hasOwnProperty.call(o, k);

export function knownCode(code: unknown): code is string {
  return typeof code === "string" && (MODIFIERS.includes(code) || has(MOUSE_CODES, code) || has(HID_USAGE, code));
}

const NAMES: Record<string, string> = {
  Escape: "Esc", ControlLeft: "Ctrl", ShiftLeft: "Shift", AltLeft: "Alt", MetaLeft: "Win", ArrowLeft: "←", ArrowUp: "↑",
  ArrowDown: "↓", ArrowRight: "→", Delete: "Del", Insert: "Ins", PageUp: "PgUp", PageDown: "PgDn", Backspace: "⌫", Enter: "Enter",
  Space: "Space", Minus: "-", Equal: "=", BracketLeft: "[", BracketRight: "]", Backslash: "\\", Semicolon: ";", Quote: "'",
  Backquote: "`", Comma: ",", Period: ".", Slash: "/",
};

/** What a US keyboard prints on the key. */
export function codeName(code: string): string {
  return NAMES[code] ?? code.replace(/^(Key|Digit)/, "");
}

/** The keys offered in the editor, as on a keyboard. */
export const PICK_CODES: readonly string[] = [
  ..."ABCDEFGHIJKLMNOPQRSTUVWXYZ".split("").map((c) => `Key${c}`),
  ..."1234567890".split("").map((c) => `Digit${c}`),
  "Space", "Enter", "Backspace", "Tab", "Escape", "Delete", "Insert", "Home", "End", "PageUp", "PageDown",
  "ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight",
  "Minus", "Equal", "BracketLeft", "BracketRight", "Backslash", "Semicolon", "Quote", "Backquote", "Comma", "Period", "Slash",
  ...Array.from({ length: 12 }, (_, i) => `F${i + 1}`),
  ...MODIFIERS,
].filter(knownCode);

const int = (v: unknown, lo: number, hi: number, or: number) =>
  typeof v === "number" && Number.isFinite(v) ? Math.max(lo, Math.min(hi, Math.round(v))) : or;

/** A key kept on the area, with its size first (a key dragged past the edge stops at it). */
export function placed(k: LayoutKey): LayoutKey {
  const w = int(k.w, MIN_SIZE, 100, 14);
  const h = int(k.h, MIN_SIZE, 100, 10);
  return { ...k, w, h, x: int(k.x, 0, 100 - w, 0), y: int(k.y, 0, 100 - h, 0) };
}

// No control characters, and nothing that turns text around: a shared layout's words are a stranger's.
const clean = (v: unknown, max: number) =>
  typeof v === "string" ? [...v.replace(/[\p{C}\p{Zl}\p{Zp}]/gu, "")].slice(0, max).join("").trim() : "";

function readKey(v: unknown): LayoutKey | null {
  if (!v || typeof v !== "object") return null;
  const k = v as Record<string, unknown>;
  const press = Array.isArray(k.press) ? [...new Set(k.press.filter(knownCode))].slice(0, MAX_TOGETHER) : [];
  if (!press.length) return null;
  return placed({
    label: clean(k.label, MAX_LABEL) || press.map(codeName).join("+"),
    press,
    x: k.x as number,
    y: k.y as number,
    w: k.w as number,
    h: k.h as number,
  });
}

const readKeys = (v: unknown) =>
  Array.isArray(v) ? v.slice(0, MAX_KEYS).map(readKey).filter((k): k is LayoutKey => k !== null) : [];

/** A layout from storage or from someone else: only what is known is kept. Null without a key. */
export function readLayout(v: unknown, id: string): KeyLayout | null {
  if (!v || typeof v !== "object") return null;
  const l = v as Record<string, unknown>;
  const up = readKeys(l.up);
  const side = readKeys(l.side);
  return up.length || side.length ? { id, name: clean(l.name, MAX_NAME), up, side } : null;
}

/** The keys for how the phone is held; the other way's when there are none of its own. */
export function keysFor(l: KeyLayout | null, way: Way): LayoutKey[] {
  if (!l) return [];
  const own = l[way];
  return own.length ? own : l[way === "up" ? "side" : "up"];
}

const TAG = "PS5KEYS1:";
/** Longer than any real layout; a pasted book is not read. */
const MAX_TEXT = 40_000;

/** A layout as one line of text, to send to someone. */
export function toText(l: KeyLayout): string {
  const bytes = new TextEncoder().encode(JSON.stringify({ name: l.name, up: l.up, side: l.side }));
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return TAG + btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/** A layout from text someone sent (other words around it are fine), or null. */
export function fromText(text: string, id: string): KeyLayout | null {
  if (text.length > MAX_TEXT) return null;
  const m = /PS5KEYS1:([A-Za-z0-9_\-\s]+)/.exec(text);
  if (!m) return null;
  // A message app may break the line, or the sender write on after it.
  for (const part of [m[1], m[1].split(/\s/)[0]]) {
    try {
      const raw = atob(part.replace(/\s+/g, "").replace(/-/g, "+").replace(/_/g, "/"));
      const json = new TextDecoder("utf-8", { fatal: true }).decode(Uint8Array.from(raw, (c) => c.charCodeAt(0)));
      return readLayout(JSON.parse(json), id);
    } catch {
      // The shorter part, or not one of ours.
    }
  }
  return null;
}

// ── ready-made ──

type Row = ReadonlyArray<readonly [string, number] | string>;

/** Rows of keys filling `box`; a pair gives a key its width against the others'. */
function rows(list: Row[], box: { x: number; y: number; w: number; h: number }): LayoutKey[] {
  const h = box.h / list.length;
  return list.flatMap((row, r) => {
    const cells = row.map((c) => (typeof c === "string" ? ([c, 1] as const) : c));
    const unit = box.w / cells.reduce((n, [, w]) => n + w, 0);
    let at = box.x;
    return cells.flatMap(([code, w]) => {
      const left = at;
      at += unit * w;
      if (!code) return [];
      const x = Math.round(left);
      const y = Math.round(box.y + r * h);
      return [{ label: codeName(code), press: [code], x, y, w: Math.max(MIN_SIZE, Math.round(at) - x), h: Math.max(MIN_SIZE, Math.round(box.y + (r + 1) * h) - y) }];
    });
  });
}

const WASD: Row[] = [["KeyQ", "KeyW", "KeyE"], ["KeyA", "KeyS", "KeyD"]];
const GAME_REST: Row[] = [["Escape", "Tab", "KeyR", "KeyF"], ["ShiftLeft", "ControlLeft", ["Space", 2]]];
const ARROWS: Row[] = [["", "ArrowUp", ""], ["ArrowLeft", "ArrowDown", "ArrowRight"]];
const MENU_REST: Row[] = [["Escape", "Enter"]];
const letters = (s: string) => s.split("").map((c) => `Key${c}`);
const FULL: Row[] = [
  "1234567890".split("").map((c) => `Digit${c}`),
  letters("QWERTYUIOP"),
  letters("ASDFGHJKL"),
  [["ShiftLeft", 1.5], ...letters("ZXCVBNM"), ["Backspace", 1.5]],
  [["ControlLeft", 1.5], ["AltLeft", 1.5], ["Space", 4], "Comma", "Period", ["Enter", 2]],
];
const clicks = (x: number, y: number, w: number, h: number): LayoutKey[] => [
  { label: "L", press: ["MouseLeft"], x, y, w, h },
  { label: "R", press: ["MouseRight"], x: x + w, y, w, h },
];

/** Ready-made layouts; their names are the app's words (KeyLayoutPanel). Editing one makes a copy. */
export const READY_MADE: readonly KeyLayout[] = [
  {
    id: "game",
    name: "",
    up: [...rows(WASD, { x: 0, y: 72, w: 56, h: 28 }), ...rows(GAME_REST, { x: 0, y: 48, w: 100, h: 22 }), ...clicks(60, 80, 20, 20)],
    side: [...rows(WASD, { x: 0, y: 56, w: 32, h: 44 }), ...rows(GAME_REST, { x: 0, y: 16, w: 32, h: 36 }), ...clicks(76, 64, 12, 36)],
  },
  {
    id: "menu",
    name: "",
    up: [...rows(ARROWS, { x: 0, y: 72, w: 60, h: 28 }), ...rows(MENU_REST, { x: 64, y: 84, w: 36, h: 16 })],
    side: [...rows(ARROWS, { x: 0, y: 52, w: 36, h: 48 }), ...rows(MENU_REST, { x: 72, y: 72, w: 28, h: 28 })],
  },
  { id: "full", name: "", up: rows(FULL, { x: 0, y: 55, w: 100, h: 45 }), side: rows(FULL, { x: 0, y: 40, w: 100, h: 60 }) },
];

// ── pressing ──

export interface PressSink {
  key: (code: string, down: boolean) => unknown;
  button: (button: number, down: boolean) => void;
}

/** What the fingers on the keys hold. Two keys may hold the same one (Ctrl+C and Ctrl+V): it goes
 *  up with the last. */
export class KeyHolder {
  private fingers = new Map<number, string[]>();
  private count = new Map<string, number>();
  private readonly sink: PressSink;
  constructor(sink: PressSink) {
    this.sink = sink;
  }
  private send(code: string, down: boolean) {
    const b = MOUSE_CODES[code];
    if (b === undefined) this.sink.key(code, down);
    else this.sink.button(b, down);
  }
  down(finger: number, press: readonly string[]) {
    this.up(finger);
    this.fingers.set(finger, [...press]);
    for (const c of press) {
      const n = this.count.get(c) ?? 0;
      this.count.set(c, n + 1);
      if (!n) this.send(c, true);
    }
  }
  up(finger: number) {
    const press = this.fingers.get(finger);
    if (!press) return;
    this.fingers.delete(finger);
    for (const c of press.reverse()) {
      const n = (this.count.get(c) ?? 1) - 1;
      if (n > 0) this.count.set(c, n);
      else {
        this.count.delete(c);
        this.send(c, false);
      }
    }
  }
  letGo() {
    for (const f of [...this.fingers.keys()]) this.up(f);
  }
}
