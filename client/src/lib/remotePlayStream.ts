// Remote Play in the app: one stream from the engine's /api/ps5/rp/ws, decoded with WebCodecs.
//
// The engine runs the session with the console (ps5upload_core::rp_stream)
// and relays it over a WebSocket: binary records out ([kind][payload]: 0 video header, 1 video
// access unit, 3 audio header, 4 audio frame, 6 haptics, 7 video access unit after the engine's
// u64 BE µs time it had it whole — sent only because this page asks with "timing": an older
// engine sends 1), JSON status lines out, pad state in. This file
// turns that into pixels on a canvas, sound, and input; the screen only drives it.

import { isPasscode } from "./passcode";
import { friendsRecentlyConfirmed } from "./friendsGuard";
import { DEFAULT_PICTURE, PADDED_STRIDE_ALIGN, PicturePass, PlaneReader, chromaBlank, paddingChangesStride, cropRect, debands, eased, isPlaneFormat, needsPass, sharpens, upscaleSize, upscales, workOf, type PictureTools } from "./rpPicture";
import { isLinuxDesktop } from "./platform";
import { gstDecoderFor, gstHardwareFor, linuxCompositingOff, linuxVideoProbe } from "./linuxGraphics";
import { decoderStarting, linuxSoftwareVideo, noteHardwarePicture, withDecoderStart, type DecoderStart } from "./videoDecoderGuard";
import { isTauriEnv } from "./tauriEnv";
import { HdrPresenter, hdrSupport, isHdrFrame, pickCodec, supportedHevcMain10, type CodecPref, type StreamCodec } from "./rpHdr";
import type { MotionReading } from "./motion";
import type { DualSenseSink } from "./dualSense";
import { getEngineUrl } from "../state/engine";
import { log } from "../state/logs";
import { hevcCodecString, spsVisibleRect, visibleFix, type VisibleRect } from "./rpSps";
import { safeGetItem, safeRemoveItem, safeSetItem } from "./safeStorage";
import { Pace, paceKey, rememberedWork, rememberWork, tooLong, type Work } from "./rpPace";
import type { Network } from "./rpNetwork";
import { ClockSync, inputEstimate, LatencyStages, percentile, stagesLogText, type StageSummary } from "./rpLatency";
import { decoderVerdict, FED_RECENT_MS, MAX_REBUILDS } from "./rpDecoderWatch";
import type { RpKeyboardMsg, RpKeyboardSend } from "./rpKeyboard";
import { parseSnapshotRequest, takeSnapshot } from "./rpSnapshot";
import { OpusPipe } from "./rpAudioPipe";
import { wasmOpusCodecs } from "./rpOpusWasm";
import { SoundSchedule } from "./rpSoundSchedule";
import { relayoutElement, watchRestore } from "./repaintOnRestore";
import { probeWebgl2 } from "./mediaProbe";
import {
  decodeFactsLine,
  decodeOverBudget,
  frameBudgetMs,
  probeFacts,
  softwareDecodeReason,
  type DecodeFacts,
  type SoftwareDecode,
} from "./softwareDecode";
// A file of the app's own: the apps' Content-Security-Policy refuses a worklet from a blob: URL.
import audioWorkletUrl from "./rpAudioWorklet.js?url&no-inline";

/** Button bits, as the console numbers them. */
export const PadButton = {
  CROSS: 1,
  CIRCLE: 2,
  SQUARE: 4,
  TRIANGLE: 8,
  LEFT: 16,
  RIGHT: 32,
  UP: 64,
  DOWN: 128,
  L1: 256,
  R1: 512,
  L3: 1024,
  R3: 2048,
  OPTIONS: 4096,
  SHARE: 8192,
  TOUCHPAD: 16384,
  PS: 32768,
} as const;

export interface PadState {
  buttons: number;
  l2: number;
  r2: number;
  lx: number;
  ly: number;
  rx: number;
  ry: number;
  /** One finger on the touchpad, in its 1920×942 space, or none. */
  touch?: [number, number] | null;
  /** A phone's motion sensors in the controller's axes (lib/motion.ts), or none. */
  motion?: MotionReading | null;
  /** The buttons the game's turbo is pressing above 10 a second: the engine holds them about a
   *  frame instead of three (rp_stream/pad_pace.rs, lib/gameControls.ts). */
  turbo?: number;
}

export const IDLE_PAD: PadState = { buttons: 0, l2: 0, r2: 0, lx: 0, ly: 0, rx: 0, ry: 0 };

/** The touchpad point for a position on the picture (fractions 0-1 across and down). */
export function touchAt(fx: number, fy: number): [number, number] {
  const c = (v: number) => Math.max(0, Math.min(1, v));
  return [Math.round(c(fx) * 1919), Math.round(c(fy) * 941)];
}

/** What a key does: a button, a stick direction, a trigger, or a touchpad swipe (lib/padSwipe.ts). */
export type KeyAction =
  | { button: number }
  | { stick: "lx" | "ly" | "rx" | "ry"; dir: -1 | 1 }
  | { trigger: "l2" | "r2" }
  | { swipe: "up" | "down" | "left" | "right" };

/** The default keyboard map (KeyboardEvent.code → action). */
export const DEFAULT_KEYMAP: Record<string, KeyAction> = {
  ArrowUp: { button: PadButton.UP },
  ArrowDown: { button: PadButton.DOWN },
  ArrowLeft: { button: PadButton.LEFT },
  ArrowRight: { button: PadButton.RIGHT },
  Enter: { button: PadButton.CROSS },
  Space: { button: PadButton.CROSS },
  Backspace: { button: PadButton.CIRCLE },
  Escape: { button: PadButton.CIRCLE },
  KeyQ: { button: PadButton.SQUARE },
  KeyE: { button: PadButton.TRIANGLE },
  KeyZ: { button: PadButton.L1 },
  KeyC: { button: PadButton.R1 },
  Digit1: { trigger: "l2" },
  Digit3: { trigger: "r2" },
  KeyF: { button: PadButton.L3 },
  KeyG: { button: PadButton.R3 },
  Tab: { button: PadButton.OPTIONS },
  Backquote: { button: PadButton.SHARE },
  KeyH: { button: PadButton.PS },
  KeyT: { button: PadButton.TOUCHPAD },
  KeyW: { stick: "ly", dir: -1 },
  KeyS: { stick: "ly", dir: 1 },
  KeyA: { stick: "lx", dir: -1 },
  KeyD: { stick: "lx", dir: 1 },
  KeyI: { stick: "ry", dir: -1 },
  KeyK: { stick: "ry", dir: 1 },
  KeyJ: { stick: "rx", dir: -1 },
  KeyL: { stick: "rx", dir: 1 },
};

/** The actions a key can be set to, in the order the remap list shows them. */
export const PAD_ACTIONS: ReadonlyArray<{ id: string; label: string; action: KeyAction }> = [
  { id: "up", label: "D-pad up", action: { button: PadButton.UP } },
  { id: "down", label: "D-pad down", action: { button: PadButton.DOWN } },
  { id: "left", label: "D-pad left", action: { button: PadButton.LEFT } },
  { id: "right", label: "D-pad right", action: { button: PadButton.RIGHT } },
  { id: "cross", label: "✕", action: { button: PadButton.CROSS } },
  { id: "circle", label: "○", action: { button: PadButton.CIRCLE } },
  { id: "square", label: "□", action: { button: PadButton.SQUARE } },
  { id: "triangle", label: "△", action: { button: PadButton.TRIANGLE } },
  { id: "l1", label: "L1", action: { button: PadButton.L1 } },
  { id: "r1", label: "R1", action: { button: PadButton.R1 } },
  { id: "l2", label: "L2", action: { trigger: "l2" } },
  { id: "r2", label: "R2", action: { trigger: "r2" } },
  { id: "l3", label: "L3", action: { button: PadButton.L3 } },
  { id: "r3", label: "R3", action: { button: PadButton.R3 } },
  { id: "options", label: "Options", action: { button: PadButton.OPTIONS } },
  { id: "create", label: "Create", action: { button: PadButton.SHARE } },
  { id: "ps", label: "PS button", action: { button: PadButton.PS } },
  { id: "touchpad", label: "Touchpad press", action: { button: PadButton.TOUCHPAD } },
  { id: "swipe_up", label: "Touchpad swipe up", action: { swipe: "up" } },
  { id: "swipe_down", label: "Touchpad swipe down", action: { swipe: "down" } },
  { id: "swipe_left", label: "Touchpad swipe left", action: { swipe: "left" } },
  { id: "swipe_right", label: "Touchpad swipe right", action: { swipe: "right" } },
  { id: "ls_up", label: "Left stick up", action: { stick: "ly", dir: -1 } },
  { id: "ls_down", label: "Left stick down", action: { stick: "ly", dir: 1 } },
  { id: "ls_left", label: "Left stick left", action: { stick: "lx", dir: -1 } },
  { id: "ls_right", label: "Left stick right", action: { stick: "lx", dir: 1 } },
  { id: "rs_up", label: "Right stick up", action: { stick: "ry", dir: -1 } },
  { id: "rs_down", label: "Right stick down", action: { stick: "ry", dir: 1 } },
  { id: "rs_left", label: "Right stick left", action: { stick: "rx", dir: -1 } },
  { id: "rs_right", label: "Right stick right", action: { stick: "rx", dir: 1 } },
];

const sameAction = (a: KeyAction, b: KeyAction) => JSON.stringify(a) === JSON.stringify(b);

/** The keys bound to an action. */
export function keysFor(keymap: Record<string, KeyAction>, action: KeyAction): string[] {
  return Object.entries(keymap)
    .filter(([, a]) => sameAction(a, action))
    .map(([k]) => k);
}

/** `keymap` with `code` as the one key for `action` (taken off whatever it did before). */
export function rebind(keymap: Record<string, KeyAction>, action: KeyAction, code: string): Record<string, KeyAction> {
  const next: Record<string, KeyAction> = {};
  for (const [k, a] of Object.entries(keymap)) {
    if (k !== code && !sameAction(a, action)) next[k] = a;
  }
  next[code] = action;
  return next;
}

const KEYMAP_KEY = "ps5upload.rp_keymap.v1";

/** The keyboard map in use on this device (the default until changed). */
export function loadKeymap(): Record<string, KeyAction> {
  try {
    const raw = safeGetItem(KEYMAP_KEY);
    const v = raw ? (JSON.parse(raw) as Record<string, KeyAction>) : null;
    return v && typeof v === "object" && Object.keys(v).length ? v : DEFAULT_KEYMAP;
  } catch {
    return DEFAULT_KEYMAP;
  }
}

export function saveKeymap(keymap: Record<string, KeyAction> | null): void {
  if (keymap) safeSetItem(KEYMAP_KEY, JSON.stringify(keymap));
  else safeRemoveItem(KEYMAP_KEY);
}

const clampAxis = (v: number) => Math.max(-32768, Math.min(32767, Math.round(v)));

/** The pad the held keys amount to. */
export function padFromKeys(held: Iterable<string>, keymap: Record<string, KeyAction> = DEFAULT_KEYMAP): PadState {
  const p = { ...IDLE_PAD };
  for (const code of held) {
    const a = keymap[code];
    if (!a) continue;
    if ("button" in a) p.buttons |= a.button;
    else if ("stick" in a) p[a.stick] = clampAxis(p[a.stick] + a.dir * 32767);
    else if ("trigger" in a) p[a.trigger] = 255;
    // A swipe takes time: swipesFromKeys.
  }
  return p;
}

/** The touchpad swipes the held keys ask for. */
export function swipesFromKeys(
  held: Iterable<string>,
  keymap: Record<string, KeyAction> = DEFAULT_KEYMAP,
): Array<"up" | "down" | "left" | "right"> {
  const out: Array<"up" | "down" | "left" | "right"> = [];
  for (const code of held) {
    const a = keymap[code];
    if (a && "swipe" in a) out.push(a.swipe);
  }
  return out;
}

/** Gamepad API "standard" mapping, button index → pad bit (6/7 are the analog triggers; 17 is
 *  the touchpad click Chrome adds for PlayStation pads). */
export const STANDARD_BUTTON_BITS: readonly number[] = [
  PadButton.CROSS, PadButton.CIRCLE, PadButton.SQUARE, PadButton.TRIANGLE, PadButton.L1, PadButton.R1, 0, 0,
  PadButton.SHARE, PadButton.OPTIONS, PadButton.L3, PadButton.R3, PadButton.UP, PadButton.DOWN, PadButton.LEFT,
  PadButton.RIGHT, PadButton.PS, PadButton.TOUCHPAD,
];

/** Where one control of the console's pad comes from on a controller: a button (by index), or
 *  half of an axis (index, the direction it moves when pressed, and where it rests: -1 for a
 *  trigger reported as an axis that rests at one end). */
export type PadSource = { b: number } | { a: number; d: 1 | -1; rest?: number } | HatSource;

/** A d-pad reported as one axis (non-standard pads in Chromium and Firefox): 8 positions in
 *  sevenths from -1 (up) clockwise to 1 (up left), resting outside -1..1 (9/7). `at`: the position,
 *  0-7, this source means; its two neighbours (the diagonals) count too. */
export interface HatSource {
  h: number;
  at: number;
}

/** Up, right, down and left on a hat. */
export const HAT_UP = 0;
export const HAT_RIGHT = 2;
export const HAT_DOWN = 4;
export const HAT_LEFT = 6;

/** Where a hat axis's reading is, 0-7, or null at rest. */
export function hatPosition(v: number): number | null {
  if (!(Math.abs(v) <= 1.01)) return null;
  return Math.round((v + 1) * 3.5) % 8;
}

/** A stick axis: the controller's axis index, inverted when it reads the other way round. `hat`:
 *  the axis is a hat (a Joy-Con held sideways has its d-pad as the stick), read as its x or y. */
export interface PadAxis {
  a: number;
  inv?: boolean;
  hat?: "x" | "y";
}

const HAT_X = [0, 1, 1, 1, 0, -1, -1, -1];
const HAT_Y = [-1, -1, 0, 1, 1, 1, 0, -1];

/** A stick axis's reading on `g`, -1..1. */
export function axisValue(g: Gamepad, ax: PadAxis): number {
  const v = g.axes[ax.a] ?? 0;
  if (ax.hat) {
    const at = hatPosition(v);
    return at === null ? 0 : (ax.hat === "x" ? HAT_X : HAT_Y)[at];
  }
  return ax.inv ? -v : v;
}

/** How a controller's buttons and axes become the console's pad. Several sources may drive one
 *  button (an extra back button set to ✕ as well, say). */
export interface PadProfile {
  buttons: Array<[bit: number, src: PadSource]>;
  l2: PadSource | null;
  r2: PadSource | null;
  lx: PadAxis | null;
  ly: PadAxis | null;
  rx: PadAxis | null;
  ry: PadAxis | null;
}

/** The browser's "standard" layout (W3C Gamepad standard mapping). */
export const STANDARD_PROFILE: PadProfile = {
  buttons: STANDARD_BUTTON_BITS.flatMap((bit, i): Array<[number, PadSource]> => (bit ? [[bit, { b: i }]] : [])),
  l2: { b: 6 },
  r2: { b: 7 },
  lx: { a: 0 },
  ly: { a: 1 },
  rx: { a: 2 },
  ry: { a: 3 },
};

/** How far (0-1) a source is pressed on `g`. `analog`: read for a trigger, where a button's
 *  value is how far it is pulled. Browsers set `pressed` on an analog trigger from about a tenth
 *  of the way (Chromium at 30/255), so taken as all the way it made every pull a full one; a
 *  button that says pressed with no value (a digital one some browsers report so) is all the way. */
export function sourceValue(g: Gamepad, src: PadSource, analog = false): number {
  if ("b" in src) {
    const b = g.buttons[src.b];
    if (!b) return 0;
    if (analog && b.value > 0) return Math.min(1, b.value);
    return Math.max(b.pressed ? 1 : 0, b.value);
  }
  if ("h" in src) {
    const at = hatPosition(g.axes[src.h] ?? 9);
    if (at === null) return 0;
    const off = (at - src.at + 8) % 8;
    return off === 0 || off === 1 || off === 7 ? 1 : 0;
  }
  const v = g.axes[src.a];
  if (v === undefined) return 0;
  const rest = src.rest ?? 0;
  return Math.min(1, Math.max(0, (v - rest) / (src.d - rest)));
}

/** A controller the browser lays out the standard way, or one it does not recognize: then the
 *  standard order is the best guess (most controllers follow it), until it is mapped. A guess is
 *  known as one ([`isGuessedProfile`]): its right stick is checked for an axis that is no stick
 *  ([`stickAxisAtRest`]). */
export function guessProfile(g: Gamepad): PadProfile {
  if (g.mapping === "standard") return STANDARD_PROFILE;
  const known = hatGuesses.get(g.id);
  if (known) return known;
  // Only a hat at rest reads outside -1..1: one seen once is that pad's for this run.
  const hat = g.axes.findIndex((v) => Math.abs(v) > 1.05);
  if (hat < 0) return GUESSED_PROFILE;
  const prof: PadProfile = {
    ...STANDARD_PROFILE,
    buttons: [
      ...STANDARD_PROFILE.buttons,
      [PadButton.UP, { h: hat, at: HAT_UP }],
      [PadButton.RIGHT, { h: hat, at: HAT_RIGHT }],
      [PadButton.DOWN, { h: hat, at: HAT_DOWN }],
      [PadButton.LEFT, { h: hat, at: HAT_LEFT }],
    ],
  };
  guessed.add(prof);
  hatGuesses.set(g.id, prof);
  return prof;
}

/** The standard order as a guess, for a controller the browser did not lay out. */
const GUESSED_PROFILE: PadProfile = { ...STANDARD_PROFILE };

/** The profiles that are guesses. Kept beside them, not in them: a mapping saved from one is the
 *  player's own and no guess. */
const guessed = new WeakSet<PadProfile>([GUESSED_PROFILE]);

/** `prof` is the standard order taken as a guess, not a layout anything vouches for. */
export function isGuessedProfile(prof: PadProfile): boolean {
  return guessed.has(prof);
}

/** The usual layout plus a hat d-pad, per controller seen with one. */
const hatGuesses = new Map<string, PadProfile>();

/** An axis this far out is at its end. */
const AXIS_END = 0.98;
/** Held at an end this long without ever having come back to the middle: it rests there. */
export const AXIS_END_REST_MS = 2000;
/** Within this of the middle, for this long, after moving: a stick let go. */
const AXIS_MIDDLE = 0.3;
export const AXIS_MIDDLE_MS = 300;
/** Not read for this long (the stream was not on show): what it was doing before does not count. */
const AXIS_READ_GAP_MS = 500;

interface AxisRest {
  /** When it was last read. */
  seenAt: number;
  /** Since when it has been at an end without a break. */
  endAt: number | null;
  /** Since when it has been in the middle, after moving. */
  middleAt: number | null;
  moved: boolean;
  /** It came back to the middle by itself: a stick, for as long as it is connected. */
  stick: boolean;
  /** It rests at an end: read as centered. */
  rests: boolean;
}

/** What is known of each guessed axis, by controller (index and id) and axis. */
const axisRests = new Map<string, AxisRest>();

const restKey = (g: Gamepad, a: number) => `${g.index}|${g.id}|${a}`;

/**
 * An axis of a guessed layout that is taken for a stick: `v` while it behaves like one, 0 once it
 * shows it rests at an end. A stick rests in the middle; an analog trigger reported as an axis
 * rests at -1 (or 1). Guessed in the standard order, a controller whose third or fourth axis is a
 * trigger (or some other device the browser lists as a controller, with an axis parked at an end)
 * would hold the right stick all the way over for good: the camera turns and never stops, and
 * with several controllers the one pushed furthest wins, so the real one cannot stop it. So an
 * axis that stays at an end for [`AXIS_END_REST_MS`] before it has ever come back to the middle
 * and stayed is read as centered, until it does come back to the middle and stay (a stick let
 * go). One that has done that once is a stick from then on, however long it is held over.
 */
export function stickAxisAtRest(g: Gamepad, a: number, v: number, now: number): number {
  const key = restKey(g, a);
  let s = axisRests.get(key);
  if (!s) {
    s = { seenAt: now, endAt: null, middleAt: null, moved: false, stick: false, rests: false };
    axisRests.set(key, s);
  }
  if (now - s.seenAt > AXIS_READ_GAP_MS) {
    s.endAt = null;
    s.middleAt = null;
  }
  s.seenAt = now;
  const mag = Math.abs(v);
  if (mag >= AXIS_END) {
    s.moved = true;
    s.middleAt = null;
    if (!s.stick) {
      s.endAt ??= now;
      if (now - s.endAt >= AXIS_END_REST_MS) s.rests = true;
    }
  } else {
    s.endAt = null;
    if (mag >= AXIS_MIDDLE) {
      s.moved = true;
      s.middleAt = null;
    } else if (s.moved) {
      s.middleAt ??= now;
      if (now - s.middleAt >= AXIS_MIDDLE_MS) {
        // Out of a rest at an end it gets another look; otherwise it has shown it is a stick.
        if (s.rests) s.rests = false;
        else s.stick = true;
        s.moved = false;
        s.middleAt = null;
      }
    }
  }
  return s.rests ? 0 : v;
}

/** A stick axis has moved once its readings are this far apart (about the usual dead zone: a
 *  resting axis's jitter is far smaller, and a stick pushed at all goes past it at once). */
const AXIS_MOVED = 0.1;

interface AxisSpan {
  min: number;
  max: number;
  moved: boolean;
  /** Left out of the last read while at an end (several controllers, never moved). */
  heldBack: boolean;
}

/** The readings each stick axis has given since its controller was first read, by controller
 *  (index and id) and axis. */
const axisSpans = new Map<string, AxisSpan>();

/**
 * Whether stick axis `a` of `g` has moved since the controller was first read. With several
 * controllers the stick pushed furthest wins, so one axis that sits still away from the middle
 * (a wheel's pedal or a throttle at its end, a flight stick's lever, a virtual controller's
 * axis) held the stick over for good and the controller in the player's hands could not bring it
 * back. Such an axis has never moved; a stick in use has, from its first push. So while several
 * controllers are read, an axis counts only once it has moved (`several`), in any layout and for
 * both sticks. One controller alone is read as it always was.
 */
function stickAxisMoved(g: Gamepad, a: number, several: boolean): boolean {
  const v = g.axes[a];
  if (v === undefined || !Number.isFinite(v)) return true;
  const key = restKey(g, a);
  let s = axisSpans.get(key);
  if (!s) {
    s = { min: v, max: v, moved: false, heldBack: false };
    axisSpans.set(key, s);
  }
  if (!s.moved) {
    s.min = Math.min(s.min, v);
    s.max = Math.max(s.max, v);
    s.moved = s.max - s.min > AXIS_MOVED;
  }
  s.heldBack = several && !s.moved && Math.abs(v) >= AXIS_END;
  return s.moved;
}

/** The axes of `g` read as centered for resting at an end (see [`stickAxisAtRest`] and
 *  [`stickAxisMoved`]). */
export function axesAtRestEnd(g: Gamepad): number[] {
  const out: number[] = [];
  for (let a = 0; a < (g.axes?.length ?? 0); a++) {
    const key = restKey(g, a);
    if (axisRests.get(key)?.rests || axisSpans.get(key)?.heldBack) out.push(a);
  }
  return out;
}

/** For tests: forget what every axis showed. */
export function resetAxisRests(): void {
  axisRests.clear();
  axisSpans.clear();
}

/** A controller's own stick dead zones, 0-1 of the way out (0: the usual small one). For a worn
 *  stick that drifts: one resting at 80% plays as centered with 0.85. */
export interface StickDeadzones {
  left: number;
  right: number;
}

/** The largest dead zone kept: past it, a stick could not reach anything but full. */
export const MAX_STICK_DEADZONE = 0.95;

/** The usual dead zone, on each axis: a controller's own zone is never smaller. */
export const USUAL_STICK_DEADZONE = 0.08;

/** A stick through a round dead zone `dz` (0-1): inside it reads centered; outside, the rest of
 *  the way is stretched back in the same direction, so the edge is still all the way and a small
 *  push past the zone is a small move, not a jump. Not clamped: a square gate's corner or a hat's
 *  diagonal goes past 1 and is clamped on each axis by the caller, so it stays full on both. */
export function stickDeadzone(x: number, y: number, dz: number): [number, number] {
  const mag = Math.hypot(x, y);
  if (!(dz > 0)) return [x, y];
  if (mag <= dz) return [0, 0];
  const k = (mag - dz) / (1 - dz) / mag;
  return [x * k, y * k];
}

/** The pad the connected controllers amount to (all of them, merged), each read through its
 *  profile, and its own stick dead zones when it has them. */
