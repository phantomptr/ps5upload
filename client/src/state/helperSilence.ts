// "The PS5 stopped answering right after the helper was sent" (#1006, #1016).
//
// The engine watches the status checks after every helper send, and when the console stops
// answering at all within about a minute it records a `helper_send_silence` event (engine
// helper_silence.rs) and holds unattended sends to that console for 30 minutes or until a person
// sends one that goes through. This reads that record for every console the status poller knows
// (an engine-local read: the console is not asked), tells the person once (a bell entry and a
// toast), feeds the Connection screen's notice, and tells this app's own automatic sends to hold
// back (`silenceHeld`).

import { create } from "zustand";

import { hostOf } from "../lib/addr";
import { trStatic } from "../lib/trStatic";
import { useConnectionStore } from "./connection";
import { getEngineUrl } from "./engine";
import { log } from "./logs";
import { pushNotification } from "./notifications";
import { withConsolePrefix } from "./roster";
import { useToastStore } from "./toasts";

/** The engine's record (GET /api/ps5/helper-silence). */
export interface HelperSilence {
  at_unix_ms: number;
  helper_from: string | null;
  helper_to: string | null;
  sent_by: string;
  seconds_after_send: number;
}

export interface SilenceView {
  silence: HelperSilence;
  /** Something on the console answered since. */
  answeredSince: boolean;
  /** Unattended helper sends to this console are held. */
  held: boolean;
}

interface StoreState {
  /** By console key (`hostOf`). */
  byHost: Record<string, SilenceView>;
  /** Notices the person closed, by console key: the record's time. */
  dismissed: Record<string, number>;
}

export const useHelperSilenceStore = create<StoreState>(() => ({ byHost: {}, dismissed: {} }));

const keyOf = (host: string) => hostOf(host.trim()).toLowerCase() || host.trim().toLowerCase();

/** Reads the engine's answer; null for nothing to say (or an engine from before the route). */
export function readSilence(json: unknown): SilenceView | null {
  if (!json || typeof json !== "object") return null;
  const o = json as Record<string, unknown>;
  const s = o.silence;
  if (!s || typeof s !== "object") return null;
  const r = s as Record<string, unknown>;
  if (typeof r.at_unix_ms !== "number") return null;
  const str = (v: unknown) => (typeof v === "string" && v ? v : null);
  return {
    silence: {
      at_unix_ms: r.at_unix_ms,
      helper_from: str(r.helper_from),
      helper_to: str(r.helper_to),
      sent_by: str(r.sent_by) ?? "by_hand",
      seconds_after_send: typeof r.seconds_after_send === "number" ? r.seconds_after_send : 0,
    },
    answeredSince: o.answered_since === true,
    held: o.held === true,
  };
}

/** Whether this app must not send the helper to `host` by itself now (nor offer to). */
export function silenceHeld(host: string): boolean {
  return useHelperSilenceStore.getState().byHost[keyOf(host)]?.held === true;
}

/** The Connection screen's notice for `host`, or null. */
export function silenceNoticeFor(s: StoreState, host: string): SilenceView | null {
  const key = keyOf(host);
  const v = s.byHost[key];
  if (!v || v.answeredSince) return null;
  if (s.dismissed[key] === v.silence.at_unix_ms) return null;
  return v;
}

export function dismissSilenceNotice(host: string): void {
  const key = keyOf(host);
  const v = useHelperSilenceStore.getState().byHost[key];
  if (!v) return;
  useHelperSilenceStore.setState((s) => ({ dismissed: { ...s.dismissed, [key]: v.silence.at_unix_ms } }));
}

/** Records already told about (by console key: the record's time). */
const told = new Map<string, number>();

/** Takes one console's answer: stores it, and tells the person about a new record once. */
export function applySilence(host: string, view: SilenceView | null): void {
  const key = keyOf(host);
  const cur = useHelperSilenceStore.getState().byHost[key] ?? null;
  if (view === null) {
    if (!cur) return;
    useHelperSilenceStore.setState((s) => {
      const byHost = { ...s.byHost };
      delete byHost[key];
      return { byHost };
    });
    return;
  }
  if (
    !cur ||
    cur.silence.at_unix_ms !== view.silence.at_unix_ms ||
    cur.answeredSince !== view.answeredSince ||
    cur.held !== view.held
  ) {
    useHelperSilenceStore.setState((s) => ({ byHost: { ...s.byHost, [key]: view } }));
  }
  if (told.get(key) === view.silence.at_unix_ms || view.answeredSince) return;
  told.set(key, view.silence.at_unix_ms);
  const title = withConsolePrefix(
    key,
    trStatic("helper_silence_title", "The PS5 stopped answering right after the helper was sent"),
  );
  const body = trStatic(
    "helper_silence_body",
    "Restart the PS5, run the jailbreak, then send the helper again. If it happens again, send a bug report.",
  );
  pushNotification("warning", title, { body, link: "/connection" });
  useToastStore.getState().push({ tone: "warn", message: `${title}. ${body}` });
  log.warn(
    "payload",
    `${key} stopped answering ${view.silence.seconds_after_send}s after a helper send (helper ${view.silence.helper_from ?? "?"} -> ${view.silence.helper_to ?? "?"}); the helper is not sent by itself there for now`,
  );
}

/** How often each known console's record is read (engine-local, cheap). */
export const SILENCE_POLL_MS = 10_000;

async function fetchSilence(host: string): Promise<SilenceView | null | undefined> {
  try {
    const r = await fetch(`${getEngineUrl()}/api/ps5/helper-silence?addr=${encodeURIComponent(host)}`, {
      signal: AbortSignal.timeout(5_000),
    });
    if (!r.ok) return undefined; // an engine without the route: nothing known
    return readSilence(await r.json());
  } catch {
    return undefined;
  }
}

/** Reads every console the status poller knows, once. */
export async function pollSilences(fetcher = fetchSilence): Promise<void> {
  const hosts = Object.keys(useConnectionStore.getState().runtimeByHost).filter((k) => k !== "_");
  await Promise.all(
    hosts.map(async (h) => {
      const v = await fetcher(h);
      if (v !== undefined) applySilence(h, v);
    }),
  );
}

let watchers = 0;
let timer: ReturnType<typeof setInterval> | null = null;

/** Keeps the records read while at least one caller holds it. Returns the release. */
export function startHelperSilenceWatch(): () => void {
  watchers += 1;
  if (watchers === 1) {
    void pollSilences();
    timer = setInterval(() => void pollSilences(), SILENCE_POLL_MS);
  }
  let released = false;
  return () => {
    if (released) return;
    released = true;
    watchers -= 1;
    if (watchers === 0 && timer) {
      clearInterval(timer);
      timer = null;
    }
  };
}

/** Test seam. */
export function resetHelperSilence(): void {
  told.clear();
  useHelperSilenceStore.setState({ byHost: {}, dismissed: {} });
}
