import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  CaptureSafety,
  ESC_SAFETY_MS,
  TICK_MS,
  installCaptureSafety,
  keepEscForPicture,
  type NativeGuard,
} from "./captureSafety";
import { DEFAULT_SHORTCUTS, type Shortcut } from "./kbmShortcuts";
import { _resetCaptureForTest, captureEndReason, captureState, onBrowserUnlock, requestCapture } from "./pointerCapture";

const ev = (code: string, mods: Partial<Record<"ctrlKey" | "altKey" | "shiftKey" | "metaKey", boolean>> = {}, repeat = false) => ({
  code,
  ctrlKey: false,
  altKey: false,
  shiftKey: false,
  metaKey: false,
  repeat,
  ...mods,
});
const OK = { windowFocused: true, pictureFocused: true };

describe("CaptureSafety (keys that did not reach the picture)", () => {
  it("Ctrl+Alt pressed and let go gives back", () => {
    const s = new CaptureSafety();
    expect(s.key(ev("ControlLeft", { ctrlKey: true }), true, false, 0)).toBe(null);
    expect(s.key(ev("AltLeft", { ctrlKey: true, altKey: true }), true, false, 10)).toBe(null);
    expect(s.key(ev("AltLeft", { ctrlKey: true }), false, false, 20)).toBe(null);
    expect(s.key(ev("ControlLeft"), false, false, 30)).toBe("release_keys");
  });

  it("Ctrl+Alt with a key between is not the release", () => {
    const s = new CaptureSafety();
    s.key(ev("ControlLeft", { ctrlKey: true }), true, false, 0);
    s.key(ev("AltLeft", { ctrlKey: true, altKey: true }), true, false, 0);
    s.key(ev("KeyW", { ctrlKey: true, altKey: true }), true, false, 0);
    s.key(ev("KeyW", { ctrlKey: true, altKey: true }), false, false, 0);
    s.key(ev("AltLeft", { ctrlKey: true }), false, false, 0);
    expect(s.key(ev("ControlLeft"), false, false, 0)).toBe(null);
  });

  it("follows a release shortcut with a key", () => {
    const custom: Shortcut = { ctrl: true, alt: false, shift: true, meta: false, code: "KeyR" };
    const s = new CaptureSafety(() => custom);
    expect(s.key(ev("KeyR", { ctrlKey: true }), true, false, 0)).toBe(null);
    expect(s.key(ev("KeyR", { ctrlKey: true, shiftKey: true }), true, false, 0)).toBe("release_keys");
  });

  it("leaves keys that reached the picture to the picture", () => {
    const s = new CaptureSafety(() => DEFAULT_SHORTCUTS.release);
    s.key(ev("ControlLeft", { ctrlKey: true }), true, true, 0);
    s.key(ev("AltLeft", { ctrlKey: true, altKey: true }), true, true, 0);
    s.key(ev("AltLeft", { ctrlKey: true }), false, true, 0);
    expect(s.key(ev("ControlLeft"), false, true, 0)).toBe(null);
    // Esc held on the picture is the picture's (its own setting).
    s.key(ev("Escape"), true, true, 0);
    expect(s.tick(ESC_SAFETY_MS * 2, OK)).toBe(null);
  });

  it("Esc held 1.5 s gives back; a shorter hold or a let go does not", () => {
    const s = new CaptureSafety();
    s.key(ev("Escape"), true, false, 1000);
    s.key(ev("Escape", {}, true), true, false, 1500); // auto-repeat does not restart the hold
    expect(s.tick(1000 + ESC_SAFETY_MS - 1, OK)).toBe(null);
    expect(s.tick(1000 + ESC_SAFETY_MS, OK)).toBe("esc_held");
    s.key(ev("Escape"), false, false, 3000);
    s.key(ev("Escape"), true, false, 4000);
    s.key(ev("Escape"), false, false, 4500);
    expect(s.tick(9000, OK)).toBe(null);
  });

  it("the window losing the focus, or the keys leaving the picture, gives back", () => {
    const s = new CaptureSafety();
    expect(s.tick(0, OK)).toBe(null);
    expect(s.tick(0, { windowFocused: false, pictureFocused: true })).toBe("window_lost_focus");
    expect(s.tick(0, { windowFocused: true, pictureFocused: false })).toBe("keys_not_on_picture");
  });

  it("reset forgets a half-pressed chord and a held Esc", () => {
    const s = new CaptureSafety();
    s.key(ev("ControlLeft", { ctrlKey: true }), true, false, 0);
    s.key(ev("AltLeft", { ctrlKey: true, altKey: true }), true, false, 0);
    s.key(ev("Escape"), true, false, 0);
    s.reset();
    expect(s.key(ev("AltLeft", { ctrlKey: true }), false, false, 0)).toBe(null);
    expect(s.key(ev("ControlLeft"), false, false, 0)).toBe(null);
    expect(s.tick(ESC_SAFETY_MS * 3, OK)).toBe(null);
  });
});

