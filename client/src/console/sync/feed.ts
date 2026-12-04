/**
 * The console's journal for this page (payload/include/console_events.h, POST /api/events): one
 * long-poll for the whole page, whoever listens (Tasks, Files, the in-use badges), so a running job
 * is followed by the news it makes instead of a read every second.
 *
 * At most one request is in flight. A helper without the route (404, an older helper) or one whose
 * page workers are busy with transfers (503) or a failed request puts the feed in "poll" mode for a
 * while: the listeners then read on their own timers, as before. The next try after that is a fresh
 * long-poll. A 401 stops it (the reload banner takes over). Nothing is asked while the page is
 * hidden. A gap (events missed, or the helper restarted) is a "resync": listeners read their lists
 * again.
 */
import { ApiError, call } from "../api";
import type { VisibilityDoc } from "../ui/visiblePoll";

export interface FeedEvent {
  seq: number;
  at: number;
  kind: string;
  data: Record<string, unknown>;
}

/** How long one request waits on the helper for news. */
export const FEED_WAIT_MS = 12_000;
/** After a 503 (the page's workers are moving data): poll this long, then try again. */
export const FEED_BUSY_RETRY_MS = 30_000;
/** After a 404 (an older helper): poll this long, then ask again (it may have been updated). */
export const FEED_MISSING_RETRY_MS = 10 * 60_000;
/** After a failed request: 5 s, doubling, at most this. */
export const FEED_ERROR_RETRY_MAX_MS = 60_000;

export type FeedMode = "live" | "poll" | "stopped";

export interface FeedState {
  since: number;
  boot: number;
  mode: FeedMode;
  /** When to try a long-poll again while polling (ms). */
  retryAt: number;
  fails: number;
}

export const FEED_START: FeedState = { since: 0, boot: 0, mode: "poll", retryAt: 0, fails: 0 };

export type FeedOutcome =
  | { ok: true; boot: number; seq: number; gap: boolean; events: FeedEvent[] }
  | { ok: false; status: number };

export interface FeedStep {
  state: FeedState;
  /** News for the listeners (in order). */
  events: FeedEvent[];
  /** The listeners must read their lists again (missed events, a new helper start). */
  resync: boolean;
}

/** What one answer (or failure) does to the feed. Pure. */
export function feedStep(s: FeedState, o: FeedOutcome, now: number): FeedStep {
  if (!o.ok) {
    if (o.status === 401) return { state: { ...s, mode: "stopped" }, events: [], resync: false };
    const fails = s.fails + 1;
    const wait =
      o.status === 404
        ? FEED_MISSING_RETRY_MS
        : o.status === 503
          ? FEED_BUSY_RETRY_MS
          : Math.min(5_000 * 2 ** (fails - 1), FEED_ERROR_RETRY_MAX_MS);
    return { state: { ...s, mode: "poll", retryAt: now + wait, fails }, events: [], resync: false };
  }
  const restarted = s.boot !== 0 && o.boot !== s.boot;
  // The first answer (since 0) only says where to start; what happened before is in the lists the
  // listeners read anyway. Coming back from polling, the lists were being read too.
  const fresh = s.mode !== "live";
  const events = fresh || o.gap || restarted ? [] : o.events.filter((e) => e && typeof e.kind === "string");
  return {
    state: { since: o.seq || s.since, boot: o.boot || s.boot, mode: "live", retryAt: 0, fails: 0 },
    events,
    resync: !fresh && (o.gap || restarted),
  };
}

export type FeedNotice = { events: FeedEvent[] } | { resync: true } | { mode: FeedMode };

export interface ConsoleFeed {
  /** Listen; the feed runs while anyone listens. Returns the unsubscribe function. */
  subscribe(fn: (n: FeedNotice) => void): () => void;
  /** "live": news arrives by itself; otherwise read on a timer. */
  mode(): FeedMode;
}

