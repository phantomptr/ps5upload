import { afterEach, describe, expect, it, vi } from "vitest";

import { takeAndroidMouse, type NativeMouse } from "./androidMouse";
import { hardwareKey, mouseButtons, wheelPx } from "./hardwareKbm";

describe("a real keyboard on a phone (#1200)", () => {
  const k = (code: string, more = {}) => ({ code, key: "x", ...more });

  it("gives every key the PS5's keyboard has, held modifiers too", () => {
    for (const code of ["KeyA", "Escape", "AltLeft", "ControlLeft", "MetaLeft", "F5", "Tab"])
      expect(hardwareKey(k(code), "none", true)).toBe(code);
  });

  it("leaves the on-screen keyboard and keys the PS5 lacks alone", () => {
    expect(hardwareKey(k(""), "none", true)).toBeNull();
    expect(hardwareKey(k("KeyA", { keyCode: 229 }), "none", true)).toBeNull();
    expect(hardwareKey(k("KeyA", { isComposing: true }), "none", true)).toBeNull();
    expect(hardwareKey(k("AudioVolumeUp"), "none", true)).toBeNull();
  });

  it("works while the phone's keyboard is open on Android, and stays out of other text boxes", () => {
    expect(hardwareKey(k("AltLeft"), "typing", true)).toBe("AltLeft");
    expect(hardwareKey(k("Enter"), "typing", true)).toBeNull();
    expect(hardwareKey(k("KeyA"), "typing", false)).toBeNull();
    expect(hardwareKey(k("KeyA"), "other", true)).toBeNull();
  });
});

describe("a real mouse on a phone (#1200)", () => {
  it("tells each button once, going down and up", () => {
    const button = vi.fn();
    const b = mouseButtons({ button });
    b.set(1);
    b.set(1);
    b.set(1 | 2);
    b.set(4);
    b.set(0);
    expect(button.mock.calls).toEqual([[0, true], [2, true], [0, false], [2, false], [1, true], [1, false]]);
  });

  it("turns lines and pages of the wheel into pixels", () => {
    expect([wheelPx(120, 0), wheelPx(3, 1), wheelPx(-1, 2)]).toEqual([120, 100, -100]);
  });
});

describe("the Android app's mouse", () => {
  afterEach(() => vi.unstubAllGlobals());
  const sink = () => ({ move: vi.fn(), button: vi.fn(), scroll: vi.fn() });

  it("is nothing where the app has no bridge", () => {
    vi.stubGlobal("window", {});
    takeAndroidMouse(sink(), vi.fn()).stop();
  });

  it("is held while shown, and lets go of what is held at the end", () => {
    const setActive = vi.fn();
    const w = { PS5UploadMouse: { setActive } } as { __ps5uMouse?: (m: NativeMouse) => void };
    vi.stubGlobal("window", w);
    const s = sink();
    const key = vi.fn();
    const m = takeAndroidMouse(s, key);
    w.__ps5uMouse!({ dx: 3, dy: -2, b: 1, v: 0, h: 0 });
    w.__ps5uMouse!({ dx: 0, dy: 0, b: 1, v: 1, h: 0 });
    w.__ps5uMouse!({ key: "Escape", down: true });
    expect(s.move.mock.calls).toEqual([[3, -2]]);
    expect(s.scroll.mock.calls).toEqual([[-100, 0]]);
    expect(key.mock.calls).toEqual([["Escape", true]]);
    m.stop();
    expect(s.button.mock.calls).toEqual([[0, true], [0, false]]);
    expect(setActive.mock.calls).toEqual([[true], [false]]);
    expect(w.__ps5uMouse).toBeUndefined();
  });

  it("goes on when another surface took it before the old one stopped", () => {
    const setActive = vi.fn();
    vi.stubGlobal("window", { PS5UploadMouse: { setActive } });
    const a = takeAndroidMouse(sink(), vi.fn());
    takeAndroidMouse(sink(), vi.fn());
    a.stop();
    expect(setActive).not.toHaveBeenCalledWith(false);
  });
});
