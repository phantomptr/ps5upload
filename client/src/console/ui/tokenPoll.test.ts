import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { VisibilityDoc } from "./visiblePoll";

type Api = typeof import("../api");
type TokenPoll = typeof import("./tokenPoll");

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

function fakeDoc() {
  const fns = new Set<() => void>();
  const doc = {
    hidden: false,
    addEventListener: (_: string, fn: () => void) => fns.add(fn),
    removeEventListener: (_: string, fn: () => void) => fns.delete(fn),
  };
  return {
    doc: doc as VisibilityDoc,
    set(h: boolean) {
      doc.hidden = h;
      fns.forEach((fn) => fn());
    },
    listeners: () => fns.size,
  };
}

let api: Api;
let poll: TokenPoll;
let status = 200;
let reads = 0;
const realFetch = globalThis.fetch;

beforeEach(async () => {
  vi.resetModules();
  api = await import("../api");
  poll = await import("./tokenPoll");
  status = 200;
  reads = 0;
  globalThis.fetch = (async (input: unknown) => {
    if (String(input).startsWith("/api/token")) return jsonResponse(200, { token: "ab".repeat(32) });
    reads++;
    return jsonResponse(status, status === 401 ? { error: "token" } : {});
  }) as typeof fetch;
});
afterEach(() => {
  globalThis.fetch = realFetch;
  vi.useRealTimers();
});

describe("pollWhileSignedIn", () => {
  it("stops for good at the first 401, and says 'expired' once, not on every tick", async () => {
    vi.useFakeTimers();
    const d = fakeDoc();
    const expired = vi.fn();
    api.onTokenExpired(expired);
    const read = () => api.call("/api/fan").catch(() => undefined);
    const stop = poll.pollWhileSignedIn(read, 2000, d.doc);
    await vi.advanceTimersByTimeAsync(4100);
    expect(reads).toBe(3); // at once, then every 2 s
    expect(expired).not.toHaveBeenCalled();

    status = 401; // the helper restarted: the token is no longer its token
    await vi.advanceTimersByTimeAsync(2000);
    expect(reads).toBe(4);
    expect(expired).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(reads).toBe(4); // no more reads
    expect(expired).toHaveBeenCalledTimes(1);
    // coming back to the page does not start it again
    d.set(true);
    d.set(false);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(reads).toBe(4);
    stop();
    expect(d.listeners()).toBe(0);
  });

  it("a 401 from any other call on the page ends it too", async () => {
    vi.useFakeTimers();
    const d = fakeDoc();
    const read = vi.fn();
    const stop = poll.pollWhileSignedIn(read, 4000, d.doc);
    await vi.advanceTimersByTimeAsync(4000);
    expect(read).toHaveBeenCalledTimes(2);
    status = 401;
    await expect(api.call("/api/status")).rejects.toMatchObject({ status: 401 });
    await vi.advanceTimersByTimeAsync(40_000);
    expect(read).toHaveBeenCalledTimes(2);
    stop();
  });

  it("stopped by its owner, it no longer listens for the token", async () => {
    vi.useFakeTimers();
    const d = fakeDoc();
    const read = vi.fn();
    const stop = poll.pollWhileSignedIn(read, 1000, d.doc);
    stop();
    status = 401;
    await expect(api.call("/api/status")).rejects.toBeTruthy();
    await vi.advanceTimersByTimeAsync(5000);
    expect(read).toHaveBeenCalledTimes(1);
    expect(d.listeners()).toBe(0);
  });
});
