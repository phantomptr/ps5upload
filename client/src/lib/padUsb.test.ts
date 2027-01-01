import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// The Android app with a DualSense on a USB cable (#1435).
const invoke = vi.fn();
const listeners = new Map<string, (e: { payload: unknown }) => void>();
let android = true;
vi.mock("@tauri-apps/api/event", () => ({
  listen: async (name: string, cb: (e: { payload: unknown }) => void) => {
    listeners.set(name, cb);
    return () => {};
  },
}));
vi.mock("./invokeLogged", () => ({ invoke: (...a: unknown[]) => invoke(...a) }));
vi.mock("./tauriEnv", () => ({ isTauriEnv: () => true, safeUnlisten: () => {} }));
vi.mock("./platform", () => ({
  isAndroid: () => android,
  isMobile: () => true,
  isWindows: () => false,
  isLinuxDesktop: () => false,
}));

const usb = await import("./padUsb");
const { installNativePad, resetNativePad } = await import("./nativePad");
const { padFromGamepads, PadButton } = await import("./remotePlayStream");
const { padMotion, padPsHeld, padTouchState, resetPadTouchpadForTest } = await import("./padTouchpad");

const DS = "DualSense Wireless Controller (STANDARD GAMEPAD Vendor: 054c Product: 0ce6)";
const XBOX = "Xbox Wireless Controller (STANDARD GAMEPAD Vendor: 045e Product: 0b13)";
const EVENT_ID = "DualSense Wireless Controller (Vendor: 054c Product: 0ce6)";

const buttons = (...held: number[]) => Array.from({ length: 18 }, (_, i) => (held.includes(i) ? 1 : 0));

/** A controller as the browser lists it. */
function browser(id: string, index: number, held: number[] = [], timestamp = 1): Gamepad {
  return {
    id,
    index,
    connected: true,
    mapping: "standard",
    timestamp,
    axes: [0, 0, 0, 0],
    buttons: buttons(...held).map((v) => ({ pressed: v > 0, touched: v > 0, value: v })),
  } as unknown as Gamepad;
}

const event = (held: number[] = [], axes = [0, 0, 0, 0]) => ({ slot: 9, id: EVENT_ID, connected: true, buttons: buttons(...held), axes });
const GONE = { slot: 9, id: EVENT_ID, connected: false, buttons: [], axes: [] };

let listed: Array<Gamepad | null> = [];
let win: EventTarget;
const nav = () => navigator as Navigator;
const ids = () => usb.gamepadsHere(nav()).map((g) => (g ? `${g.index}:${/dualsense/i.test(g.id) ? "ds" : "xbox"}` : null));

beforeEach(() => {
  invoke.mockReset().mockResolvedValue(true);
  listeners.clear();
  android = true;
  listed = [];
  win = new EventTarget();
  vi.stubGlobal("window", win);
  vi.stubGlobal("navigator", { getGamepads: () => listed });
});

afterEach(() => {
  usb.resetUsbPadForTest();
  resetNativePad();
  resetPadTouchpadForTest();
  vi.unstubAllGlobals();
});

describe("no input is read twice", () => {
  it("leaves out the browser's stale entry of the controller the app took, whatever it held", () => {
    // ✕ was down as the app took it: Android never says it came up.
    listed = [browser(DS, 0, [0])];
    usb.applyUsbPad(event([1]));
    expect(ids()).toEqual([null, "12:ds"]);
    const pad = padFromGamepads(usb.gamepadsHere(nav()));
    expect(pad.buttons & PadButton.CIRCLE).toBeTruthy();
    expect(pad.buttons & PadButton.CROSS).toBeFalsy();
    // The browser drops it a moment later: nothing changes.
    listed = [];
    expect(ids()).toEqual(["12:ds"]);
  });

  it("keeps every other controller, also a second DualSense once it says something", () => {
    listed = [browser(XBOX, 0), browser(DS, 1), browser(DS, 2)];
    usb.applyUsbPad(event());
    expect(ids()).toEqual(["0:xbox", null, null, "12:ds"]);
    // The one over Bluetooth is pressed; the one on the cable cannot say anything any more.
    listed = [browser(XBOX, 0), browser(DS, 1), browser(DS, 2, [3], 2)];
    expect(ids()).toEqual(["0:xbox", null, "2:ds", "12:ds"]);
    // Resting again, just as it was: it stays.
    listed = [browser(XBOX, 0), browser(DS, 1), browser(DS, 2)];
    expect(ids()).toEqual(["0:xbox", null, "2:ds", "12:ds"]);
  });

  it("does the same for a controller the Android app forwards", () => {
    installNativePad();
    const forward = (window as unknown as { __ps5uNativePad: (s: unknown) => void }).__ps5uNativePad;
    forward({ id: "Sony Interactive Entertainment DualSense Wireless Controller", slot: 0, buttons: buttons(0), axes: [0, 0, 0, 0] });
    expect(ids()).toEqual(["3:ds"]);
    usb.applyUsbPad(event());
    expect(ids()).toEqual([null, "12:ds"]);
    forward({ slot: 0, connected: false });
    expect(ids()).toEqual(["12:ds"]);
  });

  it("shows the browser's list alone again once the controller is given back", () => {
    listed = [browser(DS, 0)];
    usb.applyUsbPad(event([1]));
    usb.applyUsbPad(GONE);
    expect(usb.usbPadHeld()).toBe(false);
    expect(ids()).toEqual(["0:ds"]);
    expect(padFromGamepads(usb.gamepadsHere(nav())).buttons).toBe(0);
  });
});

