// This device's own connection check, in the apps (their engine's GET /api/join/netcheck). A
// browser page has no engine and no way to run the check: it never learns its own word.
//
// Kept for the session: the Rooms list's "Works with my connection" chip, the word a guest's
// offer carries, and the reason shown when a connection could not be made all read it.

import { readNetCheck, type NetCheck, type NetTier } from "./netWhy";

let last: NetCheck | null = null;
let asked = 0;

/** A check older than this is run again when someone asks. */
export const NET_CHECK_FRESH_S = 600;

/** This device's word (unknown before a check, and in a browser). */
export function myNetTier(): NetTier {
  return last?.tier ?? "unknown";
}

/**
 * The engine's report: its last one, or a fresh one (`run`, a few seconds). Null when the engine
 * can't be reached or has no connection check (an older one).
 */
export async function fetchNetCheck(engineUrl: string, run: boolean, fetchImpl: typeof fetch = fetch): Promise<NetCheck | null> {
  try {
    const r = await fetchImpl(`${engineUrl.replace(/\/$/, "")}/api/join/netcheck${run ? "?run=1" : ""}`);
    if (!r.ok) return null;
    const c = readNetCheck(await r.json());
    if (c) last = c;
    return c;
  } catch {
    return null;
  }
}

/**
 * Makes sure this device's word is known and fresh, quietly: the last report when it is recent,
 * else one new check (at most one ask a minute, however many screens want it).
 */
export async function ensureMyNet(engineUrl: string, now: number = Date.now(), fetchImpl: typeof fetch = fetch): Promise<NetTier> {
  if (now - asked < 60_000) return myNetTier();
  asked = now;
  const had = await fetchNetCheck(engineUrl, false, fetchImpl);
  if (!had || had.ageS > NET_CHECK_FRESH_S) await fetchNetCheck(engineUrl, true, fetchImpl);
  return myNetTier();
}

/** Tests: forget everything. */
export function forgetMyNet(): void {
  last = null;
  asked = 0;
}
