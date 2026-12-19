import { afterEach, describe, expect, it, vi } from "vitest";

import {
  DS4_ADAPTER_PID,
  Follower,
  PAD_TOUCH_QUIET_MS,
  applyNativePadTouch,
  applyNativeTouch,
  fingersFromNative,
  installPadTouchReceiver,
  applyPadTouchForTest,
  nativeTouchStopped,
  padPsHeld,
  padTouchState,
  padTouchpadBusy,
  parseDs4Report,
  parseDualSenseReport,
  parseTouchReport,
  resetPadTouchpadForTest,
  setNativeTouchpadReader,
  setPadTouchpad,
  touchFromRaw,
  webHidTouchpadAvailable,
  webHidTouchpadConnected,
} from "./padTouchpad";

/** A finger's four bytes: up flag + id, then 12-bit x and y. */
function finger(down: boolean, id: number, x: number, y: number): number[] {
  return [(down ? 0 : 0x80) | (id & 0x7f), x & 0xff, ((x >> 8) & 0x0f) | ((y & 0x0f) << 4), y >> 4];
}
const UP = [0x80, 0, 0, 0];

function report(id: number, len: number, off: number, click: boolean, f1: number[], f2: number[]): Uint8Array {
  const b = new Uint8Array(len);
  b[0] = id;
  b[off + 9] = 0x01 | (click ? 0x02 : 0); // PS held too: only bit 1 is the click
  b.set(f1, off + 32);
  b.set(f2, off + 36);
  return b;
}
const usb = (click: boolean, f1: number[], f2: number[]) => report(0x01, 64, 1, click, f1, f2);
const bt = (click: boolean, f1: number[], f2: number[]) => report(0x31, 78, 2, click, f1, f2);

describe("parseDualSenseReport", () => {
  it("reads two fingers from a USB report", () => {
    const r = parseDualSenseReport(usb(false, finger(true, 5, 1919, 1079), finger(true, 6, 0, 1)));
    expect(r).toEqual({
      fingers: [
        { id: 5, x: 1919, y: 1079 },
        { id: 6, x: 0, y: 1 },
      ],
      click: false,
    });
  });

  it("reads a finger and the click from a Bluetooth report", () => {
    const r = parseDualSenseReport(bt(true, finger(true, 9, 960, 540), UP));
    expect(r).toEqual({ fingers: [{ id: 9, x: 960, y: 540 }, null], click: true });
  });

  it("treats a lifted finger as none", () => {
    expect(parseDualSenseReport(usb(false, finger(false, 5, 700, 300), UP))?.fingers).toEqual([null, null]);
  });

  it("ignores reports with no touchpad", () => {
    expect(parseDualSenseReport(new Uint8Array(10).fill(1))).toBeNull(); // short Bluetooth 0x01
    expect(parseDualSenseReport(new Uint8Array(40).fill(0x31))).toBeNull();
    expect(parseDualSenseReport(new Uint8Array(64).fill(2))).toBeNull();
    expect(parseDualSenseReport(new Uint8Array(0))).toBeNull();
  });
});

/** A DualShock 4 report: USB 0x01 (64 bytes, state at 1) or Bluetooth 0x11 (78, state at 3). */
function ds4(id: number, click: boolean, f1: number[], f2: number[]): Uint8Array {
  const [len, off] = id === 0x11 ? [78, 3] : [64, 1];
  const b = new Uint8Array(len);
  b[0] = id;
  b[off + 6] = 0x01 | (click ? 0x02 : 0); // PS held too
  b.set(f1, off + 34);
  b.set(f2, off + 38);
  return b;
}

