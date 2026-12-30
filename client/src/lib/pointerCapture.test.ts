import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  LOCK_WAIT_MS,
  _grabSettled,
  _resetCaptureForTest,
  captureDelta,
  captureEndReason,
  captureState,
  isCaptured,
  onBrowserUnlock,
  takenDelta,
  releaseCapture,
  requestCapture,
  subscribeCapture,
} from "./pointerCapture";

// vitest runs in node: a document with Pointer Lock, enough for the module.
type Listener = () => void;
interface FakeDoc {
  pointerLockElement: unknown;
  listeners: Map<string, Listener[]>;
  addEventListener: (t: string, fn: Listener) => void;
  exitPointerLock: () => void;
}

function fire(doc: FakeDoc, t: string) {
  for (const fn of doc.listeners.get(t) ?? []) fn();
}

let doc: FakeDoc;
let win: { listeners: Map<string, Listener[]>; addEventListener: (t: string, fn: Listener) => void };

/** A stage whose requestPointerLock does what `grants` says. */
function stage(grants: "lock" | "never" | "throw" | "late" = "lock") {
  const attrs = new Set<string>();
  const el = {
    style: { cursor: "" },
    setAttribute: (a: string) => attrs.add(a),
    removeAttribute: (a: string) => attrs.delete(a),
    attrs,
    requestPointerLock: vi.fn(() => {
      if (grants === "throw") throw new Error("no");
      if (grants === "lock")
        queueMicrotask(() => {
          doc.pointerLockElement = el;
          fire(doc, "pointerlockchange");
        });
      return Promise.resolve();
    }),
  };
  return el as unknown as HTMLElement & { attrs: Set<string>; requestPointerLock: ReturnType<typeof vi.fn> };
}

function grantLock(el: unknown) {
  doc.pointerLockElement = el;
  fire(doc, "pointerlockchange");
}

