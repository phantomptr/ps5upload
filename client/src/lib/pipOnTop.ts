// Play's picture in picture, Keep on top: whether the desktop app's picture-in-picture window
// stays above other windows (on by default). Saved with the other Play settings (prefs.pipOnTop);
// the shell applies it (src-tauri/src/pip_window.rs pip_set_on_top). A browser's Document
// Picture-in-Picture and Android's system picture in picture are always on top: no switch there.

import { useRemotePlayStore } from "../state/remotePlay";
import { invoke } from "./invokeLogged";
import { isTauriEnv } from "./tauriEnv";

/** Tell the desktop app the saved choice (before a window opens, and after, for that window). */
export async function applyPipOnTop(on = useRemotePlayStore.getState().prefs.pipOnTop): Promise<void> {
  if (!isTauriEnv()) return;
  try {
    await invoke("pip_set_on_top", { on });
  } catch (e) {
    console.warn("[pip] keep on top could not be changed:", e);
  }
}

/** The pin button: flip Keep on top, save it, and apply it to the open window. */
export function togglePipOnTop(): Promise<void> {
  const on = !useRemotePlayStore.getState().prefs.pipOnTop;
  useRemotePlayStore.getState().setPrefs({ pipOnTop: on });
  return applyPipOnTop(on);
}
