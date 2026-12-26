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
