// A DualSense on a USB cable in the Android app (#1435), read and written by the app itself
// (src-tauri commands/pad_usb.rs): adaptive triggers, light bar and rumble, touchpad and motion.
// Opt-in (Settings › Controls), for Remote Play only, and only while the app is in front.
//
// While the app has the controller, Android gives nothing from it: its buttons and sticks come
// here as `pad-usb` events and join the list every reader of controllers uses ([`gamepadsHere`]).
// The same controller is never in that list twice: the app tells the page the controller is gone
// before the system gets it back, and a DualSense the browser still lists from before the app took
// it is left out until it says something new (the one we took cannot).
//
// In a file of its own, not in nativePad.ts or padTouchpad.ts: those are built into the guest's and
// the phone's pages, which have no app to ask.

import { listen } from "@tauri-apps/api/event";

import type { DualSenseInfo } from "./dualSense";
import { invoke } from "./invokeLogged";
import type { MotionReading } from "./motion";
import { gamepadsOf, type PadReadOpts } from "./nativePad";
import { applyNativeMotion, applyNativeTouch, nativeTouchStopped } from "./padTouchpad";
import { isAndroid } from "./platform";
import { isTauriEnv } from "./tauriEnv";

/** The app that can take a controller on a cable: the Android one. */
export function usbPadAvailable(): boolean {
  return isTauriEnv() && isAndroid();
}

/** Which controllers Settings lets the app take. */
export interface UsbPadChoice {
  /** A DualSense or DualSense Edge on a cable. */
  dualsense: boolean;
  /** The controller inside a PlayStation Portal. */
  portal: boolean;
}

const NEITHER: UsbPadChoice = { dualsense: false, portal: false };

/** The choice in Settings, on a device that can; neither elsewhere. */
export function usbPadChoice(prefs: { padUsb: boolean; padUsbPortal: boolean }): UsbPadChoice {
  return usbPadAvailable() ? { dualsense: prefs.padUsb, portal: prefs.padUsbPortal } : NEITHER;
}

export const usbPadWanted = (c: UsbPadChoice): boolean => c.dualsense || c.portal;

/** Android lists a PlayStation Portal's own controller here. */
export async function portalPadHere(): Promise<boolean> {
  if (!usbPadAvailable()) return false;
  try {
    return (await invoke<{ portal_here?: boolean }>("pad_usb_state"))?.portal_here === true;
  } catch {
    return false;
  }
}

/** A PlayStation Portal with its own controller there: the one device whose controller the app may
 *  vibrate finely (src-tauri commands/pad_haptics_fine.rs). */
export async function fineVibrationHere(): Promise<boolean> {
  if (!usbPadAvailable()) return false;
  try {
    return (await invoke<{ fine?: { offered?: boolean } }>("pad_usb_state"))?.fine?.offered === true;
  } catch {
    return false;
  }
}

/** Whether this stream's haptics may be played finely: the app looks for the controller's sound
 *  card. Asked with the switch off too, so a bug report says that it was. */
async function fineAtStart(on: boolean): Promise<boolean> {
  try {
    return (await invoke<boolean>("pad_haptics_look", { on })) === true;
  } catch {
    return false;
  }
}

/** What asking for the controller came to. "waiting": no answer to Android's question yet. */
export type UsbPadAnswer = "ready" | "not_found" | "refused" | "waiting" | "failed";

/** Ask Android for the controller (its own dialog, when it has not allowed it yet). */
export async function askUsbPad(c: UsbPadChoice): Promise<UsbPadAnswer> {
  try {
    return await invoke<UsbPadAnswer>("pad_usb_ask", { ...c });
  } catch {
    return "failed";
  }
}

/** Ask at the start of a stream: whether the session may start in DualSense mode, and the line the
 *  log gets. `fine`: the switch for fine vibration. */
export async function usbPadAtStart(c: UsbPadChoice, fine = false): Promise<{ info: DualSenseInfo | null; line: string }> {
  const answer = await askUsbPad(c);
  const haptics = await fineAtStart(fine && answer === "ready");
  return answer === "ready"
    ? { info: { connected: true, usb: true, haptics }, line: `controller effects: DualSense mode (USB on Android, haptics ${haptics ? "on its sound card" : "as rumble"})` }
    : { info: null, line: `controller effects: no DualSense mode, the controller on USB: ${answer}` };
}

// ── The controller while the app has it ────────────────────────────────────────────────────

interface UsbPadEvent {
  id: string;
  connected: boolean;
  buttons: number[];
  axes: number[];
}

/** Its place in the list: after the controllers the app forwards (pad_usb.rs `SLOT`). */
export const USB_PAD_INDEX = 12;

