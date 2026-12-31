import { useSyncExternalStore } from "react";

import { usbPadHeld } from "../../lib/padUsb";
import type { RpPrefs } from "../../state/remotePlay";
import { useTouchFirst } from "./TouchControls";

function onControllers(changed: () => void): () => void {
  window.addEventListener("gamepadconnected", changed);
  window.addEventListener("gamepaddisconnected", changed);
  return () => {
    window.removeEventListener("gamepadconnected", changed);
    window.removeEventListener("gamepaddisconnected", changed);
  };
}

/** Whether the on-screen controller shows (`useTouchFirst`), knowing the controller the Android app
 *  has on USB too: the browser lists none then. Apart from TouchControls.tsx, which the guest's and
 *  the phone's pages carry. */
export function useTouchFirstHere(mode: RpPrefs["touchControls"]): boolean {
  const first = useTouchFirst(mode);
  const usb = useSyncExternalStore(onControllers, usbPadHeld, () => false);
  return first && (mode === "on" || !usb);
}
