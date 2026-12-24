// The one notice for a PS5 that comes back from rest mode or a restart without its helper
// (lib/helperGoneNotice says when). Reads the status poller's store only: nothing is asked of the
// console, and nothing is sent. Its button is the Update helper / Resend helper send, with the same
// questions first (layout/HelperUpdatePrompt owns them).

import { hostOf } from "../lib/addr";
import { helperGoneStep, NEVER_UP, type HelperGoneRecord } from "../lib/helperGoneNotice";
import { isTauriEnv } from "../lib/tauriEnv";
import { trStatic } from "../lib/trStatic";
import { useConnectionStore } from "./connection";
import { consoleSettingsFor } from "./consoleSettings";
import { helperSendFor, useHelperSendStore } from "./helperSend";
import { silenceHeld } from "./helperSilence";
import { isHelperStopped } from "./helperStopped";
import { requestHelperUpdate } from "./helperUpdatePrompt";
import { withConsolePrefix } from "./roster";
import { useToastStore } from "./toasts";

const records = new Map<string, HelperGoneRecord>();
/** The notice on screen for a console: it goes when its helper answers. */
const shown = new Map<string, string>();

/** Long enough to be read and pressed; Home keeps saying it afterwards. */
const NOTICE_MS = 20_000;

/** Whether this app sends the helper to `host` by itself after it was away: only where the person
 *  switched that on, and only the desktop and phone apps do it. */
function comesBack(host: string, away: HelperGoneRecord["away"]): boolean {
  if (!isTauriEnv()) return false;
  const s = consoleSettingsFor(host);
  return s.reconnect_after_rest || (s.auto_bring_up && away === "off");
}

/** Looks at every console the poller knows, once per change of the store. */
export function evaluateHelperGone(now = Date.now()): void {
  const send = useHelperSendStore.getState();
  for (const [key, rt] of Object.entries(useConnectionStore.getState().runtimeByHost)) {
    if (key === "_") continue;
    const r = records.get(key) ?? NEVER_UP;
    const { record, tell } = helperGoneStep(r, {
      status: rt.payloadStatus,
      power: rt.power,
      loader: rt.loader,
      stopped: isHelperStopped(key),
      // A console that went silent right after a send has its own notice, and no offer to send.
      sending: helperSendFor(send, key) !== null || silenceHeld(key),
      comesBack: comesBack(key, r.away),
      now,
    });
    records.set(key, record);
    if (rt.payloadStatus === "up") {
      const id = shown.get(key);
      if (id) useToastStore.getState().dismiss(id);
      shown.delete(key);
    }
    if (!tell) continue;
    const id = useToastStore.getState().push({
      tone: "info",
      message: withConsolePrefix(
        key,
        trStatic("helper_gone_notice", "The PS5 is back on, but its helper isn't running. Send it when you want to use the PS5 here."),
      ),
      duration: NOTICE_MS,
      action: {
        label: trStatic("drive_send_helper", "Send helper"),
        onClick: () => requestHelperUpdate(hostOf(key) || key),
      },
    });
    shown.set(key, id);
  }
}

let watchers = 0;
let stop: (() => void) | null = null;

/** Watches the status poller while at least one caller holds it. Returns the release. */
export function startHelperGoneWatch(): () => void {
  watchers += 1;
  if (watchers === 1) {
    evaluateHelperGone();
    stop = useConnectionStore.subscribe((s, p) => {
      if (s.runtimeByHost !== p.runtimeByHost) evaluateHelperGone();
    });
  }
  let released = false;
  return () => {
    if (released) return;
    released = true;
    watchers -= 1;
    if (watchers === 0) {
      stop?.();
      stop = null;
    }
  };
}

/** Test seam. */
export function resetHelperGone(): void {
  records.clear();
  shown.clear();
}
