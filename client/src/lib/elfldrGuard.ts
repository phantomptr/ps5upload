// The console's loader (elfldr on :9021) and the two things the app does about it.
//
// Stock elfldr serves one connection at a time and waits forever on a client that went silent (a
// dropped link, a sleep or rest mode mid-send): still running, never answering, and users have to
// load it again. The engine carries a patched build with a 15 s read deadline.
//
//   waitForLoader — before sending the helper, don't send into a stuck loader: wait out the
//                   patched build's deadline, and report a stock one that stays stuck.
//   swapElfldr    — put the patched build in place of the stock one, only when the person asks.

import { elfldrEnsure, elfldrHealth } from "../api/ps5";
import { hostOf } from "./addr";
import { log } from "../state/logs";
import { runStatusForHost, usePayloadPlaylistsStore } from "../state/payloadPlaylists";

export type LoaderHealth = "healthy" | "stuck" | "absent" | "not-a-ps5";

interface Clock {
  now: () => number;
  sleep: (ms: number) => Promise<void>;
}

const realClock: Clock = {
  now: () => Date.now(),
  sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
};

/** How long to wait on a stuck loader: past the patched build's 15 s deadline. */
const STUCK_WAIT_MS = 20_000;

/** The loader's state, waiting 20 s for a stuck one to recover. "unknown" when the
 *  check itself failed (an older engine): the caller sends as it always has.
 *
 *  A stuck loader is asked once more after the wait, not every 5 s (12.6.15): each probe takes
 *  the one connection it serves, and a jailbreak's own listener on :9021 may take the probe's
 *  request for a payload to run. The engine ends a probe that got no reply with a reset. */
export async function waitForLoader(
  host: string,
  deps: { health: (host: string) => Promise<LoaderHealth> } & Clock = { health: elfldrHealth, ...realClock },
): Promise<LoaderHealth | "unknown"> {
  try {
    const first = await deps.health(host);
    if (first !== "stuck") return first;
    // Past the patched build's 15 s deadline.
    await deps.sleep(STUCK_WAIT_MS);
    return await deps.health(host);
  } catch {
    return "unknown";
  }
}

/** What to tell someone whose loader stayed stuck. */
export const STUCK_LOADER_MESSAGE =
  "The PS5's elfldr (port 9021) is stuck: it accepts connections but never answers, which the " +
  "stock elfldr does after a connection drops mid-send. Load elfldr again, or restart the console.";

/** The other thing that looks exactly like a stuck elfldr from here: a jailbreak's own payload
 *  listener on :9021 (WebKit-only setups) reads an ELF until the sender closes and never
 *  replies, so the probe can't tell them apart. kstuff and ShadowMount+ run fine through such a
 *  listener; the helper needs elfldr (a mewx report, 2026-10-20: loading elfldr-ps5.elf first
 *  fixed it). Shown under the stuck message rather than guessed at. */
export const LISTENER_LOADER_HINT =
  "No elfldr loaded? A jailbreak's own payload listener on port 9021 behaves the same way. " +
  "Send elfldr-ps5.elf to it first (Payloads → elfldr), then send the helper.";

function playlistRunsOn(host: string): boolean {
  const kind = runStatusForHost(usePayloadPlaylistsStore.getState(), host).kind;
  return kind === "running" || kind === "sleeping";
}

/** The elfldr pid the engine reported as its patched build, per console (this app session). */
const ourLoader = new Map<string, number>();
const loaderKey = (host: string) => hostOf(host.trim()).toLowerCase();

/** The pid of the patched elfldr PS5Upload put in place (or found in place) on `host`, from the
 *  last swap's outcome in this session; null when it doesn't know one. */
export function ourElfldrPid(host: string): number | null {
  return ourLoader.get(loaderKey(host)) ?? null;
}

function isOurs(outcome: unknown): boolean {
  const action = (outcome as { action?: unknown } | null)?.action;
  return action === "upgraded" || action === "current";
}

function noteOutcome(host: string, outcome: unknown): void {
  const pid = (outcome as { pid?: unknown } | null)?.pid;
  if (isOurs(outcome) && typeof pid === "number") ourLoader.set(loaderKey(host), pid);
}

/** Test hook. */
export function resetElfldrGuard(): void {
  ourLoader.clear();
}

/** Puts PS5Upload's own elfldr in place of the PS5's running one, because the person pressed for it.
 *  "ours": it runs now (or already did). "left": the loader was left as it is (a game is open, the
 *  PS5 is busy or just woke up, a playlist is sending, its firmware is not supported). Throws when
 *  the swap was sent and did not come up. The app did this by itself until 13.1.57 (#903, #1312). */
export async function swapElfldr(
  host: string,
  deps: { ensure: (host: string) => Promise<unknown>; playlistRuns?: (host: string) => boolean } = {
    ensure: elfldrEnsure,
  },
): Promise<"ours" | "left"> {
  if ((deps.playlistRuns ?? playlistRunsOn)(host)) return "left";
  const outcome = await deps.ensure(host);
  log.info("connection", `elfldr on ${host}: ${JSON.stringify(outcome)}`);
  noteOutcome(host, outcome);
  return isOurs(outcome) ? "ours" : "left";
}
