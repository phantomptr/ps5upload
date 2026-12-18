import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { padFromGamepads, PadButton } from "./remotePlayStream";
import {
  backgroundPadsAvailable,
  dedupeAppPads,
  gamepadsOf,
  installNativePad,
  padsLive,
  preferNativePads,
  resetNativePad,
} from "./nativePad";

// A controller the app reads itself (#1078): the stream on a second screen keeps the controller
// while another app is in front, and the browser's zeroed or stale view of an unfocused window
// never reaches the console.

const standard = (cross = 0, lx = 0) => ({
  buttons: Array.from({ length: 17 }, (_, i) => (i === 0 ? cross : 0)),
  axes: [lx, 0, 0, 0],
});

function browserPad(id: string, cross: number, lx = 0, index = 0): Gamepad {
  const s = standard(cross, lx);
  return {
    id,
    index,
    connected: true,
    mapping: "standard",
    timestamp: 0,
    axes: s.axes,
    buttons: s.buttons.map((v) => ({ pressed: v > 0.5, touched: v > 0, value: v })),
  } as unknown as Gamepad;
}

const nav = (pads: Array<Gamepad | null>) => ({ getGamepads: () => pads }) as unknown as Navigator;

function forward(slot: number, cross: number, lx = 0, id = "DualSense Wireless Controller") {
  window.__ps5uNativePad?.({ slot, id, connected: true, ...standard(cross, lx) });
}

beforeEach(() => {
  vi.stubGlobal("window", { dispatchEvent: () => true });
  resetNativePad();
  installNativePad();
});

afterEach(() => {
  resetNativePad();
  vi.unstubAllGlobals();
});

describe("padsLive", () => {
  const base = { mapping: false, pip: false, onScreen: true, focused: true, background: false };

  it("needs the app in front unless the setting is on", () => {
    expect(padsLive(base)).toBe(true);
    expect(padsLive({ ...base, focused: false })).toBe(false);
    expect(padsLive({ ...base, focused: false, background: true })).toBe(true);
  });

  it("still needs the stream on screen, and never while mapping buttons", () => {
    expect(padsLive({ ...base, onScreen: false, focused: false, background: true })).toBe(false);
    expect(padsLive({ ...base, mapping: true, background: true })).toBe(false);
    expect(padsLive({ ...base, mapping: true, pip: true })).toBe(false);
  });

  it("a picture-in-picture window plays whatever has the focus", () => {
    expect(padsLive({ ...base, pip: true, onScreen: false, focused: false })).toBe(true);
  });
});

describe("gamepadsOf while the app is not in front", () => {
  it("reads only the app's own controller: the browser's zeroed pad cannot hide its input", () => {
    forward(0, 1, 0.8);
    const zeroed = browserPad("DualSense Wireless Controller (STANDARD GAMEPAD)", 0);
    const list = gamepadsOf(nav([zeroed]), { background: true, focused: false });
    expect(list.map((g) => g?.id)).toEqual(["DualSense Wireless Controller (app)"]);
    const p = padFromGamepads(list);
    expect(p.buttons & PadButton.CROSS).toBeTruthy();
    expect(p.lx).toBeGreaterThan(20000);
  });

  it("a browser's stale snapshot cannot hold a button down", () => {
    forward(0, 0);
    const stale = browserPad("Xbox Controller", 1, -1);
    const p = padFromGamepads(gamepadsOf(nav([stale]), { background: true, focused: false }));
    expect(p.buttons).toBe(0);
    expect(p.lx).toBe(0);
  });

  it("with no controller the app reads, nothing (not the browser's background view)", () => {
    const stale = browserPad("Xbox Controller", 1);
    expect(gamepadsOf(nav([stale]), { background: true, focused: false })).toEqual([]);
  });

  it("off, or in front, the browser's list stays as it was (one pad, never both readings)", () => {
    forward(0, 1);
    const own = browserPad("DualSense Wireless Controller", 1);
    for (const opts of [{}, { background: true, focused: true }, { background: false, focused: false }]) {
      const list = gamepadsOf(nav([own]), opts);
      expect(list).toEqual([own]);
    }
  });

  it("on Linux in front: each browser pad's twin takes its place, not both", () => {
    preferNativePads();
    forward(0, 1);
    const own = browserPad("DualSense Wireless Controller", 0);
    const list = gamepadsOf(nav([own]), { background: true, focused: true });
    expect(list.map((g) => g?.id)).toEqual(["DualSense Wireless Controller (app)"]);
  });

  it("releases on focus change: back in front the browser's reading is used again", () => {
    forward(0, 1);
    const own = browserPad("DualSense Wireless Controller", 0);
    const away = padFromGamepads(gamepadsOf(nav([own]), { background: true, focused: false }));
    expect(away.buttons & PadButton.CROSS).toBeTruthy();
    // The pad was let go while the app came back to the front: no button stays down.
    forward(0, 0);
    const back = padFromGamepads(gamepadsOf(nav([own]), { background: true, focused: true }));
    expect(back.buttons).toBe(0);
  });
});