type Ask = (body: { since: number; boot: number; wait_ms: number }) => Promise<unknown>;

const askHelper: Ask = (body) => call("/api/events", body);

function parse(r: unknown): FeedOutcome {
  const b = (r ?? {}) as Record<string, unknown>;
  const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : 0);
  return {
    ok: true,
    boot: num(b.boot),
    seq: num(b.seq),
    gap: b.gap === true,
    events: Array.isArray(b.events) ? (b.events as FeedEvent[]).map((e) => ({ ...e, data: e?.data ?? {} })) : [],
  };
}

export function createConsoleFeed(opts: { ask?: Ask; doc?: VisibilityDoc | null; now?: () => number } = {}): ConsoleFeed {
  const ask = opts.ask ?? askHelper;
  const doc = opts.doc !== undefined ? opts.doc : typeof document !== "undefined" ? document : null;
  const now = opts.now ?? Date.now;
  const listeners = new Set<(n: FeedNotice) => void>();
  let state: FeedState = FEED_START;
  let inFlight = false;
  let timer: ReturnType<typeof setTimeout> | undefined;

  const tell = (n: FeedNotice) => {
    for (const fn of Array.from(listeners)) {
      try {
        fn(n);
      } catch {
        // one listener's trouble is not the feed's
      }
    }
  };

  const wanted = () => listeners.size > 0 && state.mode !== "stopped" && !(doc?.hidden ?? false);

  const schedule = (ms: number) => {
    if (timer !== undefined) clearTimeout(timer);
    timer = wanted() ? setTimeout(run, Math.max(0, ms)) : undefined;
  };

  async function run(): Promise<void> {
    timer = undefined;
    if (inFlight || !wanted()) return;
    if (state.mode === "poll" && state.retryAt > now()) {
      schedule(state.retryAt - now());
      return;
    }
    inFlight = true;
    const before = state.mode;
    const asked = now();
    let outcome: FeedOutcome;
    try {
      outcome = parse(await ask({ since: state.since, boot: state.boot, wait_ms: state.mode === "live" ? FEED_WAIT_MS : 0 }));
    } catch (e) {
      outcome = { ok: false, status: e instanceof ApiError ? e.status : 0 };
    } finally {
      inFlight = false;
    }
    const step = feedStep(state, outcome, now());
    state = step.state;
    if (state.mode !== before) tell({ mode: state.mode });
    if (step.resync) tell({ resync: true });
    if (step.events.length) tell({ events: step.events });
    // A wait that came back at once with nothing (the helper's waiters are all taken, it answers
    // without waiting): pause, so the page never asks in a tight loop.
    if (state.mode === "live") schedule(before === "live" && !step.events.length && now() - asked < 1_000 ? 2_000 : 0);
    else if (state.mode === "poll") schedule(state.retryAt - now());
  }

  const onVisibility = () => {
    if (!doc) return;
    if (doc.hidden) {
      if (timer !== undefined) clearTimeout(timer);
      timer = undefined;
      // Back on screen, start over: what happened meanwhile is in the lists, read again then.
      if (state.mode === "live") {
        state = { ...state, mode: "poll", retryAt: 0 };
        tell({ mode: "poll" });
      }
    } else schedule(0);
  };

  return {
    subscribe(fn) {
      listeners.add(fn);
      if (listeners.size === 1) {
        doc?.addEventListener("visibilitychange", onVisibility);
        schedule(0);
      }
      return () => {
        listeners.delete(fn);
        if (listeners.size === 0) {
          doc?.removeEventListener("visibilitychange", onVisibility);
          if (timer !== undefined) clearTimeout(timer);
          timer = undefined;
        }
      };
    },
    mode: () => state.mode,
  };
}

let shared: ConsoleFeed | null = null;

/** The page's one feed. */
export function consoleFeed(): ConsoleFeed {
  if (!shared) shared = createConsoleFeed();
  return shared;
}
