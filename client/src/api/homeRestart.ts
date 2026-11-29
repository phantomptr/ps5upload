/**
 * Restart the PS5's home screen (13.0.7), for one that is frozen or drawn wrong while the helper
 * still answers. The call goes straight to the engine (desktop, browser and Docker alike), which
 * forwards it to the helper; the helper does the work and applies every safety rule
 * (payload/src/home_restart.c). New, and not yet checked on every PS5 system version.
 */
import { getEngineUrl } from "../state/engine";
import { mgmtAddr } from "../lib/addr";

export interface HomeRestartResult {
  ok: boolean;
  /** quit: it closed when asked; forced: it had to be closed; still_there: it is still running;
   *  unknown: it could not be checked afterwards, so nothing more was done. */
  outcome: "quit" | "forced" | "still_there" | "unknown";
  old_pid: number;
  forced: boolean;
  kill_sent: boolean;
  gone_after_ms: number;
  /** The home screen seen afterwards; 0 when the PS5 had not started one yet. */
  new_pid: number;
  new_after_ms: number;
}

/** The engine or the helper did not do it. `reason` is the token: unsupported (an older helper),
 *  restart_too_soon, restart_running, install_running, launch_running, console_busy,
 *  shell_call_running, home_screen_not_found, home_screen_ambiguous, home_screen_changed,
 *  process_table_unreadable, signal_failed, friends_playing, or failed. */
export class HomeRestartError extends Error {
  readonly reason: string;
  readonly status: number;
  /** restart_too_soon: seconds until it is allowed again. */
  readonly waitS: number;
  constructor(message: string, reason: string, status: number, waitS = 0) {
    super(message);
    this.name = "HomeRestartError";
    this.reason = reason;
    this.status = status;
    this.waitS = waitS;
  }
}

/** The helper's own sequence takes up to about 15 s; the engine allows it 45 s. */
const TIMEOUT_MS = 60_000;

const OUTCOMES = ["quit", "forced", "still_there", "unknown"];

export async function restartHomeScreen(host: string): Promise<HomeRestartResult> {
  const res = await fetch(`${getEngineUrl()}/api/ps5/home/restart`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ addr: mgmtAddr(host) }),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  const json = (await res.json().catch(() => ({}))) as Partial<HomeRestartResult> & {
    error?: string;
    reason?: string;
    wait_s?: number;
  };
  if (!res.ok) {
    // The friends guard's 409 (the person chose to keep playing) names itself in `error`.
    const reason = json.reason || (json.error === "friends_playing" ? "friends_playing" : "failed");
    throw new HomeRestartError(
      json.error || `HTTP ${res.status}`,
      reason,
      res.status,
      typeof json.wait_s === "number" ? json.wait_s : 0,
    );
  }
  // A 200 that is not `ok` with a known outcome is not a restart: never read it as success.
  if (!json.ok || typeof json.outcome !== "string" || !OUTCOMES.includes(json.outcome)) {
    throw new HomeRestartError("the answer does not say what happened", "failed", res.status);
  }
  return json as HomeRestartResult;
}
