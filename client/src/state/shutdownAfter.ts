// "Shut down this computer when everything is done" (#1368): switched on in the convert queue for
// this one time, never kept. Everything means the convert queue, the consoles' queues and every
// task: while one of them runs, waits, or is paused, the computer stays on.

import { create } from "zustand";

import { invoke } from "../lib/invokeLogged";
import { isMobile } from "../lib/platform";
import { isTauriEnv } from "../lib/tauriEnv";
import { useConvertQueue } from "./convertQueue";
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

let timer: ReturnType<typeof setInterval> | undefined;
let quiet = 0;

export const useShutdownAfter = create<ShutdownAfterState>((set, get) => {
  const stop = () => {
    clearInterval(timer);
    timer = undefined;
    quiet = 0;
  };
  const tick = () => {
    if (workLeft()) {
      quiet = 0;
      if (get().left !== null) set({ left: null });
      return;
    }
    const { left } = get();
    if (left === null) {
      if (++quiet >= QUIET_S) set({ left: COUNTDOWN_S });
    } else if (left <= 1) get().now();
    else set({ left: left - 1 });
  };
  return {
    armed: false,
    left: null,
    error: null,
    arm: (on) => {
      stop();
      set({ armed: on, left: null, error: null });
      if (on) timer = setInterval(tick, 1000);
    },
    now: () => {
      stop();
      set({ armed: false, left: null });
      log.info("app", "everything is done: shutting this computer down, as asked");
      void invoke("computer_shutdown").catch((e: unknown) => {
        const error = e instanceof Error ? e.message : String(e);
        log.warn("app", `this computer was not shut down: ${error}`);
        set({ error });
      });
    },
  };
});
