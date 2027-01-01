// Engine sidecar liveness probe.
//
// Used by the status bar's engine dot — touches `/api/version` (served
// from in-memory state, no PS5 round-trip). The earlier `status` and
// `volumes` exports here were unused; the renderer goes through the
// Tauri IPC surface in `api/ps5.ts` for everything except this probe.

import { getEngineUrl } from "../state/engine";
import { watchForQueue } from "../lib/engineUnreachable";
import type { EngineVersion } from "./generated/engine";

/** What the engine says it can do (`/api/version` caps). An engine too old to say has none. */
export interface EngineCaps {
  /** `POST /api/payload/send` takes `console_path`: playlist steps stored on the PS5 (#900). */
  payloadConsolePath: boolean;
}

const NO_CAPS: EngineCaps = { payloadConsolePath: false };
let capsCache: { url: string; at: number; caps: Promise<EngineCaps> } | null = null;
const CAPS_TTL_MS = 60_000;

/** The engine's caps, asked at most once a minute per engine address; none when it can't say. */
export function engineCaps(): Promise<EngineCaps> {
  const url = getEngineUrl();
  if (capsCache && capsCache.url === url && Date.now() - capsCache.at < CAPS_TTL_MS) {
    return capsCache.caps;
  }
  // Never throws where it is called (a screen's effect): a WebKit before Safari 16 has no
  // AbortSignal.timeout, and that only means no caps.
  const caps = Promise.resolve()
    .then(() => fetch(`${url}/api/version`, { signal: AbortSignal.timeout(5000) }))
    .then((r) => (r.ok ? r.json() : null))
    // An older engine may send fewer caps, or none.
    .then((v: { caps?: Partial<EngineVersion["caps"]> } | null) => ({
      payloadConsolePath: v?.caps?.payload_console_path === true,
    }))
    .catch(() => {
      capsCache = null;
      return NO_CAPS;
    });
  capsCache = { url, at: Date.now(), caps };
  return caps;
}

/** What a liveness probe found. `none`: no answer, or not the engine's. `queued` (Safari): given up,
 *  but it can have waited for a free connection the whole time, so it says nothing about the engine. */
export type EnginePing = "up" | "none" | "queued";

const PING_MS = 2000;
/** The engine answers in milliseconds. After this the probe is taken to wait for a connection. */
const PING_SLOW_MS = 500;

/** Safari, and every browser on an iPhone or iPad: a request without cookies waits for the same few
 *  connections as the others. In Chrome and Firefox it has its own, so there its silence counts. */
function oneQueueForAll(): boolean {
  const ua = navigator.userAgent;
  return /AppleWebKit/.test(ua) && !/Chrom(e|ium)\//.test(ua);
}

const after = (ms: number) => new Promise<null>((r) => setTimeout(() => r(null), ms));

async function askVersion(signal: AbortSignal): Promise<"up" | "none"> {
  try {
    // Not /api/jobs: that builds the whole job list, every 5 s per tab, for one bit of information.
    const res = await fetch(`${getEngineUrl()}/api/version`, { signal });
    // Cancel the unused body stream: in Chromium/WebView2 on Windows, leaving a
    // fetch Response unconsumed retains its 2 MB Mojo DataPipe shared-memory
    // mapping off the V8 heap (~1.44 GB/hr at the 5 s probe cadence).
    await res.body?.cancel().catch(() => {});
    if (res.status !== 404) return res.ok ? "up" : "none";
    // An older self-hosted engine.
    const old = await fetch(`${getEngineUrl()}/api/jobs`, { signal });
    await old.body?.cancel().catch(() => {});
    return old.ok ? "up" : "none";
  } catch {
    return "none";
  }
}

/** The same question past the browser's queue (#1406): over HTTP/1.1 a browser opens about six
 *  connections to a server and keeps those for requests without cookies apart. Only the engine's
 *  own JSON counts: a proxy with a login answers this one with its login page. */
async function askAside(signal: AbortSignal): Promise<"up" | "none"> {
  try {
    const res = await fetch(`${getEngineUrl()}/api/version`, { signal, credentials: "omit", cache: "no-store" });
    await res.body?.cancel().catch(() => {});
    return res.ok && /\bjson\b/i.test(res.headers.get("content-type") ?? "") ? "up" : "none";
  } catch {
    return "none";
  }
}

export const engineApi = {
  /** Lightweight engine liveness probe. Unlike `/api/ps5/status` (which
   *  round-trips to the PS5 and fails if the console is off), this hits
   *  `/api/version` — no state read, responds immediately,
   *  touches no network. Used by the status bar's engine dot.
   *
   *  Wraps in a tight 2 s timeout: if the engine accept loop is
   *  wedged (rather than down), an unbounded `fetch` would hang the
   *  status indicator forever. The timeout converts a wedged engine
   *  into a clean "not alive" — same UX as the down case, which is
   *  what the caller expects from a probe. */
  async ping(): Promise<EnginePing> {
    const wasQueued = watchForQueue();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), PING_MS);
    const asked = askVersion(controller.signal);
    // Answered: nothing is left to stop. Stopping it all the same makes an add-on that reads every
    // answer along with the page throw an AbortError each time (#1460).
    let answered = false;
    try {
      const first = await Promise.race([asked, after(PING_SLOW_MS)]);
      if (first) {
        answered = true;
        return first;
      }
      if ((await askAside(controller.signal)) === "up" || (await asked) === "up") return "up";
      // Refused or cut off is an answer about the engine; given up after 2 s may only be the browser.
      return controller.signal.aborted && oneQueueForAll() && wasQueued() ? "queued" : "none";
    } finally {
      clearTimeout(timer);
      if (!answered) controller.abort();
    }
  },
};
