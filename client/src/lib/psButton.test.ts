import { describe, expect, it } from "vitest";

import { comboToPs, homeMayBeTaken, PressLatch, PS_COMBO, PS_LONG_PRESS_MS, PS_MIN_HOLD_MS } from "./psButton";
import { DEFAULT_KEYMAP, padFromGamepads, PadButton, STANDARD_BUTTON_BITS } from "./remotePlayStream";

const PS = PadButton.PS;

describe("PressLatch", () => {
  it("a press let go before it was sent is still sent, and held the shortest press", () => {
    const l = new PressLatch();
    // Down at 0 (seen by one read), up at 5 ms: the next send still carries PS.
    expect(l.apply(PS, 0)).toEqual({ buttons: PS, again: null });
    expect(l.apply(0, 5)).toEqual({ buttons: PS, again: PS_MIN_HOLD_MS - 5 });
    expect(l.apply(0, PS_MIN_HOLD_MS - 1).buttons).toBe(PS);
    expect(l.apply(0, PS_MIN_HOLD_MS)).toEqual({ buttons: 0, again: null });
    // And then nothing is kept.
    expect(l.apply(0, PS_MIN_HOLD_MS + 50)).toEqual({ buttons: 0, again: null });
  });

  it("holding is held as long as it is held (a long press)", () => {
    const l = new PressLatch();
    for (let t = 0; t <= PS_LONG_PRESS_MS; t += 16) expect(l.apply(PS | PadButton.CROSS, t).buttons).toBe(PS | PadButton.CROSS);
    // Let go after the hold: at once, nothing kept.
    expect(l.apply(PadButton.CROSS, PS_LONG_PRESS_MS + 16)).toEqual({ buttons: PadButton.CROSS, again: null });
  });

  it("a second tap while the first is still held out is a press of its own: let go first", () => {
    const l = new PressLatch();
    l.apply(PS, 0);
    expect(l.apply(0, 5).buttons).toBe(PS);
    // Down again at 30 ms: one send without PS (sent again at once), then the new press.
    expect(l.apply(PS, 30)).toEqual({ buttons: 0, again: 0 });
    expect(l.apply(PS, 31)).toEqual({ buttons: PS, again: null });
    // And that one is held out from its own start.
    expect(l.apply(0, 40)).toEqual({ buttons: PS, again: PS_MIN_HOLD_MS - 9 });
    expect(l.apply(0, 31 + PS_MIN_HOLD_MS).buttons).toBe(0);
  });

  it("other buttons pass through untouched, and reset lets go at once", () => {
    const l = new PressLatch();
    expect(l.apply(PadButton.CROSS, 0)).toEqual({ buttons: PadButton.CROSS, again: null });
    l.apply(PS, 10);
    l.reset();
    expect(l.apply(0, 11)).toEqual({ buttons: 0, again: null });
  });
});

describe("the PS bit", () => {
  it("is the same number here and in the stream's PadButton", () => {
    expect(PS_COMBO).toBe(PadButton.SHARE | PadButton.OPTIONS);
    expect(comboToPs(PS_COMBO, true)).toBe(PS);
  });

  it("is the standard mapping's button 16 (a controller's home / guide button)", () => {
    expect(STANDARD_BUTTON_BITS[16]).toBe(PS);
    const buttons = Array.from({ length: 17 }, (_, i) => ({ pressed: i === 16, touched: false, value: i === 16 ? 1 : 0 }));
    const pad = {
      id: "Wireless Controller (STANDARD GAMEPAD Vendor: 054c Product: 0ce6)",
      index: 0,
      connected: true,
      mapping: "standard",
      timestamp: 1,
      axes: [0, 0, 0, 0],
      buttons,
    } as unknown as Gamepad;
    expect(padFromGamepads([pad]).buttons & PS).toBe(PS);
  });

  it("is H on the keyboard by default", () => {
    expect(DEFAULT_KEYMAP.KeyH).toEqual({ button: PS });
  });
});

describe("Create + Options as PS", () => {
  it("only when on, only with both held, and takes both", () => {
    const both = PadButton.SHARE | PadButton.OPTIONS | PadButton.CROSS;
    expect(comboToPs(both, false)).toBe(both);
    expect(comboToPs(PadButton.OPTIONS, true)).toBe(PadButton.OPTIONS);
    expect(comboToPs(PadButton.SHARE, true)).toBe(PadButton.SHARE);
    expect(comboToPs(both, true)).toBe(PS | PadButton.CROSS);
  });
});

describe("homeMayBeTaken", () => {
  it("an Xbox pad (or one that says so) on Windows only", () => {
    expect(homeMayBeTaken("Xbox 360 Controller (XInput STANDARD GAMEPAD)", "Windows")).toBe(true);
    expect(homeMayBeTaken("045e-0b13-Xbox Wireless Controller", "Win32")).toBe(true);
    expect(homeMayBeTaken("Xbox Wireless Controller (STANDARD GAMEPAD Vendor: 045e)", "macOS")).toBe(false);
    expect(homeMayBeTaken("DualSense Wireless Controller (STANDARD GAMEPAD Vendor: 054c)", "Windows")).toBe(false);
    expect(homeMayBeTaken("Xbox 360 Controller", "Linux x86_64")).toBe(false);
  });
});
