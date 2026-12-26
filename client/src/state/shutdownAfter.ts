// "Shut down this computer when everything is done" (#1368): switched on in the convert queue for
// this one time, never kept. Everything means the convert queue, the consoles' queues and every
// task here, and whatever else the engine does, whoever started it (api/atWork.ts): while one of
// them runs, waits, or is paused, the computer stays on.

import { create } from "zustand";

import { engineAtWork } from "../api/atWork";
import { invoke } from "../lib/invokeLogged";
import { sendOsNotification } from "../lib/osNotify";
import { isMobile } from "../lib/platform";
import { isTauriEnv } from "../lib/tauriEnv";
import { useConvertQueue } from "./convertQueue";
import { trStatic } from "../lib/trStatic";
import { log } from "./logs";
import { isActivatable, useTaskStore } from "./tasks";
import { useUploadQueueStore } from "./uploadQueue";

/** Nothing may have run for this long: between two jobs there is a moment without any. */
export const QUIET_S = 15;
/** The countdown on screen, in which it can be stopped. */
export const COUNTDOWN_S = 60;

interface ShutdownAfterState {
  armed: boolean;
  /** Seconds left on screen; null while there is still something to do. */
  left: number | null;
  error: string | null;
  arm: (on: boolean) => void;
  now: () => void;
}

/** Only the desktop app can turn its computer off. */
export function canShutDown(): boolean {
  return isTauriEnv() && !isMobile();
}

export function workLeft(): boolean {
  const c = useConvertQueue.getState();
  if (c.running || c.armed || c.items.some((i) => i.status === "pending" || i.status === "running" || i.status === "installing"))
    return true;
  const u = useUploadQueueStore.getState();
  if (u.running || u.items.some((i) => i.status === "pending" || i.status === "running")) return true;
  return useTaskStore.getState().tasks.some((t) => isActivatable(t.status));
}

/** macOS answers "Not authorized to send Apple events" (-1743) when the app may not do it. */
function whyNot(e: unknown): string {
  const said = e instanceof Error ? e.message : String(e);
  return /-1743|not authori[sz]ed/i.test(said)
    ? trStatic(
        "shutdown_after_mac",
        "macOS doesn't let PS5Upload do that. Allow it under System Settings › Privacy & Security › Automation, then turn this on again.",
      )
    : said;
}

let timer: ReturnType<typeof setInterval> | undefined;
let quiet = 0;
let asking = false;

export const useShutdownAfter = create<ShutdownAfterState>((set, get) => {
  const stop = () => {
    clearInterval(timer);
    timer = undefined;
    quiet = 0;
    asking = false;
  };
  const startOver = () => {
    quiet = 0;
    if (get().left !== null) set({ left: null });
  };
  /** `then` when the engine has nothing to do either; the wait starts over when it has. */
  const whenEngineIsIdle = (then: () => void) => {
    if (asking) return;
    asking = true;
    const mine = timer;
    void engineAtWork().then((busy) => {
      // Cancelled, or switched on anew, meanwhile.
      if (timer !== mine || !timer) return;
      asking = false;
      if (busy || workLeft()) startOver();
      else then();
    });
  };
  const tick = () => {
    if (workLeft()) return startOver();
    const { left } = get();
    if (left === null) {
      if (++quiet >= QUIET_S)
        whenEngineIsIdle(() => {
          set({ left: COUNTDOWN_S });
          // Seen also when the window is in the tray, minimised or behind others.
          void invoke("computer_shutdown_soon").catch(() => {});
          void sendOsNotification(
            "warning",
            trStatic("shutdown_after_title", "Everything is done"),
            trStatic(
              "shutdown_after_body",
              "This computer shuts down in {s} seconds. Save what you have open, or cancel.",
              { s: COUNTDOWN_S },
            ),
          );
        });
    } else if (left <= 1) whenEngineIsIdle(() => get().now());
    else set({ left: left - 1 });
  };
  return {
    armed: false,
    left: null,
    error: null,
    arm: (on) => {
      stop();
      set({ armed: on, left: null, error: null });
      if (!on) return;
      timer = setInterval(tick, 1000);
      // A Mac asks once whether the app may do this. Now, while someone is there to answer.
      const mine = timer;
      void invoke("computer_shutdown_allowed").catch((e: unknown) => {
        if (timer !== mine) return;
        stop();
        set({ armed: false, left: null, error: whyNot(e) });
      });
    },
    now: () => {
      stop();
      set({ armed: false, left: null });
      log.info("app", "everything is done: shutting this computer down, as asked");
      void invoke("computer_shutdown").catch((e: unknown) => {
        const error = whyNot(e);
        log.warn("app", `this computer was not shut down: ${error}`);
        set({ error });
      });
    },
  };
});