export function padFromGamepads(
  pads: ReadonlyArray<Gamepad | null>,
  profileOf: (g: Gamepad) => PadProfile = guessProfile,
  deadzonesOf: (g: Gamepad) => StickDeadzones | null = () => null,
  now: number = globalThis.performance?.now?.() ?? Date.now(),
): PadState {
  const p = { ...IDLE_PAD };
  const axis = (v: number) => (Math.abs(v) < USUAL_STICK_DEADZONE ? 0 : clampAxis(v * 32767));
  // Several pads: the stick pushed furthest wins, so a resting pad does not cancel another.
  const pick = (cur: number, v: number) => (Math.abs(v) > Math.abs(cur) ? v : cur);
  // And an axis of theirs that has never moved is not a stick in use (stickAxisMoved).
  const several = pads.reduce((n, g) => n + (g?.connected ? 1 : 0), 0) > 1;
  // `checked`: a guessed layout's right stick, whose axes may be no stick at all (stickAxisAtRest).
  const read = (g: Gamepad, ax: PadAxis | null, checked: boolean) => {
    if (!ax) return 0;
    const raw = axisValue(g, ax);
    const v = checked && !ax.hat ? stickAxisAtRest(g, ax.a, raw, now) : raw;
    return !ax.hat && !stickAxisMoved(g, ax.a, several) && several ? 0 : v;
  };
  const stick = (g: Gamepad, ax: PadAxis | null, ay: PadAxis | null, dz: number, checked = false): [number, number] => {
    const x = read(g, ax, checked);
    const y = read(g, ay, checked);
    if (!(dz > 0)) return [axis(x), axis(y)];
    const [dx, dy] = stickDeadzone(x, y, Math.min(Math.max(dz, USUAL_STICK_DEADZONE), MAX_STICK_DEADZONE));
    return [clampAxis(dx * 32767), clampAxis(dy * 32767)];
  };
  for (const g of pads) {
    if (!g || !g.connected) continue;
    const prof = profileOf(g);
    const dz = deadzonesOf(g);
    for (const [bit, src] of prof.buttons) if (sourceValue(g, src) > 0.5) p.buttons |= bit;
    if (prof.l2) p.l2 = Math.max(p.l2, Math.round(sourceValue(g, prof.l2, true) * 255));
    if (prof.r2) p.r2 = Math.max(p.r2, Math.round(sourceValue(g, prof.r2, true) * 255));
    const [lx, ly] = stick(g, prof.lx, prof.ly, dz?.left ?? 0);
    const [rx, ry] = stick(g, prof.rx, prof.ry, dz?.right ?? 0, isGuessedProfile(prof));
    p.lx = pick(p.lx, lx);
    p.ly = pick(p.ly, ly);
    p.rx = pick(p.rx, rx);
    p.ry = pick(p.ry, ry);
  }
  return p;
}

export function mergePads(a: PadState, b: PadState): PadState {
  return {
    buttons: a.buttons | b.buttons,
    l2: Math.max(a.l2, b.l2),
    r2: Math.max(a.r2, b.r2),
    lx: clampAxis(a.lx + b.lx),
    ly: clampAxis(a.ly + b.ly),
    rx: clampAxis(a.rx + b.rx),
    ry: clampAxis(a.ry + b.ry),
    touch: a.touch ?? b.touch ?? null,
    motion: a.motion ?? b.motion ?? null,
  };
}

/** Play the console's rumble on every controller that can (Gamepad API "dual-rumble").
 *  Each message is the current level, so it is played for a while and replaced by the next;
 *  zero stops it. */
export function playRumble(
  pads: ReadonlyArray<Gamepad | null>,
  strong: number,
  weak: number,
  /** The browser's own list: the app's controller readers (lib/nativePad.ts) have no motors, and
   *  the browser may see the same controller and be able to shake it. */
  browserPads: () => ReadonlyArray<Gamepad | null> = () => globalThis.navigator?.getGamepads?.() ?? [],
): number {
  let played = 0;
  for (const g of pads.some(vibrationActuator) ? pads : browserPads()) {
    const act = vibrationActuator(g);
    if (!act) continue;
    played++;
    if (strong === 0 && weak === 0) {
      void act.reset?.();
      continue;
    }
    void act.playEffect?.("dual-rumble", {
      duration: 1000,
      strongMagnitude: strong / 255,
      weakMagnitude: weak / 255,
    });
  }
  return played;
}

/** A rumble level is played again this often while it holds (each play lasts a second). */
export const RUMBLE_HOLD_MS = 800;

/** A pad's vibration actuator, if the browser gives it one. */
function vibrationActuator(g: Gamepad | null): GamepadHapticActuator | null | undefined {
  return (g as (Gamepad & { vibrationActuator?: GamepadHapticActuator | null }) | null)?.vibrationActuator;
}

/** Where one rumble level went: written to the DualSense by the app ("hid"), played through the
 *  browser's vibration ("browser"), or nowhere ("none"). */
export type RumblePath = "hid" | "browser" | "none";

/** Play a rumble level (#1009). In DualSense mode the app writes it to the pad over HID: the
 *  browser's vibration cannot reach a pad the app holds open, and some systems' web views never
 *  vibrate a DualSense. When the app has no pad to write to, and for every other controller, the
 *  browser's vibration plays it. */
export async function sendRumble(
  sink: { rumble?(strong: number, weak: number): Promise<boolean> } | undefined,
  pads: ReadonlyArray<Gamepad | null>,
  strong: number,
  weak: number,
  browserPads?: () => ReadonlyArray<Gamepad | null>,
): Promise<RumblePath> {
  if (sink?.rumble) {
    const ok = await sink.rumble(strong, weak).catch(() => false);
    if (ok) return "hid";
  }
  return playRumble(pads, strong, weak, browserPads) > 0 ? "browser" : "none";
}

/** The pads seen and how many of them have a vibration actuator, for the log and the report. */
export function rumblePads(pads: ReadonlyArray<Gamepad | null>): { pads: number; actuators: number; names: string } {
  const real = pads.filter((g): g is Gamepad => !!g);
  const names = real
    .map((g) => `${(g.id || "?").slice(0, 60)}${vibrationActuator(g) ? "" : " (no vibration)"}`)
    .join("; ");
  return { pads: real.length, actuators: real.filter((g) => !!vibrationActuator(g)).length, names };
}

export { avcCodecString, isKeyframe, supportedHevc } from "./rpCodec";
import { avcCodecString, isKeyframe, noPictureStep, supportedHevc } from "./rpCodec";
import { avcDescription, lengthPrefixed } from "./fmp4";
import { AndroidVideoDecoder, FORCE_KEY, PictureWindow, androidDecodesAvc, deviceChunk, type DeviceReport } from "./androidVideo";
import { AS_IT_CAME, DeviceVideoMeter, deviceHasShots, deviceHasTools, devicePlan, deviceShot, deviceVideoLine, sendPlan, type DevicePlan } from "./androidVideoTools";
import { PressLatch } from "./psButton";
import { HOST_MSE_EDGE, MsePlayer, MseSound, mseJumpsText, mseOpusSupported } from "../pad/watchPlayer";
import {
  beginRpClientSession,
  padFeedbackCounts,
  padFeedbackLine,
  seenWebcodecsPath,
  videoConfigFacts,
  webcodecsPath,
  type RpClientSessionHandle,
  type RpDecoderEvent,
  type RpPadFeedback,
} from "./rpClientSessions";

function sameBytes(a: Uint8Array | null, b: Uint8Array): boolean {
  return !!a && a.length === b.length && a.every((x, i) => x === b[i]);
}

/** H.264 as the PS5 sends it (Main, up to level 5.0 for 1080p), then plainer forms. */
const AVC_CANDIDATES = ["avc1.4d4032", "avc1.640032", "avc1.4d4028", "avc1.42e01f"];

/** False only when this device answers that it decodes none of the H.264 forms; a check that
 *  throws is not a no, so a device with a quirky check still gets to try. */
export async function canDecodeAvc(width: number, height: number): Promise<boolean> {
  // No WebCodecs (an older WebKit, #766/#769): the stream goes to the system media player, so ask
  // it instead. Only a player that says no to every H.264 profile means "no decoder".
  if (typeof VideoDecoder === "undefined") return mseCanPlayAvc();
  return withDecoderStart(async () => {
    let answered = false;
    for (const codec of AVC_CANDIDATES) {
      try {
        if ((await VideoDecoder.isConfigSupported({ codec, codedWidth: width, codedHeight: height })).supported) {
          return true;
        }
        answered = true;
      } catch {
        // Not an answer.
      }
    }
    return !answered;
  });
}

/** Whether the system media player (MSE) plays H.264 in MP4 here, for any of the profiles the
 *  PS5 sends. */
export function mseCanPlayAvc(): boolean {
  const w = globalThis as {
    MediaSource?: { isTypeSupported?: (t: string) => boolean };
    ManagedMediaSource?: { isTypeSupported?: (t: string) => boolean };
  };
  const ms = w.ManagedMediaSource ?? w.MediaSource;
  if (!ms || typeof ms.isTypeSupported !== "function") return false;
  return AVC_CANDIDATES.some((codec) => {
    try {
      return ms.isTypeSupported!(`video/mp4; codecs="${codec}"`);
    } catch {
      return false;
    }
  });
}

/** True for a decoder error that means "no decoder for this codec here", which starting over
 *  cannot fix (Linux without GStreamer's H.264 decoder: "No decoder found for codec …"). */
export function isNoDecoderError(e: unknown): boolean {
  const name = (e as { name?: string } | null)?.name ?? "";
  return name === "NotSupportedError" || /no decoder/i.test(String(e));
}

/** HEVC whenever this device can decode it (same picture in fewer bits); else H.264. The PS5
 *  offers only these two. */
export async function chooseCodec(width: number, height: number): Promise<"h265" | "h264"> {
  return (await withDecoderStart(() => supportedHevc(width, height))) ? "h265" : "h264";
}

/** How the picture fills the place it is shown in: the whole picture with black bars (fit),
 *  no bars with the edges cut off (fill), or no bars with the picture pulled out of shape
 *  (stretch). */
export type PictureFit = "fit" | "fill" | "stretch";

const FIT_CLASS: Record<PictureFit, string> = {
  fit: "object-contain",
  fill: "object-cover",
  stretch: "object-fill",
};

/** The picture sizes in the order the menus list them. */
export const FIT_ORDER: PictureFit[] = ["fit", "fill", "stretch"];

/** The canvas's classes for a fit. It never takes a pointer: presses belong to the stage it is
 *  on and to the controls drawn over it. The browser sizes the picture, as a video player does:
 *  rp-picture (index.css) against the place it is in, by the fit in its data-fit and the
 *  picture's shape in --rp-shape. Nothing here measures the place to lay it out (upscaling reads
 *  the box's size only to pick how many pixels to draw). */
export function canvasClass(fit: PictureFit): string {
  return `rp-picture pointer-events-none ${FIT_CLASS[fit] ?? FIT_CLASS.fit}`;
}

/**
 * Nobody can see this frame and nothing reads it: the window is hidden, or the canvas is off the
 * page (another screen, mini player off). Drawing it would still be a GPU upload and a shader pass,
 * 60 times a second, on battery. The next frame someone can see draws as usual.
 */
export function pictureUnseen(s: {
  hidden: boolean;
  detached: boolean;
  /** Someone waits for the next drawn frame (a snapshot). */
  waiting: boolean;
  holds: number;
}): boolean {
  return (s.hidden || s.detached) && !s.waiting && s.holds === 0;
}

/** True when this device can play a stream at all. */
export function canStream(): boolean {
  // WebCodecs, or the system's media player (an older WebKit has MSE but no WebCodecs: macOS 11
  // and 12 without Safari 16.4, #766).
  // Or the Android device itself (#1358).
  return typeof WebSocket !== "undefined" && (typeof VideoDecoder !== "undefined" || mseAvailable() || androidDecodesAvc(1280, 720));
}

/** Why a stream can't play here: browsers only give VideoDecoder to a secure page, so on a plain
 *  http:// address (the Docker web UI opened from another device) even a current Chrome has none,
 *  and telling that visitor to get a newer browser can't help. */
export function streamRefusal(): "insecure_page" | "no_decoder" | null {
  if (canStream()) return null;
  return typeof window !== "undefined" && window.isSecureContext === false ? "insecure_page" : "no_decoder";
}

/** A record as the engine sends it: [kind][payload]. */
export function tagRecord(kind: number, payload: Uint8Array): ArrayBuffer {
  const out = new Uint8Array(payload.length + 1);
  out[0] = kind;
  out.set(payload, 1);
  return out.buffer;
}

/** Whether this device has Media Source Extensions (the media player fallback, #683). */
export function mseAvailable(): boolean {
  const w = globalThis as { MediaSource?: unknown; ManagedMediaSource?: unknown };
  return typeof w.MediaSource === "function" || typeof w.ManagedMediaSource === "function";
}

/** The least time between two "media player: <problem>" log lines (#720: a failing player logged
 *  thousands a second); the ones in between are counted into the next. */
export const MSE_PROBLEM_LOG_GAP_MS = 5000;

/** A line to log now, or null while within `gapMs` of the last one (those are counted). */
export function rateLimitedLine(gapMs: number, now: () => number = () => performance.now()): (line: string) => string | null {
  let last = -Infinity;
  let held = 0;
  return (line) => {
    const t = now();
    if (t - last < gapMs) {
      held++;
      return null;
    }
    last = t;
    const out = held ? `${line} (${held} more since the last)` : line;
    held = 0;
    return out;
  };
}

/** Seconds of picture with no sound before the stream says so. */
export const SOUND_MISSING_AFTER_S = 6;

/** What the PS5 sends, Mbps, from the engine's once-a-second stats: the console's own report of
 *  the bitrate its encoder aims at (`quality.target_bitrate`), else the video bytes the engine
 *  took in that second; null when neither is there yet. The report's unit is undocumented: a
 *  1080p session asked for 15000 kbit/s reported 14563000, so it reads as bit/s; a small value
 *  (under 100000) is taken as kbit/s instead. */
export function ps5SendMbps(st: { quality?: unknown; video_bytes?: unknown } | null | undefined): number | null {
  const q = st?.quality as { target_bitrate?: unknown } | null | undefined;
  const t = q && typeof q === "object" ? q.target_bitrate : undefined;
  if (typeof t === "number" && Number.isFinite(t) && t > 0) return t >= 100_000 ? t / 1e6 : t / 1e3;
  const b = st?.video_bytes;
  if (typeof b === "number" && Number.isFinite(b) && b > 0) return (b * 8) / 1e6;
  return null;
}

/** Where the frames go, for the log (#972): what the PS5 sent the engine last second and the
 *  pictures the engine skipped since the start because this page fell behind. */
export function flowLogText(consoleFps: number | null, pageSkips: number | null): string {
  const sent = consoleFps === null ? "PS5 frames ?/s" : `PS5 sent ${consoleFps} frames/s`;
  const skips = pageSkips === null ? "page skips ?" : `skipped for a slow page ${pageSkips}`;
  return `${sent}, ${skips}`;
}

/** How PlaneReader copies a frame out (rpPicture.ts). */
export type PlaneMode = "visible" | "coded" | "padded";

/** After a few copies in a row stopped short of the last rows: the next way to copy, or null to
 *  draw frames as they are. The whole coded frame first when it is larger than the picture, then
 *  rows padded to PADDED_STRIDE_ALIGN when that changes the strides (#996: a 1080p copy came back
 *  1080 × (1 − 1920/2048) rows short and the WebGL frame path behind it was too slow for 60 fps,
 *  where 720p, whose rows are already a multiple, copied whole). Each mode once. */
export function nextPlaneMode(mode: PlaneMode, codedDiffers: boolean, w: number, tried: ReadonlySet<PlaneMode>): PlaneMode | null {
  if (mode === "visible" && codedDiffers && !tried.has("coded")) return "coded";
  if (mode !== "padded" && paddingChangesStride(w) && !tried.has("padded")) return "padded";
  return null;
}

/** A short copy's rows, for the log: "luma rows 1013 of 1080, chroma rows 506 of 540". */
export function writtenRowsText(w: { luma: number; chroma: number; lumaRows: number; chromaRows: number } | undefined): string {
  if (!w) return "rows written unknown";
  return `luma rows ${w.luma} of ${w.lumaRows}, chroma rows ${w.chroma} of ${w.chromaRows}`;
}

/** How long the page's main thread was held up, measured by how late a short timer fires. The
 *  socket's sound goes through the main thread on its way to the worker and the worklet, so a
 *  page busy for longer than the sound buffer is a gap in the sound, and a decoder whose output
 *  waits there falls behind (#996). */
export class StallMeter {
  static readonly EVERY_MS = 50;
  /** Later than this past its time: a stall. */
  static readonly STALL_MS = 50;
  stalls = 0;
  longestMs = 0;
  totalMs = 0;
  private last: number | null = null;

  /** The timer fired at `now` (ms). */
  tick(now: number): void {
    if (this.last !== null) {
      const late = now - this.last - StallMeter.EVERY_MS;
      if (late > StallMeter.STALL_MS) {
        this.stalls++;
        this.totalMs += late;
        if (late > this.longestMs) this.longestMs = late;
      }
    }
    this.last = now;
  }

  /** The timer did not run on purpose (a hidden page): the next tick is not compared. */
  pause(): void {
    this.last = null;
  }
}

/** The page's own side of a low frame rate, for the log: frames that reached it, the times its
 *  decoder was so far behind that it skipped to the next keyframe (and the frames that cost),
 *  and how often the page was held up. */
export function pageLogText(p: {
  received: number;
  decoded: number;
  behindSkips: number;
  behindFrames: number;
  /** Short backlogs the decoder worked through by itself (no skip), and its frames' format. */
  behindAvoided?: number;
  frameFormat?: string | null;
  stalls: StallMeter;
}): string {
  const s = p.stalls;
  const busy =
    s.stalls === 0
      ? `page held up over ${StallMeter.STALL_MS} ms: never`
      : `page held up over ${StallMeter.STALL_MS} ms: ${s.stalls} times, longest ${Math.round(s.longestMs)} ms, ${(s.totalMs / 1000).toFixed(1)} s in all`;
  return (
    `page got ${p.received} frames, decoded ${p.decoded}; decoder behind ${p.behindSkips} times (${p.behindFrames} frames skipped to a keyframe)` +
    (p.behindAvoided === undefined ? "" : `, caught up by itself ${p.behindAvoided} times`) +
    (p.frameFormat ? `, frames come out as ${p.frameFormat}` : "") +
    "; " +
    busy
  );
}

/** Whether the engine's stats say no sound reaches this device, and why. Engines before 11.5
 *  don't report it (no audio_frames_total), and then nothing is said. */
export function soundMissingFrom(
  st: Record<string, unknown>,
  silentSeconds: number,
  played = true,
): "none" | "format" | "device" | undefined {
  if (typeof st.audio_frames_total !== "number") return undefined;
  if (silentSeconds < SOUND_MISSING_AFTER_S) return undefined;
  // Sound reaches this device, but none of it ever got to the speakers.
  if (st.audio_frames_total > 0) return played ? undefined : "device";
  return typeof st.audio_other_codec === "number" && st.audio_other_codec > 0 ? "format" : "none";
}

export interface StreamStats {
  /** The browser holds the sound back until the page is clicked or a key pressed (autoplay
   *  rules: the session started without a click right before it). */
  soundBlocked?: boolean;
  /** This device can't decode the stream's sound, so there is none. */
  soundUnavailable?: boolean;
  /** Seconds of picture went by and no sound reached this device: the PS5 sends none ("none")
   *  or sends it in a format the engine doesn't play ("format"). Unset while sound comes. */
  soundMissing?: "none" | "format" | "device";
  fps: number;
  mbps: number;
  /** What the PS5 sends, Mbps (ps5SendMbps): its encoder's target, else what reached the engine.
   *  null until the engine reported it (or an older engine). */
  ps5Mbps?: number | null;
  /** null: not measured (the system's media player decodes, Settings › Video decoding). */
  decodeMs: number | null;
  codec: string;
  /** The stream is the console's HDR one. */
  hdr?: boolean;
  /** Upscaling, while it is asked for: what draws it now ("off": this device had no time for it,
   *  null: the picture is shown no larger than it comes), the ms until the graphics chip has a
   *  picture done (null until measured), and the size it is drawn at. */
  upscale?: { how: "smart" | "fsr" | "off" | null; ms: number | null; w: number; h: number } | null;
  lossPct: number;
  rebuilt: number;
  lost: number;
  /** Sound waiting to play, in ms, and how often it ran dry since the start. */
  audioMs: number;
  underruns: number;
  /** Round trip from this page to the engine and back, ms (null until measured, or an engine
   *  that does not answer pings). The console's leg cannot be measured: no shared clock. */
  rttMs: number | null;
  /** The engine's round trip to the console and back, ms (null until measured, or an older
   *  engine): its Takion messages out and their acknowledgements in. */
  consoleRttMs?: number | null;
  /** Each frame's stages over the last 2 s (rpLatency.ts); null until a frame was timed. */
  stages?: StageSummary | null;
  /** Times the video decoder was rebuilt because it stopped giving pictures (rpDecoderWatch.ts). */
  decoderRestarts?: number;
  /** Frames the PS5's stream brought to the engine in the last second (null: not reported yet,
   *  or an older engine). Next to `fps` (what this device decoded) it says whether a low frame
   *  rate comes from the console or from this device (#972). */
  consoleFps?: number | null;
  /** Pictures the engine skipped since the start because this page fell behind (each one waits
   *  for the next keyframe). null: an older engine that does not say. */
  pageSkips?: number | null;
  /** The user in front on the PS5 when the stream started is the one it plays as (the engine
   *  compared their accounts, #1041): picking that user on a controller at the PS5 ends it. */
  sameUserInFront?: boolean;
  /** How the sound has played since the start. */
  audio?: AudioHealth;
  /** The Linux app decodes the picture on the processor where it can stutter (#996): the reason,
   *  or null. Raised once per session and kept. */
  softwareDecode?: SoftwareDecode | null;
}

/** How the sound plays and has played since the start (rpAudioWorklet.js). */
export interface AudioHealth {
  /** "worker": decoded off the page's main thread, played from the worklet's buffer; "page":
   *  decoded on the page, played from the worklet's buffer; "scheduled": no worklet here, each
   *  frame scheduled from the page as its own buffer (a busy page leaves gaps). */
  path: "worker" | "page" | "scheduled";
  /** The buffer while playing: on average and at its lowest, ms. */
  avgMs: number;
  minMs: number;
  /** Time played a little faster or slower to keep the buffer at its size, ms. */
  corrMs: number;
  /** Frames that never came, covered by the one before. */
  concealed: number;
  /** Sound dropped to catch up after the page stalled, ms. */
  trimmedMs: number;
  /** The buffer the player keeps now, ms: above the size set while the sound comes in bursts and
   *  ran dry between them (rpAudioWorklet.js); 0 when not said (no worklet). */
  targetNowMs?: number;
}

/** A video record's picture bytes, for the Mbit/s: what follows its kind byte (1: an access unit),
 *  and a timed one's 8-byte time (7). Any other record carries no picture: 0. */
export function videoRecordBytes(kind: number, length: number): number {
  if (kind === 1) return Math.max(0, length - 1);
  if (kind === 7) return Math.max(0, length - 9);
  return 0;
}

/** The sound's part of the latency log line. */
export function audioLogText(h: AudioHealth, underruns: number, targetMs: number): string {
  const where =
    h.path === "worker"
      ? "decoded in a worker, played by the worklet"
      : h.path === "page"
        ? "decoded on the page, played by the worklet"
        : "decoded on the page, each frame scheduled (no worklet)";
  const s = (ms: number) => (ms >= 1000 ? `${(ms / 1000).toFixed(1)} s` : `${Math.round(ms)} ms`);
  const raised = Math.round(h.targetNowMs ?? 0) > Math.round(targetMs);
  return (
    `sound ${where}: ${underruns} underruns, buffer avg ${Math.round(h.avgMs)} / min ${Math.round(h.minMs)} ms ` +
    `(target ${Math.round(targetMs)}${raised ? `, raised to ${Math.round(h.targetNowMs ?? 0)} as the sound came in bursts` : ""}), speed corrected for ${s(h.corrMs)}, ${h.concealed} frames covered` +
    (h.trimmedMs > 0 ? `, ${s(h.trimmedMs)} dropped after stalls` : "")
  );
}

/** A round trip from a ping's own timestamp, smoothed into the last value (a spike moves it a
 *  quarter of the way); null when `sentAt` is not a number. */
export function nextRtt(prev: number | null, sentAt: unknown, now: number): number | null {
  if (typeof sentAt !== "number" || !Number.isFinite(sentAt)) return prev;
  const rtt = Math.max(0, now - sentAt);
  return prev === null ? rtt : prev + (rtt - prev) / 4;
}

