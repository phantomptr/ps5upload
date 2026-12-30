// The way out of the stream's capture, whatever happens to the picture's keyboard focus.
//
// The picture reads the release keys itself (useNativeKbm.ts: Ctrl+Alt; StreamPanel.tsx: Esc
// held), but only for keys that reach it. A Windows report had the mouse held by the picture
// while no key reached it at all (WASD did nothing, Ctrl+Alt and Esc did nothing): the mouse
// came back only when the PS5 was turned off and the stream ended. So while the mouse is
// captured, this also:
//   - reads the release keys page-wide, for keys that went anywhere but the picture: the
//     release shortcut, or Esc held ESC_SAFETY_MS;
//   - checks every TICK_MS that the window still has the focus and the picture the keys (it is
//     given them back once; if it cannot take them, the capture ends);
//   - in the desktop app, tells the app's native side (commands/capture_guard.rs), which reads
//     Ctrl+Alt and Esc from the system on Windows (no page involved), frees the cursor if this
//     page stops beating, and minimizes the window if this page does not let go after that;
//   - has the native side take Esc before the web view does while the stream fills the screen
//     (Windows; keepEscForPicture): the web view ends the pointer lock on every Esc it sees. The
//     key comes back as an event and goes to the picture like any other;
//   - logs every start and end with the reason, so a report shows what happened.
// Ending the capture always goes through releaseCapture, which ends the "engaged" state; the
// stream lets go of every key and button it holds on the PS5 when that happens (useNativeKbm).
//
// All of it goes on while the web view has taken the lock and the picture keeps the keyboard and
// the mouse (CaptureState.taken, #1414): nothing is captured then, yet the cursor is hidden and
// kept in the picture, so the way out is needed just the same. Only Esc is left to the web view
// meanwhile: there is no lock for it to end.

import { ChordDetector, DEFAULT_SHORTCUTS, matchesKey, type Shortcut } from "./kbmShortcuts";
import {
  captureEndReason,
  captureState,
  cursorPutBack,
  releaseCapture,
  subscribeCapture,
  type CaptureState,
} from "./pointerCapture";

/** Esc held this long, with the keys not on the picture, ends the capture. */
export const ESC_SAFETY_MS = 1500;
/** How often focus is checked and the native side hears from the page. */
export const TICK_MS = 200;

export type SafetyReason = "release_keys" | "esc_held" | "window_lost_focus" | "keys_not_on_picture";

type KeyLike = Pick<KeyboardEvent, "code" | "ctrlKey" | "altKey" | "shiftKey" | "metaKey"> & { repeat?: boolean };

/** The decisions, without the page: fed key events and focus checks, says when to give back. */
export class CaptureSafety {
  private chord: ChordDetector;
  private escAt: number | null = null;

  constructor(private shortcut: () => Shortcut = () => DEFAULT_SHORTCUTS.release) {
    this.chord = new ChordDetector(shortcut());
  }

  /** A new capture: nothing carried over from the last one. */
  reset(): void {
    this.chord.setTarget(this.shortcut());
    this.chord.reset();
    this.escAt = null;
  }

  /** A key event anywhere in the page. `onPicture`: it reached the picture, whose own handler
   *  reads the release keys (and its Esc-hold setting); only the rest are read here. */
  key(e: KeyLike, down: boolean, onPicture: boolean, now: number): SafetyReason | null {
    if (onPicture) {
      // The picture has the keys: start over, so half a chord there and half here is nothing.
      this.chord.reset();
      this.escAt = null;
      return null;
    }
    const s = this.shortcut();
    this.chord.setTarget(s);
    if (e.code === "Escape") {
      if (!down) this.escAt = null;
      else if (!e.repeat && this.escAt === null) this.escAt = now;
    }
    if (down && matchesKey(s, e)) return "release_keys";
    if (e.repeat) return null;
    return this.chord.key(e.code, down) ? "release_keys" : null;
  }