beforeEach(() => {
  vi.useFakeTimers();
  doc = {
    pointerLockElement: null,
    listeners: new Map(),
    addEventListener(t, fn) {
      this.listeners.set(t, [...(this.listeners.get(t) ?? []), fn]);
    },
    exitPointerLock: vi.fn(() => {
      doc.pointerLockElement = null;
      fire(doc, "pointerlockchange");
    }),
  };
  win = {
    listeners: new Map(),
    addEventListener(t, fn) {
      this.listeners.set(t, [...(this.listeners.get(t) ?? []), fn]);
    },
  };
  vi.stubGlobal("document", doc);
  vi.stubGlobal("window", win);
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function setup(desktop: boolean) {
  const calls: boolean[] = [];
  _resetCaptureForTest({
    desktop,
    grab: async (on) => {
      calls.push(on);
    },
  });
  return calls;
}

describe("pointer capture", () => {
  it("uses the browser's lock when it is granted, and never the grab", async () => {
    const calls = setup(true);
    const el = stage("lock");
    requestCapture(el);
    await Promise.resolve();
    expect(captureState().kind).toBe("lock");
    expect(isCaptured(el)).toBe(true);
    vi.advanceTimersByTime(LOCK_WAIT_MS * 2);
    await _grabSettled();
    expect(calls).toEqual([]);
    // The browser ending its lock (Esc) is the capture ending.
    doc.exitPointerLock();
    expect(isCaptured()).toBe(false);
  });

  it("a lock the browser ends leaves the keyboard with the picture only when asked to (#1414)", async () => {
    setup(false);
    const el = stage("lock");
    let keep = true;
    const undo = onBrowserUnlock((x) => x === el && keep);
    const lock = async () => {
      requestCapture(el);
      await Promise.resolve();
      expect(captureState().kind).toBe("lock");
    };
    await lock();
    doc.exitPointerLock();
    // The keys stay, the mouse goes on over the picture, and it can be taken again.
    expect(captureState()).toMatchObject({ kind: "none", el: null, failed: true, engaged: el });
    expect(captureEndReason()).toBe("browser");
    // This computer's cursor does not come back over the game (its menu, opened with Esc).
    expect(el.style.cursor).toBe("none");
    await lock();
    expect(captureState()).toMatchObject({ kind: "lock", failed: false, engaged: el });
    expect(el.style.cursor).toBe("");
    // Given back in between, by the shortcut: the cursor too.
    doc.exitPointerLock();
    expect(el.style.cursor).toBe("none");
    releaseCapture("release_keys");
    expect(el.style.cursor).toBe("");
    await lock();
    // A release is never kept.
    releaseCapture("release_keys");
    expect(captureState()).toMatchObject({ kind: "none", engaged: null });
    await lock();
    keep = false;
    doc.exitPointerLock();
    expect(captureState()).toMatchObject({ kind: "none", engaged: null });
    keep = true;
    undo();
    await lock();
    doc.exitPointerLock();
    expect(captureState().engaged).toBe(null);
  });

  it("grabs in the desktop app when no lock arrives (WKWebView), and gives the cursor back on release", async () => {
    const calls = setup(true);
    const el = stage("never");
    requestCapture(el);
    expect(isCaptured(el)).toBe(false);
    vi.advanceTimersByTime(LOCK_WAIT_MS - 1);
    expect(isCaptured(el)).toBe(false);
    vi.advanceTimersByTime(1);
    expect(captureState()).toMatchObject({ kind: "grab", failed: false });
    expect(isCaptured(el)).toBe(true);
    expect(el.style.cursor).toBe("none");
    releaseCapture();
    await _grabSettled();
    expect(calls).toEqual([true, false]);
    expect(isCaptured()).toBe(false);
    expect(el.style.cursor).toBe("");
    expect(el.attrs.size).toBe(0);
  });

  it("grabs straight away when the lock call throws", async () => {
    const calls = setup(true);
    requestCapture(stage("throw"));
    expect(captureState().kind).toBe("grab");
    await _grabSettled();
    expect(calls).toEqual([true]);
    releaseCapture();
    await _grabSettled();
    expect(calls).toEqual([true, false]);
  });

  it("in a browser, no lock is a failed capture (the hover fallback), never a grab", async () => {
    const calls = setup(false);
    const el = stage("never");
    requestCapture(el);
    vi.advanceTimersByTime(LOCK_WAIT_MS);
    await _grabSettled();
    expect(captureState()).toMatchObject({ kind: "none", failed: true });
    expect(calls).toEqual([]);
    // A later lock clears it.
    requestCapture(el);
    grantLock(el);
    expect(captureState()).toMatchObject({ kind: "lock", failed: false });
  });

  it("a lock that arrives after the grab replaces it (the grab is let go)", async () => {
    const calls = setup(true);
    const el = stage("never");
    requestCapture(el);
    vi.advanceTimersByTime(LOCK_WAIT_MS);
    expect(captureState().kind).toBe("grab");
    grantLock(el);
    await _grabSettled();
    expect(captureState().kind).toBe("lock");
    expect(calls).toEqual([true, false]);
    expect(el.style.cursor).toBe("");
  });

  it("a release before the wait ends never grabs", async () => {
    const calls = setup(true);
    requestCapture(stage("never"));
    releaseCapture();
    vi.advanceTimersByTime(LOCK_WAIT_MS * 2);
    await _grabSettled();
    expect(calls).toEqual([]);
    expect(isCaptured()).toBe(false);
  });

  it("a grab that fails puts the cursor back and counts as not captured", async () => {
    const calls: boolean[] = [];
    _resetCaptureForTest({
      desktop: true,
      grab: async (on) => {
        calls.push(on);
        if (on) throw new Error("denied");
      },
    });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const el = stage("never");
    requestCapture(el);
    vi.advanceTimersByTime(LOCK_WAIT_MS);
    await _grabSettled();
    await _grabSettled();
    expect(calls).toEqual([true, false]);
    expect(captureState()).toMatchObject({ kind: "none", failed: true });
    expect(el.style.cursor).toBe("");
    warn.mockRestore();
  });

  it("a reload (pagehide) gives the cursor back", async () => {
    const calls = setup(true);
    requestCapture(stage("never"));
    vi.advanceTimersByTime(LOCK_WAIT_MS);
    for (const fn of win.listeners.get("pagehide") ?? []) fn();
    await _grabSettled();
    expect(calls).toEqual([true, false]);
  });

  it("tells subscribers about every change, and release is safe when nothing is captured", () => {
    setup(true);
    const seen: string[] = [];
    const off = subscribeCapture(() => seen.push(captureState().kind));
    releaseCapture();
    const el = stage("never");
    requestCapture(el);
    vi.advanceTimersByTime(LOCK_WAIT_MS);
    releaseCapture();
    off();
    // The click engages first (the keys are the PS5's at once), then the grab comes.
    expect(seen).toEqual(["none", "grab", "none"]);
  });

  it("engaged: from the click until the release, also when nothing can capture", () => {
    setup(false);
    const el = stage("never");
    expect(captureState().engaged).toBeNull();
    requestCapture(el);
    expect(captureState().engaged).toBe(el);
    vi.advanceTimersByTime(LOCK_WAIT_MS);
    // A browser that refuses the lock: not captured, still engaged (the keys go to the PS5).
    expect(captureState()).toMatchObject({ kind: "none", failed: true, engaged: el });
    releaseCapture();
    expect(captureState().engaged).toBeNull();
  });
});

describe("captureDelta", () => {
  it("prefers movementX/Y, else the change of screen position (a grab that leaves the cursor free)", () => {
    setup(true);
    expect(captureDelta({ movementX: 3, movementY: -2, screenX: 100, screenY: 100 })).toEqual([3, -2]);
    expect(captureDelta({ movementX: 0, movementY: 0, screenX: 104, screenY: 99 })).toEqual([4, -1]);
    // Under the macOS grab the cursor stands still: the deltas are movementX/Y.
    expect(captureDelta({ movementX: 5, movementY: 1, screenX: 104, screenY: 99 })).toEqual([5, 1]);
    expect(captureDelta({ movementX: 0, movementY: 0, screenX: 104, screenY: 99 })).toEqual([0, 0]);
  });
});

describe("the mouse after the web view ended the lock on Esc (#1414)", () => {
  const box = { left: 0, top: 0, width: 1000, height: 500, right: 1000, bottom: 500 };
  const el = { getBoundingClientRect: () => box } as unknown as Element;
  const at = (x: number, y: number) => ({ movementX: 0, movementY: 0, screenX: x, screenY: y, clientX: x, clientY: y });

  it("puts the cursor back in the middle before it reaches the edge, and that jump turns nothing", () => {
    const sent: [number, number][] = [];
    _resetCaptureForTest({ warp: async (x, y) => void sent.push([x, y]) });
    expect(takenDelta(at(500, 250), el, 0)).toEqual([0, 0]);
    expect(takenDelta(at(300, 250), el, 1)).toEqual([-200, 0]);
    expect(sent).toEqual([]);
    // Near the left edge: this move still counts, the cursor goes back.
    expect(takenDelta(at(100, 250), el, 2)).toEqual([-200, 0]);
    expect(sent).toEqual([[500, 250]]);
    // A move that was under way before the jump, then the jump itself: neither turns the game.
    expect(takenDelta(at(90, 250), el, 3)).toEqual([0, 0]);
    expect(takenDelta(at(500, 250), el, 4)).toEqual([0, 0]);
    // And on: the same way again, as far as one likes.
    expect(takenDelta(at(400, 250), el, 5)).toEqual([-100, 0]);
    expect(sent).toHaveLength(1);
  });

  it("goes on when the cursor could not be moved, and moves nothing outside the Windows app", () => {
    let asked = 0;
    _resetCaptureForTest({ warp: async () => void asked++ });
    takenDelta(at(500, 250), el, 0);
    takenDelta(at(100, 250), el, 1);
    expect(takenDelta(at(80, 250), el, 100)).toEqual([0, 0]);
    expect(takenDelta(at(70, 250), el, 400)).toEqual([0, 0]);
    expect(takenDelta(at(90, 250), el, 401)).toEqual([20, 0]);
    expect(asked).toBe(2);
    _resetCaptureForTest();
    takenDelta(at(500, 250), el, 0);
    expect(takenDelta(at(10, 250), el, 1)).toEqual([-490, 0]);
    expect(asked).toBe(2);
  });
});

describe("the Android app, whose WebView never grants a lock (#1320)", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it("holds the tablet's mouse itself, passes its movement on, and gives it back", async () => {
    vi.useFakeTimers();
    class Ev {
      constructor(
        readonly type: string,
        readonly init: Record<string, unknown>,
      ) {}
    }
    for (const n of ["MouseEvent", "WheelEvent", "KeyboardEvent"]) vi.stubGlobal(n, Ev);
    const setActive = vi.fn();
    const w = Object.assign(win, { PS5UploadMouse: { setActive } }) as typeof win & {
      __ps5uMouse?: (m: { dx?: number; dy?: number; b?: number }) => void;
    };
    vi.stubGlobal("window", w);
    _resetCaptureForTest();
    const seen: Ev[] = [];
    const el = Object.assign(stage("never"), { dispatchEvent: (e: Ev) => seen.push(e) });
    requestCapture(el as unknown as HTMLElement);
    await vi.advanceTimersByTimeAsync(LOCK_WAIT_MS);
    await _grabSettled();
    expect(captureState().kind).toBe("grab");
    expect(setActive.mock.calls).toEqual([[true]]);
    w.__ps5uMouse!({ dx: 4, dy: -3, b: 1 });
    expect(seen.map((e) => [e.type, e.init.movementX, e.init.movementY, e.init.button])).toEqual([
      ["mousemove", 4, -3, undefined],
      ["mousedown", undefined, undefined, 0],
    ]);
    releaseCapture();
    await _grabSettled();
    expect(captureState().kind).toBe("none");
    // The button held is let go, and the tablet has its cursor again.
    expect(seen[seen.length - 1]?.type).toBe("mouseup");
    expect(setActive.mock.calls).toEqual([[true], [false]]);
  });
});