export type StreamPhase =
  | "connecting"
  | "waking"
  | "starting"
  | "playing"
  /** The socket to the engine dropped; the session is still running and this rejoins it. */
  | "reconnecting"
  /** Another window took the stream; `takeOver()` brings it back here. */
  | "moved"
  | "ended"
  | "error";

export interface StreamError {
  /** Stable, from the engine: busy, held (our last session, still not let go after minutes of
   *  waiting), in_use (another device has the console), busy_other, asleep,
   *  unreachable, keys, wake_failed, passcode_cancelled, passcode_timeout, video_refused, lost
   *  (dropped mid-stream), no_session_id (the console took the session, never finished starting
   *  it), other — or client-side: decode, no_decoder, socket, console_ended (the
   *  console ended it; `detail` is what it said), no_session (over while the socket was away). */
  code: string;
  retryS?: number;
  /** busy_other: the console that is streaming. */
  host?: string;
  detail: string;
  /** console_ended: the Play Together player (2-4) who most likely ended it by putting this
   *  stream's PS5 user on their controller ("Who's using this controller?"). */
  guestPicked?: number;
  /** console_ended as taken over: the stream's own PS5 user is in front on the console now.
   *  `picked`: it came to the front right at the end (someone picked it at the PS5); `in_front`:
   *  it already was, so that is only the likely cause (#1041). */
  sameUser?: SameUserEnd;
  /** With `sameUser`: that user was in front when the stream began too, as on every PS5 with one
   *  user. `in_front` then says nothing about why it ended. */
  frontFromStart?: boolean;
}

/** How the engine explained a takeover by the stream's own PS5 user (#1041). */
export type SameUserEnd = "picked" | "in_front";

/** The engine's `same_user`, or undefined for anything else (an older engine sends none). */
export function sameUserOf(v: unknown): SameUserEnd | undefined {
  return v === "picked" || v === "in_front" ? v : undefined;
}

/** The console waits for the user's sign-in passcode. */
export interface PasscodeAsk {
  retry: boolean;
  waitS: number;
}

export { isPasscode };

export interface StreamOptions {
  host: string;
  registKey: string;
  rpKey: string;
  /** The PSN account id (base64) of the PS5 user this pairing is for, when known: the engine
   *  compares it with the user in front on the PS5 (#1041). */
  accountId?: string;
  width: number;
  height: number;
  fps?: number;
  /** How long the engine keeps the session for this app to come back to. */
  keepAliveS?: number;
  /** Sound kept ready to play: lower is less delay, higher rides out a busy network. */
  audioBufferMs?: number;
  /** Join the session the engine already runs for this console; never start one. */
  attach?: boolean;
  /** Ask the engine for a shorter video queue and skip to the next keyframe sooner. */
  lowLatency?: boolean;
  /** Set the session up for the microphone (experimental; Settings). Only then is `mic`
   *  in the start message, so a session without it starts exactly as before. */
  mic?: boolean;
  /** Instant replay window in seconds (15/30/60), 0 = off. */
  replayS?: number;
  /** A DualSense is attached (desktop app): start the session in DualSense mode and hand its
   *  trigger effects and haptics here (lib/dualSense.ts). Absent, the session is as before. */
  dualSense?: DualSenseSink;
  /** The desktop app's HID rumble writer for a session without DualSense mode (#1009,
   *  lib/dualSense.ts `PadRumble`): tried first for each rumble level, so a DualSense the app
   *  opens after the start vibrates; when it takes none the browser's vibration plays it. */
  padRumble?: Pick<DualSenseSink, "rumble">;
  /** The desktop app's HID light-bar writer (#1013, lib/dualSense.ts `PadLight`): each light-bar
   *  colour the console sends goes to it (it hands only changes to the app). True: handed over. */
  padLight?: { light(rgb: readonly number[]): boolean; player?(index: number): void };
  /** Picture tools to start with (rpPicture.ts). */
  picture?: PictureTools;
  /** "software": never the hardware decoder; "mse": the system's media player from the start,
   *  WebCodecs never tried (Settings › Video decoding). */
  decoding?: "auto" | "software" | "mse";
  /** "h264": never ask for HEVC; "hdr": the console's HDR stream where it can be shown in HDR
   *  here (Settings › Video format). */
  codec?: CodecPref;
  /** The video bitrate to ask the console for, kbit/s (Settings › Picture); absent = the
   *  engine's default for the resolution. */
  bitrateKbps?: number;
  /** The picture tools' GPU pass turned itself off (no WebGL, or the device lags). */
  onPictureOff?: (why: "failed" | "slow" | "linux" | "lighter" | "device") => void;
  /** HDR was asked for and did not work here (`started`: the session is in HDR, shown as SDR). */
  onHdrOff?: (why: string, started: boolean) => void;
  /** This device showed no picture from the console's HEVC, so the session ended: the next start
   *  should ask for H.264. */
  onHevcFailed?: () => void;
  /** How the picture fills the place it is shown in (default: the whole picture). */
  fit?: PictureFit;
  /** False: this session starts with no picture, sound or controller on this device (#670,
   *  #649). Absent: whatever the session already has (a page joining a running one). */
  pictureHere?: boolean;
  /** The picture on this device went on or off, from here or from the engine's API. */
  onPictureHere?: (on: boolean) => void;
  /** False: the console's rumble is not played on the controllers. */
  rumble?: () => boolean;
  /** What the app's controller readers did for this stream, asked once as it ends, for the
   *  session's record (lib/dualSense.ts `nativePadStats`). */
  padStats?: () => Promise<Record<string, number> | null>;
  onPhase: (p: StreamPhase) => void;
  onStats: (s: StreamStats) => void;
  onError: (e: StreamError) => void;
  /** The console's light-bar colour for this pad, for the screen (the desktop app also writes it
   *  to a DualSense, `padLight`; browsers cannot set a controller's light bar). */
  onLight?: (rgb: [number, number, number]) => void;
  /** The page went to the background: let go of what only it can let go of. */
  onHidden?: () => void;
  /** The engine's answer about native keyboard & mouse (`{"kbm": …}`, lib/kbmInput.ts). */
  onKbm?: (s: unknown) => void;
  /** A phone's touchpad & keyboard, forwarded by the engine (`{"pad_kbm": …}`, lib/kbmInput.ts). */
  onPadKbm?: (m: unknown) => void;
  /** The console's on-screen keyboard opened, changed or closed (lib/rpKeyboard.ts). */
  onKeyboard?: (m: RpKeyboardMsg) => void;
  /** The console asks for the user's sign-in passcode before it starts (`retry`: the last one
   *  was wrong; `waitS`: how long the engine waits), or null once it no longer does. Answer with
   *  `sendPasscode` or `cancelPasscode`. */
  onPasscode?: (ask: PasscodeAsk | null) => void;
  /** The pad state to send; polled every animation frame and on key events. */
  readPad: () => PadState;
  /** What feeds the pad (the controllers read, their mapping and reader, the inputs used), for
   *  the engine's `GET /api/ps5/rp/controller`: sent along with a pad only when it changed. */
  padFrom?: () => { key: string; value: unknown } | null;
  /** The controllers rumble is played on (default: this page's). A picture-in-picture window
   *  has its own list where the engine gives controllers only to the window in front. */
  gamepads?: () => ReadonlyArray<Gamepad | null>;
}

/** Waits between tries to rejoin after the socket dropped (the last one repeats), and for how
 *  long in all. */
const RECONNECT_WAITS_MS = [250, 500, 1000, 2000, 4000];
const RECONNECT_FOR_MS = 30_000;
/** A first socket that never opened is tried this many more times, this far apart. */
const FIRST_SOCKET_TRIES = 2;
const FIRST_SOCKET_WAIT_MS = 1000;
/** Frames kept for a decoder not ready yet: 10 s at 60 fps. */
const MAX_QUEUED_FRAMES = 600;
/** Frames whose times are kept for the latency stages: ~2 s at 60 fps, far more than in flight. */
const FRAME_SLOTS = 128;
/** A "latency:" line in the logs this often while playing (and so in a bug report's logs). */
const LATENCY_LOG_MS = 60_000;
/** The decoder this many frames behind, and staying there (BacklogGate): skip to the next
 *  keyframe rather than show old pictures. */
const VIDEO_BACKLOG = 4;
const VIDEO_BACKLOG_LOW_LATENCY = 2;
/** The Android device goes on drawing with its (empty) picture tools this long after the last one
 *  went off, before its decoder starts again without them. */
const DEVICE_TOOLS_OFF_MS = 1500;

/** Decides when a decoder's waiting frames mean it cannot keep up (#996).
 *
 *  A skip to the next keyframe is a freeze of up to a second (every frame until that keyframe is
 *  thrown away), so it is kept for a decoder that is really too slow. One look at the queue
 *  cannot tell: when the page is held up for 50-100 ms, the 3-6 frames that waited (one every
 *  16.7 ms at 60 fps) are handed to the decoder in one go, the queue is over the limit for that
 *  moment, and a decoder with time to spare has worked through them a few frames later.
 *
 *  So the queue has to stay over the limit:
 *  - for SUSTAINED_MS (200 ms, 12 frames at 60 fps), seen frame after frame. A decoder that
 *    keeps up empties a burst well inside that; one that does not is still over the limit, and
 *    the picture is then about that far behind, no more, when the skip comes.
 *  - Only time the page saw counts: each frame adds the time since the one before, at most
 *    WATCH_STEP_MS (two frames at 60 fps). The frames of one burst arrive together and add
 *    nothing, and a page held up twice in a row does not count its own pauses against the
 *    decoder.
 *  - HARD_CAP frames waiting (half a second of picture at 60 fps) is a skip at once: working
 *    through that many takes about as long as the skip, and shows old pictures all the while. */
export class BacklogGate {
  static readonly SUSTAINED_MS = 200;
  static readonly WATCH_STEP_MS = 34;
  static readonly HARD_CAP = 30;
  /** Times the queue was over the limit and came back under it by itself: skips not taken. */
  avoided = 0;
  private last: number | null = null;
  private heldMs = 0;

  /** One frame arriving at `now` with `queue` frames waiting in the decoder. True: skip. */
  check(queue: number, limit: number, now: number): boolean {
    if (queue <= limit) {
      if (this.last !== null) this.avoided++;
      this.reset();
      return false;
    }
    if (queue > BacklogGate.HARD_CAP) {
      this.reset();
      return true;
    }
    if (this.last === null) {
      this.last = now;
      this.heldMs = 0;
      return false;
    }
    this.heldMs += Math.min(Math.max(0, now - this.last), BacklogGate.WATCH_STEP_MS);
    this.last = now;
    if (this.heldMs < BacklogGate.SUSTAINED_MS) return false;
    this.reset();
    return true;
  }

  /** Nothing is being watched (a skip was taken, or no frames are going to the decoder). */
  reset(): void {
    this.last = null;
    this.heldMs = 0;
  }
}

/** The newest decoded frame, waiting for the window's next animation frame to draw it (#996).
 *
 *  The Linux app's frames each cost the page a colour conversion on the processor when drawn
 *  (WebKitGTK's 2D canvas or texImage2D): at 1080p the plane copy that avoids it stops short
 *  (rpPicture.ts PlaneReader). WebKitGTK also finishes each decode() on the page's main thread,
 *  so a page held up gets several frames in one go, and drawing every one of them held it up
 *  longer: the decoder's queue grew until the page skipped to a keyframe (a freeze). Only the
 *  last frame drawn before the browser paints is ever seen, so the older ones are closed
 *  undrawn. */
/** What Pace's numbers stand for, in the log. */
const WORK_NAMES = ["off", "FSR 1", "the lighter network", "the network"] as const;
/** Black pictures drawn to time the graphics chip: for each amount of work at least so many,
 *  for so long, and at most in all. */
const TRY_EACH = 16;
const TRY_MS = 600;
const TRIALS = 1000;

export class NewestFrame<F extends { close(): void }> {
  /** Frames a newer one replaced before they were drawn. */
  superseded = 0;
  private f: F | null = null;

  /** Hold `f` for the next draw (closing one still waiting). True when nothing was waiting, so
   *  the caller arranges a draw. */
  put(f: F): boolean {
    const first = this.f === null;
    if (this.f) {
      this.f.close();
      this.superseded++;
    }
    this.f = f;
    return first;
  }

  /** The frame to draw now, or null; it is the caller's to close. */
  take(): F | null {
    const f = this.f;
    this.f = null;
    return f;
  }

  /** The waiting frame goes undrawn (the stream reset or ended). */
  drop(): void {
    this.f?.close();
    this.f = null;
  }
}

/** The log's words for the page's draw time and the frames replaced before drawing (#996). */
export function drawLogText(cost: { p50: number; p95: number } | null, superseded: number | null): string {
  const t = cost ? `${cost.p50.toFixed(1)}/${cost.p95.toFixed(1)} ms (median/95th)` : "?";
  return `drawing a frame ${t}` + (superseded === null ? "" : `, ${superseded} frames replaced by a newer one before drawing`);
}

/** A waiting frame is drawn after this long even with no animation frame (a window whose
 *  animation frames are paused while it is still visible). */
const NEWEST_FRAME_FALLBACK_MS = 50;

/** The time each draw call took over the last frames, for the bug report (#996). */
export class DrawCost {
  static readonly KEEP = 256;
  private v = new Float64Array(DrawCost.KEEP);
  private n = 0;

  add(ms: number): void {
    if (!Number.isFinite(ms)) return;
    this.v[this.n++ % DrawCost.KEEP] = Math.max(0, ms);
  }

  /** Median and 95th percentile, ms, or null before any draw. */
  summary(): { p50: number; p95: number } | null {
    const k = Math.min(this.n, DrawCost.KEEP);
    if (k === 0) return null;
    const s = this.v.slice(0, k).sort();
    return { p50: percentile(s, 0.5), p95: percentile(s, 0.95) };
  }

  clear(): void {
    this.n = 0;
  }
}

/** The host's Play Room chat and voice on this socket (lib/room/hostRoom registers it; the phone
 *  link's page, which shares this module, never does, so it carries none of it). */
export interface RoomTap {
  text(t: string): boolean;
  binary(d: ArrayBuffer): boolean;
  attach(ws: WebSocket | null): void;
}
let roomTap: RoomTap | null = null;
let roomWs: WebSocket | null = null;
export function setRoomTap(t: RoomTap | null): void {
  roomTap = t;
  if (t && roomWs && roomWs.readyState === WebSocket.OPEN) t.attach(roomWs);
}

/** `{"stop": true}`, with `confirm_friends` when the person just said yes to ending friends' game
 *  (the engine's guard answers a plain stop with friends in by asking, and stops nothing). */
export function stopMessage(): { stop: true; confirm_friends?: true } {
  return friendsRecentlyConfirmed() ? { stop: true, confirm_friends: true } : { stop: true };
}

/** End the session the engine runs for `host` without showing it (it moved to another window,
 *  or this page was reloaded). */
export function stopEngineSession(host: string): void {
  const ws = new WebSocket(getEngineUrl().replace(/^http/, "ws") + "/api/ps5/rp/ws");
  ws.onopen = () => {
    ws.send(JSON.stringify({ host, regist_key: "", rp_key: "", attach_only: true }));
    ws.send(JSON.stringify(stopMessage()));
    window.setTimeout(() => ws.close(), 1000);
  };
}

/** One stream. It belongs to the app, not to a screen: leaving the screen keeps it (and the
 *  console's session) running. `stop()` ends it. */
export class RemotePlayStream {
  /** The picture; the screen puts it on the page wherever it shows the stream. It is replaced
   *  (in place on the page) only when its drawing has to fall back to the 2D canvas. */
  get canvas(): HTMLCanvasElement {
    return this.cv;
  }
  /** Shows the picture in `host`: the canvas, and the system media player's picture when that
   *  plays the stream (it sits beside the canvas). Returns how to take it out again. A screen
   *  that moves its host (full screen is a portal) mounts again: the media player's picture goes
   *  along instead of staying in the old host, which left it black (#720). */
  mount(host: HTMLElement): () => void {
    host.appendChild(this.cv);
    const el = this.mse?.element;
    if (el) {
      host.appendChild(el);
      this.mse?.resume();
    } else if (
      typeof VideoDecoder === "undefined" &&
      this.pictureOn &&
      !this.ended &&
      this.header &&
      !this.video
    ) {
      // A system without WebCodecs whose stream began while the picture was on no page: the
      // media player had nowhere to go then, and nothing asked again, so the picture stayed
      // black for the whole session. It starts now (and asks for a keyframe).
      this.openVideo();
    }
    return () => {
      if (this.cv.parentElement === host) host.removeChild(this.cv);
      const m = this.mse?.element;
      if (m && m.parentElement === host) host.removeChild(m);
    };
  }
  private cv: HTMLCanvasElement;
  private ws: WebSocket | null = null;
  private video: VideoDecoder | null = null;
  /** The Android device decodes and shows the picture itself, behind the page (lib/androidVideo):
   *  its WebView has no H.264. The canvas then only holds the picture's place. */
  private device: PictureWindow | null = null;
  /** With it: what the app does with the picture in the page's place (lib/androidVideoTools.ts). */
  private deviceVideo: DeviceVideoMeter | null = null;
  /** The tools went off: the decoder gets the surface back in a moment. */
  private deviceTimer: ReturnType<typeof setTimeout> | undefined;
  /** The app is making its picture tools ready: no frame is handed over until it has. */
  private deviceBuilds = false;
  private shooting: Promise<Blob | null> | null = null;
  /** The decoder is being made (videoDecoderGuard): ended by its first picture or the stream's end. */
  private decoderStart: DecoderStart | null = null;
  private header: Uint8Array | null = null;
  private hevc = false;
  private codecChoice: StreamCodec = "h264";
  /** This session in the report's list of the page's sessions (lib/rpClientSessions). */
  private diag: RpClientSessionHandle | null = null;
  /** The console's controller effects as they came and were passed on, for the session's record. */
  private feedback: {
    rumble_received: number;
    rumble_played: number;
    triggers_received: number;
    intensity_received: number;
    haptics_received: number;
    rumble_hid: number;
    rumble_browser: number;
    rumble_none: number;
    rumble_pads?: number;
    rumble_actuators?: number;
    /** Rumble levels made of haptics frames (`vibrate`), by where they went; absent: none. */
    haptics_rumble_hid?: number;
    haptics_rumble_browser?: number;
    haptics_rumble_none?: number;
    /** Light-bar colours from the console, those handed to the app's writer (changes only), and
     *  the last colour (#rrggbb). */
    light_received: number;
    light_sent: number;
    light_last?: string;
  } = {
    rumble_received: 0,
    rumble_played: 0,
    triggers_received: 0,
    intensity_received: 0,
    haptics_received: 0,
    rumble_hid: 0,
    rumble_browser: 0,
    rumble_none: 0,
    light_received: 0,
    light_sent: 0,
  };
  /** The motors were last asked to run (a stop is due when the stream pauses or the window goes). */
  private rumbling = false;
  /** Where rumble went last, and how many times the log was told it changed (bounded). */
  private rumblePath: RumblePath | null = null;
  private rumblePathLines = 0;
  /** #996: the probe's answer for this stream's codec (null: unknown, as outside the Linux app),
   *  the decoded picture's height, ticks in a row with decode p95 over the frame budget, the
   *  reason the "decoding on the processor" note was raised, and the session's decoder facts. */
  private gstHardware: boolean | null = null;
  private frameH = 0;
  private slowTicks = 0;
  private softwareNote: SoftwareDecode | null = null;
  private decodeFacts: DecodeFacts | null = null;
  /** The config the video decoder was given last, for its failures' report. */
  private lastVideoCfg: VideoDecoderConfig | null = null;
  /** Why the session ended, when something said (the first one counts). */
  private endReason: string | null = null;
  private sawKey = false;
  private ts = 0;
  private queued: EncodedVideoChunk[] = [];
  /** Per-frame times, in slots by the chunk's timestamp (no allocation per frame): the chunk's
   *  timestamp, when it arrived, when it went to the decoder, and when the engine had it whole
   *  (page clock; NaN when unknown). */
  private slotTs = new Float64Array(FRAME_SLOTS).fill(-1);
  private slotRecv = new Float64Array(FRAME_SLOTS);
  private slotSubmit = new Float64Array(FRAME_SLOTS);
  private slotEngine = new Float64Array(FRAME_SLOTS);
  private stages = new LatencyStages();
  private clock = new ClockSync();
  /** A picture given by the decoder and not yet shown (the time it came out), for "draw". */
  private outputPending = 0;
  /** The Linux app draws only the newest decoded frame, at the next animation frame
   *  (NewestFrame, #996); elsewhere each frame is drawn as it comes. */
  private readonly drawOnTick = isTauriEnv() && isLinuxDesktop();
  private newest = new NewestFrame<VideoFrame>();
  private newestTimer = 0;
  /** How long each frame's draw call took (DrawCost), for the bug report. */
  private drawCost = new DrawCost();
  /** The decoder watchdog (rpDecoderWatch.ts). */
  private lastFedAt = 0;
  private waitingSince = 0;
  private rebuilds = 0;
  private gaveUp = false;
  private decoderRestarts = 0;
  private lastLatencyLog = 0;
  private audioCtx: AudioContext | null = null;
  private gainNode: GainNode | null = null;
  private worklet: AudioWorkletNode | null = null;
  /** The worklet's module is still loading: decoded sound is left out until it is ready. */
  private workletLoading = false;
  /** Stops listening for the click that starts held-back sound (watchSoundBlocked). */
  private soundUnlockOff: (() => void) | null = null;
  /** Stops laying the picture out again after the Linux app's window comes back. */
  private restoreOff: (() => void) | null = null;
  private hiddenOff: (() => void) | null = null;
  /** A socket has reached the engine (a later drop is a session to rejoin). */
  private socketOpened = false;
  private firstSocketTries = 0;
  /** The sound decoded on the page (no decoding worker here), made at the first header. */
  private audioPipe: OpusPipe | null = null;
  /** The sound decoded in a worker that feeds the worklet itself (rpAudioWorker.ts). */
  private audioWorker: Worker | null = null;
  /** The last audio header, for the page to take over if the worker fails. */
  private audioHeader: Uint8Array | null = null;
  private soundUnavailable = false;
  /** Seconds with picture and no sound played yet, and what that means: the engine got no
   *  sound frame (none, format), or got them and this device played none (device). */
  private silentSeconds = 0;
  private soundMissing: "none" | "format" | "device" | undefined;
  /** Some sound was buffered for the speakers at some point this session. */
  private soundEverPlayed = false;
  /** No WebCodecs decoder gives a picture here (#683: Safari 18 on an older Intel Mac): the
   *  stream plays through the system's media player instead (MSE, the watch page's player), over
   *  the canvas. Its sound too when this device can't decode Opus itself. */
  private mse: MsePlayer | null = null;
  private mseSound = false;
  /** This device can't decode Opus itself (an older Safari or WebKit): the sound goes through
   *  the system's media player instead, while the picture stays on WebCodecs. */
  private mseAudio: MseSound | null = null;
  /** Neither WebCodecs nor the media player has Opus here (Safari 16, #720): the page's pipe
   *  decodes with the WebAssembly decoder (lib/rpOpusWasm) into the same worklet or schedule. */
  private wasmAudio = false;
  /** No worklet: when each frame plays. */
  private soundSchedule = new SoundSchedule();
  private audioMs = 0;
  private underruns = 0;
  private audioTargetMs = 60;
  private audioHealth: AudioHealth = { path: "scheduled", avgMs: 0, minMs: 0, corrMs: 0, concealed: 0, trimmedMs: 0 };
  private workerConcealed = 0;
  private volume = 1;
  private lastPad = "";
  private lastPadFrom = "";
  /** PS held a moment after a quick tap (lib/psButton.ts). */
  private psLatch = new PressLatch();
  private psTimer: ReturnType<typeof setTimeout> | null = null;
  private raf = 0;
  /** The window whose animation frames poll the pad: this page's, or a picture-in-picture
   *  window's, which keeps them coming while this page is hidden or minimized. */
  private frameWin: Window | null = null;
  private rafWin: Window = window;
  private ticking = false;
  private decoded = 0;
  /** Video frames that reached this page, and its decoder's skips to a keyframe for being
   *  behind (each one, and the frames it cost): next to `decoded`, where a low rate is lost. */
  private received = 0;
  private behindSkips = 0;
  private behindFrames = 0;
  private behind = false;
  /** Tells a burst the decoder works through from a decoder that cannot keep up. */
  private backlog = new BacklogGate();
  /** The decoded frames' pixel format, as the decoder gives it ("I420", "NV12", …; "opaque" for a
   *  frame with none, which stays on the GPU). A software decoder usually gives I420, so I420
   *  next to a "webcodecs-hw" path hints at software decoding under a hardware label. */
  private frameFormat: string | null = null;
  private frameFormatChanges = 0;
  /** How often the page's main thread was held up (StallMeter), and its timer. */
  private stalls = new StallMeter();
  private stallTimer = 0;
  private bytes = 0;
  private decodeMs = 0;
  private codec = "";
  private statsTimer = 0;
  private lastLoss = { lossPct: 0, rebuilt: 0, lost: 0 };
  private consoleRttMs: number | null = null;
  private ps5Mbps: number | null = null;
  /** The engine saw the stream's own PS5 user in front on the console when it started (#1041). */
  private sameUserInFront = false;
  /** The engine's own count of frames from the PS5 last second, and of pictures it skipped
   *  because this page fell behind (StreamStats). */
  private consoleFps: number | null = null;
  private pageSkips: number | null = null;
  /** The console's last connection-quality report, raw (engine rp_stream proto.rs), for logs. */
  private quality: unknown = null;
  private rttMs: number | null = null;
  private phase: StreamPhase = "connecting";
  /** The session is over (stopped here, ended by the engine or the console). */
  private ended = false;
  private stopping = false;
  private engineEnded = false;
  /** The console asked for the passcode and has not moved on yet. */
  private passcodeAsked = false;
  private moved = false;
  private reconnectSince = 0;
  private reconnectTry = 0;
  private reconnectTimer = 0;
  /** The page's mic is on (remotePlayMic.ts); said again on every reattach. */
  private micOn = false;
  /** Pictures drawn on this page and when the last one was (Date.now()), for a local automation
   *  client's snapshot (rpSnapshot.ts), and who waits for the next one. */
  private frameSeq = 0;
  private frameAt = 0;
  /** See `holdPicture`. */
  private pictureHolds = 0;
  private frameWaiters = new Set<() => void>();