// ── The wiring, with a fake page ───────────────────────────────────────────────────────────

type Fn = (e: unknown) => void;
class Target {
  listeners = new Map<string, Fn[]>();
  addEventListener(t: string, fn: Fn) {
    this.listeners.set(t, [...(this.listeners.get(t) ?? []), fn]);
  }
  removeEventListener(t: string, fn: Fn) {
    this.listeners.set(
      t,
      (this.listeners.get(t) ?? []).filter((f) => f !== fn),
    );
  }
  fire(t: string, e: unknown = {}) {
    for (const fn of [...(this.listeners.get(t) ?? [])]) fn(e);
  }
}

let doc: Target & { pointerLockElement: unknown; activeElement: unknown; focused: boolean; hasFocus: () => boolean; exitPointerLock: () => void };
let win: Target;

function stage() {
  const el = {
    style: { cursor: "" },
    setAttribute: () => {},
    removeAttribute: () => {},
    contains: (n: unknown) => n === el,
    focus: vi.fn(() => {
      doc.activeElement = el;
    }),
    requestPointerLock: vi.fn(() => {
      queueMicrotask(() => {
        doc.pointerLockElement = el;
        doc.fire("pointerlockchange");
      });
      return Promise.resolve();
    }),
  };
  return el;
}

function key(type: "keydown" | "keyup", target: unknown, e: ReturnType<typeof ev>) {
  const out = { ...e, target, preventDefault: vi.fn(), stopPropagation: vi.fn() };
  win.fire(type, out);
  return out;
}

let undo: () => void = () => {};
let logs: string[];
let native: {
  calls: [number, boolean, boolean][];
  keepEsc: boolean[];
  release: ((r: string) => void) | null;
  esc: ((k: { down: boolean; repeat: boolean }) => void) | null;
};

async function captured() {
  const el = stage();
  doc.activeElement = el;
  requestCapture(el as unknown as HTMLElement);
  await Promise.resolve();
  expect(captureState().kind).toBe("lock");
  return el;
}

beforeEach(() => {
  vi.useFakeTimers();
  doc = Object.assign(new Target(), {
    pointerLockElement: null as unknown,
    activeElement: null as unknown,
    focused: true,
    hasFocus: () => doc.focused,
    exitPointerLock: vi.fn(() => {
      doc.pointerLockElement = null;
      doc.fire("pointerlockchange");
    }),
  });
  win = new Target();
  vi.stubGlobal("document", doc);
  vi.stubGlobal("window", win);
  _resetCaptureForTest({ desktop: false, grab: async () => {} });
  logs = [];
  native = { calls: [], keepEsc: [], release: null, esc: null };
  const guard: NativeGuard = {
    set: (id, on, esc, keepEsc) => {
      native.calls.push([id, on, esc]);
      native.keepEsc.push(keepEsc);
    },
    onEsc: (fn) => {
      native.esc = fn;
    },
    onRelease: (fn) => {
      native.release = fn;
    },
  };
  undo = installCaptureSafety({
    shortcut: () => DEFAULT_SHORTCUTS.release,
    escHold: () => true,
    log: (m) => logs.push(m),
    native: guard,
  });
});