  /** The periodic check. `windowFocused`: the page has the system's focus; `pictureFocused`:
   *  the picture has the keys (after being given them back once, if it had lost them). */
  tick(now: number, f: { windowFocused: boolean; pictureFocused: boolean }): SafetyReason | null {
    if (!f.windowFocused) return "window_lost_focus";
    if (this.escAt !== null && now - this.escAt >= ESC_SAFETY_MS) {
      this.escAt = null;
      return "esc_held";
    }
    if (!f.pictureFocused) return "keys_not_on_picture";
    return null;
  }
}

/** The native side's part (the desktop app); replaceable in tests. */
export interface NativeGuard {
  set: (id: number, on: boolean, escHold: boolean, keepEsc: boolean) => void;
  onRelease: (fn: (reason: string) => void) => void;
  /** An Esc the native side took from the web view: down (also its repeats) and up. */
  onEsc?: (fn: (key: { down: boolean; repeat: boolean }) => void) => void;
}

function inDesktopApp(): boolean {
  if (typeof window === "undefined") return false;
  const w = window as unknown as { __TAURI_INTERNALS__?: unknown };
  if (!w.__TAURI_INTERNALS__) return false;
  const ua = typeof navigator !== "undefined" ? navigator.userAgent || "" : "";
  return !/android|iphone|ipad|ipod/i.test(ua);
}

const tauriGuard: NativeGuard = {
  // Straight to the native side, not through the logged invoke: this runs every TICK_MS.
  set: (id, on, escHold, keepEsc) => {
    void import("@tauri-apps/api/core")
      .then(({ invoke }) => invoke("capture_guard_set", { id, on, escHold, keepEsc }))
      .catch(() => {});
  },
  onRelease: (fn) => {
    void import("@tauri-apps/api/event")
      .then(({ listen }) => listen<string>("capture-guard-release", (e) => fn(String(e.payload))))
      .catch(() => {});
  },
  onEsc: (fn) => {
    void import("@tauri-apps/api/event")
      .then(({ listen }) => listen<{ down: boolean; repeat: boolean }>("capture-guard-esc", (e) => fn(e.payload)))
      .catch(() => {});
  },
};

/** The stream fills the screen: Esc is the picture's, not the web view's. */
let keepEsc = false;
let keepEscChanged: (() => void) | null = null;
export function keepEscForPicture(on: boolean): void {
  if (keepEsc === on) return;
  keepEsc = on;
  keepEscChanged?.();
}

export interface SafetyDeps {
  /** The release shortcut (Settings › Controls). */
  shortcut: () => Shortcut;
  /** Esc held gives the keyboard and mouse back (Settings › Controls). */
  escHold: () => boolean;
  log: (message: string) => void;
  native?: NativeGuard | null;
}

let installed: (() => void) | null = null;

/** Watched: the mouse is captured, or its lock was taken and the picture keeps it all the same. */
const watched = (s: CaptureState) => s.kind !== "none" || !!s.taken;
/** The picture that is watched. */
const pictureOf = (s: CaptureState) => s.el ?? (s.taken ? s.engaged : null);
/** How the picture has the mouse, as the log says it. */
const howHeld = (s: CaptureState) =>
  s.kind === "lock" ? "pointer lock" : s.kind === "grab" ? "window grab" : "pointer lock taken by the web view";
/** What the app did about the cursor while the lock was taken, for the log. */
const putBackNote = () => {
  const n = cursorPutBack();
  return n ? `; the cursor was put back in the middle ${n} times` : "";
};

