// A DualSense's or DualShock 4's touchpad for Remote Play (#589). The Gamepad API gives a
// controller's buttons and sticks but never the fingers on its touchpad (and on some systems not
// even a DualShock 4's touchpad click), so they are read from the controller's own input reports:
//
//   - the desktop app (macOS, Windows, Linux) reads them natively (src-tauri
//     commands/pad_touchpad.rs) while a stream plays and sends `pad-touchpad` events;
//   - a browser with WebHID (Chrome, Edge) reads them once the person picks the controller
//     (Settings › Controllers, a user gesture), and again on later visits without asking.
//
// Either way the result is one finger (in the console's touchpad space, like the on-screen
// controller's) and the touchpad click, which state/remotePlay.ts adds to the pad it sends.
// The desktop app also reads the pad's motion sensors from the same reports (`pad-motion`
// events), sent with the pad like a phone's (lib/motion.ts).
// Read-only here: the only writes (a DualSense-mode session's triggers) are the app's.

import type { MotionReading } from "./motion";

import { isMobile, isWindows } from "./platform";
import { touchAt } from "./remotePlayStream";
import { isTauriEnv } from "./tauriEnv";

/** The touchpad as the console gets it: one finger (x 0-1919, y 0-941) and the click. */
export interface PadTouch {
  touch: [number, number] | null;
  click: boolean;
}

const IDLE: PadTouch = { touch: null, click: false };
let state: PadTouch = IDLE;
/** Called on every change (the stream sends the pad then, so a short tap is never missed). */
let notify: (() => void) | null = null;

/** The controller's touchpad right now. */
export function padTouchState(): PadTouch {
  return state;
}

/** The controller's latest motion reading (desktop app), or null. Read with the pad each
 *  frame: a change alone does not send the pad. */
let motion: MotionReading | null = null;

export function padMotion(): MotionReading | null {
  return motion;
}

/** The PS button as the desktop app reads it from the controller itself: macOS sometimes stops
 *  passing it on to the web view until the pad is reconnected (seen with a DualSense Edge). Added
 *  to what the Gamepad API says, so a press both see is one press. */
let ps = false;

export function padPsHeld(): boolean {
  return ps;
}

function update(next: PadTouch, nextPs = ps): void {
  if (nextPs === ps && next.click === state.click && next.touch?.[0] === state.touch?.[0] && next.touch?.[1] === state.touch?.[1]) {
    return;
  }
  ps = nextPs;
  state = next;
  notify?.();
}

/** A DualSense point (x 0-1919, y 0-1079) in the console's touchpad space. */
export function touchFromRaw(raw: readonly [number, number] | null | undefined): [number, number] | null {
  return raw ? touchAt(raw[0] / 1919, raw[1] / 1079) : null;
}

// ── Report parsing (WebHID; the desktop app has the same in Rust) ──────────────────────────

export const SONY_VID = 0x054c;
/** DualSense, DualSense Edge. */
export const DUALSENSE_PIDS = [0x0ce6, 0x0df2] as const;
/** DualShock 4 (first and second model) and Sony's wireless adapter for it. */
export const DS4_PIDS = [0x05c4, 0x09cc, 0x0ba0] as const;
/** Sony's DualShock 4 wireless adapter: it reports even with no controller paired to it. */
export const DS4_ADAPTER_PID = 0x0ba0;
/** The controllers whose touchpad is read. */
export const TOUCHPAD_PIDS: readonly number[] = [...DUALSENSE_PIDS, ...DS4_PIDS];

/** The feature report whose read switches a pad on Bluetooth from its short report (no fingers)
 *  to the full one: 0x02 on a DualShock 4, 0x05 on a DualSense (as the desktop app's reader,
 *  src-tauri pad_touchpad.rs). None on Windows, where the system's own reading of the pad would
 *  lose its buttons. */
