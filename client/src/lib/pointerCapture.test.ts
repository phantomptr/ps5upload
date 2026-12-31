import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  LOCK_WAIT_MS,
  WARP_WAIT_MS,
  _grabSettled,
  _resetCaptureForTest,
  captureDelta,
  captureEndReason,
  captureState,
  cursorPutBack,
  engage,
  isCaptured,
  keepsCursor,
  onBrowserUnlock,
  takenDelta,
  releaseCapture,
  requestCapture,
  subscribeCapture,
  type CursorWarp,
} from "./pointerCapture";

// vitest runs in node: a document with Pointer Lock, enough for the module.
type Listener = () => void;
interface FakeDoc {
  pointerLockElement: unknown;
  /** The window is in front and the page has the keys. */
  focused: boolean;
  hasFocus: () => boolean;
  listeners: Map<string, Listener[]>;
  addEventListener: (t: string, fn: Listener) => void;
  exitPointerLock: () => void;
}

function fire(on: { listeners: Map<string, Listener[]> }, t: string) {
  for (const fn of on.listeners.get(t) ?? []) fn();
}

let doc: FakeDoc;
let win: { listeners: Map<string, Listener[]>; addEventListener: (t: string, fn: Listener) => void };

type Grants = "lock" | "never" | "throw" | "late" | "refuse";
/** The picture: 1000 x 500 at the window's corner, as in full screen. */
const BOX = { left: 0, top: 0, width: 1000, height: 500, right: 1000, bottom: 500 };

/** A stage whose requestPointerLock does what `grants` says (it can be changed later). */
function stage(grants: Grants = "lock") {
  const attrs = new Set<string>();
  const el = {
    grants,
    style: { cursor: "" },
    setAttribute: (a: string) => attrs.add(a),
    removeAttribute: (a: string) => attrs.delete(a),
    attrs,
    getBoundingClientRect: () => BOX,
    requestPointerLock: vi.fn(() => {
      if (el.grants === "throw") throw new Error("no");
      // What the web view answers right after its own Esc.
      if (el.grants === "refuse") return Promise.reject(new Error("the user has exited the lock"));
      if (el.grants === "lock")
        queueMicrotask(() => {
          doc.pointerLockElement = el;
          fire(doc, "pointerlockchange");
        });
      return Promise.resolve();
    }),
  };
  return el as unknown as HTMLElement & {
    grants: Grants;
    attrs: Set<string>;
    requestPointerLock: ReturnType<typeof vi.fn>;
  };
}

function grantLock(el: unknown) {
  doc.pointerLockElement = el;
  fire(doc, "pointerlockchange");
}