describe("dedupeAppPads", () => {
  it("counts the app's controller once when two windows read it", () => {
    forward(0, 1);
    forward(1, 0, 0, "Wireless Controller");
    const a = gamepadsOf(nav([]), { background: true, focused: false });
    const b = gamepadsOf(nav([]), { background: true, focused: false });
    const out = dedupeAppPads([...a, ...b]);
    expect(out.map((g) => g?.index)).toEqual([3, 4]);
  });

  it("keeps the browser's own pads", () => {
    const one = browserPad("Xbox Controller", 0, 0, 0);
    const two = browserPad("Xbox Controller", 0, 0, 0);
    expect(dedupeAppPads([one, two, null])).toEqual([one, two, null]);
  });
});

describe("backgroundPadsAvailable", () => {
  const as = (ua: string, tauri: boolean) => {
    vi.stubGlobal("navigator", { userAgent: ua });
    vi.stubGlobal("window", tauri ? { __TAURI_INTERNALS__: {} } : {});
  };

  it("the Windows and Linux desktop apps", () => {
    as("Mozilla/5.0 (Windows NT 10.0; Win64; x64) Edg/131.0", true);
    expect(backgroundPadsAvailable()).toBe(true);
    as("Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/605.1.15", true);
    expect(backgroundPadsAvailable()).toBe(true);
  });

  it("not the Mac app, Android, or a browser", () => {
    as("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15", true);
    expect(backgroundPadsAvailable()).toBe(false);
    as("Mozilla/5.0 (Linux; Android 14; Pixel 8)", true);
    expect(backgroundPadsAvailable()).toBe(false);
    as("Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/131.0", false);
    expect(backgroundPadsAvailable()).toBe(false);
  });
});

describe("a controller the Android app corrects (#1269)", () => {
  const fixedForward = (slot: number, cross: number) =>
    window.__ps5uNativePad?.({
      slot,
      id: "Sony Interactive Entertainment DualSense Wireless Controller",
      connected: true,
      fixed: true,
      ...standard(cross),
    });

  it("takes the place of the WebView's wrong reading of the same pad", () => {
    // The WebView reads ✕ as pressed (its ✕ is really □ on that kernel); the app's reading has none.
    const own = browserPad("Sony Interactive Entertainment DualSense Wireless Controller (STANDARD GAMEPAD Vendor: 054c Product: 0ce6)", 1);
    fixedForward(0, 0);
    const list = gamepadsOf(nav([own]));
    expect(list).toHaveLength(1);
    expect(list[0]?.id).toMatch(/ - fixed layout \(app\)$/);
    expect(padFromGamepads(list).buttons & PadButton.CROSS).toBe(0);
  });

  it("leaves the WebView's pad alone while the app has not corrected anything", () => {
    const own = browserPad("DualSense Wireless Controller (STANDARD GAMEPAD Vendor: 054c Product: 0ce6)", 1);
    forward(0, 0);
    const list = gamepadsOf(nav([own]));
    expect(list).toEqual([own]);
  });
});