let pad: Gamepad | null = null;
/** The DualSenses the page still listed when the app took one, with what each last said. */
let before = new Map<number, string>();

const isDualSense = (g: Gamepad | null): g is Gamepad => !!g?.connected && /dualsense|054c.*(0ce6|0df2|0e45)/i.test(g.id);

/** What a controller says: this changes with every press or move, never for one that is gone. */
const says = (g: Gamepad): string => `${g.timestamp}|${g.axes.join()}|${g.buttons.map((b) => b.value).join()}`;

const listed = (): ReadonlyArray<Gamepad | null> => (typeof navigator === "undefined" ? [] : gamepadsOf(navigator));

/** One event from the app. Exported for tests. */
export function applyUsbPad(e: UsbPadEvent): void {
  if (!e.connected) {
    if (!pad) return;
    pad = null;
    before.clear();
    window.dispatchEvent(new Event("gamepaddisconnected"));
    return;
  }
  const first = !pad;
  if (first) before = new Map(listed().filter(isDualSense).map((g) => [g.index, says(g)]));
  pad = {
    id: `${e.id} (app)`,
    index: USB_PAD_INDEX,
    connected: true,
    mapping: "standard",
    timestamp: 0,
    axes: e.axes,
    buttons: e.buttons.map((v) => ({ pressed: v > 0.5, touched: v > 0, value: v })),
    vibrationActuator: null,
    hapticActuators: [],
  } as unknown as Gamepad;
  if (first) window.dispatchEvent(new Event("gamepadconnected"));
}

/** The app has a controller on USB now. */
export function usbPadHeld(): boolean {
  return !!pad;
}

/** `list` with the controller the app has on USB, and without the same one as the browser may
 *  still list it. Every other controller stays as it is. */
export function withUsbPad(list: ReadonlyArray<Gamepad | null>): Array<Gamepad | null> {
  if (!pad) return [...list];
  const others = list.map((g) => {
    if (!isDualSense(g)) return g;
    const at = before.get(g.index);
    if (at === undefined) return g;
    if (says(g) === at) return null;
    // It said something since: another DualSense (over Bluetooth, say), which plays on.
    before.delete(g.index);
    return g;
  });
  return [...others, pad];
}

/** The controllers here, with the one on USB (lib/nativePad.ts `gamepadsOf`). */
export function gamepadsHere(nav: Navigator | undefined, opts?: PadReadOpts): Array<Gamepad | null> {
  return withUsbPad(gamepadsOf(nav, opts));
}

// ── On and off ─────────────────────────────────────────────────────────────────────────────

let told: string | null = null;
let listening: Promise<unknown> | null = null;
let chain: Promise<unknown> = Promise.resolve();
let onTrouble: (state: string) => void = () => {};

/** Called when the app could not take the controller, or gave it up: "refused", "busy",
 *  "cannot_open", "silent" or "failed". */
export function onUsbPadTrouble(f: (state: string) => void): void {
  onTrouble = f;
}

const TROUBLE = ["refused", "busy", "cannot_open", "silent", "failed"];

function listenOnce(): Promise<unknown> {
  listening ??= Promise.all([
    listen<UsbPadEvent>("pad-usb", (e) => applyUsbPad(e.payload)),
    listen<Parameters<typeof applyNativeTouch>[0]>("pad-touchpad", (e) => applyNativeTouch(e.payload)),
    listen<MotionReading | null>("pad-motion", (e) => applyNativeMotion(e.payload ?? null)),
    listen<string>("pad-usb-state", (e) => {
      if (TROUBLE.includes(e.payload)) onTrouble(e.payload);
    }),
  ]);
  return listening;
}

/** Have the controller for a stream (on), or give it back (off). Repeats are dropped; the first
 *  "off" always reaches the app, so a reader left by a page reloaded mid-stream is stopped. */
export function holdUsbPad(on: boolean, c: UsbPadChoice): void {
  if (!usbPadAvailable()) return;
  const want = on && usbPadWanted(c) ? c : null;
  const key = JSON.stringify(want);
  if (key === told) return;
  told = key;
  chain = chain.then(async () => {
    try {
      if (want) await listenOnce();
      await invoke("pad_usb_set", { on: !!want, ...(want ?? NEITHER) });
      // The app's own "gone" comes too; the page must not hold a button for it.
      if (!want && pad) {
        applyUsbPad({ id: "", connected: false, buttons: [], axes: [] });
        nativeTouchStopped();
      }
    } catch {
      // Best effort: the controller plays on as Android's own.
    }
  });
}

/** Test hook. */
export function resetUsbPadForTest(): void {
  pad = null;
  before.clear();
  told = null;
  listening = null;
  chain = Promise.resolve();
  onTrouble = () => {};
}