beforeEach(() => {
  vi.useFakeTimers();
  doc = {
    pointerLockElement: null,
    focused: true,
    hasFocus: () => doc.focused,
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

/** The Windows app: nothing to grab with, and the cursor can be put somewhere. */
function windowsApp(warp: CursorWarp) {
  _resetCaptureForTest({ desktop: false, grab: async () => {}, warp });
}

/** `el` gets the lock, and the web view ends it by itself (Esc in the Windows app's full screen)
 *  while the picture keeps the keys. */
async function lockTaken(el: HTMLElement) {
  onBrowserUnlock(() => true);
  requestCapture(el);
  await Promise.resolve();
  expect(captureState().kind).toBe("lock");
  doc.exitPointerLock();
  expect(captureState()).toMatchObject({ kind: "none", taken: true, engaged: el });
}

/** A mouse whose events say what the web view's do: where the cursor is, and how far that is from
 *  the event before (so the event of a jump carries the whole jump as movement). */
function mouse(x: number, y: number) {
  let at = { x, y };
  const to = (nx: number, ny: number) => {
    const e = { movementX: nx - at.x, movementY: ny - at.y, screenX: nx, screenY: ny, clientX: nx, clientY: ny };
    at = { x: nx, y: ny };
    return e;
  };
  return {
    /** One event, at this place. */
    to,
    /** One event made of these steps: the moves of a frame, which the web view puts together. */
    frame: (...steps: [number, number][]) => {
      const from = at;
      const all = steps.map(([sx, sy]) => to(sx, sy));
      const last = all[all.length - 1];
      return {
        ...last,
        movementX: last.clientX - from.x,
        movementY: last.clientY - from.y,
        getCoalescedEvents: () => all,
      };
    },
  };
}

describe("the web view ended the lock on Esc and the picture keeps the keys (#1414)", () => {
  it("stays so through an ask the web view refuses, until a lock comes or everything is given back", async () => {
    setup(false);
    const el = stage("lock");
    await lockTaken(el);
    expect(el.style.cursor).toBe("none");
    // The next key asks for the lock; right after Esc the web view refuses it.
    el.grants = "refuse";
    requestCapture(el);
    expect(captureState()).toMatchObject({ kind: "none", taken: true, engaged: el });
    vi.advanceTimersByTime(LOCK_WAIT_MS);
    await Promise.resolve();
    expect(captureState()).toMatchObject({ kind: "none", failed: true, taken: true, engaged: el });
    expect(el.style.cursor).toBe("none");
    // A finger on the picture changes nothing about the mouse.
    engage(el);
    expect(captureState().taken).toBe(true);
    // A later key gets the lock: that ends it.
    el.grants = "lock";
    requestCapture(el);
    await Promise.resolve();
    expect(captureState()).toMatchObject({ kind: "lock", failed: false, engaged: el });
    expect(captureState().taken).toBe(false);
    expect(el.style.cursor).toBe("");
    // And so does a release.
    doc.exitPointerLock();
    expect(captureState().taken).toBe(true);
    el.grants = "refuse";
    requestCapture(el);
    releaseCapture("release_keys");
    expect(captureState()).toMatchObject({ kind: "none", engaged: null });
    expect(captureState().taken).toBe(false);
    expect(el.style.cursor).toBe("");
    // The ask that was under way is forgotten with it.
    vi.advanceTimersByTime(LOCK_WAIT_MS * 2);
    expect(captureState()).toMatchObject({ kind: "none", engaged: null });
    expect(captureState().taken).toBe(false);
  });

  it("is never without the lock and without this state between the ask and the lock (the bar's flash)", async () => {
    setup(false);
    const el = stage("lock");
    await lockTaken(el);
    const seen: string[] = [];
    subscribeCapture(() => seen.push(`${captureState().kind}${captureState().taken ? "+taken" : ""}`));
    requestCapture(el);
    await Promise.resolve();
    expect(seen).toEqual(["lock"]);
  });

  it("a lock that comes after the wait for it still counts", async () => {
    setup(false);
    const el = stage("lock");
    await lockTaken(el);
    el.grants = "never";
    requestCapture(el);
    vi.advanceTimersByTime(LOCK_WAIT_MS);
    expect(captureState()).toMatchObject({ kind: "none", taken: true });
    grantLock(el);
    expect(captureState()).toMatchObject({ kind: "lock", el, failed: false, engaged: el });
    expect(captureState().taken).toBe(false);
    expect(el.style.cursor).toBe("");
  });

  it("another element asked for ends it, and the first one's cursor comes back", async () => {
    setup(false);
    const el = stage("lock");
    await lockTaken(el);
    const other = stage("refuse");
    requestCapture(other);
    expect(captureState()).toMatchObject({ kind: "none", engaged: other });
    expect(captureState().taken).toBe(false);
    expect(el.style.cursor).toBe("");
    expect(el.attrs.size).toBe(0);
  });

  it("where the app grabs instead (Linux), the grab ends it and keeps the cursor hidden", async () => {
    const calls = setup(true);
    const el = stage("lock");
    await lockTaken(el);
    el.grants = "refuse";
    requestCapture(el);
    expect(captureState().taken).toBe(true);
    vi.advanceTimersByTime(LOCK_WAIT_MS);
    await _grabSettled();
    expect(captureState()).toMatchObject({ kind: "grab", el, engaged: el });
    expect(captureState().taken).toBe(false);
    expect(el.style.cursor).toBe("none");
    expect(calls).toEqual([true]);
    releaseCapture();
    expect(el.style.cursor).toBe("");
  });
});

describe("the mouse while the web view has the lock: the Windows app keeps the cursor off the edges (#1414)", () => {
  /** The picture's lock taken, and what the app sent the cursor to. */
  async function taken(warp?: CursorWarp) {
    const sent: [number, number][] = [];
    windowsApp(warp ?? (async (x, y) => void sent.push([x, y])));
    const el = stage("lock");
    await lockTaken(el);
    return { el, sent };
  }

  it("puts the cursor back in the middle before it reaches the edge; only the jump itself turns nothing", async () => {
    const { el, sent } = await taken();
    expect(keepsCursor(el)).toBe(true);
    const m = mouse(500, 250);
    expect(takenDelta(m.to(500, 250), el, true, 0)).toEqual([0, 0]);
    expect(takenDelta(m.to(300, 250), el, true, 1)).toEqual([-200, 0]);
    expect(sent).toEqual([]);
    // Near the left edge: this move counts, and the cursor is sent back.
    expect(takenDelta(m.to(100, 250), el, true, 2)).toEqual([-200, 0]);
    expect(sent).toEqual([[500, 250]]);
    // The mouse goes on before the cursor gets there: that is still the mouse.
    expect(takenDelta(m.to(90, 250), el, true, 3)).toEqual([-10, 0]);
    // The jump, which the web view reports as 410 to the right: no movement.
    expect(takenDelta(m.to(500, 250), el, true, 4)).toEqual([0, 0]);
    // And on, the same way again, as far as one likes.
    expect(takenDelta(m.to(400, 250), el, true, 5)).toEqual([-100, 0]);
    expect(sent).toHaveLength(1);
    expect(cursorPutBack()).toBe(1);
    expect(takenDelta(m.to(140, 250), el, true, 6)).toEqual([-260, 0]);
    expect(sent).toHaveLength(2);
    expect(takenDelta(m.to(500, 250), el, true, 7)).toEqual([0, 0]);
    // How often it got there: what the log says when the lock is back.
    expect(cursorPutBack()).toBe(2);
  });

  it("reads each step of a frame around the jump, so that only the jump is left out", async () => {
    const { el, sent } = await taken();
    const m = mouse(500, 250);
    takenDelta(m.to(500, 250), el, true, 0);
    expect(takenDelta(m.to(100, 250), el, true, 1)).toEqual([-400, 0]);
    expect(sent).toHaveLength(1);
    // One event: a last step at the edge, the jump, and two steps after it.
    expect(takenDelta(m.frame([95, 250], [500, 250], [480, 252], [470, 255]), el, true, 2)).toEqual([-35, 5]);
    // Nothing is waited for any more: the next event counts whole.
    expect(takenDelta(m.frame([460, 255], [450, 255]), el, true, 3)).toEqual([-20, 0]);
    expect(sent).toHaveLength(1);
  });

  it("a frame's steps before the jump all count", async () => {
    const { el } = await taken();
    const m = mouse(500, 250);
    takenDelta(m.to(500, 250), el, true, 0);
    takenDelta(m.to(100, 250), el, true, 1);
    expect(takenDelta(m.frame([95, 250], [92, 251]), el, true, 2)).toEqual([-8, 1]);
    expect(takenDelta(m.to(500, 250), el, true, 3)).toEqual([0, 0]);
  });

  it("a cursor the app may not move is left alone: nothing is swallowed, and it is not asked again", async () => {
    let asked = 0;
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { el } = await taken(async () => {
      asked++;
      throw new Error("not allowed");
    });
    const m = mouse(500, 250);
    takenDelta(m.to(500, 250), el, true, 0);
    expect(takenDelta(m.to(100, 250), el, true, 1)).toEqual([-400, 0]);
    expect(asked).toBe(1);
    await vi.advanceTimersByTimeAsync(0);
    // In the outer part of the picture the mouse works as anywhere else.
    expect(takenDelta(m.to(80, 250), el, true, 10)).toEqual([-20, 0]);
    expect(takenDelta(m.to(60, 250), el, true, 400)).toEqual([-20, 0]);
    expect(takenDelta(m.to(90, 250), el, true, 401)).toEqual([30, 0]);
    // Also across the middle, where a jump would have been expected.
    expect(takenDelta(m.to(500, 250), el, true, 402)).toEqual([410, 0]);
    expect(takenDelta(m.to(100, 250), el, true, 403)).toEqual([-400, 0]);
    expect(asked).toBe(1);
    expect(warn).toHaveBeenCalledTimes(1);
    warn.mockRestore();
  });

  it("a cursor that stays where it was is left alone too, and the next Esc tries again", async () => {
    let asked = 0;
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    // The app says yes and nothing moves.
    const { el } = await taken(async () => void asked++);
    const m = mouse(500, 250);
    takenDelta(m.to(500, 250), el, true, 0);
    expect(takenDelta(m.to(100, 250), el, true, 1)).toEqual([-400, 0]);
    expect(asked).toBe(1);
    await vi.advanceTimersByTimeAsync(0);
    // Every move counts while the jump is waited for, and after.
    expect(takenDelta(m.to(80, 250), el, true, 10)).toEqual([-20, 0]);
    expect(takenDelta(m.to(60, 250), el, true, 10 + WARP_WAIT_MS - 1)).toEqual([-20, 0]);
    expect(takenDelta(m.to(40, 250), el, true, 10 + WARP_WAIT_MS)).toEqual([-20, 0]);
    expect(takenDelta(m.to(90, 250), el, true, 1000)).toEqual([50, 0]);
    expect(takenDelta(m.to(500, 250), el, true, 1001)).toEqual([410, 0]);
    expect(takenDelta(m.to(100, 250), el, true, 1002)).toEqual([-400, 0]);
    expect(asked).toBe(1);
    expect(warn).toHaveBeenCalledTimes(1);
    // The lock comes back and is taken again: a new try.
    el.grants = "lock";
    requestCapture(el);
    await Promise.resolve();
    doc.exitPointerLock();
    expect(captureState().taken).toBe(true);
    expect(cursorPutBack()).toBe(0);
    takenDelta(m.to(500, 250), el, true, 2000);
    takenDelta(m.to(100, 250), el, true, 2001);
    expect(asked).toBe(2);
    warn.mockRestore();
  });

  it("the hand going back to the middle by itself is no jump: it counts, and says nothing about the cursor", async () => {
    let asked = 0;
    // The app says yes and nothing moves.
    const { el } = await taken(async () => void asked++);
    const m = mouse(500, 250);
    takenDelta(m.to(500, 250), el, true, 0);
    takenDelta(m.to(100, 250), el, true, 1);
    expect(asked).toBe(1);
    await vi.advanceTimersByTimeAsync(0);
    // Back towards the middle in the steps a hand makes, well within the wait.
    let sum = 0;
    for (let x = 140; x <= 500; x += 40) sum += takenDelta(m.to(x, 250), el, true, 2 + x / 40)[0];
    expect(sum).toBe(400);
    // Nothing was put back, and nothing is known: the next time near the edge it is tried again.
    expect(cursorPutBack()).toBe(0);
    takenDelta(m.to(460, 250), el, true, 1000);
    expect(takenDelta(m.to(100, 250), el, true, 1001)).toEqual([-360, 0]);
    expect(asked).toBe(2);
  });

  it("a slow answer is no failure: the jump is waited for as long as the app has not answered", async () => {
    let answer: () => void = () => {};
    const { el } = await taken(() => new Promise<void>((r) => (answer = r)));
    const m = mouse(500, 250);
    takenDelta(m.to(500, 250), el, true, 0);
    takenDelta(m.to(100, 250), el, true, 1);
    expect(takenDelta(m.to(90, 250), el, true, 5000)).toEqual([-10, 0]);
    expect(takenDelta(m.to(500, 250), el, true, 5001)).toEqual([0, 0]);
    answer();
    await vi.advanceTimersByTimeAsync(0);
    expect(takenDelta(m.to(450, 250), el, true, 9000)).toEqual([-50, 0]);
    expect(keepsCursor(el)).toBe(true);
  });

  it("never moves the cursor of a window that is not in front, of a picture that does not fill the screen, or for anything else", async () => {
    const { el, sent } = await taken();
    const m = mouse(500, 250);
    takenDelta(m.to(500, 250), el, true, 0);
    // Not in full screen.
    expect(takenDelta(m.to(100, 250), el, false, 1)).toEqual([-400, 0]);
    // The window is not in front.
    doc.focused = false;
    expect(takenDelta(m.to(90, 250), el, true, 2)).toEqual([-10, 0]);
    doc.focused = true;
    // Not the element the lock was taken from.
    const other = stage("never");
    expect(keepsCursor(other)).toBe(false);
    expect(takenDelta(m.to(80, 250), other, true, 3)).toEqual([-10, 0]);
    // A picture that is gone has no size.
    (el as unknown as { getBoundingClientRect: () => unknown }).getBoundingClientRect = () => ({
      left: 0,
      top: 0,
      width: 0,
      height: 0,
      right: 0,
      bottom: 0,
    });
    expect(takenDelta(m.to(70, 250), el, true, 4)).toEqual([-10, 0]);
    (el as unknown as { getBoundingClientRect: () => unknown }).getBoundingClientRect = () => BOX;
    // Given back: the cursor is the person's.
    releaseCapture("release_keys");
    expect(keepsCursor(el)).toBe(false);
    expect(takenDelta(m.to(60, 250), el, true, 5)).toEqual([-10, 0]);
    expect(sent).toEqual([]);
    expect(cursorPutBack()).toBe(0);
  });

  it("a release while the cursor is on its way forgets the jump: the next time starts clean", async () => {
    const { el, sent } = await taken();
    const m = mouse(500, 250);
    takenDelta(m.to(500, 250), el, true, 0);
    takenDelta(m.to(100, 250), el, true, 1);
    expect(sent).toHaveLength(1);
    releaseCapture("window_lost_focus");
    expect(el.style.cursor).toBe("");
    // Clicked again, Esc again: a move near the middle is a move, not that old jump.
    await lockTaken(el);
    expect(takenDelta(m.to(480, 250), el, true, 100)).toEqual([380, 0]);
    expect(takenDelta(m.to(470, 250), el, true, 101)).toEqual([-10, 0]);
    expect(sent).toHaveLength(1);
  });

  it("the lock back: a jump that was on its way is no movement of the locked mouse either", async () => {
    const { el, sent } = await taken();
    const m = mouse(500, 250);
    takenDelta(m.to(500, 250), el, true, 0);
    takenDelta(m.to(100, 250), el, true, 1);
    expect(sent).toHaveLength(1);
    // A key gets the lock before the cursor arrives in the middle; it arrives there locked.
    requestCapture(el);
    await Promise.resolve();
    expect(captureState().kind).toBe("lock");
    // The first locked event without movement of its own, at the cursor's new place.
    expect(captureDelta({ movementX: 0, movementY: 0, screenX: 500, screenY: 250 })).toEqual([0, 0]);
    expect(captureDelta({ movementX: 3, movementY: 1, screenX: 500, screenY: 250 })).toEqual([3, 1]);
  });

  it("a move past the picture's edge (a drag towards another display) sends the cursor back too", async () => {
    const { el, sent } = await taken();
    const m = mouse(500, 250);
    takenDelta(m.to(500, 250), el, true, 0);
    expect(takenDelta(m.to(-40, 250), el, true, 1)).toEqual([-540, 0]);
    expect(sent).toEqual([[500, 250]]);
    expect(takenDelta(m.to(500, 250), el, true, 2)).toEqual([0, 0]);
  });

  it("the window resized gives everything back in the Windows app, and changes nothing elsewhere", async () => {
    const { el } = await taken();
    fire(win, "resize");
    expect(captureState()).toMatchObject({ kind: "none", engaged: null });
    expect(captureState().taken).toBe(false);
    expect(captureEndReason()).toBe("window_resized");
    expect(el.style.cursor).toBe("");
    // A resize with the mouse captured is nobody's business here.
    requestCapture(el);
    await Promise.resolve();
    fire(win, "resize");
    expect(captureState().kind).toBe("lock");
    releaseCapture();
    // A browser, the Linux app: the cursor is not moved there, so the window may change.
    setup(false);
    const there = stage("lock");
    await lockTaken(there);
    expect(keepsCursor(there)).toBe(false);
    fire(win, "resize");
    expect(captureState()).toMatchObject({ taken: true, engaged: there });
  });

  it("outside the Windows app the cursor is never moved", async () => {
    setup(false);
    const el = stage("lock");
    await lockTaken(el);
    const m = mouse(500, 250);
    expect(keepsCursor(el)).toBe(false);
    takenDelta(m.to(500, 250), el, true, 0);
    expect(takenDelta(m.to(10, 250), el, true, 1)).toEqual([-490, 0]);
    expect(takenDelta(m.to(5, 250), el, true, 2)).toEqual([-5, 0]);
    expect(cursorPutBack()).toBe(0);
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