export function fullReportFeature(productId: number, windows: boolean): number | null {
  if (windows) return null;
  if ((DS4_PIDS as readonly number[]).includes(productId)) return 0x02;
  if ((DUALSENSE_PIDS as readonly number[]).includes(productId)) return 0x05;
  return null;
}

/** Bluetooth's short report: id 1 and shorter than USB's 64 bytes (id included). */
export function isShortReport(bytes: Uint8Array): boolean {
  return bytes[0] === 0x01 && bytes.length < 64;
}

export interface Finger {
  id: number;
  x: number;
  y: number;
}

export interface TouchReport {
  fingers: [Finger | null, Finger | null];
  click: boolean;
}

/** The touchpad in a DualSense input report, report id first: USB 0x01 (64 bytes) or
 *  Bluetooth 0x31 (78 bytes); null for anything else (the short Bluetooth 0x01 report has no
 *  touchpad). Same layout as commands/pad_touchpad.rs. */
export function parseDualSenseReport(b: Uint8Array): TouchReport | null {
  let o: number;
  if (b[0] === 0x01 && b.length >= 64) o = 1;
  else if (b[0] === 0x31 && b.length >= 78) o = 2;
  else return null;
  const finger = (at: number): Finger | null => {
    const p = o + at;
    if (b[p] & 0x80) return null;
    return { id: b[p] & 0x7f, x: b[p + 1] | ((b[p + 2] & 0x0f) << 8), y: (b[p + 2] >> 4) | (b[p + 3] << 4) };
  };
  return { fingers: [finger(32), finger(36)], click: (b[o + 9] & 0x02) !== 0 };
}

/** The touchpad in a DualShock 4 input report, report id first, in the DualSense's space (x
 *  0-1919, y 0-1079; the DualShock 4's own y runs 0-941). USB 0x01 (64 bytes) and Bluetooth
 *  0x11 (78) have the state 1 and 3 bytes in: the click at state byte 6 bit 1, the fingers at
 *  34 and 38. Bluetooth's short 0x01 (10 bytes, or padded) gives the click alone. Sony's adapter
 *  with no pad paired says so at byte 31 bit 2: nothing then. Same as commands/pad_touchpad.rs. */
export function parseDs4Report(b: Uint8Array, adapter = false): TouchReport | null {
  let o: number;
  let full = true;
  if (b[0] === 0x01 && b.length === 64) {
    if (adapter && b[31] & 0x04) return { fingers: [null, null], click: false };
    o = 1;
  } else if (b[0] === 0x01 && b.length >= 10) {
    o = 1;
    full = false;
  } else if (b[0] === 0x11 && b.length >= 78) o = 3;
  else return null;
  const finger = (at: number): Finger | null => {
    const p = o + at;
    if (!full || b[p] & 0x80) return null;
    const y = Math.min((b[p + 2] >> 4) | (b[p + 3] << 4), 941);
    return { id: b[p] & 0x7f, x: b[p + 1] | ((b[p + 2] & 0x0f) << 8), y: Math.floor((y * 1079 + 470) / 941) };
  };
  return { fingers: [finger(34), finger(38)], click: (b[o + 6] & 0x02) !== 0 };
}

/** The touchpad in an input report from the controller with this product id. */
export function parseTouchReport(productId: number, b: Uint8Array): TouchReport | null {
  if ((DS4_PIDS as readonly number[]).includes(productId)) return parseDs4Report(b, productId === DS4_ADAPTER_PID);
  return parseDualSenseReport(b);
}

/** Follows the first finger down until it lifts (a second finger never makes the point jump),
 *  then reports the lift before taking up another. Same rule as the Rust side. */
export class Follower {
  private following: number | null = null;
  private lifted = false;

  next(r: TouchReport): { touch: [number, number] | null; click: boolean } {
    const down = r.fingers.filter((f): f is Finger => !!f);
    let f: Finger | null = null;
    if (this.following !== null) {
      f = down.find((d) => d.id === this.following) ?? null;
      if (!f) {
        this.following = null;
        this.lifted = true;
      }
    } else if (this.lifted) {
      this.lifted = false;
    } else if (down[0]) {
      f = down[0];
      this.following = f.id;
    }
    return { touch: f ? [Math.min(f.x, 1919), Math.min(f.y, 1079)] : null, click: r.click };
  }
}