  /** The visible picture the stream's SPS describes (rpSps.ts), to put right a decoder that
   *  reports a smaller one (Edge on Windows). */
  private spsRect: VisibleRect | null = null;
  private loggedVisibleFix = false;
  /** The hardware decoder gave a picture that could not be put right: software from now on. */
  private softwareAfterBadFrame = false;
  /** H.264 fed as Annex B (start codes, parameter sets in each keyframe, no description): the
   *  next try when the usual AVC form gave no picture. An older WebKit on macOS (#683, an M1 Pro
   *  on an older macOS) failed every decode of the AVC form. */
  private annexB = false;
  /** Decoder failures in a row before any picture came. */
  private noPictureFails = 0;

  /** The frame with the stream's own visible picture where the decoder reported a smaller one
   *  (hardware HEVC decoding in Chromium browsers on Windows: Edge, so the Windows app, and
   *  Opera GX; the top-left of the picture
   *  showed enlarged and cut off, #538/#575). The new frame shares the decoded pixels; the
   *  original is closed. Any other frame comes back as it is. */
  private withRealVisibleRect(frame: VideoFrame): VideoFrame {
    const fix = visibleFix(frame, this.spsRect);
    if (!fix) {
      // Smaller than the stream says, but not fixable here (the coded size is small too): say
      // so once, for a report.
      const v = frame.visibleRect;
      const sps = this.spsRect;
      if (sps && v && (v.width < sps.w - 16 || v.height < sps.h - 16)) {
        if (!this.softwareAfterBadFrame && this.o.decoding !== "software") {
          // Start the decoder over in software, which reports the picture right.
          this.softwareAfterBadFrame = true;
          log.warn(
            "remote-play",
            `the decoder reported a ${v.width}x${v.height} picture in a ${frame.codedWidth}x${frame.codedHeight} frame; ` +
              `the stream says ${sps.w}x${sps.h}, which does not fit: decoding in software from now on`,
          );
          const bad = this.video;
          queueMicrotask(() => {
            if (this.video !== bad) return;
            try {
              bad?.close();
            } catch {
              // Already closed.
            }
            this.video = null;
            this.sawKey = false;
            if (this.header) this.openVideo();
            this.ws?.send(JSON.stringify({ keyframe: true }));
          });
        } else if (!this.loggedVisibleFix) {
          this.loggedVisibleFix = true;
          log.warn(
            "remote-play",
            `the decoder reported a ${v.width}x${v.height} picture in a ${frame.codedWidth}x${frame.codedHeight} frame; ` +
              `the stream says ${sps.w}x${sps.h}, also in software: drawn as reported`,
          );
        }
      }
      return frame;
    }
    try {
      const fixed = new VideoFrame(frame, {
        visibleRect: { x: fix.x, y: fix.y, width: fix.w, height: fix.h },
        displayWidth: fix.w,
        displayHeight: fix.h,
      });
      if (!this.loggedVisibleFix) {
        this.loggedVisibleFix = true;
        const v = frame.visibleRect;
        log.warn(
          "remote-play",
          `the decoder reported a ${v?.width}x${v?.height} picture in a ${frame.codedWidth}x${frame.codedHeight} frame; ` +
            `the stream says ${fix.w}x${fix.h}: drawing that`,
        );
      }
      frame.close();
      return fixed;
    } catch {
      return frame;
    }
  }

  /** The picture's shape (width / height) its layout follows, as last set on the canvas. */
  private shape = 16 / 9;

  /** The picture on this device (#670, #649). Off, nothing runs for it: no decoder, canvas
   *  context, sound, or per-frame pad polling, and the engine sends none of it. */
  private pictureOn = true;
  /** What this page asked of the engine, repeated on every attach; null: it has not asked (a
   *  reload takes what the session has). */
  private pictureAsked: boolean | null = null;
  private hdrOpening = false;

  constructor(private readonly o: StreamOptions) {
    if (o.pictureHere === false) {
      this.pictureOn = false;
      this.pictureAsked = false;
    }
    this.cv = document.createElement("canvas");
    this.cv.dataset.testid = "rp-canvas";
    // Until the first frame, a 16:9 picture.
    this.cv.style.setProperty("--rp-shape", String(16 / 9));
    this.setFit(o.fit ?? "fit");
    this.replayS = o.replayS ?? 0;
    if (o.picture) this.setPicture(o.picture);
    // The canvas gets its context at the first frame (drawFrame), or at the start for HDR.
  }

  /** The Android device draws the picture itself, behind the page: the page has no picture to record
   *  or to enlarge. */
  get byDevice(): boolean {
    return !!this.device;
  }
  /** A screenshot can be taken of the picture: by the page, or by the app that draws it. */
  get canShoot(): boolean {
    return !this.device || deviceHasShots();
  }
  /** The picture's shape (width / height) as it is shown: 16:9 until a frame says otherwise. */
  get pictureShape(): number {
    return this.shape;
  }
  /** The video's codec string as its decoder was set up with ("" before the first picture). */
  get videoCodec(): string {
    return this.codec;
  }

  /** Picture tools (rpPicture.ts). */
  private tools: PictureTools = DEFAULT_PICTURE;
  /** How frames are drawn, chosen at the first frame: WebGPU in HDR, WebGL 2 (the picture tools
   *  run there; with none on it is one plain pass), or the 2D canvas where WebGL 2 is missing or
   *  failed. Not `desynchronized` in any: Chromium honours it only on Windows and ChromeOS,
   *  where the canvas is presented through its own swap chain/overlay instead of the page's
   *  compositor. The Windows app (only there) showed the picture enlarged from the top-left
   *  corner, cropped on the right and bottom (#538): the canvas's CSS size and object-fit were
   *  not applied. The page's compositor, as on every other platform, scales it to its box. */
  private drawer:
    | { kind: "hdr"; hdr: HdrPresenter }
    | { kind: "gl"; pass: PicturePass }
    | { kind: "2d"; ctx: CanvasRenderingContext2D | null }
    | null = null;
  /** WebGL failed on this stream: the 2D canvas from now on. The Linux app starts there when
   *  WebKitGTK's compositing is off (linux_gpu.rs: older stacks, Safe graphics mode): WebKit then
   *  copies a WebGL canvas back from the GPU every frame, which made the stream lag badly. */
  private noGl = linuxApp();
  /** The HDR presenter made at the start, used from the first frame. */
  private hdr: HdrPresenter | null = null;
  private loggedHdrFrame = false;
  /** The canvas size and shape last logged (logLayout). */
  private laidOut = "";
  /** WebGL's context went away: how long it gets to come back before the 2D canvas. */
  private glLostTimer = 0;
  /** The picture tools stopped for good this session ("failed": no WebGL; "slow": the device
   *  lags). The picture is then drawn plain. */
  private passOff: "failed" | "slow" | "linux" | "device" | null = null;
  private slowFrames = 0;
  /** The Linux app's frames go to WebGL as their YUV planes (rpPicture.ts PlaneReader): handed
   *  over as frames, WebKitGTK converts each NV12 frame to RGB on the CPU in texImage2D (12 ms of
   *  the page's 16.7 at 1080p60 on an RTX 3080 PC: frames backed up and the rate fell to ~40).
   *  Null elsewhere, or after a copy failed (frames as frames from then on). */
  private planes: PlaneReader | null = isTauriEnv() && isLinuxDesktop() ? new PlaneReader() : null;
  /** A copy is under way; the newest frame that came meanwhile waits (older ones are dropped). */
  private planesBusy = false;
  private planesNext: VideoFrame | null = null;
  /** Copies in a row that came back empty (chromaBlank): a few and frames go as frames. */
  private planesBlank = 0;
  /** Copies in a row that stopped short of the last rows (Planes.complete false; a green band
   *  under a Linux app's 1080p picture): a few and the reader copies the whole coded frame, a
   *  few more and frames go as frames. */
  private planesShort = 0;
  /** The copy modes tried after a short copy (nextPlaneMode), each once per picture start. */
  private planesTried = new Set<PlaneMode>();
  /** How the last frame reached WebGL, for the log: "frame" (texImage2D) or "<format>-planes". */
  private input = "";

  /** Upscaling: the picture's box on screen, in CSS pixels (times the pixel ratio of the
   *  window it is in, at each frame, is what it is upscaled to). */
  private boxCss: { w: number; h: number } | null = null;
  private boxWatch: ResizeObserver | null = null;

  /** Watch the picture's size on screen while upscaling is on (layout stays CSS: the box is
   *  sized by the picture's shape and its place, never by the canvas's pixel size). */
  private watchBox(on: boolean): void {
    if (!on) {
      this.boxWatch?.disconnect();
      this.boxWatch = null;
      this.boxCss = null;
      return;
    }
    if (this.boxWatch || typeof ResizeObserver === "undefined") return;
    // CSS size, not device-pixel-content-box: the ratio is read per frame instead, which also
    // follows the window to a screen with another scaling (no resize there).
    const ro = new ResizeObserver((entries) => {
      const r = entries[entries.length - 1].contentRect;
      // A minimized window's 0x0 is not the picture's size (the next real size replaces it).
      if (r.width <= 0 || r.height <= 0) return;
      this.boxCss = { w: r.width, h: r.height };
      // More or fewer points to draw from now on.
      this.pace?.forget();
    });
    ro.observe(this.cv);
    this.boxWatch = ro;
  }

  /** The picture's box on screen in device pixels, or null when not known. */
  private boxPx(): { w: number; h: number } | null {
    const b = this.boxCss;
    if (!b) return null;
    const r = this.cv.ownerDocument.defaultView?.devicePixelRatio ?? 1;
    return { w: Math.round(b.w * r), h: Math.round(b.h * r) };
  }

  /** How much of the upscaling this device has time for (rpPace.ts); null while there is none. */
  private pace: Pace | null = null;
  /** The newest frame that came while the graphics chip still worked on the last one. An older one
   *  is dropped: a late picture is never shown after a newer one came. */
  private waiting: VideoFrame | null = null;
  /** Frames dropped that way, for the log. */
  private chipDrops = 0;
  /** Steps down that were said already, each once a session. */
  private easedSaid = new Set<Work>();

  /** The tools as this device draws them now. */
  private toolsNow(): PictureTools {
    if (this.passOff) return DEFAULT_PICTURE;
    return this.pace ? eased(this.tools, this.pace.work) : this.tools;
  }

  /** What the upscaling is doing (StreamStats.upscale). */
  private upscaled: "smart" | "fsr" | "off" | null = null;

  /** Bring Smart's network to the graphics pass (fetched the first time; FSR 1 draws until it is
   *  there and its shaders are built). */
  private useNetwork(pass: PicturePass): void {
    if (!this.pace || this.pace.work < 2 || this.tools.enhance !== "smart") return pass.setNetwork(null);
    if (this.networks) return pass.setNetwork(this.networks[this.pace.work === 3 ? 0 : 1]);
    void pass.canFloat;
    if (this.networkAsked) return;
    this.networkAsked = true;
    void import("./rpNetwork")
      .then((m) => m.smartNetworks())
      .then(
        (n) => (this.networks = n),
        (e) => {
          log.warn("remote-play", `picture: the upscaling network could not be loaded (${String(e)}): FSR 1 instead`);
        },
      );
  }
  private networks: [Network, Network] | null = null;
  private networkAsked = false;

  /** Hold `frame` back while the graphics chip is busy with the last one? Only with upscaling on:
   *  the plain picture never waits. */
  private chipBusy(pass: PicturePass, frame: VideoFrame): boolean {
    this.waiting?.close();
    const had = this.waiting !== null;
    this.waiting = null;
    if (had) {
      this.chipDrops++;
      // (While the network's shaders are built, the driver is busy with them.)
      if (pass.netState !== "building" && this.pace?.gaveUp()) this.easeOff();
    }
    if (!this.pace?.work || !pass.busy) return false;
    this.waiting = frame;
    return true;
  }

  /** After a picture drawn with upscaling: when the chip is done with it, tell the pace, and draw
   *  the frame that waited. */
  private watchChip(pass: PicturePass, from: number): void {
    const pace = this.pace;
    if (!pace?.work) return;
    if (pass.netState === "failed" && pace.work >= 2 && this.tools.enhance === "smart") {
      log.warn("remote-play", `picture: an upscaling network does not run here (${pass.netError}): the next lighter way instead`);
      this.diag?.fallback(`upscaling network failed (${pass.netError})`);
      pace.down();
      this.easeOff();
    }
    const { work } = pace;
    // While the network's shaders are built, FSR 1 draws: that says nothing about the network.
    const counts = work < 2 || pass.drewNet;
    pass.watch(from, (ms) => {
      if (this.pace === pace && ms !== null && counts) {
        if (this.cv.ownerDocument?.visibilityState === "hidden") pace.forget();
        else if (pace.took(ms, work)) this.easeOff();
      }
      const next = this.waiting;
      this.waiting = null;
      if (next) this.drawFrame(next);
    });
  }

  /** What the work is remembered under (paceKey), once the sizes are known. */
  private paceFor = "";

  /** Whether the work for this device is known or was tried. */
  private settled = false;

  /** The most points the picture can get here: the whole screen. What is timed holds for a window. */
  private screenSize(w: number, h: number): { w: number; h: number } | null {
    const win = this.cv.ownerDocument?.defaultView;
    if (!win?.screen) return null;
    const r = win.devicePixelRatio || 1;
    const k = Math.min((win.screen.width * r) / w, (win.screen.height * r) / h);
    return upscaleSize({ w, h }, { w: w * k, h: h * k });
  }

  /** The sizes are known: go on with what this device had time for the last time. Not known: it is
   *  tried (`warmUp`), or found while playing. */
  private place(pass: PicturePass, from: { w: number; h: number }, to: { w: number; h: number }): void {
    const { pace } = this;
    if (!pace) return;
    const key = paceKey((this.chip ||= pass.chip), from, to, Math.round(1000 / pace.every));
    if (key === this.paceFor) return;
    const first = this.paceFor === "";
    this.paceFor = key;
    // No graphics chip at all (the processor draws): not by itself, and not worth a trial.
    const known = rememberedWork(key) ?? (this.tools.auto && /swiftshader|llvmpipe|softpipe|basic render|software/i.test(this.chip) ? 0 : null);
    if (known === null) return;
    this.settled = true;
    // Another screen while playing: less if it has to be, never up again.
    if (first || known < pace.work) pace.start(known);
  }
  private chip = "";

  /** Before a picture of the stream is drawn. */
  private placeFor(pass: PicturePass, w: number, h: number): void {
    const { pace } = this;
    if (!pace || this.passOff) return;
    const to = this.screenSize(w, cropRect(w, h, this.tools.crop219).h);
    if (!to) return;
    this.place(pass, { w, h }, to);
    if (this.settled) return;
    this.settled = true;
    // The trial was not finished: what nobody chose waits for the next stream.
    if (this.tools.auto) pace.start(0);
  }

  /** What the chip took for each picture of the trial, for the work that is tried now. */
  private tried: number[] = [];
  private triedFor: Work | null = null;
  private triedAt = 0;
  private trials = 0;
  private warmed = false;

  /** While the session starts: build the graphics pass's shaders, and where this device is not known
   *  yet, time the chip with black pictures of the stream's size, from the most work down, until one
   *  takes little enough. A PS5 needs seconds to start a stream; this less than one. */
  private warmUp(): void {
    const { pace } = this;
    if (!pace || this.passOff || this.noGl || !this.ws || typeof VideoDecoder === "undefined" || this.codecChoice === "h265_hdr" || this.device || this.mse) return;
    const from = { w: this.o.width, h: this.o.height };
    const to = this.screenSize(from.w, cropRect(from.w, from.h, this.tools.crop219).h);
    if (!to) {
      this.warmed = true;
      return;
    }
    const d = this.drawer ?? this.pickDrawer();
    if (d.kind !== "gl" || d.pass.lost || d.pass.busy) return;
    this.place(d.pass, from, to);
    if (pace.work >= 2 && this.tools.enhance === "smart") {
      this.useNetwork(d.pass);
      if (!this.networks) return;
    }
    try {
      if (this.triedFor !== pace.work) {
        if (!d.pass.warm(eased(this.tools, pace.work)) && d.pass.netState !== "failed") return;
        this.triedFor = pace.work;
        this.tried = [];
        this.triedAt = performance.now();
        if (d.pass.netState === "failed" && pace.work >= 2) return void pace.down();
      }
      if (this.settled || this.trials >= TRIALS || pace.work === 0) {
        this.warmed = true;
        return;
      }
      const at = performance.now();
      const work = pace.work;
      d.pass.begin();
      // Drawn at the stream's size from a small picture: handing a large one over is not the tools' work.
      d.pass.render(new ImageData(64, 36), from.w, from.h, eased(this.tools, work), to);
      d.pass.watch(at, (ms) => this.tryNext(pace, work, ms));
    } catch (e) {
      this.warmed = true;
      log.warn("remote-play", `picture: the tools could not be tried (${String(e)})`);
    }
  }

  private tryNext(pace: Pace, work: Work, ms: number | null): void {
    // The stream is here: what was not finished is found while playing.
    if (this.pace !== pace || pace.work !== work || this.decoded || this.warmed) return;
    this.trials++;
    if (ms !== null) this.tried.push(ms);
    // One after the other, for a while: a chip with little to do sleeps, needs a quarter of a second to
    // wake up, and looks three times as slow until then. (Ten pictures at five times the limit are no
    // sleepy chip, nor is one in all that time.)
    const since = performance.now() - this.triedAt;
    const long = since >= TRY_MS;
    if (!this.tried.length && since >= TRY_MS * 5) {
      // The page was held up all the time, nothing could be timed: no result.
      this.warmed = true;
      return;
    }
    const hopeless = this.tried.length > 0 && (long || this.tried.length >= 10) && Math.min(...this.tried) > pace.every * 2;
    if (!hopeless && (this.tried.length < TRY_EACH || !long)) return this.trials < TRIALS ? this.warmUp() : undefined;
    // For the same reason not the middle one but a quick one. Too hopeful is put right while playing.
    const middle = [...this.tried].sort((a, b) => a - b)[this.tried.length >> 3];
    const what = `${WORK_NAMES[work]} takes ${middle.toFixed(1)} ms`;
    // Chosen by the person, FSR 1 stays as long as it keeps up; by itself it must be as quick as a network.
    if (tooLong(middle, this.tools.auto ? 2 : work, pace.every)) {
      pace.down();
      log.info("remote-play", `picture: ${what} here: too long, ${WORK_NAMES[pace.work]} next`);
      if (pace.work) return;
    } else log.info("remote-play", `picture: ${what} here`);
    this.settled = true;
    rememberWork(this.paceFor, pace.work);
  }

  /** The work went down: keep it for the next time, and say so once, quietly. */
  private easeOff(): void {
    const work = this.pace?.work ?? 0;
    log.info("remote-play", `picture: upscaling is now ${WORK_NAMES[work]} (${this.pace?.middle?.toFixed(1) ?? "?"} ms a picture before)`);
    if (this.paceFor) rememberWork(this.paceFor, work);
    this.diag?.fallback(`upscaling eased to ${WORK_NAMES[work]}`);
    // The lighter network looks much the same: nothing to say.
    if (work === 2 || this.easedSaid.has(work)) return;
    this.easedSaid.add(work);
    this.o.onPictureOff?.(work === 1 ? "lighter" : "slow");
  }

  /** Set the picture tools; they apply from the next frame. */
  setPicture(p: PictureTools): void {
    this.tools = p;
    // The same upscaling with another colour: what is known about this device stays.
    const work = workOf(p);
    if (work !== (this.pace?.most ?? 0)) {
      this.pace = work ? new Pace(work, 1000 / (this.o.fps ?? 60)) : null;
      this.paceFor = "";
      this.settled = false;
      this.triedFor = null;
      this.trials = 0;
      this.warmed = false;
    }
    this.cv.style.imageRendering = p.pixelated ? "pixelated" : "";
    this.watchBox(upscales(p));
    this.toDevice();
  }

  /** What the app draws the device's picture with; null: its decoder draws by itself. */
  private devicePlan(): DevicePlan | null {
    return this.passOff || !deviceHasTools() ? null : devicePlan(this.tools, this.compareAt);
  }

  /** The tools changed while the device draws the picture: the app is told. Where that takes the
   *  other way onto the screen, its decoder starts again, with a new key frame. */
  private toDevice(now = false): void {
    clearTimeout(this.deviceTimer);
    const meter = this.deviceVideo;
    // Not decoding at the moment: the next start asks again.
    if (!this.device || !meter || this.video?.state !== "configured") return;
    const plan = this.devicePlan();
    if (!plan && meter.path === "direct") return;
    if (!plan && !now) {
      // A slider on its way past the middle is no tool for a moment: that is not worth a start.
      this.deviceTimer = setTimeout(() => this.toDevice(true), DEVICE_TOOLS_OFF_MS);
      sendPlan(AS_IT_CAME);
      return;
    }
    if (plan && meter.path === "shaders") return sendPlan(plan);
    log.info("remote-play", `picture: the Android device draws it ${plan ? "with the picture tools" : "straight from the decoder"} now`);
    this.startVideoAgain();
  }

  /** What the app's decoder says beside its pictures. */
  private fromDevice(r: DeviceReport): void {
    const meter = this.deviceVideo;
    if (!meter) return;
    if (r.b) {
      // Its shaders are being built: that is no decoder that gives no pictures (the app has its own
      // limit for it), and what comes meanwhile would only be old when it can be shown.
      this.deviceBuilds = true;
      this.waitingSince = performance.now();
    } else if (this.deviceBuilds && r.s === "ok") {
      this.deviceBuilds = false;
      this.sawKey = false;
      this.ws?.send(JSON.stringify({ keyframe: true }));
    }
    if (r.g && meter.add(r.g)) {
      this.deviceToolsOff("slow", `${meter.lately} ms a picture, more than the ${meter.budget} ms there are`);
    } else if (r.s === "error" && r.f) this.deviceToolsOff("device", r.e || "no reason given");
  }

  /** The device's tools do not work, or not fast enough: its decoder draws by itself again. */
  private deviceToolsOff(why: "slow" | "device", reason: string): void {
    if (this.passOff || !this.deviceVideo) return;
    log.warn("remote-play", `picture: the tools are off, the Android device's decoder draws by itself again (${reason})`);
    this.diag?.fallback(`picture tools off on the Android device's picture: ${reason}`);
    this.deviceVideo.off = reason;
    this.picturePassOff(why);
    this.startVideoAgain();
  }

  /** A new decoder, and a key frame for it. */
  private startVideoAgain(): void {
    const old = this.video;
    this.video = null;
    try {
      old?.close();
    } catch {
      // Already closed.
    }
    this.sawKey = false;
    this.queued = [];
    this.waitingSince = 0;
    if (this.header) this.openVideo();
    this.ws?.send(JSON.stringify({ keyframe: true }));
  }

  /** Compare: left of this part of the picture's width (0-1) it is drawn as it came. Never saved. */
  private compareAt: number | null = null;

  /** Show the picture as it came beside the one with the tools (null: not any more). A picture that
   *  stands still changes with the next frame: the PS5 sends them all the time. */
  setCompare(at: number | null): void {
    this.compareAt = at === null ? null : Math.min(1, Math.max(0, at));
    this.toDevice();
  }

  /** Why the picture tools are off this session, or null. */
  get pictureOff(): "failed" | "slow" | "linux" | "device" | null {
    return this.passOff;
  }

