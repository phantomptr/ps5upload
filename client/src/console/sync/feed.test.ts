import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ApiError } from "../api";
import {
  createConsoleFeed,
  FEED_BUSY_RETRY_MS,
  FEED_MISSING_RETRY_MS,
  FEED_START,
  FEED_WAIT_MS,
  feedStep,
  type FeedEvent,
  type FeedNotice,
} from "./feed";

const ev = (seq: number, kind: string, data: Record<string, unknown> = {}): FeedEvent => ({ seq, at: 0, kind, data });
const live = { ...FEED_START, since: 10, boot: 7, mode: "live" as const };

describe("feedStep", () => {
  it("starts from the first answer without replaying what came before", () => {
    const s = feedStep(FEED_START, { ok: true, boot: 7, seq: 10, gap: false, events: [ev(9, "task.ended")] }, 0);
    expect(s.state).toMatchObject({ since: 10, boot: 7, mode: "live" });
    expect(s.events).toEqual([]);
    expect(s.resync).toBe(false);
  });

  it("passes news on and moves on from its seq", () => {
    const s = feedStep(live, { ok: true, boot: 7, seq: 12, gap: false, events: [ev(11, "lease.taken"), ev(12, "task.started")] }, 0);
    expect(s.events.map((e) => e.kind)).toEqual(["lease.taken", "task.started"]);
    expect(s.state.since).toBe(12);
  });

  it("asks for a resync on a gap or a new helper start", () => {
    expect(feedStep(live, { ok: true, boot: 7, seq: 90, gap: true, events: [ev(90, "x")] }, 0)).toMatchObject({ resync: true, events: [] });
    expect(feedStep(live, { ok: true, boot: 8, seq: 3, gap: false, events: [ev(3, "x")] }, 0)).toMatchObject({ resync: true, events: [] });
  });

  it("falls back to polling: long on 404, a while on 503, growing on failures, never on 401", () => {
    expect(feedStep(live, { ok: false, status: 404 }, 1000).state).toMatchObject({ mode: "poll", retryAt: 1000 + FEED_MISSING_RETRY_MS });
    expect(feedStep(live, { ok: false, status: 503 }, 1000).state).toMatchObject({ mode: "poll", retryAt: 1000 + FEED_BUSY_RETRY_MS });
    const a = feedStep(live, { ok: false, status: 0 }, 0).state;
    const b = feedStep(a, { ok: false, status: 0 }, 0).state;
    expect(a.retryAt).toBe(5000);
    expect(b.retryAt).toBe(10000);
    expect(feedStep(live, { ok: false, status: 401 }, 0).state.mode).toBe("stopped");
  });
});

describe("createConsoleFeed", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("keeps one request in flight, waits on the helper once live, and tells listeners", async () => {
    let n = 0;
    const asks: { since: number; wait_ms: number }[] = [];
    const ask = vi.fn(async (b: { since: number; boot: number; wait_ms: number }) => {
      asks.push(b);
      n += 1;
      if (n === 1) return { boot: 7, seq: 10, gap: false, events: [] };
      if (n === 2) return { boot: 7, seq: 11, gap: false, events: [ev(11, "lease.taken")] };
      return new Promise(() => {}); // the third waits for ever
    });
    const feed = createConsoleFeed({ ask, doc: null, now: () => Date.now() });
    const heard: FeedNotice[] = [];
    const stop = feed.subscribe((x) => heard.push(x));
    for (let i = 0; i < 6; i++) await vi.advanceTimersByTimeAsync(1);
    expect(ask).toHaveBeenCalledTimes(3);
    expect(asks[0]).toMatchObject({ since: 0, wait_ms: 0 });
    expect(asks[1]).toMatchObject({ since: 10, wait_ms: FEED_WAIT_MS });
    expect(heard).toEqual([{ mode: "live" }, { events: [ev(11, "lease.taken")] }]);
    expect(feed.mode()).toBe("live");
    stop();
  });

  it("goes to polling on 404 and does not ask again before its time", async () => {
    const ask = vi.fn(async () => {
      throw new ApiError(404, "not_found");
    });
    const feed = createConsoleFeed({ ask, doc: null, now: () => Date.now() });
    const heard: FeedNotice[] = [];
    // A feed starts in poll mode, so the first 404 is no change of mode to tell.
    const stop = feed.subscribe((x) => heard.push(x));
    await vi.advanceTimersByTimeAsync(0);
    expect(feed.mode()).toBe("poll");
    expect(ask).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(FEED_MISSING_RETRY_MS - 1);
    expect(ask).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(ask).toHaveBeenCalledTimes(2);
    stop();
  });

  it("asks nothing once nobody listens", async () => {
    const ask = vi.fn(async () => ({ boot: 1, seq: 1, gap: false, events: [] }));
    const feed = createConsoleFeed({ ask, doc: null });
    feed.subscribe(() => {})();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(ask).not.toHaveBeenCalled();
  });
});
