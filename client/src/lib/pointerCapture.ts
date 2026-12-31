// The mouse captured by the stream's picture: one answer for "is it captured?" for native keyboard
// & mouse (useNativeKbm.ts) and mouse aim (StreamPanel.tsx).
//
// Two ways to capture:
//  - "lock": the browser's Pointer Lock on the picture (Chrome, Edge, Firefox, WebView2 on Windows).
//  - "grab": the desktop app's own grab, for web views that never grant a lock (WKWebView in the
//    macOS app: requestPointerLock is accepted and nothing happens). The window's cursor is grabbed
//    and hidden (Tauri's setCursorGrab / setCursorVisible). On macOS the grab detaches the cursor
//    from the mouse (CGAssociateMouseAndMouseCursorPosition(false), the same call WebKit's own
//    pointer lock makes), so the cursor stays put and mousemove carries the mouse's deltas in
//    movementX/movementY. Where the grab does nothing (Linux: tao has no grab) the cursor moves,
//    and its screen position gives the deltas instead (captureDelta).
//    The Android app too: its WebView never grants a lock, so the tablet's own cursor moved over
//    the game as well (#1320). There the app itself holds the mouse (androidMouse.ts).
//
// The lock is asked for first; in the desktop app, with no lock LOCK_WAIT_MS later, the grab is
// used. Every release puts the cursor back (grab off, visible) whatever state it was in, and never
// throws: a cursor left grabbed or hidden would take the user's whole Mac.
//
// And one way to go on without a capture: the Windows app's web view ends the lock on Esc by
// itself, in the app's full screen too (#1414). The picture then keeps the keyboard and the mouse
// (`taken`): nothing is captured, the cursor is hidden over the picture and, in the Windows app,
// put back in its middle before it reaches an edge (takenDelta), until a key or a click gets the
// lock back. Whatever gives a capture back gives this back too (lib/captureSafety.ts watches both).

import { hasAndroidMouse, mouseEventsOn, takeAndroidMouse } from "./androidMouse";
import { isMacOrLinuxDesktop } from "./platform";
import { isTauriEnv } from "./tauriEnv";

export type CaptureKind = "none" | "lock" | "grab";

export interface CaptureState {
  kind: CaptureKind;
  /** The element the mouse is captured by (the stage). */
  el: Element | null;
  /** The last ask got neither a lock nor a grab (a browser that refuses the lock). */
  failed: boolean;
  /** The element the user gave the keyboard and mouse to (clicked), until they are released:
   *  set by requestCapture whatever the answer (a refused lock still gives the keys), cleared by
   *  releaseCapture and by a lock the browser ends itself (its Esc). */
  engaged: Element | null;
  /** The browser ended the lock by itself (Esc in the Windows app's full screen) and `engaged` keeps
   *  the keyboard and the mouse until the lock is back: the person did not leave the game (#1414).
   *  Asking for the lock again does not end it (right after Esc the web view refuses); a lock, a
   *  grab, another element or any release does. */
  taken?: boolean;
}

/** How long a lock may take to arrive before the desktop app grabs instead. */
export const LOCK_WAIT_MS = 150;

/** The desktop app's grab: on (grab + hide) or off (release + show). */
export type NativeGrab = (on: boolean) => Promise<void>;

const tauriGrab: NativeGrab = async (on) => {
  const { getCurrentWindow } = await import("@tauri-apps/api/window");
  const w = getCurrentWindow();
  if (on) {
    await w.setCursorGrab(true);
    await w.setCursorVisible(false);
    return;
  }
  // Both, even when one fails: never leave the cursor grabbed or hidden.
  const r = await Promise.allSettled([w.setCursorGrab(false), w.setCursorVisible(true)]);
  const bad = r.find((x) => x.status === "rejected");
  if (bad) throw (bad as PromiseRejectedResult).reason;
};

let androidHeld: { stop: () => void } | null = null;
const androidGrab: NativeGrab = async (on) => {
  androidHeld?.stop();
  androidHeld = null;
  if (!on || !state.el) return;
  const { sink, key } = mouseEventsOn(state.el);
  androidHeld = takeAndroidMouse(sink, key);
};