describe("parseDs4Report", () => {
  it("reads the click and the fingers from USB and Bluetooth, in the DualSense's space", () => {
    for (const id of [0x01, 0x11]) {
      const r = parseTouchReport(0x09cc, ds4(id, true, finger(true, 3, 1919, 941), finger(true, 4, 960, 470)));
      expect(r).toEqual({
        fingers: [
          { id: 3, x: 1919, y: 1079 },
          { id: 4, x: 960, y: 539 },
        ],
        click: true,
      });
      // Back in the console's space: the DualShock 4's own numbers.
      expect(touchFromRaw([r!.fingers[0]!.x, r!.fingers[0]!.y])).toEqual([1919, 941]);
    }
  });

  it("gives a short Bluetooth report's click without a phantom finger", () => {
    for (const len of [10, 78, 547]) {
      const b = new Uint8Array(len);
      b[0] = 0x01;
      b[7] = 0x02;
      expect(parseDs4Report(b)).toEqual({ fingers: [null, null], click: true });
    }
  });

  it("reads nothing from the adapter with no pad paired", () => {
    const b = ds4(0x01, true, finger(true, 0, 5, 5), UP);
    b[31] = 0x04;
    expect(parseTouchReport(DS4_ADAPTER_PID, b)).toEqual({ fingers: [null, null], click: false });
    expect(parseTouchReport(0x05c4, b)?.click).toBe(true);
  });

  it("keeps a DualSense report a DualSense's", () => {
    expect(parseTouchReport(0x0ce6, usb(true, UP, UP))?.click).toBe(true);
    expect(parseTouchReport(0x0ce6, ds4(0x11, true, UP, UP))).toBeNull();
    expect(parseDs4Report(new Uint8Array([0x01, 0, 0]))).toBeNull();
  });
});

describe("Follower", () => {
  it("follows the first finger until it lifts, then reports the lift before another", () => {
    const f = new Follower();
    const next = (b: Uint8Array) => f.next(parseDualSenseReport(b)!).touch;
    expect(next(usb(false, finger(true, 1, 100, 200), UP))).toEqual([100, 200]);
    expect(next(usb(false, finger(true, 2, 1500, 900), finger(true, 1, 110, 210)))).toEqual([110, 210]);
    const one = usb(false, finger(true, 2, 1500, 900), finger(false, 1, 110, 210));
    expect(next(one)).toBeNull();
    expect(next(one)).toBeNull();
    expect(next(one)).toEqual([1500, 900]);
    expect(next(usb(false, UP, UP))).toBeNull();
  });
});

