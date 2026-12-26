import { consoleAddr } from "../lib/addr";
import type { WayFacts } from "../lib/whyUnreachable";
import { getEngineUrl } from "../state/engine";
import { discardBody } from "../lib/discardBody";

/** This computer's way to a console that doesn't answer; null from an engine without the route, or
 *  one that is away. Windows reads its routes through PowerShell, which is slow to start. */
export async function wayTo(host: string): Promise<WayFacts | null> {
  try {
    const res = await fetch(`${getEngineUrl()}/api/net/way?addr=${encodeURIComponent(consoleAddr(host))}`, {
      signal: AbortSignal.timeout(15_000),
    });
    if (!res.ok) {
      await discardBody(res);
      return null;
    }
    return (await res.json()) as WayFacts;
  } catch {
    return null;
  }
}