const appGrab: NativeGrab = (on) => (hasAndroidMouse() ? androidGrab(on) : tauriGrab(on));
let grabImpl: NativeGrab = appGrab;
/** The app where the grab stands in for the lock: macOS (WKWebView never locks) and Linux
 *  (WebKitGTK may not). Windows' WebView2 locks; a lock it refuses (asked again right after Esc)
 *  stays refused there, as in Chrome. */
const grabHere = () => (isTauriEnv() && isMacOrLinuxDesktop()) || hasAndroidMouse();
let desktopFn: () => boolean = grabHere;
let state: CaptureState = { kind: "none", el: null, failed: false, engaged: null };
const subs = new Set<() => void>();
let timer: ReturnType<typeof setTimeout> | null = null;
/** The element a capture was asked for and not yet given. */
let pending: HTMLElement | null = null;
/** Grab calls run in order: an "off" never overtakes the "on" before it. */
let grabChain: Promise<void> = Promise.resolve();
/** The grab is (or is being turned) on in the window. */
let grabOn = false;
let lastScreen: { x: number; y: number } | null = null;
let listening = false;
/** Why the last capture ended (for the log: lib/captureSafety.ts). */
let endReason = "none";
/** Inside releaseCapture: a lock change it causes is not the browser's own end. */
let inRelease = false;
/** Asked when the browser ends a lock itself: true when `el` keeps the keyboard. */
let keepsKeys: ((el: Element) => boolean) | null = null;

function set(next: Partial<CaptureState>): void {
  const s = { ...state, ...next };
  // Only said where the lock ended by itself, and kept while that element has the keys and nothing
  // has the mouse. A new ask is no capture yet (the web view refuses it right after Esc), and with
  // this gone at the ask the stream bar came back and the cursor stopped at the screen's edge
  // (#1414). So it ends with a capture, with another element, or with a release.
  s.taken =
    "taken" in next
      ? next.taken === true
      : state.taken === true && !("kind" in next) && (!("engaged" in next) || next.engaged === state.engaged);
  if (
    s.kind === state.kind &&
    s.el === state.el &&
    s.failed === state.failed &&
    s.engaged === state.engaged &&
    s.taken === !!state.taken
  )
    return;
  const over = state.taken === true && !s.taken;
  state = s;
  if (over) {
    // The cursor is nobody's to move any more, and the one hidden for it comes back (a grab hides
    // its own).
    warp = null;
    if (s.kind !== "grab") hideCursor(null);
  }
  for (const fn of [...subs]) fn();
}

function runGrab(on: boolean): void {
  grabOn = on;
  grabChain = grabChain
    .then(() => grabImpl(on))
    .catch((e) => {
      console.warn(`[pointerCapture] native grab ${on ? "on" : "off"} failed`, e);
      // A grab that did not take: nothing is captured (and the cursor is put back).
      if (on && state.kind === "grab") {
        grabOn = false;
        hideCursor(null);
        set({ kind: "none", el: null, failed: true });
        return grabImpl(false).catch(() => {});
      }
    });
}

/** The cursor hidden over the captured element (WebKit sets its own cursor on every move, so the
 *  window's hidden cursor alone would not stay hidden over the picture). */
let styled: { el: HTMLElement; cursor: string } | null = null;
function hideCursor(el: HTMLElement | null): void {
  if (styled) {
    styled.el.style.cursor = styled.cursor;
    styled.el.removeAttribute("data-mouse-grab");
    styled = null;
  }
  if (el) {
    styled = { el, cursor: el.style.cursor };
    el.style.cursor = "none";
    el.setAttribute("data-mouse-grab", "");
  }
}

function clearTimer(): void {
  if (timer !== null) clearTimeout(timer);
  timer = null;
}