describe("the touchpad state", () => {
  afterEach(() => resetPadTouchpadForTest());

  it("maps the DualSense's 1920×1080 onto the console's 1920×942", () => {
    expect(touchFromRaw([0, 0])).toEqual([0, 0]);
    expect(touchFromRaw([1919, 1079])).toEqual([1919, 941]);
    expect(touchFromRaw([960, 540])).toEqual([960, 471]);
    expect(touchFromRaw(null)).toBeNull();
  });

  it("tells the stream on each change, not on repeats", () => {
    const sent = vi.fn();
    setPadTouchpad(false, sent);
    applyPadTouchForTest({ touch: [1919, 1079], click: false });
    expect(padTouchState()).toEqual({ touch: [1919, 941], click: false });
    applyPadTouchForTest({ touch: [1919, 1079], click: false });
    applyPadTouchForTest({ touch: [1919, 1079], click: true });
    applyPadTouchForTest({ touch: null, click: false });
    expect(sent).toHaveBeenCalledTimes(3);
    expect(padTouchState()).toEqual({ touch: null, click: false });
  });

  it("tells the stream when the app sees the PS button pressed and let go", () => {
    const sent = vi.fn();
    setPadTouchpad(false, sent);
    applyNativeTouch({ touch: null, click: false, ps: true });
    expect(padPsHeld()).toBe(true);
    applyNativeTouch({ touch: [10, 10], click: false, ps: true });
    applyNativeTouch({ touch: null, click: false, ps: false });
    expect(padPsHeld()).toBe(false);
    expect(sent).toHaveBeenCalledTimes(3);
    applyNativeTouch({ ps: true });
    nativeTouchStopped();
    expect(padPsHeld()).toBe(false);
  });

  it("takes the Android app's touchpad press", () => {
    const sent = vi.fn();
    setPadTouchpad(false, sent);
    vi.stubGlobal("window", {});
    installPadTouchReceiver();
    window.__ps5uPadTouch?.({ click: true });
    expect(padTouchState()).toEqual({ touch: null, click: true });
    window.__ps5uPadTouch?.({ click: false });
    expect(padTouchState().click).toBe(false);
    expect(sent).toHaveBeenCalledTimes(2);
    vi.unstubAllGlobals();
  });

  it("maps the Android app's fingers to the DualSense's grid with their ids", () => {
    expect(fingersFromNative([{ id: 3, x: 0, y: 0 }])).toEqual([{ id: 3, x: 0, y: 0 }, null]);
    const three = [
      { id: 0, x: 1, y: 1 },
      { id: 1, x: 0.5, y: 0.5 },
      { id: 2, x: 0.2, y: 0.2 },
    ];
    expect(fingersFromNative(three)).toEqual([
      { id: 0, x: 1919, y: 1079 },
      { id: 1, x: 960, y: 540 },
    ]);
    // Out of range and junk are held to the pad.
    expect(fingersFromNative([{ id: 4, x: -1, y: 2 }])).toEqual([{ id: 4, x: 0, y: 1079 }, null]);
    expect(fingersFromNative([{ id: 5, x: Number.NaN, y: 0.5 }])).toEqual([{ id: 5, x: 0, y: 540 }, null]);
    expect(fingersFromNative(undefined)).toEqual([null, null]);
    expect(fingersFromNative([])).toEqual([null, null]);
  });

  it("takes the Android app's fingers as the touchpad, following the first finger", () => {
    const sent = vi.fn();
    setPadTouchpad(false, sent);
    applyNativePadTouch({ fingers: [{ id: 7, x: 0.5, y: 0.5 }] }, 1000);
    expect(padTouchState()).toEqual({ touch: touchFromRaw([960, 540]), click: false });
    expect(padTouchState().touch).toEqual([960, 471]);
    // A second finger does not move the point; the first one does.
    applyNativePadTouch({ fingers: [{ id: 7, x: 1, y: 1 }, { id: 8, x: 0, y: 0 }] }, 1010);
    expect(padTouchState().touch).toEqual([1919, 941]);
    // The press keeps the finger, and the finger keeps the press.
    applyNativePadTouch({ click: true }, 1020);
    expect(padTouchState()).toEqual({ touch: [1919, 941], click: true });
    applyNativePadTouch({ fingers: [{ id: 7, x: 0, y: 0 }] }, 1030);
    expect(padTouchState()).toEqual({ touch: [0, 0], click: true });
    applyNativePadTouch({ click: false }, 1040);
    // The followed finger lifts while another stays: a lift first, then the other one.
    applyNativePadTouch({ fingers: [{ id: 8, x: 0, y: 0 }] }, 1050);
    expect(padTouchState().touch).toBeNull();
    applyNativePadTouch({ fingers: [{ id: 8, x: 0.4, y: 0 }] }, 1060);
    expect(padTouchState().touch).toBeNull();
    applyNativePadTouch({ fingers: [{ id: 8, x: 0.5, y: 0 }] }, 1070);
    expect(padTouchState().touch).toEqual([960, 0]);
    applyNativePadTouch({ fingers: [] }, 1080);
    expect(padTouchState()).toEqual({ touch: null, click: false });
    expect(sent).toHaveBeenCalled();
  });

  it("calls the Android app's touchpad busy while it is used and a moment after", () => {
    expect(padTouchpadBusy(0)).toBe(false);
    applyNativePadTouch({ fingers: [{ id: 0, x: 0.1, y: 0.1 }] }, 1000);
    expect(padTouchpadBusy(1000 + 10 * PAD_TOUCH_QUIET_MS)).toBe(true); // a finger is down
    applyNativePadTouch({ fingers: [] }, 2000);
    expect(padTouchpadBusy(2000 + PAD_TOUCH_QUIET_MS - 1)).toBe(true);
    expect(padTouchpadBusy(2000 + PAD_TOUCH_QUIET_MS)).toBe(false);
    applyNativePadTouch({ click: true }, 3000);
    expect(padTouchpadBusy(3000 + 10 * PAD_TOUCH_QUIET_MS)).toBe(true); // held
    applyNativePadTouch({ click: false }, 4000);
    expect(padTouchpadBusy(4000 + PAD_TOUCH_QUIET_MS)).toBe(false);
  });

  it("keeps a friend's game's touchpad on when the stream here says off", () => {
    const told: boolean[] = [];
    vi.stubGlobal("window", { __TAURI_INTERNALS__: {} });
    try {
      setNativeTouchpadReader((on) => told.push(on));
      setPadTouchpad(true, undefined, "guest");
      setPadTouchpad(false);
      expect(told).toEqual([false, true, true]);
      setPadTouchpad(false, undefined, "guest");
      expect(told[told.length - 1]).toBe(false);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  describe("a browser's controller (WebHID)", () => {
    class Pad extends EventTarget {
      opened = false;
      vendorId = 0x054c;
      constructor(public productId = 0x09cc) {
        super();
      }
      async open() {
        this.opened = true;
      }
      send(b: Uint8Array) {
        this.dispatchEvent(Object.assign(new Event("inputreport"), { reportId: b[0], data: new DataView(b.slice(1).buffer) }));
      }
    }
    class Hid extends EventTarget {
      constructor(public granted: Pad[]) {
        super();
      }
      getDevices = async () => this.granted;
      requestDevice = async () => this.granted;
      say(type: "connect" | "disconnect", device: Pad) {
        this.dispatchEvent(Object.assign(new Event(type), { device }));
      }
    }
    const nav = navigator as Navigator & { hid?: unknown };
    const settle = () => new Promise((r) => setTimeout(r, 0));
    const down = ds4(0x01, false, finger(true, 3, 960, 100), UP);
    const up = ds4(0x01, false, UP, UP);
    afterEach(() => {
      delete nav.hid;
    });

    it("lets go of the finger when the controller goes away, and reads it again when it is back", async () => {
      const pad = new Pad();
      const h = new Hid([pad]);
      nav.hid = h;
      setPadTouchpad(true);
      await settle();
      expect(webHidTouchpadConnected()).toBe(true);
      pad.send(down);
      expect(padTouchState().touch).not.toBeNull();

      h.say("disconnect", pad);
      expect(padTouchState()).toEqual({ touch: null, click: false });
      expect(webHidTouchpadConnected()).toBe(false);

      pad.opened = false;
      h.say("connect", pad);
      await settle();
      pad.send(down);
      expect(padTouchState().touch).not.toBeNull();
      pad.send(up);
      expect(padTouchState().touch).toBeNull();
    });

    it("is not lifted by another controller lying idle", async () => {
      const used = new Pad();
      const idle = new Pad(0x05c4);
      nav.hid = new Hid([used, idle]);
      setPadTouchpad(true);
      await settle();
      used.send(down);
      idle.send(up);
      expect(padTouchState().touch).not.toBeNull();
      used.send(up);
      expect(padTouchState().touch).toBeNull();
    });
  });

  it("offers WebHID only in a browser that has it", () => {
    expect(webHidTouchpadAvailable()).toBe(false); // jsdom: no navigator.hid
    const nav = navigator as Navigator & { hid?: unknown };
    nav.hid = { getDevices: async () => [], requestDevice: async () => [] };
    try {
      expect(webHidTouchpadAvailable()).toBe(true);
    } finally {
      delete nav.hid;
    }
  });
});

describe("a controller on Bluetooth in its short report", () => {
  it("is asked for its full report, except on Windows", async () => {
    const { fullReportFeature, isShortReport } = await import("./padTouchpad");
    expect(fullReportFeature(0x05c4, false)).toBe(0x02);
    expect(fullReportFeature(0x09cc, false)).toBe(0x02);
    expect(fullReportFeature(0x0ce6, false)).toBe(0x05);
    expect(fullReportFeature(0x0df2, false)).toBe(0x05);
    expect(fullReportFeature(0x05c4, true)).toBeNull();
    expect(fullReportFeature(0x1234, false)).toBeNull();
    expect(isShortReport(new Uint8Array(10).fill(0).map((_, i) => (i === 0 ? 1 : 0)))).toBe(true);
    expect(isShortReport(Uint8Array.from({ length: 64 }, (_, i) => (i === 0 ? 1 : 0)))).toBe(false);
    expect(isShortReport(Uint8Array.from({ length: 78 }, (_, i) => (i === 0 ? 0x11 : 0)))).toBe(false);
  });
});