/** Who wants the touchpad read: the stream here, a friend's game, this device as a controller.
 *  Each turns only its own off, so the stream's "not playing" can't stop a friend's. */
export type PadTouchOwner = "stream" | "guest" | "pad";
const owners = new Set<PadTouchOwner>();

// ── The desktop app ────────────────────────────────────────────────────────────────────────

/** Starts and stops the desktop app's own reader (lib/padTouchpadNative.ts). Set only in the app:
 *  the guest's and the phone's pages are built from this file and can't carry the app's calls. */
let nativeReader: ((on: boolean) => void) | null = null;

export function setNativeTouchpadReader(f: (on: boolean) => void): void {
  nativeReader = f;
  f(owners.size > 0);
}

/** What the desktop reader says. */
export function applyNativeTouch(raw: { touch?: [number, number] | null; click?: boolean; ps?: boolean } | null | undefined): void {
  update({ touch: touchFromRaw(raw?.touch), click: !!raw?.click }, !!raw?.ps);
}

export function applyNativeMotion(m: MotionReading | null): void {
  motion = m;
}

/** The desktop reader stopped: no finger, no press, no motion. */
export function nativeTouchStopped(): void {
  motion = null;
  setPadTouchpadLimited(false);
  update(IDLE, false);
}

/** The controller is on Bluetooth in its short report, which has no finger positions (Windows
 *  leaves a controller there): its touchpad can only be pressed until it is on a cable. */
let limited = false;
const limitedListeners = new Set<() => void>();

export function setPadTouchpadLimited(v: boolean): void {
  if (v === limited) return;
  limited = v;
  for (const l of [...limitedListeners]) l();
}

export function padTouchpadLimited(): boolean {
  return limited;
}

/** Called when [`padTouchpadLimited`] changes; returns the unsubscribe. */
export function onPadTouchpadLimited(l: () => void): () => void {
  limitedListeners.add(l);
  return () => void limitedListeners.delete(l);
}

// ── The Android app ────────────────────────────────────────────────────────────────────────

declare global {
  interface Window {
    __ps5uPadTouch?: (s: NativePadTouch) => void;
  }
}

/** What the Android app sends: the press, or the fingers on the pad (x and y 0-1 across and
 *  down it, at most two; none when every finger is up). */
export interface NativePadTouch {
  click?: boolean;
  fingers?: Array<{ id: number; x: number; y: number }>;
}

let nativeFollower = new Follower();
/** When the app last sent anything from the touchpad, and what is held on it. */
let nativeAt = -Infinity;
let nativeFingerDown = false;
let nativeClick = false;

/** The fingers the app sends, in the DualSense's raw space (x 0-1919, y 0-1079), with their ids. */
export function fingersFromNative(fingers: NativePadTouch["fingers"]): [Finger | null, Finger | null] {
  const raw = (v: number, max: number) => Math.round(Math.max(0, Math.min(1, Number.isFinite(v) ? v : 0)) * max);
  const list = (Array.isArray(fingers) ? fingers : [])
    .filter((f) => f && Number.isFinite(f.id))
    .slice(0, 2)
    .map((f) => ({ id: f.id, x: raw(f.x, 1919), y: raw(f.y, 1079) }));
  return [list[0] ?? null, list[1] ?? null];
}

/** Applies one message from the Android app. `now` is for tests. */
export function applyNativePadTouch(s: NativePadTouch | null | undefined, now: number = Date.now()): void {
  nativeAt = now;
  if (!s) return;
  const click = typeof s.click === "boolean" ? s.click : state.click;
  nativeClick = click;
  if (!s.fingers) {
    update({ touch: state.touch, click });
    return;
  }
  const fingers = fingersFromNative(s.fingers);
  nativeFingerDown = !!(fingers[0] || fingers[1]);
  const n = nativeFollower.next({ fingers, click });
  update({ touch: touchFromRaw(n.touch), click });
}