function onLockChange(): void {
  const locked = typeof document !== "undefined" ? document.pointerLockElement : null;
  // Also a lock that comes after the wait for it is over: it is the lock of the element that has
  // the keys, and unseen it would leave that element both locked and `taken`.
  if (locked && (locked === pending || locked === state.el || locked === state.engaged)) {
    clearTimer();
    pending = null;
    hideCursor(null); // the lock hides it
    // Where the cursor was before says nothing under the lock (it may be on its way to the middle).
    lastScreen = null;
    // A lock that came late wins over the grab.
    if (grabOn) runGrab(false);
    set({ kind: "lock", el: locked, failed: false });
    return;
  }
  if (!locked && state.kind === "lock") {
    lastScreen = null;
    const el = state.el;
    if (!inRelease) endReason = "browser";
    // Esc in full screen (useNativeKbm.ts): the picture keeps the keyboard, and the mouse as a
    // browser that captures nothing gives it, until the lock is back. The game still has the mouse,
    // so this computer's cursor stays hidden over the picture: it came back with every Esc, over
    // the game's own menu (#1414).
    if (!inRelease && el && keepsKeys?.(el)) {
      hideCursor(el as HTMLElement);
      // A new time without the lock: the cursor is tried again, whatever it did the last time.
      warp = null;
      warpOff = false;
      putBack = 0;
      set({ kind: "none", el: null, failed: true, taken: true });
    }
    else set({ kind: "none", el: null, engaged: null });
  }
}

function listen(): void {
  if (listening || typeof document === "undefined") return;
  listening = true;
  document.addEventListener("pointerlockchange", onLockChange);
  // A reload or a closed window gives the cursor back too.
  window.addEventListener("pagehide", () => releaseCapture("page_closed"));
  // The Windows app moves the cursor itself while the lock is taken, in a picture that fills the
  // screen. A window that changes size is not that any more (full screen left some other way,
  // another display): the mouse is given back, and a click takes it again.
  window.addEventListener("resize", () => {
    if (state.taken && canWarp()) releaseCapture("window_resized");
  });
}

export function captureState(): CaptureState {
  return state;
}

/** Why the last capture ended: the reason given to releaseCapture, or "browser" (the browser
 *  ended its own lock). */
export function captureEndReason(): string {
  return endReason;
}

/** Who says whether a lock the browser ended itself leaves the keyboard with the picture; returns
 *  the undo. */
export function onBrowserUnlock(fn: (el: Element) => boolean): () => void {
  keepsKeys = fn;
  return () => {
    if (keepsKeys === fn) keepsKeys = null;
  };
}

export function subscribeCapture(fn: () => void): () => void {
  subs.add(fn);
  return () => {
    subs.delete(fn);
  };
}

/** The mouse is captured (by `el`, when given). */
export function isCaptured(el?: Element | null): boolean {
  if (state.kind === "none") return false;
  return el === undefined || (el !== null && state.el === el);
}

/** Asks for the mouse on `el`: the browser's lock, else (in the desktop app) the window's grab. */
export function requestCapture(el: HTMLElement): void {
  listen();
  if (isCaptured(el) || pending === el) return;
  if (state.kind !== "none") releaseCapture("recaptured");
  pending = el;
  set({ engaged: el });
  // While the lock is taken the cursor goes on moving: where it was stays known.
  if (!state.taken) lastScreen = null;
  let refused = false;
  try {
    // A promise in current browsers (refused: not focused, too soon after Esc); older ones throw.
    const r = el.requestPointerLock?.() as unknown as Promise<void> | undefined;
    r?.catch?.(() => {});
  } catch {
    refused = true;
  }
  clearTimer();
  const fallBack = () => {
    timer = null;
    if (pending !== el) return;
    if (typeof document !== "undefined" && document.pointerLockElement === el) return onLockChange();
    pending = null;
    if (!desktopFn()) {
      set({ failed: true });
      return;
    }
    hideCursor(el);
    set({ kind: "grab", el, failed: false });
    runGrab(true);
  };
  if (refused && desktopFn()) fallBack();
  else timer = setTimeout(fallBack, LOCK_WAIT_MS);
}

/** Gives `el` the keyboard only, with no pointer to capture (a finger's tap on a tablet with a
 *  keyboard attached). Released like a capture. */
export function engage(el: HTMLElement): void {
  listen();
  set({ engaged: el });
}

/** Gives the mouse back: the lock left, the grab off and the cursor shown. Safe to call any time.
 *  `reason` is what the log says ended it. */
