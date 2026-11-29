/**
 * A Remote Play start the PS5 refused, read against what the app already knows about the
 * consoles (#1016): whether PS5Upload's helper runs on the one Play is set to, whether that
 * console has only just come back after not answering (a crash, a restart), and whether another
 * saved console is the one answering. The refusal's code keeps its plain meaning (a refusal from
 * the PS5's Remote Play service); this only adds what to check first.
 *
 * Each refusal is also kept for a bug report: the code, whether the helper was up, the seconds
 * since the console last did not answer, and the saved console's id (never its address).
 */
import { hostOf } from "./addr";
import type { HostPower } from "./consolePower";

/** "Only just came back": the console did not answer within this long before the refusal. */
export const JUST_BACK_MS = 5 * 60_000;
/** Refusals kept for a bug report. */
export const RP_REFUSALS_KEPT = 8;

interface RuntimeLike {
  payloadStatus: "up" | "down" | "unknown";
  power?: HostPower;
}

interface ProfileLike {
  id: string;
  name: string;
  host: string;
}

// When each console (bare host) was last seen not answering at all.
const lastUnreachable = new Map<string, number>();

/** Notes the consoles' power as the status poller last saw it. */
export function noteConsolePower(runtimeByHost: Record<string, RuntimeLike>, now = Date.now()) {
  for (const [host, rt] of Object.entries(runtimeByHost)) {
    if (rt.power === "unreachable") lastUnreachable.set(hostOf(host) || host, now);
  }
}

/** Seconds since the console last did not answer, null when it has not been seen so here. */
export function secondsSinceUnreachable(host: string, now = Date.now()): number | null {
  const at = lastUnreachable.get(hostOf(host) || host);
  return at === undefined ? null : Math.max(0, Math.round((now - at) / 1000));
}

/** For tests. */
export function resetRpRefusals() {
  lastUnreachable.clear();
  refusals.length = 0;
}

export interface RefusalContext {
  /** PS5Upload's helper is known not to be running on the console Play is set to. */
  helperDown: boolean;
  /** The console did not answer a short while ago and answers again now. */
  justBack: boolean;
  /** Several consoles are saved, the one Play is set to is not the one answering, and this one
   *  is: offered as the switch. */
  answering: ProfileLike | null;
}

/** What to say first about a refused start on `host` (the console Play is set to). */
export function refusalContext(
  host: string,
  profiles: ProfileLike[],
  runtimeByHost: Record<string, RuntimeLike>,
  now = Date.now(),
): RefusalContext {
  const key = hostOf(host) || host;
  const rt = runtimeByHost[key];
  const since = secondsSinceUnreachable(key, now);
  const answeringNow = rt?.power !== "unreachable";
  // Up: the helper answers. A console in rest mode is not "helper down": it says so itself.
  const helperDown = rt?.payloadStatus === "down" && rt.power !== "rest";
  const targetUp = rt?.payloadStatus === "up" && rt.power !== "unreachable";
  const answering =
    profiles.length > 1 && !targetUp
      ? (profiles.find((p) => {
          const k = hostOf(p.host) || p.host;
          return k !== key && runtimeByHost[k]?.payloadStatus === "up";
        }) ?? null)
      : null;
  return {
    helperDown,
    justBack: answeringNow && since !== null && since * 1000 <= JUST_BACK_MS,
    answering,
  };
}

/** One refusal, as a bug report carries it. */
export interface RpRefusal {
  at: number;
  /** The PS5's code from the refusal ("80108b26"), or null when it gave none. */
  code: string | null;
  /** The helper on that console: up, down, or not known. */
  helper: "up" | "down" | "unknown";
  /** Seconds since that console last did not answer, null when not seen so in this run. */
  since_unreachable_s: number | null;
  /** The saved console's id, null when it is not a saved one. Never its address. */
  console_id: string | null;
}

const refusals: RpRefusal[] = [];

/** The PS5's code in a refusal's detail ("session init refused (HTTP 403): 80108b26"). */
export function refusalCode(detail: string): string | null {
  return /\b([0-9a-f]{8})\b/i.exec(detail)?.[1]?.toLowerCase() ?? null;
}

export function noteRefusal(
  detail: string,
  host: string,
  profiles: ProfileLike[],
  runtimeByHost: Record<string, RuntimeLike>,
  now = Date.now(),
): RpRefusal {
  const key = hostOf(host) || host;
  const r: RpRefusal = {
    at: now,
    code: refusalCode(detail),
    helper: runtimeByHost[key]?.payloadStatus ?? "unknown",
    since_unreachable_s: secondsSinceUnreachable(key, now),
    console_id: profiles.find((p) => (hostOf(p.host) || p.host) === key)?.id ?? null,
  };
  refusals.push(r);
  while (refusals.length > RP_REFUSALS_KEPT) refusals.shift();
  return r;
}

/** The refusals so far (newest last), for a bug report. */
export function rpRefusals(): RpRefusal[] {
  return refusals.map((r) => ({ ...r }));
}