/** How long after the controller's touchpad last said anything a press on the page is still
 *  taken to be from it. */
export const PAD_TOUCH_QUIET_MS = 500;

/** The Android app's controller touchpad is in use (a finger or the press on it, or a message
 *  from it a moment ago): a mouse press on the page now is the touchpad's, not a mouse's, and
 *  must not capture the mouse (#1095). */
export function padTouchpadBusy(now: number = Date.now()): boolean {
  return nativeFingerDown || nativeClick || now - nativeAt < PAD_TOUCH_QUIET_MS;
}

/** Android gives a PlayStation controller's touchpad as a device of its own (a touchpad or a
 *  mouse), so neither its press nor its fingers come as pad input: the app sends them here
 *  instead, while pads are forwarded (MainActivity, step 9 of
 *  scripts/release/android-postinit-patch.sh). */
export function installPadTouchReceiver(): void {
  if (typeof window === "undefined" || window.__ps5uPadTouch) return;
  window.__ps5uPadTouch = (s) => applyNativePadTouch(s);
}

// ── A browser with WebHID ──────────────────────────────────────────────────────────────────

interface HidInputReportEventLike extends Event {
  reportId: number;
  data: DataView;
}
interface HidDeviceLike extends EventTarget {
  opened: boolean;
  vendorId: number;
  productId: number;
  open(): Promise<void>;
  receiveFeatureReport?(reportId: number): Promise<DataView>;
}
interface HidLike {
  getDevices(): Promise<HidDeviceLike[]>;
  requestDevice(o: { filters: Array<{ vendorId: number; productId?: number }> }): Promise<HidDeviceLike[]>;
  addEventListener?(type: "connect" | "disconnect", l: (e: Event) => void): void;
}

function hid(): HidLike | null {
  if (typeof navigator === "undefined") return null;
  return ((navigator as Navigator & { hid?: HidLike }).hid ?? null) as HidLike | null;
}

/** A browser that can read the touchpad itself once the person picks the controller (not the
 *  app, which reads it natively). */
export function webHidTouchpadAvailable(): boolean {
  return !isTauriEnv() && !!hid();
}

/** The controllers being read, with what stops it. */
const watched = new Map<HidDeviceLike, () => void>();
/** The controller whose finger or press is down now: only its going away lifts it. */
let hidHolding: HidDeviceLike | null = null;
/** navigator.hid already followed (a controller unplugged or switched on again). */
let hidFollowed: HidLike | null = null;

const hasTouchpad = (d: HidDeviceLike) => d.vendorId === SONY_VID && TOUCHPAD_PIDS.includes(d.productId);

async function watch(d: HidDeviceLike): Promise<boolean> {
  if (watched.has(d)) return true;
  try {
    if (!d.opened) await d.open();
  } catch {
    return false;
  }
  // Two calls at once (a pick while the granted ones open): the first one has it.
  if (watched.has(d)) return true;
  const follower = new Follower();
  let askedFull = false;
  const onReport = (ev: Event) => {
    const e = ev as HidInputReportEventLike;
    const bytes = new Uint8Array(e.data.byteLength + 1);
    bytes[0] = e.reportId;
    bytes.set(new Uint8Array(e.data.buffer, e.data.byteOffset, e.data.byteLength), 1);
    // On Bluetooth in the short report: ask once for the full one, which has the fingers.
    if (!askedFull && isShortReport(bytes)) {
      askedFull = true;
      const id = fullReportFeature(d.productId, isWindows());
      if (id !== null) d.receiveFeatureReport?.(id).catch(() => {});
    }
    const r = parseTouchReport(d.productId, bytes);
    if (!r) return;
    const n = follower.next(r);
    if (n.touch || n.click) hidHolding = d;
    // Another controller, idle beside the one in use: its reports must not lift that one's finger.
    else if (hidHolding !== d) return;
    else hidHolding = null;
    update({ touch: touchFromRaw(n.touch), click: n.click });
  };
  d.addEventListener("inputreport", onReport);
  watched.set(d, () => d.removeEventListener("inputreport", onReport));
  followHid();
  return true;
}