export function releaseCapture(reason = "app"): void {
  if (state.kind !== "none" || state.engaged || pending) endReason = reason;
  clearTimer();
  pending = null;
  lastScreen = null;
  inRelease = true;
  try {
    if (typeof document !== "undefined" && document.pointerLockElement) document.exitPointerLock?.();
  } catch {
    // Nothing to give back.
  } finally {
    inRelease = false;
  }
  hideCursor(null);
  // Off whenever a grab may be on: also after a failed or half-done one.
  if (grabOn || state.kind === "grab") runGrab(false);
  set({ kind: "none", el: null, engaged: null });
}

/** Puts the desktop app's cursor at a place in the page (CSS pixels). */
export type CursorWarp = (x: number, y: number) => Promise<void>;
const tauriWarp: CursorWarp = async (x, y) => {
  const [{ getCurrentWindow }, { LogicalPosition }] = await Promise.all([
    import("@tauri-apps/api/window"),
    import("@tauri-apps/api/dpi"),
  ]);
  await getCurrentWindow().setCursorPosition(new LogicalPosition(x, y));
};
let warpImpl: CursorWarp = tauriWarp;
/** The Windows app: the one place where Esc takes a lock that a click gets back. */
const warpHere = () => isTauriEnv() && !isMacOrLinuxDesktop() && !hasAndroidMouse();
let canWarp: () => boolean = warpHere;
/** Where the cursor was sent and has not been seen yet. `done`: the app has answered (which says
 *  that it was asked, not that the cursor moved); `since`: the first move after that answer. */
let warp: { x: number; y: number; done: boolean; since: number | null } | null = null;
/** The cursor did not go where it was sent: it is left alone until the web view takes a lock again. */
let warpOff = false;
/** How often the cursor got to the middle since the web view last took the lock. */
let putBack = 0;
/** How long after the app's answer the cursor may take to show up where it was sent. Nothing is
 *  held back meanwhile, so this can be long: a busy app is no cursor that cannot be moved. */
export const WARP_WAIT_MS = 500;
/** This near the edge (a part of the picture's size) the cursor goes back to the middle. */
const EDGE = 0.15;
/** This near the middle (a part of the picture's size, each way) the cursor has arrived. */
const NEAR = 0.25;
/** A jump from the outer part to there is at least this far in one move; a hand that goes back
 *  to the middle by itself gets there in smaller ones. */
const JUMP = 0.5 - NEAR - EDGE;

type Move = Pick<MouseEvent, "movementX" | "movementY" | "screenX" | "screenY" | "clientX" | "clientY">;
/** A pointermove, with the moves of its frame that the web view put together into it. */
export type PointerMove = Move & { getCoalescedEvents?: () => Move[] };

/** The Windows app keeps the cursor in `el`'s picture itself, because the web view took its lock
 *  (CaptureState.taken): its mouse is then read from the pointer's own moves, with takenDelta. */
export function keepsCursor(el: Element | null | undefined): boolean {
  return !!el && state.taken === true && state.engaged === el && canWarp();
}

/** How often the cursor was put back in the middle since the web view last took the lock (for the
 *  log: lib/captureSafety.ts). */
export function cursorPutBack(): number {
  return putBack;
}

/** The cursor did not move, or may not be moved: no more tries, and the movement goes on as it
 *  comes (the view then stops where the cursor does, at the screen's edge). */
function leaveCursor(why: string): void {
  warp = null;
  warpOff = true;
  console.warn(`[pointerCapture] the cursor could not be put back in the middle (${why}); it is left alone until the lock is back`);
}

function sendCursor(x: number, y: number): void {
  const sent: NonNullable<typeof warp> = { x, y, done: false, since: null };
  warp = sent;
  warpImpl(x, y).then(
    () => {
      sent.done = true;
    },
    (err) => {
      // An answer for a jump nobody waits for any more says nothing about now.
      if (warp === sent) leaveCursor(String(err));
    },
  );
}