  private picturePassOff(why: "failed" | "slow" | "linux" | "device"): void {
    if (this.passOff) return;
    this.passOff = why;
    this.o.onPictureOff?.(why);
  }

  /** The drawer for the next frame, made on first use. */
  private pickDrawer(): NonNullable<RemotePlayStream["drawer"]> {
    if (linuxApp() && (sharpens(this.tools) || debands(this.tools))) this.picturePassOff("linux");
    if (this.hdr && !this.hdr.lost && this.hdr.canvas === this.cv) {
      this.diag?.set({ draw_path: "hdr" });
      return (this.drawer = { kind: "hdr", hdr: this.hdr });
    }
    if (!this.noGl) {
      try {
        const pass = new PicturePass(this.cv);
        this.watchGl(this.cv);
        this.diag?.set({ draw_path: "gl" });
        return (this.drawer = { kind: "gl", pass });
      } catch (e) {
        log.warn("remote-play", `no WebGL 2 for the picture (${String(e)}): drawing with the 2D canvas`);
        this.diag?.fallback(`no WebGL 2: 2D canvas (${String(e)})`);
        this.noGl = true;
      }
    }
    this.diag?.set({ draw_path: "2d" });
    let ctx = this.cv.getContext("2d", { alpha: false });
    if (!ctx) {
      // The canvas already holds another kind of context (WebGL made, then a shader failed).
      this.replaceCanvas();
      ctx = this.cv.getContext("2d", { alpha: false });
    }
    return (this.drawer = { kind: "2d", ctx });
  }

  /** WebGL's context can be lost (a driver reset, the GPU process restarting, a move between
   *  windows): wait a moment for it to come back, then go on with the 2D canvas. */
  private watchGl(c: HTMLCanvasElement): void {
    c.addEventListener("webglcontextlost", (e) => {
      // Ended: the context was given back on purpose (releasePicture).
      if (c !== this.cv || this.ended) return;
      e.preventDefault(); // so it can be restored
      log.warn("remote-play", "the picture's WebGL context was lost; waiting for it to come back");
      window.clearTimeout(this.glLostTimer);
      this.glLostTimer = window.setTimeout(() => {
        if (c !== this.cv || !(this.drawer?.kind === "gl" && this.drawer.pass.lost)) return;
        this.glFailed("its WebGL context did not come back");
      }, 3000);
    });
    c.addEventListener("webglcontextrestored", () => {
      if (c !== this.cv || this.noGl || this.ended) return;
      window.clearTimeout(this.glLostTimer);
      try {
        this.drawer = { kind: "gl", pass: new PicturePass(c) };
        log.info("remote-play", "the picture's WebGL context is back");
      } catch (e) {
        this.glFailed(String(e));
      }
    });
  }

  /** WebGL cannot draw the picture: the 2D canvas from now on, on a new canvas element. */
  private glFailed(why: string): void {
    log.warn("remote-play", `the picture could not be drawn with WebGL (${why}): drawing with the 2D canvas`);
    this.diag?.fallback(`WebGL failed: 2D canvas (${why})`);
    this.noGl = true;
    this.replaceCanvas();
  }

  /** The HDR display failed mid-stream: the session stays HDR, drawn by WebGL or 2D (the
   *  browser converts it to SDR); the next start asks for SDR (the store sets that). */
  private hdrFailed(why: string): void {
    log.warn("remote-play", `HDR could not be shown (${why}): showing the picture as SDR`);
    this.diag?.fallback(`HDR display failed: SDR (${why})`);
    this.hdr?.dispose();
    this.hdr = null;
    this.replaceCanvas();
    this.o.onHdrOff?.(why, true);
  }

  /** A fresh canvas in the old one's place: a canvas keeps the first kind of context it gave,
   *  so changing how frames are drawn needs a new element. It takes over the old one's classes,
   *  fit, shape and size; the screens find it as `canvas` (picture-in-picture as a video keeps
   *  showing the old one until it is opened again). */
  private replaceCanvas(): void {
    const old = this.cv;
    // The old canvas's context goes now, not when the canvas is collected.
    if (this.drawer?.kind === "gl") this.drawer.pass.release();
    this.drawer = null;
    const c = document.createElement("canvas");
    c.className = old.className;
    for (const [k, v] of Object.entries(old.dataset)) if (v !== undefined) c.dataset[k] = v;
    c.style.cssText = old.style.cssText;
    c.width = old.width;
    c.height = old.height;
    this.cv = c;
    try {
      old.replaceWith(c);
    } catch {
      // Not on a page.
    }
    if (this.boxWatch) {
      this.watchBox(false);
      this.watchBox(upscales(this.tools));
    }
  }

  /** The instant replay window asked for now (it can change while the stream runs). */
  private replayS = 0;