describe("the controller on USB", () => {
  it("is announced once and is gone once, like any controller", () => {
    const seen: string[] = [];
    for (const n of ["gamepadconnected", "gamepaddisconnected"]) win.addEventListener(n, () => seen.push(n));
    usb.applyUsbPad(event());
    usb.applyUsbPad(event([0], [1, 0, 0, 0]));
    const g = usb.gamepadsHere(nav())[0];
    expect([g?.axes[0], g?.buttons[0].pressed, g?.buttons.length, g?.mapping]).toEqual([1, true, 18, "standard"]);
    usb.applyUsbPad(GONE);
    usb.applyUsbPad(GONE);
    expect(seen).toEqual(["gamepadconnected", "gamepaddisconnected"]);
  });

  it("is off without the setting, and anywhere but the Android app", () => {
    expect(usb.usbPadWanted(usb.usbPadChoice({ padUsb: false, padUsbPortal: false }))).toBe(false);
    expect(usb.usbPadChoice({ padUsb: true, padUsbPortal: false })).toEqual({ dualsense: true, portal: false });
    android = false;
    expect(usb.usbPadChoice({ padUsb: true, padUsbPortal: true })).toEqual({ dualsense: false, portal: false });
    usb.holdUsbPad(true, { dualsense: true, portal: false });
    expect(invoke).not.toHaveBeenCalled();
  });

  it("is taken for a stream and given back at its end, each told to the app once", async () => {
    const choice = { dualsense: true, portal: false };
    usb.holdUsbPad(false, choice);
    usb.holdUsbPad(true, choice);
    usb.holdUsbPad(true, choice);
    usb.holdUsbPad(true, { dualsense: false, portal: false });
    usb.holdUsbPad(false, choice);
    await vi.waitFor(() => expect(invoke).toHaveBeenCalledTimes(3));
    expect(invoke.mock.calls).toEqual([
      ["pad_usb_set", { on: false, dualsense: false, portal: false }],
      ["pad_usb_set", { on: true, dualsense: true, portal: false }],
      ["pad_usb_set", { on: false, dualsense: false, portal: false }],
    ]);
  });

  it("brings its touchpad, PS button and motion, and holds none of them after the end", async () => {
    const trouble: string[] = [];
    usb.onUsbPadTrouble((s) => trouble.push(s));
    usb.holdUsbPad(true, { dualsense: true, portal: false });
    await vi.waitFor(() => expect(invoke).toHaveBeenCalledTimes(1));
    const send = (name: string, payload: unknown) => listeners.get(name)?.({ payload });
    send("pad-usb", event([0]));
    send("pad-touchpad", { touch: [960, 540], click: true, ps: true });
    send("pad-motion", { gyro: [1, 2, 3], accel: [0, 1000, 0], t: 5 });
    expect(usb.usbPadHeld()).toBe(true);
    expect([padTouchState().click, padPsHeld(), padMotion()?.t]).toEqual([true, true, 5]);
    send("pad-usb-state", "held");
    send("pad-usb-state", "busy");
    expect(trouble).toEqual(["busy"]);
    // The app never says "gone": the page lets go by itself.
    usb.holdUsbPad(false, { dualsense: true, portal: false });
    await vi.waitFor(() => expect(usb.usbPadHeld()).toBe(false));
    expect([padTouchState().click, padTouchState().touch, padPsHeld(), padMotion()]).toEqual([false, null, false, null]);
  });

  it("starts a stream in DualSense mode only when Android allowed it", async () => {
    const c = { dualsense: true, portal: false };
    invoke.mockResolvedValue("ready");
    expect((await usb.usbPadAtStart(c)).info).toEqual({ connected: true, usb: true, haptics: false });
    for (const no of ["not_found", "refused", "waiting"]) {
      invoke.mockResolvedValue(no);
      const r = await usb.usbPadAtStart(c);
      expect(r.info).toBeNull();
      expect(r.line).toContain(no);
    }
    invoke.mockRejectedValue(new Error("no"));
    expect((await usb.usbPadAtStart(c)).info).toBeNull();
  });

  // A PlayStation Portal's own controller (#1435): the app says whether its sound card is there.
  it("plays haptics finely only with the switch on, the controller allowed and its sound card found", async () => {
    const c = { dualsense: false, portal: true };
    const answers = (ask: string, card: unknown) =>
      invoke.mockImplementation(async (cmd: string, args: { on?: boolean }) => (cmd === "pad_usb_ask" ? ask : args.on ? card : false));
    answers("ready", true);
    const fine = await usb.usbPadAtStart(c, true);
    expect(fine.info?.haptics).toBe(true);
    expect(fine.line).toContain("haptics on its sound card");
    // Off, which is how it comes: asked all the same, so that a report says so.
    expect((await usb.usbPadAtStart(c)).info?.haptics).toBe(false);
    expect(invoke).toHaveBeenLastCalledWith("pad_haptics_look", { on: false });
    answers("refused", true);
    expect((await usb.usbPadAtStart(c, true)).info).toBeNull();
    expect(invoke).toHaveBeenLastCalledWith("pad_haptics_look", { on: false });
    for (const card of [false, undefined]) {
      answers("ready", card);
      const r = await usb.usbPadAtStart(c, true);
      expect(r.info).toEqual({ connected: true, usb: true, haptics: false });
      expect(r.line).toContain("haptics as rumble");
    }
  });

  it("offers the switch only where the app says so", async () => {
    invoke.mockResolvedValue({ fine: { offered: true } });
    expect(await usb.fineVibrationHere()).toBe(true);
    for (const other of [{ fine: { offered: false } }, {}, null]) {
      invoke.mockResolvedValue(other);
      expect(await usb.fineVibrationHere()).toBe(false);
    }
    invoke.mockClear();
    android = false;
    expect(await usb.fineVibrationHere()).toBe(false);
    expect(invoke).not.toHaveBeenCalled();
  });
});