/** One move of the pointer while the lock is taken. `may`: the cursor may be sent to the middle. */
function takenMove(e: Move, r: DOMRect, may: boolean, now: number): [number, number] {
  if (warp) {
    if (Math.abs(e.clientX - warp.x) < r.width * NEAR && Math.abs(e.clientY - warp.y) < r.height * NEAR) {
      // Near where it was sent: nothing is waited for any more.
      const from = lastScreen;
      warp = null;
      // There in one move: the jump, which the web view reports as movement and the mouse did not
      // make. In a hand's smaller steps the mouse went there by itself: that is movement, and says
      // nothing about whether the cursor can be moved.
      if (from && (Math.abs(e.screenX - from.x) >= r.width * JUMP || Math.abs(e.screenY - from.y) >= r.height * JUMP)) {
        putBack++;
        lastScreen = { x: e.screenX, y: e.screenY };
        return [0, 0];
      }
    } else if (warp.done) {
      // Still away from there, well after the app's answer: it did not move.
      warp.since ??= now;
      if (now - warp.since >= WARP_WAIT_MS) leaveCursor("it did not move");
    }
  }
  // Also while a jump is waited for: until the cursor gets there, this is the mouse's own way.
  const d = captureDelta(e);
  const atEdge =
    e.clientX < r.left + r.width * EDGE ||
    e.clientX > r.right - r.width * EDGE ||
    e.clientY < r.top + r.height * EDGE ||
    e.clientY > r.bottom - r.height * EDGE;
  if (atEdge && may && !warp && !warpOff) sendCursor(r.left + r.width / 2, r.top + r.height / 2);
  return d;
}

/** The mouse's movement in a pointermove over `el` while its lock is taken (keepsCursor): the
 *  computer's own cursor moves then, and it stops at the edge of the screen, so the game could not
 *  be turned any further that way until a click brought the lock back (#1414). Before it gets there
 *  it is put back in the middle; that jump is no movement, and everything around it is.
 *  `here`: the picture still fills the screen. The cursor is only ever moved there, in the window in
 *  front, for the element the lock was taken from: anywhere else it is the person's own. */
export function takenDelta(e: PointerMove, el: Element, here: boolean, now = performance.now()): [number, number] {
  const r = el.getBoundingClientRect();
  const may =
    here && keepsCursor(el) && r.width > 0 && r.height > 0 && typeof document !== "undefined" && document.hasFocus();
  // While a jump is waited for, each move of the frame is read: one of them is the jump, and the
  // ones around it are the mouse's. Otherwise the event as a whole says the same.
  const moves = (warp && e.getCoalescedEvents?.()) || [];
  let dx = 0;
  let dy = 0;
  for (const m of moves.length ? moves : [e]) {
    const d = takenMove(m, r, may, now);
    dx += d[0];
    dy += d[1];
  }
  return [dx, dy];
}

/** The mouse's movement in a mousemove: movementX/Y, or (where those are 0 and the cursor moves,
 *  as under a grab that does not hold the cursor) the change of its screen position. */
export function captureDelta(e: Pick<MouseEvent, "movementX" | "movementY" | "screenX" | "screenY">): [number, number] {
  const prev = lastScreen;
  lastScreen = { x: e.screenX, y: e.screenY };
  const mx = e.movementX || 0;
  const my = e.movementY || 0;
  if (mx || my || !prev) return [mx, my];
  return [e.screenX - prev.x, e.screenY - prev.y];
}

/** Tests: the grab and "is this the desktop app" without Tauri, and a clean slate. */
export function _resetCaptureForTest(opts: { grab?: NativeGrab; desktop?: boolean; warp?: CursorWarp } = {}): void {
  clearTimer();
  hideCursor(null);
  grabImpl = opts.grab ?? appGrab;
  desktopFn = opts.desktop === undefined ? grabHere : () => !!opts.desktop;
  state = { kind: "none", el: null, failed: false, engaged: null };
  pending = null;
  grabOn = false;
  grabChain = Promise.resolve();
  lastScreen = null;
  subs.clear();
  listening = false;
  endReason = "none";
  keepsKeys = null;
  warp = null;
  warpOff = false;
  putBack = 0;
  warpImpl = opts.warp ?? tauriWarp;
  canWarp = opts.warp ? () => true : warpHere;
}

/** Tests: waits for queued grab calls. */
export function _grabSettled(): Promise<void> {
  return grabChain;
}