/** Watches every capture from now on. Idempotent; returns the undo (tests). */
export function installCaptureSafety(deps: SafetyDeps): () => void {
  if (installed) return installed;
  if (typeof window === "undefined" || typeof document === "undefined") return () => {};
  const native = deps.native === undefined ? (inDesktopApp() ? tauriGuard : null) : deps.native;
  const safety = new CaptureSafety(deps.shortcut);
  let held = false;
  let id = 0;
  let timer: ReturnType<typeof setInterval> | null = null;
  /** The picture was given the keys back once in this capture. */
  let refocused = false;
  /** The picture of this capture, or of the last one: where an Esc taken natively goes. */
  let escTo: Element | null = null;
  /** The web view has taken this capture's lock (CaptureState.taken). */
  let taken = false;

  const end = (reason: string) => {
    deps.log(`capture safety: giving the keyboard and mouse back (${reason})`);
    releaseCapture(reason);
  };
  const onPicture = (e: Event) => {
    const el = pictureOf(captureState());
    return !!el && !!e.target && el.contains(e.target as Node);
  };
  const onKeyEvent = (e: KeyboardEvent, down: boolean) => {
    if (!held) return;
    const r = safety.key(e, down, onPicture(e), performance.now());
    if (r) {
      e.preventDefault();
      e.stopPropagation();
      end(r);
    }
  };
  const keydown = (e: KeyboardEvent) => onKeyEvent(e, true);
  const keyup = (e: KeyboardEvent) => onKeyEvent(e, false);
  const tick = () => {
    if (!held) return;
    const el = pictureOf(captureState());
    const has = () => !!el && !!document.activeElement && el.contains(document.activeElement);
    let pictureFocused = has();
    if (!pictureFocused && el && !refocused) {
      refocused = true;
      (el as HTMLElement).focus?.({ preventScroll: true });
      pictureFocused = has();
      if (pictureFocused) deps.log("capture safety: the keys had left the picture; given back to it");
    }
    const r = safety.tick(performance.now(), { windowFocused: document.hasFocus(), pictureFocused });
    if (r) return end(r);
    beat();
  };
  // Esc is kept from the web view only while there is a lock for it to end.
  const beat = () => native?.set(id, true, deps.escHold(), keepEsc && captureState().kind !== "none");

  const start = () => {
    held = true;
    id += 1;
    refocused = false;
    safety.reset();
    const s = captureState();
    taken = !!s.taken;
    deps.log(`capture start (${howHeld(s)})`);
    window.addEventListener("keydown", keydown, true);
    window.addEventListener("keyup", keyup, true);
    timer = setInterval(tick, TICK_MS);
    escTo = pictureOf(s);
    beat();
  };
  const stop = () => {
    held = false;
    if (timer !== null) clearInterval(timer);
    timer = null;
    window.removeEventListener("keydown", keydown, true);
    window.removeEventListener("keyup", keyup, true);
    native?.set(id, false, deps.escHold(), false);
    deps.log(`capture end (${captureEndReason()})${taken ? putBackNote() : ""}`);
    taken = false;
  };
  /** Within one capture: the web view took the lock, or the lock is back. Said in the log, and to
   *  the native side at once (whether Esc is kept from the web view). */
  const changed = () => {
    const s = captureState();
    if (!!s.taken === taken) return;
    taken = !!s.taken;
    deps.log(
      taken
        ? "capture: the web view ended the pointer lock; the picture keeps the keyboard and mouse"
        : `capture: captured again (${howHeld(s)})${putBackNote()}`,
    );
    escTo = pictureOf(s) ?? escTo;
    beat();
  };

  // The native side waits for this page to say it let go (stop() below); a page that does not
  // answer has its window minimized, the one way out of a lock no page will leave. Already let
  // go: say so again, so a release that crossed the page's own is not taken as unanswered.
  native?.onRelease((reason) => {
    if (!held) {
      native.set(id, false, deps.escHold(), false);
      return;
    }
    end(`native_${reason}`);
  });
  // To the picture that had the capture, also when it ended meanwhile: a key-up that went nowhere
  // would leave Esc held there.
  native?.onEsc?.(({ down, repeat }) => {
    escTo?.dispatchEvent(
      new KeyboardEvent(down ? "keydown" : "keyup", { key: "Escape", code: "Escape", repeat, bubbles: true, cancelable: true }),
    );
  });
  keepEscChanged = () => {
    if (held) beat();
  };
  const unsub = subscribeCapture(() => {
    const now = watched(captureState());
    if (now && !held) start();
    else if (!now && held) stop();
    else if (held) changed();
  });
  if (watched(captureState())) start();
  installed = () => {
    unsub();
    if (held) stop();
    keepEscChanged = null;
    installed = null;
  };
  return installed;
}
