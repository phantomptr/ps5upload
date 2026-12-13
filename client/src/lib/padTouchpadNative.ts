// The desktop app's own touchpad reader (src-tauri commands/pad_touchpad.rs), behind
// lib/padTouchpad.ts. In a file of its own: it calls the app, which the guest's and the phone's
// pages (built from padTouchpad.ts) have none of. Imported for its effect by what plays in the app.

import { listen } from "@tauri-apps/api/event";

import { invoke } from "./invokeLogged";
import type { MotionReading } from "./motion";
import { applyNativeMotion, applyNativeTouch, nativeTouchStopped, setNativeTouchpadReader, setPadTouchpadLimited } from "./padTouchpad";
import { isMobile } from "./platform";
import { isTauriEnv, safeUnlisten } from "./tauriEnv";

/** What the app was last told; null before the first call, so the off sent at start-up always
 *  reaches it (a reader left running by a page reloaded mid-stream is stopped). */
let told: boolean | null = null;
const unlisten: Array<() => unknown> = [];
let chain: Promise<unknown> = Promise.resolve();

function read(on: boolean): void {
  if (on === told) return;
  told = on;
  chain = chain.then(async () => {
    try {
      if (on) {
        if (!unlisten.length) {
          unlisten.push(
            await listen<{ touch?: [number, number] | null; click?: boolean; ps?: boolean }>("pad-touchpad", (e) => applyNativeTouch(e.payload)),
          );
          unlisten.push(await listen<MotionReading | null>("pad-motion", (e) => applyNativeMotion(e.payload ?? null)));
          unlisten.push(await listen<boolean>("pad-touchpad-limited", (e) => setPadTouchpadLimited(!!e.payload)));
        }
        await invoke("pad_touchpad_set", { on: true });
      } else {
        await invoke("pad_touchpad_set", { on: false });
        for (const u of unlisten.splice(0)) safeUnlisten(u as Parameters<typeof safeUnlisten>[0]);
        nativeTouchStopped();
      }
    } catch {
      // Best effort: the rest of the controller plays the same without it.
    }
  });
}

if (isTauriEnv() && !isMobile()) setNativeTouchpadReader(read);