  /** Instant replay on (seconds) or off (0), for the running session; also the next start's. */
  setReplay(seconds: number): void {
    if (this.replayS === seconds) return;
    this.replayS = seconds;
    const ws = this.ws;
    if (ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ replay_s: seconds }));
  }

  /** One line in the logs each time the picture changes size: where the canvas is laid out
   *  against what it draws, so a report of a cut-off picture (#538, #575) says which. */
  private logLayout(streamW: number, streamH: number): void {
    try {
      const c = this.cv;
      const win = c.ownerDocument.defaultView;
      const r = c.getBoundingClientRect();
      const place = c.parentElement?.getBoundingClientRect();
      const n = (v: number | undefined) => (v === undefined ? "?" : v.toFixed(0));
      log.info(
        "remote-play",
        `picture: stream ${streamW}x${streamH}, canvas ${c.width}x${c.height} px, shown ${n(r.width)}x${n(r.height)} ` +
          `in ${n(place?.width)}x${n(place?.height)} css px, fit ${c.dataset.fit}, ratio ${win?.devicePixelRatio ?? "?"}, ` +
          `window ${win?.innerWidth ?? "?"}x${win?.innerHeight ?? "?"}${win !== window ? " (pop-out)" : ""}, ` +
          `drawn with ${this.drawer?.kind ?? "?"}${this.drawer?.kind === "gl" && this.input ? `, input ${this.input}` : ""}, tools ${JSON.stringify(this.tools)}${this.passOff ? ` (off: ${this.passOff})` : ""}, ` +
          `latency ${stagesLogText(this.stages.summary(performance.now()))}`,
      );
    } catch {
      // Only a log line.
    }
  }

  /** How the picture fills the place it is shown in (see PictureFit). */
  setFit(fit: PictureFit): void {
    const f: PictureFit = fit in FIT_CLASS ? fit : "fit";
    this.cv.className = canvasClass(f);
    this.cv.dataset.fit = f;
  }

  get host(): string {
    return this.o.host;
  }

  get currentPhase(): StreamPhase {
    return this.phase;
  }

  /** The sound's context and player. Made at the start, and when the picture comes back on. */
  private openSound(): void {
    try {
      // The console sends 48 kHz: a context at that rate never resamples 10 ms pieces.
      this.audioCtx = new AudioContext({ sampleRate: 48000, latencyHint: "interactive" });
    } catch {
      try {
        this.audioCtx = new AudioContext({ latencyHint: "interactive" });
      } catch (e) {
        // No Web Audio here: the picture still plays. Thrown on, it left the stream connecting.
        log.warn("remote-play", `no sound output here (${String(e)}): playing without sound`);
        return;
      }
    }
    // iOS 14 can open it at 22 kHz, which is dull, and the next one at 44 kHz.
    for (let i = 0; i < 3 && this.audioCtx.sampleRate < 32000; i++) {
      const low = this.audioCtx;
      this.audioCtx = new AudioContext({ latencyHint: "interactive" });
      void low.close().catch(() => {});
    }
    // iOS refuses to start the output while another app or a call holds the audio session
    // ("Failed to start the audio device"): not a crash. The next tap or key tries again
    // (watchSoundBlocked), and the stream shows Turn on sound meanwhile.
    this.audioCtx.resume().catch((e: unknown) => log.info("remote-play", `sound output not started yet: ${String(e)}`));
    this.watchSoundBlocked(this.audioCtx);
    this.gainNode = this.audioCtx.createGain();
    this.gainNode.gain.value = this.volume;
    this.gainNode.connect(this.audioCtx.destination);
    // The sound's player loads alongside: the session does not wait for it (the first moment's
    // sound, before it is ready, is left out).
    this.workletLoading = true;
    void this.openWorklet().finally(() => {
      this.workletLoading = false;
    });
  }

  /** Whether this device shows the stream (see `pictureOn`). */
  get pictureHere(): boolean {
    return this.pictureOn;
  }

  /** Turn the picture, sound and controller on this device off, or back on, for this session.
   *  The session and everyone else's stream go on; back on needs no restart (the engine sends
   *  the headers again and the next keyframe). */
  setPictureHere(on: boolean): void {
    if (this.ended) return;
    if (on === this.pictureOn) return;
    this.pictureAsked = on;
    this.applyPicture(on);
    const ws = this.ws;
    if (ws?.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify({ picture: on }));
      // An older engine does not know `picture` and goes on sending: the next frames need a key.
      if (on) ws.send(JSON.stringify({ keyframe: true }));
    }
  }

  private applyPicture(on: boolean): void {
    // Over: nothing is opened again (a new AudioContext and the draw loop would outlive the
    // stream, with nothing left to close them).
    if (this.ended) return;
    if (on === this.pictureOn) return;
    this.pictureOn = on;
    if (on) {
      this.reopenPicture();
    } else {
      this.dropPicture();
      // Paused here: no rumble plays while the picture is off, and none is left running.
      this.stopRumble();
    }
    this.o.onPictureHere?.(on);
  }

  /** Everything that works for this device's picture and sound goes. The codec headers stay. */
  private dropPicture(): void {
    this.ticking = false;
    // Its sound goes too; the next header decides again how this device plays it.
    this.stopMseAudio();
    try {
      this.rafWin.cancelAnimationFrame(this.raf);
    } catch {
      // That window is gone.
    }
    window.clearTimeout(this.glLostTimer);
    const header = this.header;
    const rect = this.spsRect;
    this.resetMedia();
    this.header = header;
    this.spsRect = rect;
    this.closeAudio();
    this.audioHealth = { path: "scheduled", avgMs: 0, minMs: 0, corrMs: 0, concealed: 0, trimmedMs: 0 };
    this.audioMs = 0;
    this.releasePicture();
    // A canvas keeps the first context it gave, and this one's was just given back.
    this.replaceCanvas();
    this.laidOut = "";
    this.lastPad = "";
    this.lastPadFrom = "";
    for (const w of [...this.frameWaiters]) w();
  }

  /** The picture and sound start over; the next keyframe brings the picture. */
  private reopenPicture(): void {
    this.planes = isTauriEnv() && isLinuxDesktop() ? new PlaneReader() : null;
    this.planesShort = 0;
    this.planesTried.clear();
    this.openSound();
    this.ticking = true;
    this.schedule();
    this.openHdr();
    if (this.header && !this.video) this.openVideo();
    if (this.audioHeader && !this.audioWorker) this.pipe().header(this.audioHeader);
  }

  /** The picture came back on in an HDR session: its presenter again, on the new canvas. */
  private openHdr(): void {
    if (this.codecChoice !== "h265_hdr" || this.hdr) return;
    const cv = this.cv;
    // A frame drawn meanwhile would take the canvas with another kind of context.
    this.hdrOpening = true;
    void HdrPresenter.create(cv).then(
      (hdr) => {
        this.hdrOpening = false;
        if (this.ended || !this.pictureOn || this.cv !== cv) return hdr.dispose();
        this.hdr = hdr;
      },
      (e) => {
        this.hdrOpening = false;
        this.hdrFailed(String(e));
      },
    );
  }

  /** Start the session (call from the click that asks for it, so sound may play). */
  async start(): Promise<void> {
    const { width, height } = this.o;
    // The Linux app lays the picture out again when its window comes back (lib/repaintOnRestore.ts).
    if (isTauriEnv() && isLinuxDesktop()) {
      this.restoreOff = watchRestore(window, () => {
        if (this.ended) return;
        relayoutElement(this.cv);
        // The next frame logs where the picture is now.
        this.laidOut = "";
      });
    }
    if (this.pictureOn) this.openSound();
    const pref = this.o.codec ?? "auto";
    this.diag = beginRpClientSession(pref);
    // A report made while the session runs has its controller effects so far.
    this.diag.live(() => ({ pad_feedback: this.padFeedback(), ...(this.deviceVideo ? { device_video: this.deviceVideo.facts() } : {}) }));
    const [hevc, hdr] = await Promise.all([
      pref === "h264" ? Promise.resolve(false) : chooseCodec(width, height).then((c) => c === "h265"),
      pref === "hdr" ? hdrSupport(width, height) : Promise.resolve(null),
    ]);
    // Stopped while waiting: no socket, no console woken, nothing behind a page that has gone on.
    if (this.ended) return;
    let { codec, hdrOff } = pickCodec(pref, hevc, hdr);
    const forced = safeGetItem(FORCE_KEY) === "1" && androidDecodesAvc(width, height);
    if (forced) codec = "h264";
    if (codec === "h265_hdr" && this.pictureOn) {
      // The HDR canvas is set up before the console is asked: if it cannot be, the session is
      // plain HEVC from the start.
      try {
        const hdr = await HdrPresenter.create(this.cv);
        // Stopped while it was being made: `finish` has already let go of everything else, so
        // one kept now is never disposed (it holds a graphics device of its own).
        if (this.ended) {
          hdr.dispose();
          return;
        }
        this.hdr = hdr;
      } catch (e) {
        codec = hevc ? "h265" : "h264";
        hdrOff = String(e);
      }
      if (this.ended) return;
    }
    if (hdrOff) {
      log.warn("remote-play", `HDR was asked for but is not used (${hdrOff}): streaming ${codec}`);
      this.diag?.fallback(`HDR not used (${hdrOff}): ${codec}`);
      this.o.onHdrOff?.(hdrOff, false);
    }
    this.diag?.set({ codec_asked: codec, hdr: codec === "h265_hdr" });
    const byDevice = codec === "h264" && (forced || (!(await canDecodeAvc(width, height)) && androidDecodesAvc(width, height)));
    if (this.ended) return;
    if (byDevice) {
      log.info("remote-play", `the picture is decoded by the Android device itself (${forced ? "asked for" : "its WebView has no H.264"})`);
      this.diag?.fallback("Android's own decoder: the WebView has no H.264");
      this.annexB = true;
      this.diag?.set({ draw_path: "device" });
      this.deviceVideo = new DeviceVideoMeter(this.o.fps ?? 60);
      this.device = new PictureWindow(() => this.cv, () => this.shape);
      this.device.start();
    } else if (codec === "h264" && !(await canDecodeAvc(width, height))) {
      // Found before the console is woken or asked to stream.
      if (this.ended) return;
      this.decoderEvent({ event: "no_decoder", codec: "avc1", coded_width: width, coded_height: height });
      this.endReason ??= "no H.264 decoder";
      this.o.onError({ code: "no_decoder", detail: "" });
      this.finish();
      return;
    }
    if (this.ended) return;
    this.codecChoice = codec;
    this.hevc = codec !== "h264";
    this.connect(!!this.o.attach);
    this.ticking = this.pictureOn;
    this.schedule();
    this.watchHidden();
    let lastDecoded = 0;
    let lastBytes = 0;
    // A hidden page's timers are slowed on purpose: not a stall.
    this.stallTimer = window.setInterval(() => {
      // The page is gone (a window torn down under a stream that was never stopped): no meter.
      if (typeof document === "undefined") {
        clearInterval(this.stallTimer);
        return;
      }
      if (document.visibilityState === "hidden") this.stalls.pause();
      else this.stalls.tick(performance.now());
    }, StallMeter.EVERY_MS);
    this.statsTimer = window.setInterval(() => {
      const stages = this.stages.summary(performance.now());
      const softwareDecode = this.watchSoftwareDecode(stages.decode);
      this.o.onStats({
        softwareDecode,
        soundBlocked: this.soundBlocked(),
        soundUnavailable: this.soundUnavailable,
        soundMissing: this.soundMissing,
        fps: this.decoded - lastDecoded,
        mbps: ((this.bytes - lastBytes) * 8) / 1e6,
        // The system's media player decodes out of sight: no time to show (it said 0.0 ms, #720).
        decodeMs: this.mse ? null : this.decodeMs,
        codec: this.codec,
        hdr: this.codecChoice === "h265_hdr",
        audioMs: this.audioMs,
        underruns: this.underruns,
        audio: this.currentAudioHealth(),
        upscale: this.pace && { how: this.upscaled, ms: this.pace.middle, w: this.cv.width, h: this.cv.height },
        rttMs: this.rttMs,
        consoleRttMs: this.consoleRttMs,
        ps5Mbps: this.ps5Mbps,
        sameUserInFront: this.sameUserInFront,
        consoleFps: this.consoleFps,
        pageSkips: this.pageSkips,
        stages,
        decoderRestarts: this.decoderRestarts,
        ...this.lastLoss,
      });
      lastDecoded = this.decoded;
      lastBytes = this.bytes;
      this.ping();
      this.watchDecoder();
      if (this.decoded && Date.now() - this.lastLatencyLog > LATENCY_LOG_MS) {
        this.lastLatencyLog = Date.now();
        log.info("remote-play", `latency: ${this.linkLogText()}; ${this.audioLogLine()}`);
      }
    }, 1000);
  }

  /** A page in the background has no animation frames, so nothing would read the pad again: what
   *  was held when it went away would stay held on the console until it comes back. */
  private watchHidden(): void {
    const away = () => {
      if (document.visibilityState === "hidden") {
        this.o.onHidden?.();
        this.stopRumble();
      }
      this.sendPad();
    };
    // The window left (another app in front): a rumble playing must not go on shaking the pad.
    const blur = () => this.stopRumble();
    document.addEventListener("visibilitychange", away);
    window.addEventListener("pagehide", away);
    window.addEventListener("blur", blur);
    this.hiddenOff = () => {
      document.removeEventListener("visibilitychange", away);
      window.removeEventListener("pagehide", away);
      window.removeEventListener("blur", blur);
    };
  }

  /** Whether the browser holds the sound back (the context is not running). */
  soundBlocked(): boolean {
    const st = this.audioCtx?.state as string | undefined;
    return !!st && st !== "running" && st !== "closed";
  }

  /** Ask for the sound again: from a click or key press (which autoplay rules require). */
  resumeSound(): void {
    const actx = this.audioCtx;
    if (actx && this.soundBlocked()) void actx.resume().catch(() => {});
    this.mseAudio?.resume();
    this.mse?.resumeSound();
  }

  /** The browser may refuse to start the sound when the session did not start right after a
   *  click (a launch that first woke the console or started the game, a session rejoined after
   *  a reload), or stop it later (another app took the sound device, an incoming call on a
   *  phone). Then the next click or key press anywhere in the app starts it again, and the
   *  stream shows a "Click for sound" button meanwhile (StreamStats.soundBlocked). */
  private watchSoundBlocked(actx: AudioContext): void {
    const wake = () => {
      if (this.audioCtx !== actx || this.ended) return off();
      if (actx.state === "running") return off();
      void actx.resume().catch(() => {});
    };
    const events = ["pointerdown", "keydown", "touchend"] as const;
    let armed = false;
    const on = () => {
      if (armed) return;
      armed = true;
      for (const ev of events) window.addEventListener(ev, wake, { capture: true });
    };
    const off = () => {
      if (!armed) return;
      armed = false;
      for (const ev of events) window.removeEventListener(ev, wake, { capture: true });
    };
    actx.addEventListener("statechange", () => {
      if (this.audioCtx !== actx || actx.state === "closed") return off();
      if (actx.state === "running") off();
      else {
        log.info("remote-play", `sound: the browser holds it back (${actx.state}); the next click or key starts it`);
        on();
      }
    });
    // A context made outside a click starts suspended without a statechange.
    window.setTimeout(() => {
      if (this.audioCtx === actx && !this.ended && actx.state !== "running" && actx.state !== "closed") {
        log.info("remote-play", `sound: the browser holds it back (${actx.state}); the next click or key starts it`);
        on();
      }
    }, 0);
    this.soundUnlockOff = off;
  }

  /** The sound's player: the worklet's ring buffer (rpAudioWorklet.js), fed by a decoding
   *  worker where one can decode Opus, else by the page. No worklet: frames are scheduled one by
   *  one from the page. */
  private async openWorklet(): Promise<void> {
    this.setAudioBuffer(this.o.audioBufferMs ?? 60);
    const actx = this.audioCtx;
    this.soundSchedule.reset(actx?.sampleRate);
    if (!actx?.audioWorklet || !this.gainNode) {
      log.warn("remote-play", `sound: no audio worklet here: each frame is scheduled on the page (${actx?.sampleRate} Hz)`);
      return;
    }
    let node: AudioWorkletNode;
    try {
      await actx.audioWorklet.addModule(audioWorkletUrl);
      if (this.ended || this.audioCtx !== actx || !this.gainNode) return;
      node = new AudioWorkletNode(actx, "rp-audio", { outputChannelCount: [2] });
      node.port.onmessage = (e: MessageEvent) => this.onWorkletStats(e.data);
      node.connect(this.gainNode);
    } catch (e) {
      log.warn("remote-play", `sound: the audio worklet did not load (${String(e)}): each frame is scheduled on the page`);
      return;
    }
    this.worklet = node;
    this.audioHealth.path = "page";
    this.setAudioBuffer(this.o.audioBufferMs ?? 60);
    // Not waited for: the session starts now, the page decodes until the worker is ready.
    void this.openAudioWorker(node);
  }

  /** Decode the sound in a worker that hands it straight to the worklet, where workers have an
   *  Opus AudioDecoder (Chromium, Safari 26); otherwise the page decodes it. */
  private async openAudioWorker(node: AudioWorkletNode): Promise<void> {
    if (typeof Worker === "undefined" || typeof MessageChannel === "undefined") return;
    let worker: Worker;
    try {
      worker = new Worker(new URL("./rpAudioWorker.ts", import.meta.url), { type: "module" });
    } catch (e) {
      log.info("remote-play", `sound: no decoding worker (${String(e)}): decoded on the page`);
      return;
    }
    const ok = await new Promise<boolean>((resolve) => {
      const t = window.setTimeout(() => resolve(false), 2000);
      worker.onmessage = (e: MessageEvent) => {
        if (e.data && typeof e.data === "object" && "ready" in e.data) {
          window.clearTimeout(t);
          resolve(!!e.data.ready);
        }
      };
      worker.onerror = () => {
        window.clearTimeout(t);
        resolve(false);
      };
      worker.postMessage({ probe: true });
    });
    if (!ok || this.ended || this.worklet !== node) {
      worker.terminate();
      if (!ok) log.info("remote-play", "sound: a worker here cannot decode Opus: decoded on the page");
      return;
    }
    const ch = new MessageChannel();
    worker.postMessage({ port: ch.port1 }, [ch.port1]);
    node.port.postMessage({ feed: ch.port2 }, [ch.port2]);
    // The stream may have started while the worker got ready: it takes over from the page's
    // decoder with the header the page already has.
    if (this.audioHeader) {
      const rec = new Uint8Array(this.audioHeader.length + 1);
      rec[0] = 3;
      rec.set(this.audioHeader, 1);
      worker.postMessage(rec.buffer, [rec.buffer]);
    }
    this.audioPipe?.reset();
    worker.onmessage = (e: MessageEvent) => {
      const said = e.data as { concealed?: unknown; failed?: unknown } | null;
      if (said?.failed) return this.audioWorkerFailed("its decoder failed");
      const c = said?.concealed;
      if (typeof c === "number") this.workerConcealed = c;
    };
    worker.onerror = (e) => this.audioWorkerFailed(e.message || "error");
    this.audioWorker = worker;
    this.audioHealth.path = "worker";
  }

  /** The decoding worker failed mid-session: the page decodes from here on. */
  private audioWorkerFailed(why: string): void {
    const w = this.audioWorker;
    if (!w) return;
    log.warn("remote-play", `sound: the decoding worker failed (${why}): decoded on the page from now on`);
    this.decoderEvent({ event: "audio_error", path: "worker", codec: "opus", error: why });
    this.diag?.fallback(`sound worker failed: decoded on the page (${why})`);
    this.audioWorker = null;
    w.onmessage = null;
    w.onerror = null;
    w.terminate();
    this.worklet?.port.postMessage({ close: true });
    if (this.worklet) this.audioHealth.path = "page";
    if (this.audioHeader) this.pipe().header(this.audioHeader);
  }

  /** What the worklet says every ~64 ms (RpRing.stats). */
  private onWorkletStats(d: unknown): void {
    if (!d || typeof d !== "object") return;
    const s = d as Record<string, unknown>;
    const n = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : 0);
    this.audioMs = n(s.ms);
    this.underruns = n(s.under);
    const h = this.audioHealth;
    h.avgMs = n(s.avgMs);
    h.minMs = n(s.minMs);
    h.corrMs = n(s.corrMs);
    h.trimmedMs = n(s.trimmedMs);
    h.targetNowMs = n(s.targetMs);
  }

  private currentAudioHealth(): AudioHealth {
    return { ...this.audioHealth, concealed: this.workerConcealed + (this.audioPipe?.concealed ?? 0) };
  }

  private audioLogLine(): string {
    return audioLogText(this.currentAudioHealth(), this.underruns, this.audioTargetMs);
  }

  /** The page's own decoder for the sound. */
  private pipe(): OpusPipe {
    if (!this.audioPipe) {
      this.audioPipe = new OpusPipe(
        (planes, scale) => this.play(planes, scale),
        undefined,
        () => {
          if (this.startMseAudio()) return;
          if (this.mse && !this.mseSound && mseOpusSupported()) {
            this.mseSound = true;
            this.mse.startSound();
            if (this.audioHeader) this.mse.onMessage(tagRecord(3, this.audioHeader));
            return;
          }
          this.startWasmAudio();
        },
      );
    }
    return this.audioPipe;
  }

  /** The sound decoded by the WebAssembly Opus decoder, for a device with no Opus in WebCodecs or
   *  its media player. The same pipe (order, FEC, concealment) and the same worklet or schedule
   *  as WebCodecs' sound, so it counts as played the same way. */
  private startWasmAudio(): void {
    if (this.wasmAudio || this.ended) return;
    this.wasmAudio = true;
    log.warn("remote-play", "sound: no Opus decoder in WebCodecs or the media player here: decoding it with WebAssembly");
    this.audioPipe?.reset();
    this.audioPipe = new OpusPipe(
      (planes, scale) => this.play(planes, scale),
      wasmOpusCodecs,
      () => {
        this.soundUnavailable = true;
        log.warn("remote-play", "sound: this device can't decode the stream's Opus sound, so there is none");
        this.decoderEvent({ event: "audio_error", path: "wasm", codec: "opus", error: "no Opus decoder" });
        this.diag?.set({ audio_path: "none" });
      },
    );
    this.diag?.set({ audio_path: "wasm" });
    this.decoderEvent({ event: "audio_decoder", path: "wasm", codec: "opus" });
    if (this.audioHeader) this.audioPipe.header(this.audioHeader);
  }

  /** The sound's parts go: worker, worklet, context (the worklet's port would otherwise keep
   *  this whole stream, its canvas and WebGL context alive: an AudioWorkletNode outlives its
   *  closed context while its port listens). */
  private closeAudio(): void {
    this.soundUnlockOff?.();
    this.soundUnlockOff = null;
    const w = this.audioWorker;
    this.audioWorker = null;
    if (w) {
      w.onmessage = null;
      w.onerror = null;
      w.terminate();
    }
    this.audioPipe?.reset();
    const node = this.worklet;
    this.worklet = null;
    if (node) {
      node.port.onmessage = null;
      try {
        node.port.postMessage({ close: true });
        node.port.close();
        node.disconnect();
      } catch {
        // Already gone.
      }
    }
    try {
      this.gainNode?.disconnect();
    } catch {
      // Already gone.
    }
    this.gainNode = null;
    const actx = this.audioCtx;
    this.audioCtx = null;
    if (actx && actx.state !== "closed") void actx.close().catch(() => {});
  }

  /** The picture's GPU parts go now, the WebGL context given back (not left to whenever the
   *  canvas is collected: a page that played many sessions kept every one's). */
  private releasePicture(): void {
    if (this.drawer?.kind === "gl") this.drawer.pass.release();
    this.drawer = null;
    this.hdr?.dispose();
    this.hdr = null;
    this.planes = null;
    // Its pixels too (a 2D canvas keeps them until it is collected; something on the page may
    // hold the ended stream a while: React keeps old callbacks, and with them old renders).
    try {
      this.cv.width = 0;
      this.cv.height = 0;
    } catch {
      // Not a canvas we can size.
    }
  }

  private setPhase(p: StreamPhase): void {
    this.phase = p;
    this.o.onPhase(p);
  }

  private connect(attachOnly: boolean): void {
    const { width, height } = this.o;
    const url = getEngineUrl().replace(/^http/, "ws") + "/api/ps5/rp/ws";
    const ws = new WebSocket(url);
    ws.binaryType = "arraybuffer";
    this.ws = ws;
    // The engine let go of this page's pad when its last socket left: what is held goes again.
    this.lastPad = "";
    this.lastPadFrom = "";
    if (!attachOnly) this.setPhase("connecting");
    ws.onopen = () => {
      this.socketOpened = true;
      ws.send(
        JSON.stringify({
          host: this.o.host,
          regist_key: this.o.registKey,
          rp_key: this.o.rpKey,
          // An older engine ignores this.
          ...(this.o.accountId ? { account_id: this.o.accountId } : {}),
          width,
          height,
          fps: this.o.fps,
          codec: this.codecChoice,
          ...(this.o.bitrateKbps ? { bitrate_kbps: this.o.bitrateKbps } : {}),
          keep_alive_s: this.o.keepAliveS,
          attach_only: attachOnly,
          low_latency: !!this.o.lowLatency,
          ...(this.o.mic ? { mic: true } : {}),
          ...(this.o.dualSense ? { dualsense: true } : {}),
          ...(this.replayS ? { replay_s: this.replayS } : {}),
          // Video as kind 7, each frame with the engine's time (an older engine ignores this).
          timing: true,
          // Typing into the console's keyboard (lib/rpKeyboard.ts; an older engine ignores this).
          keyboard: true,
          // Off, or asked back on while the socket was away. An older engine ignores this and
          // goes on sending; the page drops it.
          ...(this.pictureAsked !== null ? { picture: this.pictureAsked } : {}),
        }),
      );
      // Attaching turns the console's mic off in the engine: a page that has it on says so.
      if (this.micOn) ws.send(JSON.stringify({ mic: true }));
      // The host's own chat and voice in their Play Room ride this socket (lib/room/hostRoom).
      roomWs = ws;
      roomTap?.attach(ws);
    };
    ws.onmessage = (m) => {
      if (ws !== this.ws) return;
      if (typeof m.data === "string") {
        if (roomTap?.text(m.data)) return;
        return this.onStatus(m.data);
      }
      if (roomTap?.binary(m.data as ArrayBuffer)) return;
      const recv = performance.now();
      const b = new Uint8Array(m.data as ArrayBuffer);
      const kind = b[0];
      const payload = b.subarray(1);
      if (!this.pictureOn) {
        // Only what an older engine goes on sending, or what was on its way: the headers are
        // kept for when the picture comes back.
        if (kind === 0) {
          this.header = payload.slice();
          this.spsRect = spsVisibleRect(this.header, this.hevc);
        } else if (kind === 3) this.audioHeader = payload.slice();
        return;
      }
      if (this.mse && this.routeToMse(kind, b, m.data as ArrayBuffer)) return;
      if (kind <= 1) this.onVideo(kind, payload, recv, NaN);
      else if (kind === 7) {
        if (b.length < 9) return;
        const dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
        // u64 µs as two halves (no BigInt in this bundle); exact up to 2^53.
        const us = dv.getUint32(1) * 4294967296 + dv.getUint32(5);
        const off = this.clock.offsetMs;
        this.onVideo(1, b.subarray(9), recv, off === null ? NaN : us / 1000 - off);
      }
      else if (kind === 6) {
        this.feedback.haptics_received++;
        this.o.dualSense?.haptics(payload);
      }
      else if (kind === 3 || kind === 4) this.onAudio(kind, payload, m.data as ArrayBuffer);
    };
    // What a close means is decided in onclose; an error alone says nothing more.
    ws.onerror = () => {};
    ws.onclose = () => {
      if (ws !== this.ws) return;
      this.ws = null;
      if (this.stopping || this.engineEnded) return this.finish();
      if (this.moved) return this.setPhase("moved");
      // Never reached the engine: nothing was started, so there is nothing to rejoin.
      if (!this.socketOpened) return this.firstSocketFailed();
      this.reconnect();
    };
  }

  /** The first socket never opened: try the same start again, then say so. */
  private firstSocketFailed(): void {
    if (this.firstSocketTries >= FIRST_SOCKET_TRIES) {
      this.o.onError({ code: "socket", detail: "" });
      return this.finish();
    }
    this.firstSocketTries++;
    this.reconnectTimer = window.setTimeout(() => this.connect(!!this.o.attach), FIRST_SOCKET_WAIT_MS);
  }

  /** The socket dropped while the session runs: rejoin it, a little later each time. */
  private reconnect(): void {
    const now = Date.now();
    if (this.phase !== "reconnecting") {
      this.reconnectSince = now;
      this.reconnectTry = 0;
      this.setPhase("reconnecting");
    }
    if (now - this.reconnectSince > RECONNECT_FOR_MS) {
      this.o.onError({ code: "socket", detail: "" });
      return this.finish();
    }
    const wait = RECONNECT_WAITS_MS[Math.min(this.reconnectTry++, RECONNECT_WAITS_MS.length - 1)];
    this.reconnectTimer = window.setTimeout(() => {
      this.resetMedia();
      // A new connection, maybe a restarted engine with a new clock: measure it afresh.
      this.clock.reset();
      this.connect(true);
    }, wait);
  }

  private readonly tick = (): void => {
    // The pad first: a frame's draw (the Linux app's, NewestFrame) can take a while.
    this.sendPad();
    this.drawNewest();
    if (!this.warmed && !this.decoded) this.warmUp();
    if (this.outputPending) {
      // The browser shows what was drawn at this frame. A page that was hidden has no frames: a
      // wait that long is not drawing time.
      const ms = performance.now() - this.outputPending;
      if (ms < 500) this.stages.add("draw", ms, performance.now());
      this.outputPending = 0;
    }
    this.schedule();
  };

  private schedule(): void {
    if (!this.ticking) return;
    const w = this.frameWin && !this.frameWin.closed ? this.frameWin : window;
    this.rafWin = w;
    this.raf = w.requestAnimationFrame(this.tick);
  }

  /** Poll the pad on `w`'s animation frames (a picture-in-picture window), or this page's (null). */
  setFrameWindow(w: Window | null): void {
    this.frameWin = w;
    if (!this.ticking) return;
    try {
      this.rafWin.cancelAnimationFrame(this.raf);
    } catch {
      // That window is gone.
    }
    this.schedule();
  }

  /** Show the stream here again after another window took it. */
  takeOver(): void {
    if (this.ended || this.ws) return;
    this.moved = false;
    this.resetMedia();
    this.clock.reset();
    this.setPhase("starting");
    this.connect(true);
  }

  /** A fresh start for the picture and sound: the engine sends the headers again on attach. */
  private resetMedia(): void {
    this.endDecoderStart();
    try {
      this.video?.close();
    } catch {
      // Already closed.
    }
    this.video = null;
    this.header = null;
    this.spsRect = null;
    this.sawKey = false;
    this.queued = [];
    this.slotTs.fill(-1);
    this.stages.clear();
    this.outputPending = 0;
    this.lastFedAt = 0;
    this.waitingSince = 0;
    this.rebuilds = 0;
    this.gaveUp = false;
    this.planesNext?.close();
    this.planesNext = null;
    this.waiting?.close();
    this.waiting = null;
    this.pace?.forget();
    window.clearTimeout(this.newestTimer);
    this.newest.drop();
    this.audioPipe?.reset();
    this.audioWorker?.postMessage({ reset: true });
    this.worklet?.port.postMessage({ reset: true });
    this.soundSchedule.reset();
  }

  /** The latency log line: the stages, the round trips, the input estimate, and the console's
   *  own connection report (raw: its units are not documented). */
  private linkLogText(): string {
    const stages = this.stages.summary(performance.now());
    const ms = (v: number | null) => (v === null ? "?" : `${Math.round(v)} ms`);
    const input = inputEstimate({ pageRttMs: this.rttMs, consoleRttMs: this.consoleRttMs, stages });
    return (
      `${stagesLogText(stages)}; round trip to the engine ${ms(this.rttMs)}, engine to PS5 ${ms(this.consoleRttMs)}; ` +
      `input ≈ ${ms(input)} + the game; ${flowLogText(this.consoleFps, this.pageSkips)}; ` +
      `${pageLogText({ received: this.received, decoded: this.decoded, behindSkips: this.behindSkips, behindFrames: this.behindFrames, behindAvoided: this.backlog.avoided, frameFormat: this.frameFormat, stalls: this.stalls })}; ` +
      `PS5 report ${this.quality ? JSON.stringify(this.quality) : "none yet"}; ` +
      drawLogText(this.drawCost.summary(), this.drawOnTick ? this.newest.superseded : null) +
      (this.deviceVideo ? `; the Android device's picture: ${deviceVideoLine(this.deviceVideo.facts())}` : "") +
      (this.pace ? `; upscaling ${this.upscaled ?? "not needed"}, ${this.pace.middle?.toFixed(1) ?? "?"} ms a picture until the graphics chip is done, ${this.chipDrops} dropped for a newer one` : "") +
      this.mseLogText()
    );
  }

  /** On the system's media player: how often it jumped to the live edge (each one a hitch, #720). */
  private mseLogText(): string {
    if (!this.mse) return "";
    return mseJumpsText(this.mse.videoSeeks);
  }

  /** Time a round trip to the engine (answered with `{"pong": t}`). */
  private ping(): void {
    const ws = this.ws;
    if (ws?.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ ping: performance.now() }));
  }

  /** The picture as it is now, a PNG at the stream's own size (null before the first frame). */
  snapshot(): Promise<Blob | null> {
    const c = this.cv;
    if (!this.decoded || !this.pictureOn) return Promise.resolve(null);
    // The device shows the picture: the page has none to save, the app takes it.
    if (this.device) return (this.shooting ??= this.shootDevice());
    if (this.mse) {
      // The media player shows the picture and the canvas is never drawn: the shot comes from
      // its <video>. (The canvas gave a blank image, saved as if it had worked.)
      const v = this.mse.element.querySelector("video");
      if (!v || !v.videoWidth || !v.videoHeight) return Promise.resolve(null);
      const shot = document.createElement("canvas");
      shot.width = v.videoWidth;
      shot.height = v.videoHeight;
      const g = shot.getContext("2d");
      if (!g) return Promise.resolve(null);
      try {
        g.drawImage(v, 0, 0);
      } catch {
        return Promise.resolve(null);
      }
      return new Promise((resolve) => shot.toBlob((b) => resolve(b), "image/png"));
    }
    return new Promise((resolve) => c.toBlob((b) => resolve(b), "image/png"));
  }

  private async shootDevice(): Promise<Blob | null> {
    const shots = this.deviceVideo?.shots;
    try {
      const fresh = this.deviceVideo?.fresh;
      let shot = await deviceShot();
      if (!shot && fresh) {
        // The decoder had just started and had nothing to show yet.
        await new Promise((r) => setTimeout(r, 500));
        if (!this.ended) shot = await deviceShot();
      }
      if (shots) shots[shot ? "taken" : "failed"]++;
      if (!shot) log.warn("remote-play", "a screenshot of the Android device's picture did not work");
      return shot;
    } finally {
      this.shooting = null;
    }
  }

  /** The picture and the game's sound as one MediaStream, for a recording. The sound is tapped
   *  off before the volume (a muted player still records it) into a second output, so what
   *  plays is untouched. `release()` takes the tap off again. */
  captureMedia(fps: number): { stream: MediaStream; release: () => void } | null {
    if (!this.pictureOn) return null;
    // The media player shows the picture: the canvas is empty, and a recording of it is a blank
    // clip. None is made (the caller says the clip could not be recorded).
    if (this.mse || this.device) return null;
    const c = this.cv as HTMLCanvasElement & { captureStream?: (fps?: number) => MediaStream };
    if (typeof c.captureStream !== "function") return null;
    const stream = c.captureStream(fps);
    const letGo = this.holdPicture();
    const actx = this.audioCtx;
    const from: AudioNode | null = this.worklet ?? this.gainNode;
    let dest: MediaStreamAudioDestinationNode | null = null;
    try {
      if (actx && from && typeof actx.createMediaStreamDestination === "function") {
        dest = actx.createMediaStreamDestination();
        from.connect(dest);
        for (const t of dest.stream.getAudioTracks()) stream.addTrack(t);
      }
    } catch {
      dest = null; // a picture without sound rather than no recording
    }
    return {
      stream,
      release: () => {
        letGo();
        for (const t of stream.getTracks()) t.stop();
        try {
          if (dest) from?.disconnect(dest);
        } catch {
          // Already gone with the session.
        }
      },
    };
  }

  /** Send the pad now if it changed (call on key events so short taps are not missed). */
  sendPad(): void {
    const ws = this.ws;
    if (!ws || ws.readyState !== WebSocket.OPEN || !this.pictureOn) return;
    const read = this.o.readPad();
    // A tap of PS shorter than the console can see, or let go before it went out: kept down a
    // moment (lib/psButton.ts), and sent again when it lets go.
    const kept = this.psLatch.apply(read.buttons, performance.now());
    const p = kept.buttons === read.buttons ? read : { ...read, buttons: kept.buttons };
    if (kept.again !== null && kept.again > 0) {
      if (this.psTimer) clearTimeout(this.psTimer);
      this.psTimer = setTimeout(() => {
        this.psTimer = null;
        this.sendPad();
      }, kept.again + 1);
    }
    const s = JSON.stringify(p);
    if (s === this.lastPad) return;
    this.lastPad = s;
    const from = this.o.padFrom?.();
    if (from && from.key !== this.lastPadFrom) {
      this.lastPadFrom = from.key;
      ws.send(JSON.stringify({ pad: p, pad_from: from.value }));
    } else {
      ws.send(JSON.stringify({ pad: p }));
    }
    // PS pressed again while the last tap was held out: that went out let go, this presses again.
    if (kept.again === 0) this.sendPad();
  }

  /** Native keyboard & mouse (lib/kbmInput.ts): `{"kbm": …}` or a binary `[8][report]`. False
   *  while the socket is down (the heartbeat sends it again). */
  sendKbm(msg: { kbm: unknown } | Uint8Array<ArrayBuffer>): boolean {
    const ws = this.ws;
    if (!ws || ws.readyState !== WebSocket.OPEN || !this.pictureOn) return false;
    ws.send(msg instanceof Uint8Array ? msg : JSON.stringify(msg));
    return true;
  }

  /** Text for the console's on-screen keyboard, or done / cancel (lib/rpKeyboard.ts). */
  sendKeyboard(m: RpKeyboardSend): void {
    const ws = this.ws;
    if (ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(m));
  }

  /** The user's sign-in passcode, for the console that asked for it. Sent, never kept. */
  sendPasscode(digits: string): boolean {
    const ws = this.ws;
    if (!isPasscode(digits) || !ws || ws.readyState !== WebSocket.OPEN) return false;
    ws.send(JSON.stringify({ passcode: digits }));
    return true;
  }

  /** The user would rather not enter the passcode: the start ends. */
  cancelPasscode(): void {
    const ws = this.ws;
    if (ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ passcode_cancel: true }));
  }

  /** This session was started with the mic set up (Settings › Microphone). */
  get micEnabled(): boolean {
    return !!this.o.mic;
  }

  /** Turn the console's microphone on or off (experimental; see remotePlayMic.ts). */
  setMic(on: boolean): void {
    if (!this.o.mic) return;
    this.micOn = on;
    const ws = this.ws;
    if (ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ mic: on }));
  }

  /** Rumble on the controllers like the console's own (not when vibration is off in Settings):
   *  a DualSense's haptics where they cannot be played (lib/dualSense.ts). */
  vibrate(strong: number, weak: number): void {
    if (!this.pictureOn || (this.o.rumble && !this.o.rumble())) return;
    this.rumbleOut(strong, weak, "haptics");
  }

  /** One rumble level to the pads (sendRumble). `counted`: the console's own rumble ("rumble",
   *  counted in the session's record as played only where it really went to a pad), a level made
   *  of haptics frames ("haptics", counted by where it went), or one this page plays again or
   *  stops (null). */
  private rumbleOut(strong: number, weak: number, counted: "rumble" | "haptics" | null): void {
    this.rumbling = strong > 0 || weak > 0;
    // A level holds until the console changes it, as on a controller on the PS5 itself; the
    // browser plays one for a second (playRumble), so a steady one is played again before that.
    if (this.rumbleHold) clearTimeout(this.rumbleHold);
    this.rumbleHold = null;
    if (this.rumbling) {
      this.rumbleHold = setTimeout(() => {
        this.rumbleHold = null;
        if (this.rumbling && this.pictureOn) this.rumbleOut(strong, weak, null);
      }, RUMBLE_HOLD_MS);
    }
    const pads = this.o.gamepads?.() ?? navigator.getGamepads?.() ?? [];
    if (counted === "rumble" && this.feedback.rumble_pads === undefined) {
      const seen = rumblePads(pads);
      this.feedback.rumble_pads = seen.pads;
      this.feedback.rumble_actuators = seen.actuators;
    }
    void sendRumble(this.o.dualSense ?? this.o.padRumble, pads, strong, weak).then((path) => {
      if (counted === "rumble") {
        this.feedback[`rumble_${path}`]++;
        if (path !== "none") this.feedback.rumble_played++;
      } else if (counted === "haptics") {
        this.feedback[`haptics_rumble_${path}`] = (this.feedback[`haptics_rumble_${path}`] ?? 0) + 1;
      }
      if (path === this.rumblePath || this.rumblePathLines >= 6) return;
      this.rumblePath = path;
      this.rumblePathLines++;
      const seen = rumblePads(pads);
      const where =
        path === "hid"
          ? "written to the DualSense by the app"
          : path === "browser"
            ? `played through the browser's vibration (${seen.actuators} of ${seen.pads} pads can vibrate: ${seen.names || "none"})`
            : `played nowhere: no pad here can vibrate (${seen.pads} pads${seen.names ? `: ${seen.names}` : ""})`;
      log.info("remote-play", `rumble: ${where}${this.o.dualSense ? " (DualSense mode)" : ""}`);
    });
  }

  /** Playing the current rumble level again before the browser's second runs out. */
  private rumbleHold: ReturnType<typeof setTimeout> | null = null;

  /** The console's controller effects so far, for the session's record. */
  private padFeedback(): RpPadFeedback {
    return { dualsense: !!this.o.dualSense, ...this.feedback };
  }

  /** Stop the motors (the stream paused, the window was left, the page went away). */
  private stopRumble(): void {
    if (this.rumbling) this.rumbleOut(0, 0, null);
  }

  /** One `[5][Opus packet]` mic frame; dropped while the socket is down. */
  sendMicFrame(msg: Uint8Array<ArrayBuffer>): void {
    const ws = this.ws;
    if (this.micOn && ws && ws.readyState === WebSocket.OPEN) ws.send(msg);
  }

  /** 0-1; 0 is muted. */
  setVolume(v: number): void {
    this.volume = Math.max(0, Math.min(1, v));
    if (this.gainNode) this.gainNode.gain.value = this.volume;
    if (this.mseAudio) this.mseAudio.el.volume = this.volume;
    this.mse?.setMuted(this.volume === 0);
  }

  setAudioBuffer(ms: number): void {
    this.audioTargetMs = Math.max(20, ms);
    this.soundSchedule.setTarget(this.audioTargetMs);
    this.worklet?.port.postMessage({ target: Math.round((this.audioTargetMs / 1000) * 48000) });
  }

  /** End the session; the engine reports it and closes the socket. */
  stop(): void {
    this.stopping = true;
    window.clearTimeout(this.reconnectTimer);
    const ws = this.ws;
    if (!ws || ws.readyState !== WebSocket.OPEN) {
      if (ws) ws.close();
      else this.finish();
      // A session nobody is attached to still has to be told.
      if (!ws || ws.readyState !== WebSocket.OPEN) stopEngineSession(this.o.host);
      return;
    }
    ws.send(JSON.stringify(stopMessage()));
    window.setTimeout(() => ws.close(), 3000);
  }

  private finish(): void {
    this.device?.stop();
    clearTimeout(this.deviceTimer);
    if (this.ended) return;
    this.ended = true;
    this.stopRumble();
    if (this.diag) {
      if (!this.mseAudio && !this.mseSound && !(this.wasmAudio && !this.soundUnavailable)) {
        this.diag.set({ audio_path: this.soundUnavailable ? "none" : this.audioHealth.path });
      }
      this.diag.set({
        frames_decoded: this.decoded,
        frames_received: this.received,
        behind_skips: this.behindSkips,
        behind_frames: this.behindFrames,
        behind_avoided: this.backlog.avoided,
        frame_format: this.frameFormat,
        ...(this.decodeFacts
          ? { decode_facts: { ...this.decodeFacts, ...(this.drawOnTick ? { frames_superseded: this.newest.superseded } : {}) } }
          : {}),
        picture_input: this.input || null,
        ...(this.deviceVideo ? { device_video: this.deviceVideo.facts() } : {}),
        page_stalls: { over_ms: StallMeter.STALL_MS, count: this.stalls.stalls, longest_ms: Math.round(this.stalls.longestMs), total_ms: Math.round(this.stalls.totalMs) },
      });
      this.diag.end(this.endReason ?? (this.stopping ? "stopped" : this.engineEnded ? "ended" : "closed"));
      // The controller effects: what came, and (the desktop app) what its readers did with it.
      const diag = this.diag;
      const fed = this.padFeedback();
      diag.set({ pad_feedback: fed });
      // Once a session, in the log too: what the PS5 sent for the controller and where each kind
      // went (#1435: on a device nobody has, this is what shows effects arriving and being dropped).
      log.info("remote-play", `controller effects from the PS5: ${padFeedbackLine(padFeedbackCounts(fed, !!this.o.padLight))}`);
      // Taken again once the readers answer: a rumble's path is known only once its write is
      // answered, which may be after the end.
      void this.o.padStats?.().then(
        (native) => native && diag.set({ pad_feedback: { ...this.padFeedback(), native } }),
        () => {},
      );
    }
    this.stopMse();
    this.stopMseAudio();
    this.endDecoderStart();
    this.ticking = false;
    try {
      this.rafWin.cancelAnimationFrame(this.raf);
    } catch {
      // That window is gone.
    }
    window.clearInterval(this.statsTimer);
    window.clearInterval(this.stallTimer);
    window.clearTimeout(this.reconnectTimer);
    window.clearTimeout(this.glLostTimer);
    if (this.psTimer) clearTimeout(this.psTimer);
    this.psTimer = null;
    this.psLatch.reset();
    if (this.decoded) {
      log.info(
        "remote-play",
        `latency at the end: ${this.linkLogText()}; decoder restarts ${this.decoderRestarts}; ${this.audioLogLine()}`,
      );
    }
    this.watchBox(false);
    this.restoreOff?.();
    this.restoreOff = null;
    this.hiddenOff?.();
    this.hiddenOff = null;
    this.resetMedia();
    this.releasePicture();
    this.closeAudio();
    this.ws = null;
    this.setPhase("ended");
  }

  private onStatus(text: string): void {
    let s: {
      stage?: string;
      code?: string;
      retry_s?: number;
      error?: string;
      stats?: Record<string, unknown>;
      host?: string;
      rumble?: [number, number];
      light?: [number, number, number];
      pad_player?: number;
      pong?: unknown;
      engine_us?: unknown;
      triggers?: { left: number[]; right: number[] };
      ds_intensity?: [number, number];
      kbm?: unknown;
      pad_kbm?: unknown;
      keyboard?: RpKeyboardMsg;
      retry?: boolean;
      wait_s?: number;
      snapshot?: unknown;
      reason?: unknown;
      guest_picked?: unknown;
      same_user?: unknown;
      same_user_in_front?: unknown;
      picture?: unknown;
    };
    try {
      s = JSON.parse(text);
    } catch {
      return;
    }
    if (s && typeof s === "object" && s.snapshot !== undefined) {
      void this.answerSnapshot(s.snapshot);
      return;
    }
    if (s && typeof s === "object" && "pong" in s) {
      const now = performance.now();
      this.rttMs = nextRtt(this.rttMs, s.pong, now);
      this.clock.push(s.pong, s.engine_us, now);
      return;
    }
    if (typeof s.picture === "boolean") {
      this.pictureAsked = s.picture;
      this.applyPicture(s.picture);
      return;
    }
    if (s.kbm !== undefined) {
      this.o.onKbm?.(s.kbm);
      return;
    }
    if (s.pad_kbm !== undefined) {
      this.o.onPadKbm?.(s.pad_kbm);
      return;
    }
    if (s.rumble) {
      this.feedback.rumble_received++;
      if (!this.pictureOn || (this.o.rumble && !this.o.rumble())) return;
      this.rumbleOut(s.rumble[0], s.rumble[1], "rumble");
      return;
    }
    if (s.light) {
      this.feedback.light_received++;
      if (Array.isArray(s.light)) this.feedback.light_last = `#${s.light.map((v) => (Number(v) & 255).toString(16).padStart(2, "0")).join("")}`;
      // Not while the controller is not played here (as rumble).
      if (this.pictureOn && this.o.padLight?.light(s.light)) this.feedback.light_sent++;
      this.o.onLight?.(s.light);
      return;
    }
    if (typeof s.pad_player === "number") {
      this.o.padLight?.player?.(s.pad_player);
      return;
    }
    if (s.triggers) {
      this.feedback.triggers_received++;
      this.o.dualSense?.triggers(s.triggers.left, s.triggers.right);
      return;
    }
    if (s.ds_intensity) {
      this.feedback.intensity_received++;
      this.o.dualSense?.intensity(s.ds_intensity[0], s.ds_intensity[1]);
      return;
    }
    if (s.keyboard) {
      this.o.onKeyboard?.(s.keyboard);
      return;
    }
    // Any later step means the console took the passcode (or the start ended): the prompt goes.
    if (this.passcodeAsked && s.stage && s.stage !== "passcode" && s.stage !== "stats") {
      this.passcodeAsked = false;
      this.o.onPasscode?.(null);
    }
    switch (s.stage) {
      case "waking":
        this.setPhase("waking");
        break;
      case "passcode":
        this.passcodeAsked = true;
        this.o.onPasscode?.({
          retry: s.retry === true,
          waitS: typeof s.wait_s === "number" && s.wait_s > 0 ? s.wait_s : 180,
        });
        break;
      case "nonce":
      case "session":
      case "takion":
      case "bang":
      case "streaminfo":
        this.setPhase("starting");
        break;
      case "first_frame":
        this.setPhase("playing");
        break;
      case "stats": {
        const st = s.stats ?? {};
        const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : 0);
        const units = num(st.units);
        this.lastLoss = {
          lossPct: units ? (num(st.units_lost) * 100) / units : 0,
          rebuilt: num(st.frames_rebuilt),
          lost: num(st.frames_lost),
        };
        this.consoleRttMs = typeof st.console_rtt_ms === "number" && Number.isFinite(st.console_rtt_ms) ? st.console_rtt_ms : null;
        if (st.quality && typeof st.quality === "object") this.quality = st.quality;
        this.ps5Mbps = ps5SendMbps(st);
        this.sameUserInFront = s.same_user_in_front === true;
        const numOrNull = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : null);
        this.consoleFps = numOrNull(st.frames);
        this.pageSkips = numOrNull(st.page_skips);
        if (this.audioMs > 0) this.soundEverPlayed = true;
        const silent = num(st.audio_frames_total) === 0 || !this.soundEverPlayed;
        this.silentSeconds = num(st.frames) > 0 && silent && this.pictureOn ? this.silentSeconds + 1 : 0;
        const missing = soundMissingFrom(st, this.silentSeconds, this.soundEverPlayed);
        if (missing && missing !== this.soundMissing) {
          log.warn("remote-play", `no sound (${missing}): engine ${num(st.audio_frames_total)} sound frames, ${num(st.audio_other_codec)} in another format, header ${st.audio_header === true ? "yes" : "no"}`);
        }
        this.soundMissing = missing;
        break;
      }
      case "moved":
        this.moved = true;
        break;
      case "ended": {
        this.engineEnded = true;
        // The player's own Stop needs no word; anything else does, or the picture just goes.
        if (this.stopping) break;
        const why = typeof s.reason === "string" ? s.reason : "";
        this.endReason ??= why ? `console: ${why}` : "ended";
        if (why === "no session") this.o.onError({ code: "no_session", detail: "" });
        else if (why) {
          // A Play Together friend put this stream's PS5 user on their controller (the engine
          // says which player when one was picking a user on the TV).
          const p = s.guest_picked;
          const guestPicked = typeof p === "number" && p >= 2 && p <= 4 ? p : undefined;
          // Or the stream's own PS5 user is the one in front on the console now (#1041).
          const sameUser = sameUserOf(s.same_user);
          this.o.onError({
            code: "console_ended",
            detail: why,
            ...(guestPicked ? { guestPicked } : {}),
            ...(sameUser && !guestPicked ? { sameUser, ...(this.sameUserInFront ? { frontFromStart: true } : {}) } : {}),
          });
        }
        break;
      }
      case "error":
        this.engineEnded = true;
        this.endReason ??= `error ${s.code ?? "other"}${s.error ? `: ${s.error}` : ""}`;
        // As with "ended": a stream the player stopped has nothing to say (the reason is in the
        // logs). The store read a start that failed in that moment as the PS5 refusing a high
        // bitrate, and started the stream again after the Stop.
        if (this.stopping) break;
        this.o.onError({
          code: s.code ?? "other",
          retryS: s.retry_s ?? undefined,
          host: s.host,
          detail: s.error ?? "",
        });
        break;
    }
  }

  /** One video record: `recv` when it arrived, `engineAt` when the engine had it whole (this
   *  page's clock; NaN when unknown). */
  private onVideo(kind: number, payload: Uint8Array, recv: number, engineAt: number): void {
    if (kind === 0) {
      const prev = this.header;
      this.header = payload.slice();
      this.spsRect = spsVisibleRect(this.header, this.hevc);
      if (!this.video) this.openVideo();
      else if (!this.hevc && !sameBytes(prev, this.header)) {
        // H.264 decodes in AVC form, its parameter sets in the description: new ones need a
        // decoder configured with them.
        const old = this.video;
        this.video = null;
        try {
          old.close();
        } catch {
          // Already closed.
        }
        this.sawKey = false;
        this.openVideo();
        this.ws?.send(JSON.stringify({ keyframe: true }));
      }
      return;
    }
    this.bytes += payload.length;
    this.received++;
    // No WebCodecs, and the media player not started yet (see `openVideo`): nothing takes frames.
    if (typeof EncodedVideoChunk === "undefined" && !this.device) return;
    if (this.deviceBuilds) return;
    const key = isKeyframe(payload, this.hevc);
    // Behind, and staying behind (BacklogGate): old pictures are no use to someone playing.
    // Skip to a keyframe, and ask the console for one now.
    const backlog = this.o.lowLatency ? VIDEO_BACKLOG_LOW_LATENCY : VIDEO_BACKLOG;
    if (!key && this.video) {
      const waiting = this.video.decodeQueueSize;
      if (!this.sawKey) {
        // Already waiting for a keyframe: nothing goes in, so there is nothing to judge.
        this.backlog.reset();
        if (waiting > backlog) this.ws?.send(JSON.stringify({ keyframe: true }));
      } else if (this.backlog.check(waiting, backlog, performance.now())) {
        this.behindSkips++;
        this.behind = true;
        this.sawKey = false;
        this.ws?.send(JSON.stringify({ keyframe: true }));
      }
    }
    if (!this.sawKey && !key) {
      if (this.behind) this.behindFrames++;
      return;
    }
    this.behind = false;
    this.sawKey = true;
    let data = payload;
    if (!this.hevc && !this.annexB) {
      // AVC form (length-prefixed, parameter sets in the description): the Linux app's
      // WebKitGTK decodes no H.264 given as Annex B ("Decode error", a black picture).
      data = lengthPrefixed(payload, false, true);
    } else if (key && this.header) {
      data = new Uint8Array(this.header.length + payload.length);
      data.set(this.header);
      data.set(payload, this.header.length);
    }
    this.ts += 16667;
    const slot = (this.ts / 16667) % FRAME_SLOTS;
    this.slotTs[slot] = this.ts;
    this.slotRecv[slot] = recv;
    this.slotEngine[slot] = engineAt;
    const type = key ? "key" : "delta";
    const chunk = this.device ? deviceChunk(type, this.ts, data) : new EncodedVideoChunk({ type, timestamp: this.ts, data });
    const now = performance.now();
    // The wait for a picture starts at the first frame in, or again after a pause in frames (a
    // keyframe waited for, a hidden page): a gap in the input is not the decoder's.
    if (!this.waitingSince || now - this.lastFedAt > FED_RECENT_MS) this.waitingSince = now;
    this.lastFedAt = now;
    if (!this.video || this.video.state !== "configured") {
      // The HEVC codec string is still being probed: "queue" runs until it is handed in.
      this.slotSubmit[slot] = NaN;
      this.queued.push(chunk);
      // Never that long for a real probe. Start over from a later keyframe, not memory for ever.
      if (this.queued.length > MAX_QUEUED_FRAMES) {
        this.queued = [];
        this.sawKey = false;
      }
      return;
    }
    this.slotSubmit[slot] = now;
    this.video.decode(chunk);
  }

  /** The decoder stopped giving pictures while frames go in, or closed under the stream: a new
   *  one from the codec header, and a keyframe asked for (rpDecoderWatch.ts). A few tries, a
   *  little further apart each time; then the player is told, once, and it waits for a picture. */
  private watchDecoder(): void {
    // Nothing goes in while the picture is off here: that is the point, not a stall.
    if (this.gaveUp || !this.pictureOn) return;
    // The media player shows the stream: it watches itself (MsePlayer gives up on its own).
    if (this.mse) return;
    // Behind a locked screen the device's decoder has nothing to draw on: no stall either.
    if (this.device && document.visibilityState === "hidden") {
      this.waitingSince = performance.now();
      return;
    }
    const verdict = decoderVerdict({
      now: performance.now(),
      haveHeader: !!this.header,
      state: this.video ? this.video.state : "none",
      lastFedAt: this.lastFedAt,
      waitingSince: this.waitingSince,
      rebuilds: this.rebuilds,
    });
    if (verdict === "ok") return;
    if (verdict === "give_up") {
      this.gaveUp = true;
      log.warn("remote-play", `the video decoder gave no picture after ${MAX_REBUILDS} restarts: waiting for the next keyframe`);
      this.o.onError({
        code: "decode",
        detail: `The video decoder stopped giving pictures and ${MAX_REBUILDS} restarts did not bring it back. Stop and start the stream, or set Settings › Video decoding to software.`,
      });
      return;
    }
    const old = this.video;
    const waited = Math.round(performance.now() - this.waitingSince);
    log.warn(
      "remote-play",
      `the video decoder ${old?.state === "closed" ? "closed" : `gave no picture for ${waited} ms`} while frames kept arriving ` +
        `(queue ${old?.decodeQueueSize ?? "?"}): restarting it (${this.rebuilds + 1} of ${MAX_REBUILDS})`,
    );
    this.rebuilds++;
    this.decoderRestarts++;
    // With the picture tools on they may be the reason: after a second time it goes on without.
    if (this.deviceVideo?.path === "shaders" && this.rebuilds > 1) return this.deviceToolsOff("device", "no picture came");
    this.video = null;
    try {
      old?.close();
    } catch {
      // Already closed.
    }
    this.sawKey = false;
    this.queued = [];
    this.waitingSince = 0;
    this.openVideo();
    this.ws?.send(JSON.stringify({ keyframe: true }));
  }

  /** Draw one decoded frame onto the canvas (it closes the frame). The canvas is the picture's
   *  own size (its visible part, at the display aspect), taken from each frame, never from the
   *  size asked for: the console may send another; upscaled, it is the size upscaled to. */
  private pictureUnseen(): boolean {
    return pictureUnseen({
      hidden: this.cv.ownerDocument?.visibilityState === "hidden",
      detached: this.cv.isConnected === false,
      waiting: this.frameWaiters.size > 0,
      holds: this.pictureHolds,
    });
  }

  /** Something reads this canvas with no one looking at it (a clip, a video picture in picture):
   *  frames keep being drawn until the returned function is called. */
  holdPicture(): () => void {
    this.pictureHolds++;
    let held = true;
    return () => {
      if (held) this.pictureHolds--;
      held = false;
    };
  }

  /** The newest decoded frame, drawn now (the animation frame, or the fallback timer). */
  private readonly drawNewest = (): void => {
    window.clearTimeout(this.newestTimer);
    const f = this.newest.take();
    if (f) this.timedDraw(f);
  };

  /** drawFrame, its time kept for the report (the planes path's copy is asynchronous: only the
   *  part on this call is in it). */
  private timedDraw(frame: VideoFrame): void {
    const t0 = performance.now();
    this.drawFrame(frame);
    this.drawCost.add(performance.now() - t0);
  }

  private drawFrame(frame: VideoFrame): void {
    if (this.hdrOpening || !this.pictureOn) {
      frame.close();
      return;
    }
    const fw = frame.displayWidth;
    const fh = frame.displayHeight;
    if (this.device) {
      // On the screen already, behind the page: only its shape matters here.
      frame.close();
      const h = this.deviceVideo?.path === "shaders" ? cropRect(fw, fh, this.tools.crop219).h : fh;
      this.drawn(fw, fh, { w: fw, h }, fw / h);
      return;
    }
    let out = { w: fw, h: fh };
    // The picture's own shape (before any upscale), which its layout follows.
    let shape = fw / fh;
    const d = this.drawer ?? this.pickDrawer();
    {
      if (d.kind === "hdr") {
        if (!this.loggedHdrFrame) {
          this.loggedHdrFrame = true;
          const cs = frame.colorSpace;
          const desc = `${cs?.primaries ?? "?"}/${cs?.transfer ?? "?"}/${cs?.matrix ?? "?"}, format ${frame.format ?? "GPU"}`;
          if (isHdrFrame(cs)) log.info("remote-play", `HDR picture: ${desc}`);
          else log.warn("remote-play", `HDR session, but the decoder says the picture is ${desc}: drawn as it is`);
        }
        try {
          out = d.hdr.render(frame, fw, fh, this.tools.crop219);
          shape = fw / out.h;
        } catch (e) {
          this.hdrFailed(String(e));
          frame.close();
          return;
        }
      } else if (d.kind === "gl") {
        // Lost: frames are dropped until it is back (watchGl).
        if (d.pass.lost) {
          frame.close();
          return;
        }
        if (this.planes && isPlaneFormat(frame.format)) return this.drawPlanes(frame);
        if (this.chipBusy(d.pass, frame)) return;
        this.placeFor(d.pass, fw, fh);
        const tools = this.toolsNow();
        const t0 = performance.now();
        this.useNetwork(d.pass);
        let to: { w: number; h: number } | null;
        try {
          const band = cropRect(fw, fh, tools.crop219).h;
          shape = fw / band;
          to = upscales(tools) ? upscaleSize({ w: fw, h: band }, this.boxPx()) : null;
          if (to && this.pace?.work) d.pass.begin(); // watchChip ends it, and only then
          out = d.pass.render(frame, fw, fh, tools, to, this.compareAt);
          this.input = "frame";
        } catch (e) {
          if (d.pass.lost) {
            frame.close();
            return;
          }
          this.glFailed(String(e));
          return this.drawFrame(frame);
        }
        this.noteUpscale(tools, to, d.pass);
        this.checkSlow(t0, tools);
        if (to) this.watchChip(d.pass, t0);
      } else {
        // No WebGL: the picture as it is.
        if (needsPass(this.tools)) this.picturePassOff("failed");
        const c = this.cv;
        if (c.width !== fw) c.width = fw;
        if (c.height !== fh) c.height = fh;
        d.ctx?.drawImage(frame, 0, 0, fw, fh);
      }
    }
    this.drawn(fw, fh, out, shape);
    frame.close();
  }

  private noteUpscale(tools: PictureTools, to: unknown, pass: PicturePass): void {
    this.upscaled = !upscales(this.tools) ? null : !upscales(tools) ? "off" : !to ? null : tools.enhance === "smart" && pass.drewNet ? "smart" : "fsr";
  }

  /** A device that cannot keep up gets the plain picture back, then the 2D canvas. */
  private checkSlow(t0: number, tools: PictureTools): void {
    this.slowFrames = performance.now() - t0 > 12 ? this.slowFrames + 1 : 0;
    if (this.slowFrames > 30) {
      this.slowFrames = 0;
      const pace = this.pace;
      if (pace?.down()) {
        this.easeOff();
      } else if (needsPass(tools)) this.picturePassOff("slow");
      else this.glFailed("too slow on this device");
    }
  }

  /** Draw a frame through WebGL as its YUV planes (closes it). The copy out is asynchronous:
   *  frames that come meanwhile wait, only the newest (a backlog only adds latency). */
  private drawPlanes(frame: VideoFrame): void {
    const reader = this.planes;
    if (!reader) return this.drawFrame(frame);
    // The graphics chip still works on the last picture: this one waits, unless a newer comes.
    if (this.drawer?.kind === "gl" && this.chipBusy(this.drawer.pass, frame)) return;
    if (this.planesBusy) {
      this.planesNext?.close();
      this.planesNext = frame;
      return;
    }
    this.planesBusy = true;
    const t0 = performance.now();
    const fw = frame.displayWidth;
    const fh = frame.displayHeight;
    const next = () => {
      this.planesBusy = false;
      const f = this.planesNext;
      this.planesNext = null;
      if (f) this.drawFrame(f);
    };
    reader
      .read(frame)
      .then((planes) => {
        const d = this.drawer;
        // The drawer changed meanwhile (WebGL lost or failed, the stream reset): dropped.
        if (!planes || d?.kind !== "gl" || d.pass.lost || this.planes !== reader) {
          frame.close();
          return;
        }
        if (chromaBlank(planes)) {
          if (++this.planesBlank >= 3) {
            // The copy gives nothing but zeros (a green picture): frames as frames from now on.
            log.warn("remote-play", `picture: the frame's ${planes.format} planes came back empty: drawing frames as they are`);
            this.planes = null;
            this.drawFrame(frame);
          } else frame.close();
          return;
        }
        this.planesBlank = 0;
        if (!planes.complete) {
          if (++this.planesShort >= 3) {
            this.planesShort = 0;
            const what = `${planes.format} ${planes.w}x${planes.h} (coded ${frame.codedWidth}x${frame.codedHeight}, ${reader.mode} copy, row strides ${planes.layout.map((l) => l.stride).join("/")})`;
            const rows = writtenRowsText(planes.written);
            const next = nextPlaneMode(reader.mode, PlaneReader.codedDiffers(frame), planes.w, this.planesTried);
            if (next) {
              const how = next === "coded" ? "copying the whole coded frame" : `copying into ${PADDED_STRIDE_ALIGN}-byte rows`;
              log.warn("remote-play", `picture: copying the frame's ${what} planes left the last rows empty (${rows}): ${how}`);
              this.planesTried.add(next);
              reader.mode = next;
              frame.close();
            } else {
              log.warn("remote-play", `picture: copying the frame's ${what} planes left the last rows empty (${rows}): drawing frames as they are`);
              this.diag?.fallback(`plane copy short at ${planes.w}x${planes.h} (${rows}): frames drawn as they are`);
              this.planes = null;
              this.drawFrame(frame);
            }
          } else frame.close();
          return;
        }
        this.planesShort = 0;
        this.placeFor(d.pass, fw, fh);
        const tools = this.toolsNow();
        const band = cropRect(fw, fh, tools.crop219).h;
        this.useNetwork(d.pass);
        const drawFrom = performance.now();
        const to = upscales(tools) ? upscaleSize({ w: fw, h: band }, this.boxPx()) : null;
        if (to && this.pace?.work) d.pass.begin();
        let out: { w: number; h: number };
        try {
          out = d.pass.render(planes, fw, fh, tools, to, this.compareAt);
        } catch (e) {
          frame.close();
          if (d.pass.lost) return;
          // WebGL itself failed: as with frames, the 2D canvas.
          this.glFailed(String(e));
          return;
        }
        this.input = `${planes.format.toLowerCase()}-planes${reader.mode === "visible" ? "" : `-${reader.mode}`}`;
        this.noteUpscale(tools, to, d.pass);
        this.checkSlow(t0, tools);
        this.drawn(fw, fh, out, fw / band);
        frame.close();
        if (to) this.watchChip(d.pass, drawFrom);
      })
      .catch((e) => {
        // The copy failed: frames go to WebGL as frames from now on.
        log.warn("remote-play", `picture: copying the frame's ${frame.format} planes failed (${String(e)}): drawing frames as they are`);
        this.planes = null;
        this.drawFrame(frame);
      })
      .finally(next);
  }

  /** A local automation client asked the engine for the picture (rpSnapshot.ts): answer on
   *  the socket it came on, with what the canvas shows now. Nothing on screen changes. */
  private async answerSnapshot(v: unknown): Promise<void> {
    const req = parseSnapshotRequest(v);
    const ws = this.ws;
    if (!req || !ws) return;
    const reply = await takeSnapshot(req, {
      canvas: this.cv,
      // Shown by the device's decoder or the media player, the canvas is empty: no picture here, so
      // the engine takes one from the stream itself.
      frameSeq: () => (this.device || this.mse ? 0 : this.frameSeq),
      frameAt: () => this.frameAt,
      waitForFrame: (seq, ms) => this.waitForFrame(seq, ms),
    });
    // A socket replaced meanwhile belongs to another attach: the engine no longer waits on it.
    if (ws === this.ws && ws.readyState === WebSocket.OPEN) ws.send(reply);
  }

  /** True once a picture after `seq` is drawn; false after `ms`. */
  private waitForFrame(seq: number, ms: number): Promise<boolean> {
    if (this.frameSeq > seq) return Promise.resolve(true);
    return new Promise((resolve) => {
      const done = () => {
        if (this.frameSeq <= seq) return;
        window.clearTimeout(t);
        this.frameWaiters.delete(done);
        resolve(true);
      };
      // The wait comes from a request (rpSnapshot): never longer than 10 s.
      const t = window.setTimeout(
        () => {
          this.frameWaiters.delete(done);
          resolve(false);
        },
        Math.min(Math.max(0, ms), 10_000),
      );
      this.frameWaiters.add(done);
    });
  }

  /** After a frame is drawn: the canvas's shape and the layout log line follow the picture. */
  private drawn(fw: number, fh: number, out: { w: number; h: number }, shape: number): void {
    this.frameSeq++;
    this.frameAt = Date.now();
    this.frameH = fh;
    if (this.frameWaiters.size) for (const w of [...this.frameWaiters]) w();
    // The shape on its own too: upscaled, the canvas keeps the box's size while Crop to 21:9
    // changes the shape.
    const laid = `${out.w}x${out.h}:${shape}`;
    if (laid !== this.laidOut) {
      this.laidOut = laid;
      if (shape !== this.shape) {
        this.cv.style.setProperty("--rp-shape", String(shape));
        this.shape = shape;
      }
      this.logLayout(fw, fh);
    }
  }

  private endDecoderStart(): void {
    this.decoderStart?.end();
    this.decoderStart = null;
  }

  /** The decoded frames' pixel format, kept for the bug report and logged when it changes (the
   *  first few times: a decoder restart may change it, nothing should change it per frame). */
  private noteFrameFormat(format: string | null | undefined): void {
    const f = format || "opaque";
    if (f === this.frameFormat) return;
    this.frameFormat = f;
    // The Linux app: NV12 is the graphics card at work, which the crash recovery takes into
    // account (#996).
    noteHardwarePicture(f);
    if (this.frameFormatChanges++ >= 8) return;
    this.diag?.set({ frame_format: f });
    // The Linux app: which GStreamer decoder WebKit really took, since it accepts prefer-hardware
    // whatever it then uses (#996). Elsewhere the probe is null and the asked path stands.
    const cfg = this.lastVideoCfg;
    const diag = this.diag;
    void linuxVideoProbe().then((p) => {
      const path = seenWebcodecsPath(cfg?.hardwareAcceleration, gstHardwareFor(p, cfg?.codec));
      if (p) diag?.set({ video_path: path });
      const dec = gstDecoderFor(p, cfg?.codec);
      log.info("remote-play", `video frames come out of the decoder as ${f} (${path}${dec ? `, GStreamer's ${dec}` : ""})`);
    });
  }

  /** A decoder was configured: the report's `video_path` says what it asked for at once, then,
   *  in the Linux app, what GStreamer really decodes with (#996). Done on every configure, so a
   *  decoder rebuilt with frames of the same format is labelled as its log line says (the
   *  frame-format line alone is written only when the format changes). The session's decoder
   *  facts (GPU, VA-API, GStreamer's pick) are logged once. */
  private noteVideoPath(cfg: VideoDecoderConfig): void {
    const diag = this.diag;
    diag?.set({ video_path: webcodecsPath(cfg.hardwareAcceleration) });
    void linuxVideoProbe().then((p) => {
      if (this.lastVideoCfg !== cfg) return;
      this.gstHardware = gstHardwareFor(p, cfg.codec);
      const path = seenWebcodecsPath(cfg.hardwareAcceleration, this.gstHardware);
      if (p) diag?.set({ video_path: path });
      if (this.decodeFacts) return;
      this.decodeFacts = {
        gpu: probeWebgl2()?.renderer ?? null,
        ...probeFacts(p),
        decode_p50: null,
        decode_p95: null,
        frame_budget_ms: Math.round(frameBudgetMs(this.o.fps) * 10) / 10,
        software_note: null,
      };
      log.info("remote-play", decodeFactsLine(this.decodeFacts, cfg.codec, path));
    });
  }

  /** Once a second: decode time against the frame budget, and whether the picture is decoded on
   *  the processor where that can stutter (#996). The reason is raised once per session. */
  private watchSoftwareDecode(decode: { p50: number; p95: number } | null | undefined): SoftwareDecode | null {
    if (this.mse || !this.decoded) return this.softwareNote;
    if (decode && this.decodeFacts) {
      this.decodeFacts.decode_p50 = Math.round(decode.p50 * 10) / 10;
      this.decodeFacts.decode_p95 = Math.round(decode.p95 * 10) / 10;
    }
    const draw = this.drawCost.summary();
    if (draw && this.decodeFacts) {
      this.decodeFacts.draw_p50 = Math.round(draw.p50 * 10) / 10;
      this.decodeFacts.draw_p95 = Math.round(draw.p95 * 10) / 10;
    }
    if (this.decodeFacts && this.drawOnTick) this.decodeFacts.frames_superseded = this.newest.superseded;
    this.slowTicks = decodeOverBudget(decode?.p95, this.o.fps) ? this.slowTicks + 1 : 0;
    // Only where the probe answers (the Linux app): elsewhere the system picks its own decoder,
    // and the note's advice is for Linux.
    if (this.softwareNote || this.gstHardware === null) return this.softwareNote;
    const why = softwareDecodeReason({
      hardware: this.gstHardware,
      frameFormat: this.frameFormat,
      height: this.frameH || this.o.height,
      slowTicks: this.slowTicks,
    });
    if (!why) return null;
    this.softwareNote = why;
    if (this.decodeFacts) this.decodeFacts.software_note = why;
    const budget = frameBudgetMs(this.o.fps).toFixed(1);
    log.warn(
      "remote-play",
      why === "software"
        ? `the picture is decoded on the processor (${this.frameFormat ?? "?"} frames, ${this.frameH || this.o.height}p): told the player`
        : `decoding takes longer than a frame (p95 ${decode ? decode.p95.toFixed(1) : "?"} ms, budget ${budget} ms, ${this.slowTicks} s in a row): told the player`,
    );
    return why;
  }

  private openVideo(): void {
    // The media player shows the stream: no WebCodecs decoder beside it.
    if (this.mse) return;
    // Settings › Video decoding › System media player: straight to MSE, WebCodecs never tried.
    if (!this.device && this.o.decoding === "mse" && this.startMse("chosen in Settings › Video decoding", true)) return;
    // No WebCodecs on this system at all (an older WebKit, #766): the media player from the start.
    if (!this.device && typeof VideoDecoder === "undefined" && this.startMse("this system has no WebCodecs", true)) return;
    // No WebCodecs and the media player could not start (the picture is not on a page yet, so
    // it has nowhere to go): nothing to open. `mount` opens it once the picture is shown.
    if (!this.device && typeof VideoDecoder === "undefined") return;
    // A new decoder: its wait for a picture starts with its first frame.
    this.waitingSince = 0;
    // Linux: the GL display WebKitGTK needs first, and the crash marker until the first picture.
    this.endDecoderStart();
    const start = decoderStarting();
    this.decoderStart = start;
    const init: VideoDecoderInit = {
      output: (decoded) => {
        const now = performance.now();
        const slot = (decoded.timestamp / 16667) % FRAME_SLOTS;
        if (this.slotTs[slot] === decoded.timestamp) {
          this.slotTs[slot] = -1;
          const recv = this.slotRecv[slot];
          const submit = this.slotSubmit[slot];
          const engineAt = this.slotEngine[slot];
          if (Number.isFinite(submit)) {
            this.decodeMs = now - submit;
            this.stages.add("decode", now - submit, now);
            this.stages.add("queue", submit - recv, now);
          }
          if (Number.isFinite(engineAt)) this.stages.add("net", recv - engineAt, now);
        }
        // A picture: the watchdog starts over, and the decoder is made.
        if (this.decoderStart === start) this.endDecoderStart();
        this.waitingSince = 0;
        this.rebuilds = 0;
        this.gaveUp = false;
        this.noteFrameFormat(decoded.format);
        const frame = this.device ? decoded : this.withRealVisibleRect(decoded);
        // Decoding has to go on (the next frames build on this one); showing it does not.
        if (this.pictureUnseen()) frame.close();
        else if (this.drawOnTick) {
          if (this.newest.put(frame)) {
            window.clearTimeout(this.newestTimer);
            this.newestTimer = window.setTimeout(this.drawNewest, NEWEST_FRAME_FALLBACK_MS);
          }
        } else this.timedDraw(frame);
        this.outputPending = now;
        this.decoded++;
      },
      error: (e) => {
        if (video !== this.video) return;
        if (this.decoderStart === start) this.endDecoderStart();
        this.videoDecoderEvent("decode_error", String(e));
        if (isNoDecoderError(e)) {
          // Starting over would fail the same way, forever: end the session instead.
          this.video = null;
          this.o.onError({ code: "no_decoder", detail: String(e) });
          this.stop();
          return;
        }
        // A broken picture: start over from the next keyframe rather than give up.
        this.video = null;
        this.sawKey = false;
        if (this.decoded === 0 && !this.nextAfterNoPicture(String(e))) return;
        if (this.header) this.openVideo();
        this.ws?.send(JSON.stringify({ keyframe: true }));
      },
    };
    const video: VideoDecoder = this.device
      ? (new AndroidVideoDecoder(init, { width: this.o.width, height: this.o.height, fps: this.o.fps ?? 60 }, undefined, (r) => video === this.video && this.fromDevice(r)) as unknown as VideoDecoder)
      : new VideoDecoder(init);
    this.video = video;
    const configure = async (codec: string, description?: Uint8Array) => {
      // The hardware decoder when there is one. "prefer-hardware" is a demand, not a wish: where
      // the device has none for this codec, configure() fails and no picture ever comes.
      // Software when asked (Settings › Video decoding) or after the hardware one gave a picture
      // that could not be put right.
      // The Linux app decoding in software this launch (Settings › Window › Graphics) too.
      const software = this.o.decoding === "software" || this.softwareAfterBadFrame || linuxSoftwareVideo();
      const base: VideoDecoderConfig = description ? { codec, description, optimizeForLatency: true } : { codec, optimizeForLatency: true };
      let cfg: VideoDecoderConfig = {
        ...base,
        hardwareAcceleration: software ? "prefer-software" : "prefer-hardware",
      };
      await start.ready;
      if (video !== this.video) return;
      const asked = cfg.hardwareAcceleration;
      try {
        if (this.device || !(await VideoDecoder.isConfigSupported(cfg)).supported) cfg = base;
      } catch {
        cfg = base;
      }
      if (video !== this.video) return;
      if (cfg === base && !this.device) this.diag?.fallback(`${codec} ${asked} not supported: the browser's default decoder`);
      this.codec = codec;
      this.lastVideoCfg = cfg;
      try {
        if (this.deviceVideo) {
          const plan = this.devicePlan();
          sendPlan(plan);
          this.deviceBuilds = false;
          this.deviceVideo.start(plan ? "shaders" : "direct");
        }
        video.configure(cfg);
        this.noteVideoPath(cfg);
        this.videoDecoderEvent("configure");
      } catch (e) {
        this.videoDecoderEvent("configure_error", String(e));
        this.video = null;
        this.o.onError({ code: isNoDecoderError(e) ? "no_decoder" : "decode", detail: String(e) });
        this.stop();
        return;
      }
      const now = performance.now();
      for (const q of this.queued) {
        const slot = (q.timestamp / 16667) % FRAME_SLOTS;
        if (this.slotTs[slot] === q.timestamp) this.slotSubmit[slot] = now;
        video.decode(q);
      }
      this.queued = [];
    };
    if (this.codecChoice === "h265_hdr") {
      // Main10: the SPS's own codec string where the device takes it, else the usual ones.
      const own = this.header ? hevcCodecString(this.header) : null;
      void (async () => {
        await start.ready;
        let c: string | null = null;
        try {
          if (own && (await VideoDecoder.isConfigSupported({ codec: own })).supported) c = own;
        } catch {
          // Not this one.
        }
        c ??= await supportedHevcMain10(this.o.width, this.o.height);
        if (c) void configure(c);
        else {
          this.o.onHdrOff?.("no HEVC Main10 decoder", true);
          this.cannotDecode("This device cannot decode the HDR stream (HEVC Main10).");
        }
      })();
    } else if (this.hevc) {
      void supportedHevc(this.o.width, this.o.height).then((c) => {
        if (c) void configure(c);
        else this.cannotDecode("This device cannot decode HEVC.");
      });
    } else if (this.header) {
      const description = avcDescription(this.header);
      if (this.annexB) void configure(avcCodecString(this.header));
      else if (description) void configure(avcCodecString(this.header), description);
      else this.cannotDecode("The stream's H.264 header has no SPS/PPS.");
    }
  }

  /** A decoder failed with no picture yet. Starting the same one over forever only repeats the
   *  error (#683), so a few tries lead to the next setup. False when the session ended. */
  private nextAfterNoPicture(detail: string): boolean {
    this.noPictureFails++;
    if (this.device) {
      // There is no other decoder to go on to.
      if (this.noPictureFails <= 3) return true;
      this.o.onError({ code: "no_decoder", detail });
      this.stop();
      return false;
    }
    const software = this.o.decoding === "software" || this.softwareAfterBadFrame || linuxSoftwareVideo();
    const step = noPictureStep(this.noPictureFails, { hevc: this.hevc, software });
    if (step === "retry") return true;
    if (step === "software" && !this.hevc && !this.annexB) {
      // The hardware decoder once more, fed Annex B, before software.
      log.warn("remote-play", `no picture from H.264 in AVC form (${detail}): trying Annex B`);
      this.annexB = true;
      this.noPictureFails = 0;
      return true;
    }
    if (step === "software") {
      // Software in the AVC form first, the one software decoders (WebKitGTK's) take.
      this.annexB = false;
      log.warn("remote-play", `no picture from the hardware decoder (${detail}): decoding in software`);
      this.diag?.fallback(`no picture in hardware: software (${detail})`);
      this.softwareAfterBadFrame = true;
      this.noPictureFails = 0;
      return true;
    }
    if (step === "h264") {
      log.warn("remote-play", `no picture from HEVC (${detail}): ending the stream, the next start asks for H.264`);
      this.diag?.fallback(`no picture from HEVC: the next start asks for H.264 (${detail})`);
      this.endReason ??= "no picture from HEVC";
      this.o.onHevcFailed?.();
      this.stop();
      return false;
    }
    if (this.startMse(detail)) return false;
    log.warn("remote-play", `no picture with any decoder (${detail})`);
    this.cannotDecode(detail);
    return false;
  }

  /** The system's media player (MSE), when WebCodecs gave no picture with any decoder. False
   *  when this device has none either, or it was tried already. */
  private startMse(detail: string, chosen = false): boolean {
    if (this.mse || !mseAvailable()) return false;
    const parent = this.cv.parentElement;
    if (!parent) return false;
    if (chosen) log.info("remote-play", "Settings › Video decoding: playing through the system's media player (MSE)");
    else log.warn("remote-play", `no picture with WebCodecs (${detail}): playing through the system's media player (MSE)`);
    const managed = typeof (globalThis as { MediaSource?: unknown }).MediaSource !== "function";
    const path = managed ? "managed-mse" : "mse";
    if (!chosen) this.diag?.fallback(`no picture with WebCodecs: ${path} (${detail})`);
    this.diag?.set({ video_path: path });
    this.decoderEvent({ event: "mse", path, codec: this.hevc ? "hevc" : "avc1", error: detail });
    this.endDecoderStart();
    try {
      this.video?.close();
    } catch {
      // Already closed.
    }
    this.video = null;
    const problemLine = rateLimitedLine(MSE_PROBLEM_LOG_GAP_MS);
    const mse = new MsePlayer(
      (p) => {
        const e = mse.element.querySelector("video")?.error;
        const line = p ? problemLine(`media player: ${p}${e ? ` (${e.code} ${e.message})` : ""}`) : null;
        if (line) log.warn("remote-play", line);
        else if (!p) log.info("remote-play", "media player: the picture is back");
      },
      "player",
      () => this.ws?.send(JSON.stringify({ keyframe: true })),
    );
    mse.setHevc(this.hevc);
    mse.setVideoEdge(HOST_MSE_EDGE);
    mse.onSoundFail = () => log.warn("remote-play", "media player: no sound on this device either");
    // The media player failed too, again and again: no decoder here shows this stream.
    mse.onGiveUp = () => {
      if (this.mse !== mse) return;
      log.warn("remote-play", "media player: it failed every time it was opened: giving up");
      this.cannotDecode(`${detail}; the system's media player failed too`);
    };
    const el = mse.element;
    el.classList.add("pointer-events-none", "absolute", "inset-0");
    el.dataset.testid = "rp-mse";
    parent.append(el);
    this.cv.style.visibility = "hidden";
    this.mse = mse;
    const tagged = tagRecord;
    if (this.header) mse.onMessage(tagged(0, this.header));
    // This device can't decode the sound itself: the media player plays it.
    if (this.soundUnavailable) {
      this.mseSound = true;
      mse.startSound();
      mse.setMuted(this.volume === 0);
      if (this.audioHeader) mse.onMessage(tagged(3, this.audioHeader));
    }
    this.ws?.send(JSON.stringify({ keyframe: true }));
    return true;
  }

  /** A record while the media player shows the stream: true when it took it. */
  private routeToMse(kind: number, b: Uint8Array, whole: ArrayBuffer): boolean {
    const mse = this.mse;
    if (!mse) return false;
    if (kind === 0) {
      this.header = b.slice(1);
      mse.onMessage(whole);
      return true;
    }
    if (kind === 1) {
      mse.onMessage(whole);
      this.decoded++;
      // Counted here too: the media player's stream said 0.0 Mbit/s (#720).
      this.bytes += videoRecordBytes(kind, b.length);
      return true;
    }
    if (kind === 7) {
      // A timed access unit: the media player takes it as a plain one.
      if (b.length < 9) return true;
      const out = new Uint8Array(b.length - 8);
      out[0] = 1;
      out.set(b.subarray(9), 1);
      mse.onMessage(out.buffer);
      this.decoded++;
      this.bytes += videoRecordBytes(kind, b.length);
      return true;
    }
    if ((kind === 3 || kind === 4) && this.mseSound) {
      if (kind === 3) this.audioHeader = b.slice(1);
      // Sound through the media player counts as played: the no-sound notice is not for it.
      else if (mse.sound) this.soundEverPlayed = true;
      mse.onMessage(whole);
      return true;
    }
    return false;
  }

  /** The sound through the system's media player (MSE), for a device whose WebCodecs has no
   *  Opus. False when it has no MSE either, or MSE has no Opus in MP4. */
  private startMseAudio(): boolean {
    if (this.mseAudio || this.mse || !mseAvailable()) return false;
    // No Opus in MP4 here (Safari 16, #720): straight to the WebAssembly decoder.
    if (!mseOpusSupported()) {
      log.info("remote-play", "sound: the system's media player takes no Opus here");
      return false;
    }
    let failed = false;
    let starting = true;
    const ms = new MseSound("player", () => {
      failed = true;
      log.warn("remote-play", "sound: the system's media player can't play Opus either");
      this.decoderEvent({ event: "audio_error", path: "mse", codec: "opus", error: "no Opus in the media player" });
      this.stopMseAudio();
      // Failed later, mid-session: the WebAssembly decoder takes over (while starting, the
      // caller goes on to it).
      if (!starting) this.startWasmAudio();
    });
    ms.el.hidden = true;
    ms.el.volume = this.volume;
    document.body.append(ms.el);
    this.mseAudio = ms;
    if (this.audioHeader) ms.setHeader(this.audioHeader);
    ms.start();
    starting = false;
    if (failed) return false;
    log.warn("remote-play", "sound: no Opus decoder here, playing it through the system's media player");
    this.diag?.set({ audio_path: "mse" });
    this.decoderEvent({ event: "audio_decoder", path: "mse", codec: "opus" });
    return true;
  }

  private stopMseAudio(): void {
    const ms = this.mseAudio;
    if (!ms) return;
    this.mseAudio = null;
    try {
      ms.stop();
    } catch {
      // Already stopped.
    }
    ms.el.remove();
  }

  private stopMse(): void {
    if (!this.mse) return;
    try {
      this.mse.stop();
    } catch {
      // Already stopped.
    }
    this.mse.element.remove();
    this.mse = null;
    this.mseSound = false;
    this.cv.style.visibility = "";
  }

  /** A decoder decision or failure: kept for the report (rpClientSessions), logged, and told to the
   *  engine, which keeps it with its own record of the session. Rare: never per frame. Once the
   *  session's record is full (MAX_EVENTS) the rest go nowhere: a decoder that fails on every
   *  frame does not flood the log or the socket. */
  private decoderEvent(ev: RpDecoderEvent): void {
    if (this.diag && !this.diag.event(ev)) return;
    const text = JSON.stringify(ev);
    if (ev.error !== undefined) log.warn("remote-play", `decoder ${ev.event}: ${text}`);
    else log.debug("remote-play", `decoder ${ev.event}: ${text}`);
    const ws = this.ws;
    if (ws && ws.readyState === WebSocket.OPEN) {
      try {
        ws.send(JSON.stringify({ decoder: ev }));
      } catch {
        // The socket is closing: the record above is enough.
      }
    }
  }

  /** [`decoderEvent`] for the video decoder, with the config it was given last. */
  private videoDecoderEvent(event: string, error?: string): void {
    const cfg = this.lastVideoCfg;
    const facts = cfg
      ? videoConfigFacts(cfg, { width: this.o.width, height: this.o.height })
      : { codec: this.codec || this.codecChoice };
    const ev: RpDecoderEvent = { event, path: webcodecsPath(cfg?.hardwareAcceleration), ...facts };
    if (error !== undefined) ev.error = error;
    this.decoderEvent(ev);
  }

  /** No decoder will ever take this stream: said, and the session ends rather than go on streaming
   *  to nothing (with its frames piling up). */
  private cannotDecode(detail: string): void {
    this.decoderEvent({ event: "cannot_decode", codec: this.codecChoice, error: detail });
    this.endReason ??= `cannot decode: ${detail}`;
    this.o.onError({ code: "decode", detail });
    this.stop();
  }

  /** An audio record (3 header, 4 frame): to the decoding worker as it is (the socket's buffer
   *  handed over, not copied), or decoded here. */
  private onAudio(kind: number, payload: Uint8Array, whole: ArrayBuffer): void {
    if (!this.audioCtx) return;
    if (kind === 3) this.audioHeader = payload.slice();
    const ms = this.mseAudio;
    if (ms) {
      if (kind === 3) ms.setHeader(payload.slice());
      else ms.frame(payload);
      // Counted as played once it plays: the no-sound notice is about this path now.
      if (ms.playing) this.soundEverPlayed = true;
      return;
    }
    const w = this.audioWorker;
    if (w) {
      w.postMessage(whole, [whole]);
      return;
    }
    if (kind === 3) this.pipe().header(payload);
    else this.pipe().packet(payload);
  }

  /** Decoded sound (the arrays are this call's to keep or hand over). */
  private play(planes: Float32Array[], scale: number): void {
    if (this.workletLoading) return;
    if (this.worklet) {
      this.worklet.port.postMessage({ planes, scale }, planes.map((p) => p.buffer));
      return;
    }
    // No worklet: each frame scheduled back to back, a little ahead.
    const actx = this.audioCtx;
    if (!actx || !this.gainNode) return;
    const rate = this.audioPipe?.sampleRate ?? 48000;
    const now = actx.currentTime;
    const clock = this.soundSchedule.clock;
    const piece = this.soundSchedule.place(now, performance.now() / 1000, scale === 1 ? planes : planes.map((p) => p.map((v) => v * scale)), rate);
    if (clock !== this.soundSchedule.clock) log.info("remote-play", `sound: the output's clock runs at ${this.soundSchedule.clock.toFixed(3)} of its ${actx.sampleRate} Hz`);
    this.underruns = this.soundSchedule.underruns;
    this.audioHealth.trimmedMs = this.soundSchedule.trimmed * 1000;
    this.audioMs = this.soundSchedule.aheadMs(now);
    if (!piece) return;
    const buf = actx.createBuffer(piece.planes.length, piece.planes[0].length, actx.sampleRate);
    piece.planes.forEach((p, c) => buf.copyToChannel(p, c));
    const src = actx.createBufferSource();
    src.buffer = buf;
    src.connect(this.gainNode);
    src.start(piece.at);
  }
}

/** The desktop app on Linux with WebKitGTK's compositing off, where the picture is drawn with the
 *  2D canvas. */
function linuxApp(): boolean {
  return isTauriEnv() && isLinuxDesktop() && linuxCompositingOff();
}