/** A controller that went away (unplugged, out of range, asleep): let go of what it held, and be
 *  ready to read it again when it is back. */
function unwatch(d: HidDeviceLike): void {
  const stop = watched.get(d);
  if (!stop) return;
  stop();
  watched.delete(d);
  if (hidHolding === d) {
    hidHolding = null;
    update(IDLE);
  }
}

function followHid(): void {
  const h = hid();
  if (!h || hidFollowed === h) return;
  hidFollowed = h;
  h.addEventListener?.("disconnect", (e) => {
    const d = (e as Event & { device?: HidDeviceLike }).device;
    if (d) unwatch(d);
  });
  // Back again: already allowed on this site, so no question.
  h.addEventListener?.("connect", (e) => {
    const d = (e as Event & { device?: HidDeviceLike }).device;
    if (d && hasTouchpad(d) && owners.size > 0) void watch(d);
  });
}

/** The controllers this site was already allowed to read: read them again (no prompt). */
async function reopenGranted(): Promise<void> {
  const h = hid();
  if (!h) return;
  try {
    for (const d of await h.getDevices()) if (hasTouchpad(d)) await watch(d);
  } catch {
    // Not allowed here (a permissions policy, say).
  }
}

/** Ask the browser for the controller (call from a click). True when one is being read. */
export async function connectWebHidTouchpad(): Promise<boolean> {
  const h = hid();
  if (!h) return false;
  try {
    const picked = await h.requestDevice({
      filters: TOUCHPAD_PIDS.map((productId) => ({ vendorId: SONY_VID, productId })),
    });
    let ok = false;
    for (const d of picked) if (hasTouchpad(d) && (await watch(d))) ok = true;
    return ok;
  } catch {
    return false;
  }
}

/** A controller's touchpad is being read in this browser. */
export function webHidTouchpadConnected(): boolean {
  return watched.size > 0;
}

// ── On and off ─────────────────────────────────────────────────────────────────────────────

let browserOn = false;

/** Read the touchpad while `owner` plays (on) or stop (off); `onChange` is called on every
 *  change while on. Repeats are dropped. */
export function setPadTouchpad(on: boolean, onChange?: () => void, owner: PadTouchOwner = "stream"): void {
  if (onChange) notify = onChange;
  if (on) owners.add(owner);
  else owners.delete(owner);
  const want = owners.size > 0;
  if (isTauriEnv()) {
    if (!isMobile()) nativeReader?.(want);
    else if (!want) {
      // The app lets its touchpad go when forwarding stops; a page that missed that message kept
      // a finger down into the next stream.
      nativeFollower = new Follower();
      nativeAt = -Infinity;
      nativeFingerDown = nativeClick = false;
      update(IDLE);
    }
    return;
  }
  if (want === browserOn) return;
  browserOn = want;
  if (want) {
    followHid();
    void reopenGranted();
  }
}

/** Test hook. */
export function resetPadTouchpadForTest(): void {
  state = IDLE;
  notify = null;
  motion = null;
  limited = false;
  nativeReader = null;
  owners.clear();
  browserOn = false;
  for (const stop of watched.values()) stop();
  watched.clear();
  hidHolding = null;
  hidFollowed = null;
  nativeFollower = new Follower();
  nativeAt = -Infinity;
  nativeFingerDown = false;
  nativeClick = false;
}

/** Test hook: what an event from the app would do. */
export function applyPadTouchForTest(raw: { touch: [number, number] | null; click: boolean }): void {
  update({ touch: touchFromRaw(raw.touch), click: raw.click });
}
