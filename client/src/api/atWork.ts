import { discardBody } from "../lib/discardBody";
import { getEngineUrl } from "../state/engine";

/** Whether the engine is doing anything someone waits for, whoever started it (another window, a
 *  phone, a script): transfers, installs, its queue, a stream, a room. An engine that can't be
 *  asked counts as busy: the question comes before something that can't be taken back. Only one
 *  from before the route existed (404) has nothing to say. */
export async function engineAtWork(): Promise<boolean> {
  try {
    const res = await fetch(`${getEngineUrl()}/api/at-work`, { signal: AbortSignal.timeout(5_000) });
    if (!res.ok) {
      await discardBody(res);
      return res.status !== 404;
    }
    return ((await res.json()) as { busy?: unknown }).busy !== false;
  } catch {
    return true;
  }
}

/** A transfer, conversion, install or save backup under way on this engine, whoever started it: what
 *  a removal must not get in the way of. Work that only waits, a stream and a room don't count. An
 *  engine that can't be asked counts as busy, as above. */
export async function engineMovesFiles(): Promise<boolean> {
  try {
    const res = await fetch(`${getEngineUrl()}/api/at-work`, { signal: AbortSignal.timeout(5_000) });
    if (!res.ok) {
      await discardBody(res);
      return res.status !== 404;
    }
    const { busy, why } = (await res.json()) as { busy?: unknown; why?: unknown };
    return Array.isArray(why) ? why.includes("work") || why.includes("backup") : busy !== false;
  } catch {
    return true;
  }
}