afterEach(() => {
  keepEscForPicture(false);
  undo();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("installCaptureSafety", () => {
  it("logs the start, arms the native side and beats while captured", async () => {
    await captured();
    expect(logs).toContain("capture start (pointer lock)");
    expect(native.calls[0]).toEqual([1, true, true]);
    vi.advanceTimersByTime(TICK_MS * 3);
    expect(native.calls.filter(([, on]) => on).length).toBe(4);
    expect(captureState().kind).toBe("lock");
  });

  it("Ctrl+Alt that went to the page (not the picture) gives everything back and says why", async () => {
    await captured();
    const body = {};
    key("keydown", body, ev("ControlLeft", { ctrlKey: true }));
    key("keydown", body, ev("AltLeft", { ctrlKey: true, altKey: true }));
    key("keyup", body, ev("AltLeft", { ctrlKey: true }));
    const last = key("keyup", body, ev("ControlLeft"));
    expect(last.preventDefault).toHaveBeenCalled();
    expect(captureState()).toMatchObject({ kind: "none", engaged: null });
    expect(captureEndReason()).toBe("release_keys");
    expect(logs).toContain("capture end (release_keys)");
    expect(native.calls[native.calls.length - 1]).toEqual([1, false, true]);
    // Nothing more is watched once given back.
    vi.advanceTimersByTime(TICK_MS * 5);
    expect(native.calls[native.calls.length - 1]?.[1]).toBe(false);
  });

  it("keys on the picture are the picture's", async () => {
    const el = await captured();
    key("keydown", el, ev("ControlLeft", { ctrlKey: true }));
    key("keydown", el, ev("AltLeft", { ctrlKey: true, altKey: true }));
    key("keyup", el, ev("AltLeft", { ctrlKey: true }));
    const last = key("keyup", el, ev("ControlLeft"));
    expect(last.preventDefault).not.toHaveBeenCalled();
    expect(captureState().kind).toBe("lock");
  });

  it("Esc held 1.5 s outside the picture gives back", async () => {
    await captured();
    key("keydown", {}, ev("Escape"));
    vi.advanceTimersByTime(ESC_SAFETY_MS + TICK_MS);
    expect(captureState().kind).toBe("none");
    expect(captureEndReason()).toBe("esc_held");
  });

  it("gives the keys back to the picture once, then gives up the capture if they will not stay", async () => {
    const el = await captured();
    doc.activeElement = {};
    vi.advanceTimersByTime(TICK_MS);
    expect(el.focus).toHaveBeenCalledTimes(1);
    expect(captureState().kind).toBe("lock");
    expect(logs.some((l) => l.includes("given back to it"))).toBe(true);
    doc.activeElement = {};
    vi.advanceTimersByTime(TICK_MS);
    expect(captureState().kind).toBe("none");
    expect(captureEndReason()).toBe("keys_not_on_picture");
  });

  it("the window losing the focus gives back even without a blur event", async () => {
    await captured();
    doc.focused = false;
    vi.advanceTimersByTime(TICK_MS);
    expect(captureState().kind).toBe("none");
    expect(captureEndReason()).toBe("window_lost_focus");
  });

  it("the native side's release (Windows: Ctrl+Alt read from the system) ends the capture", async () => {
    await captured();
    native.release?.("ctrl_alt");
    expect(captureState().kind).toBe("none");
    expect(captureEndReason()).toBe("native_ctrl_alt");
    expect(logs).toContain("capture end (native_ctrl_alt)");
    // The page answers: that capture is let go, so the native side does not minimize the window.
    expect(native.calls[native.calls.length - 1]).toEqual([1, false, true]);
  });

  it("answers a native release that crossed its own, so the window is not minimized", async () => {
    await captured();
    key("keydown", {}, ev("Escape"));
    vi.advanceTimersByTime(ESC_SAFETY_MS + TICK_MS);
    expect(captureState().kind).toBe("none");
    native.calls.length = 0;
    native.release?.("esc_held");
    expect(native.calls).toEqual([[1, false, true]]);
    expect(captureEndReason()).toBe("esc_held");
  });

  it("in full screen the native side keeps Esc, and the picture gets it, key-up included (#1414)", async () => {
    class Key {
      constructor(
        public type: string,
        public init: { code: string; repeat: boolean; bubbles: boolean },
      ) {}
    }
    vi.stubGlobal("KeyboardEvent", Key);
    const el = Object.assign(await captured(), { dispatchEvent: vi.fn((_e: Key) => true) });
    expect(native.keepEsc).toEqual([false]);
    // At once, not with the next beat.
    keepEscForPicture(true);
    expect(native.keepEsc).toEqual([false, true]);
    native.esc?.({ down: true, repeat: false });
    // The capture ends during the press: the key-up still reaches the picture.
    native.release?.("esc_held");
    native.esc?.({ down: false, repeat: false });
    expect(el.dispatchEvent.mock.calls.map(([e]) => [e.type, e.init.code, e.init.bubbles])).toEqual([
      ["keydown", "Escape", true],
      ["keyup", "Escape", true],
    ]);
    expect(native.keepEsc[native.keepEsc.length - 1]).toBe(false);
  });

  it("a browser-ended lock is logged as such", async () => {
    await captured();
    doc.exitPointerLock();
    expect(logs).toContain("capture end (browser)");
  });
});

// The web view ends the lock by itself (Esc in the Windows app's full screen) and the picture keeps
// the keyboard and the mouse: nothing is captured, and the cursor is hidden and kept in the picture
// all the same. So everything above goes on.
describe("installCaptureSafety while the web view has taken the lock (#1414)", () => {
  async function taken() {
    onBrowserUnlock(() => true);
    const el = await captured();
    doc.exitPointerLock();
    expect(captureState()).toMatchObject({ kind: "none", taken: true, engaged: el });
    expect(el.style.cursor).toBe("none");
    return el;
  }
  const armed = () => native.calls.filter(([, on]) => on).length;
  const givenBack = (el: { style: { cursor: string } }, reason: string) => {
    expect(captureState()).toMatchObject({ kind: "none", engaged: null });
    expect(captureState().taken).toBe(false);
    expect(el.style.cursor).toBe("");
    expect(captureEndReason()).toBe(reason);
    expect(logs).toContain(`capture end (${reason})`);
    expect(native.calls[native.calls.length - 1]).toEqual([1, false, true]);
  };

  it("goes on watching and beating, and says so in the log", async () => {
    await taken();
    expect(logs).not.toContain("capture end (browser)");
    expect(logs).toContain("capture: the web view ended the pointer lock; the picture keeps the keyboard and mouse");
    // The native side still watches the same capture.
    expect(native.calls.every(([id, on]) => id === 1 && on)).toBe(true);
    const before = armed();
    vi.advanceTimersByTime(TICK_MS * 3);
    expect(armed()).toBe(before + 3);
    expect(captureState().taken).toBe(true);
  });

  it("Ctrl+Alt from anywhere in the page gives everything back, and the cursor shows", async () => {
    const el = await taken();
    const body = {};
    doc.activeElement = body;
    key("keydown", body, ev("ControlLeft", { ctrlKey: true }));
    key("keydown", body, ev("AltLeft", { ctrlKey: true, altKey: true }));
    key("keyup", body, ev("AltLeft", { ctrlKey: true }));
    const last = key("keyup", body, ev("ControlLeft"));
    expect(last.preventDefault).toHaveBeenCalled();
    givenBack(el, "release_keys");
    // Nothing more is watched once given back.
    vi.advanceTimersByTime(TICK_MS * 5);
    expect(native.calls[native.calls.length - 1]?.[1]).toBe(false);
  });

  it("the window losing the focus gives everything back, without a blur event", async () => {
    const el = await taken();
    doc.focused = false;
    vi.advanceTimersByTime(TICK_MS);
    givenBack(el, "window_lost_focus");
  });

  it("Esc held 1.5 s outside the picture gives everything back", async () => {
    const el = await taken();
    key("keydown", {}, ev("Escape"));
    vi.advanceTimersByTime(ESC_SAFETY_MS + TICK_MS);
    givenBack(el, "esc_held");
  });

  it("the native side's release (Windows: Ctrl+Alt read from the system) gives everything back", async () => {
    const el = await taken();
    native.release?.("ctrl_alt");
    givenBack(el, "native_ctrl_alt");
  });

  it("the keys on a dialog: given to the picture once, then everything is given back", async () => {
    const el = await taken();
    doc.activeElement = {};
    vi.advanceTimersByTime(TICK_MS);
    expect(el.focus).toHaveBeenCalledTimes(1);
    expect(captureState().taken).toBe(true);
    doc.activeElement = {};
    vi.advanceTimersByTime(TICK_MS);
    givenBack(el, "keys_not_on_picture");
  });

  it("a picture that is gone cannot take the keys: everything is given back at the next look", async () => {
    const el = await taken();
    // Removed from the page: focus() does nothing.
    el.focus = vi.fn();
    doc.activeElement = {};
    vi.advanceTimersByTime(TICK_MS);
    givenBack(el, "keys_not_on_picture");
  });

  it("Esc is the web view's own while the lock is gone, and the app's again when it is back", async () => {
    const el = await captured();
    onBrowserUnlock(() => true);
    keepEscForPicture(true);
    expect(native.keepEsc[native.keepEsc.length - 1]).toBe(true);
    doc.exitPointerLock();
    expect(captureState().taken).toBe(true);
    // At once, not with the next beat.
    expect(native.keepEsc[native.keepEsc.length - 1]).toBe(false);
    vi.advanceTimersByTime(TICK_MS);
    expect(native.keepEsc[native.keepEsc.length - 1]).toBe(false);
    // A key gets the lock back: the same capture goes on.
    requestCapture(el as unknown as HTMLElement);
    await Promise.resolve();
    expect(captureState()).toMatchObject({ kind: "lock" });
    expect(native.calls[native.calls.length - 1]).toEqual([1, true, true]);
    expect(native.keepEsc[native.keepEsc.length - 1]).toBe(true);
    expect(logs).toContain("capture: captured again (pointer lock)");
    expect(logs.filter((l) => l.startsWith("capture start")).length).toBe(1);
    expect(logs.some((l) => l.startsWith("capture end"))).toBe(false);
  });
});
