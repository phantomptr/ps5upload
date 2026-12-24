/**
 * "Your PS5 is awake, but the helper isn't running": when to say it, as a pure function (the
 * runtime is state/helperGoneNotice.ts).
 *
 * The app sends no helper by itself unless Reconnect automatically is on for that PS5, so a PS5
 * that comes back from rest mode or a restart says so once, with Send helper. The console's own
 * state (lib/consoleNext) keeps saying it on Home and on its card.
 */

import type { LoaderState } from "../api/ps5";
import type { HostPower } from "./consolePower";

/** With no loader seen, this long after it is back: right after a start the jailbreak is still to
 *  come, and there is nothing to press yet. */
export const NO_LOADER_WAIT_MS = 3 * 60_000;

export interface HelperGoneRecord {
  /** Its helper answered this app since the app started. */
  wasUp: boolean;
  /** It was seen asleep, or off, since then. */
  away: "rest" | "off" | null;
  /** When it was first seen on again after that. */
  backAt: number | null;
  /** Said for this time already. */
  told: boolean;
}

export const NEVER_UP: HelperGoneRecord = { wasUp: false, away: null, backAt: null, told: false };

export interface HelperGoneInput {
  status: "up" | "down" | "unknown";
  power: HostPower;
  loader: LoaderState | null;
  /** The person turned this helper off. */
  stopped: boolean;
  /** A helper send to it runs, or one is held back with its own words on screen. */
  sending: boolean;
  /** This app brings it back by itself (the person switched that on). */
  comesBack: boolean;
  now: number;
}

export function helperGoneStep(r: HelperGoneRecord, i: HelperGoneInput): { record: HelperGoneRecord; tell: boolean } {
  if (i.status === "up") return { record: { ...NEVER_UP, wasUp: true }, tell: false };
  if (!r.wasUp || r.told || i.status === "unknown") return { record: r, tell: false };
  if (i.power === "rest" || i.power === "unreachable") {
    return { record: { ...r, away: i.power === "rest" ? "rest" : "off", backAt: null }, tell: false };
  }
  if (!r.away || i.power !== "awake") return { record: r, tell: false };
  const record = { ...r, backAt: r.backAt ?? i.now };
  const ready =
    i.loader === "up" || ((i.loader === "down" || i.loader === null) && i.now - record.backAt >= NO_LOADER_WAIT_MS);
  if (!ready || i.stopped || i.sending || i.comesBack) return { record, tell: false };
  return { record: { ...record, told: true }, tell: true };
}
