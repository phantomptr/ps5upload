// Play's picture in picture, Keep the picture's shape: resizing the desktop app's
// picture-in-picture window snaps it to the stream's shape once the resize ends, so the picture
// fills it with no black bars (on by default). Saved with the other Play settings
// (prefs.pipKeepShape); the shell does the snapping and remembers the window's place
// (src-tauri/src/pip_place.rs).

import { useRemotePlayStore } from "../state/remotePlay";
import { invoke } from "./invokeLogged";
import { isTauriEnv } from "./tauriEnv";

const WIDE = 16 / 9;

/** The shape to send: the stream's (width / height) when it is a sensible one, else 16:9. */
export function pipShape(shape: number | null | undefined): number {
  return typeof shape === "number" && Number.isFinite(shape) && shape >= 0.25 && shape <= 4 ? shape : WIDE;
}

/** The stream's shape now (16:9 with no stream). */
export function streamShape(): number {
  return pipShape(useRemotePlayStore.getState().stream?.pictureShape);
}

/** Tell the desktop app the saved choice and the stream's shape (when a window opens, when the
 *  choice changes, when the stream's shape changes). */
export async function applyPipShape(
  keep = useRemotePlayStore.getState().prefs.pipKeepShape,
  shape = streamShape(),
): Promise<void> {
  if (!isTauriEnv()) return;
  try {
    await invoke("pip_set_shape", { keep, shape: pipShape(shape) });
  } catch (e) {
    console.warn("[pip] keep the picture's shape could not be changed:", e);
  }
}

/** The button: flip Keep the picture's shape, save it, and apply it to the open window. */
export function togglePipKeepShape(): Promise<void> {
  const keep = !useRemotePlayStore.getState().prefs.pipKeepShape;
  useRemotePlayStore.getState().setPrefs({ pipKeepShape: keep });
  return applyPipShape(keep);
}

/** Calls `send` with the stream's shape whenever it differs from the last one sent (checked by
 *  the caller now and then). */
export function shapeWatcher(send: (shape: number) => void): (shape: number) => void {
  let last: number | null = null;
  return (shape) => {
    const s = pipShape(shape);
    if (last !== null && Math.abs(s - last) < 0.001) return;
    last = s;
    send(s);
  };
}
