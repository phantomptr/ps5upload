// A mouse connected to the phone, in the Android app (MainActivity, step 9 of
// scripts/release/android-postinit-patch.sh): while the touchpad is on screen the app holds the
// pointer, so the mouse has no cursor to run into the edge of the screen, and its movement comes
// here. Without the bridge (a browser, an older app) the page reads the mouse itself.

import { mouseButtons, type MouseSink } from "./hardwareKbm";

interface MouseBridge {
  setActive(active: boolean): void;
}

/** One event: movement, the buttons held (MouseEvent.buttons), wheel notches (up and right
 *  positive), or a key the app took for Android's own (Esc). */
export interface NativeMouse {
  dx?: number;
  dy?: number;
  b?: number;
  v?: number;
  h?: number;
  key?: string;
  down?: boolean;
}

type Win = { PS5UploadMouse?: MouseBridge; __ps5uMouse?: (m: NativeMouse) => void };

/** WheelEvent pixels in a notch (kbmInput.ts wheelNotches). */
const NOTCH_PX = 100;

/** The app's mouse goes to `sink` (and Esc to `key`) until the returned stop. */
export function takeAndroidMouse(sink: MouseSink, key: (code: string, down: boolean) => void): { letGo: () => void; stop: () => void } {
  const none = { letGo: () => {}, stop: () => {} };
  if (typeof window === "undefined") return none;
  const w = window as unknown as Win;
  if (!w.PS5UploadMouse) return none;
  const buttons = mouseButtons(sink);
  const receive = (m: NativeMouse) => {
    if (m.key) return key(m.key, !!m.down);
    if (m.dx || m.dy) sink.move(m.dx ?? 0, m.dy ?? 0);
    if (m.b !== undefined) buttons.set(m.b);
    if (m.v || m.h) sink.scroll(-(m.v ?? 0) * NOTCH_PX, (m.h ?? 0) * NOTCH_PX);
  };
  const tell = (on: boolean) => {
    try {
      w.PS5UploadMouse?.setActive(on);
    } catch {
      // A bridge that throws is treated like one that is absent.
    }
  };
  w.__ps5uMouse = receive;
  tell(true);
  return {
    letGo: () => buttons.set(0),
    stop: () => {
      buttons.set(0);
      // Another surface may have taken it meanwhile.
      if (w.__ps5uMouse !== receive) return;
      delete w.__ps5uMouse;
      tell(false);
    },
  };
}
