import { onScreen } from "./onScreen";

/** True when an error is the app failing to reach its own engine, not the console. The
 *  desktop's command proxies say "error sending request for url (http://127.0.0.1:…)", which
 *  used to be reported as the PS5's helper not starting. */
export function isEngineUnreachable(error: string): boolean {
  return /error sending request for url \(https?:\/\/(127\.\d+\.\d+\.\d+|localhost|\[::1\])[:/]/i.test(
    error,
  );
}

/** Probes in a row that must miss before an engine that was answering is called down. One
 *  probe can miss its 2 s on a busy machine (a Remote Play stream decoding on Windows) with the
 *  engine fine: the banner then flashed "engine unreachable" and back every minute (#590). */
export const ENGINE_MISSES_FOR_DOWN = 2;

/** What one liveness probe means: the status to show, or null to keep the current one and
 *  probe again soon (a first miss after "up"). `misses` counts this probe. */
export function engineProbeVerdict(
  before: string,
  up: boolean,
  misses: number,
): "up" | "down" | null {
  if (up) return "up";
  if (before === "up" && misses < ENGINE_MISSES_FOR_DOWN) return null;
  return "down";
}

/** An engine that answered anything this recently is not down, whatever the probe said. */
export const ENGINE_HEARD_WINDOW_MS = 8_000;

let engineHeardAt = 0;

/** The engine just answered a request. */
export function noteEngineAnswered(now: number = Date.now()): void {
  engineHeardAt = now;
}

/** Notes a response from the engine and hands it back. A 5xx counts only as JSON, which every
 *  failure of the engine's own is: a proxy in front of a remote engine answers 502 too for an
 *  engine that is gone, as a page or as plain text. */
export function heardFromEngine<R extends { status: number; headers?: Pick<Headers, "get"> }>(res: R): R {
  if (res.status < 500 || /\bjson\b/i.test(res.headers?.get("content-type") ?? "")) noteEngineAnswered();
  return res;
}

/** Requests to the engine that have no answer yet. */
const unanswered = new Set<object>();

/** A request to the engine: counted while it waits, and noted when it is answered. */
export async function engineRequest<R extends { status: number; headers?: Pick<Headers, "get"> }>(
  request: Promise<R>,
): Promise<R> {
  const me = {};
  unanswered.add(me);
  try {
    return heardFromEngine(await request);
  } finally {
    unanswered.delete(me);
  }
}

/** Connections a browser opens to one server over HTTP/1.1. A request past them waits inside the
 *  browser until one is free, and the page is told nothing about it. */
export const BROWSER_CONNECTIONS = 6;

/** The engine's pictures on the screen that are still loading. Further down, one that waits for the
 *  user to scroll to it (`loading="lazy"`) looks just the same. */
function picturesLoading(): object[] {
  if (typeof document === "undefined") return [];
  return [...document.images].filter((i) => !i.complete && i.src.includes("/api/") && onScreen(i));
}

/** Call it when a request starts. What it returns says, when that request is given up, whether
 *  it can have been waiting for a connection all along: every connection was taken before it by a
 *  request that is still unanswered (#1406). Over HTTP/2 nothing waits. */
export function watchForQueue(): () => boolean {
  const before = [...unanswered, ...picturesLoading()];
  return () => {
    const now = new Set<object>([...unanswered, ...picturesLoading()]);
    return !overHttp2() && before.filter((r) => now.has(r)).length >= BROWSER_CONNECTIONS;
  };
}

/** The page came over HTTP/2 or 3, and in the web UI the engine is where the page came from. */
function overHttp2(): boolean {
  try {
    const [page] = performance.getEntriesByType("navigation") as PerformanceNavigationTiming[];
    return /^h[23]/.test(page?.nextHopProtocol ?? "");
  } catch {
    return false;
  }
}

/** The engine is known gone (the shell saw it exit): what it answered before no longer counts. */
export function forgetEngineAnswers(): void {
  engineHeardAt = 0;
}

export function engineAnsweredWithin(
  ms: number = ENGINE_HEARD_WINDOW_MS,
  now: number = Date.now(),
): boolean {
  return engineHeardAt > 0 && now - engineHeardAt <= ms;
}

/** How long the shell's word ("the engine answers"), or a probe that never left the browser's
 *  queue, holds off "unreachable" while the window's own requests keep missing. Past it the window really cannot use the engine, whatever the
 *  shell reaches (a proxy or security tool between the window and the engine), and says so. */
export const ENGINE_SHELL_ANSWER_HOLD_MS = 60_000;

/** `since`: when the engine was first only vouched for in this spell of misses (0: not yet). */
export function shellAnswerExpired(since: number, now: number = Date.now()): boolean {
  return since > 0 && now - since > ENGINE_SHELL_ANSWER_HOLD_MS;
}

/**
 * Whether an engine whose probe missed is really down (#1002). The probe is one request from
 * the window, which opens only a few connections to the engine at a time: with those held by
 * slow calls (each console that is switched off costs several seconds), the probe waited past
 * its 2 s and the app said "engine unreachable" over an engine answering in 0 ms. So a miss is
 * believed only when nothing else heard from the engine lately and, in the app, the shell
 * cannot reach it either (the shell does not share the window's connections). The web UI has no
 * shell: there a probe that waited for a connection the whole time says nothing (`queued`).
 *
 * `shellProbe` is null in the web UI. A shell that cannot be asked counts as "cannot reach".
 */
export async function engineConfirmedDown(opts: {
  heardLately: boolean;
  queued?: boolean;
  shellProbe: (() => Promise<boolean>) | null;
}): Promise<boolean> {
  if (opts.heardLately || opts.queued) return false;
  if (!opts.shellProbe) return true;
  try {
    return !(await opts.shellProbe());
  } catch {
    return true;
  }
}
