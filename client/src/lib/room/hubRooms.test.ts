import { afterEach, describe, expect, it, vi } from "vitest";

import { backoffMs, fetchHubPreview, fetchRooms, fetchRoomsWhy, fetchStatus, hubAsk, hubGet, hubHttpBase, readStatus, retryDelayMs } from "./hubRooms";
import { DEFAULT_QUERY } from "./rooms";

const res = (status: number, body: unknown, headers: Record<string, string> = {}) =>
  ({ status, json: async () => body, headers: new Headers(headers) }) as unknown as Response;

describe("hub rooms client", () => {
  it("waits Retry-After quietly on 429, with jitter", async () => {
    expect(retryDelayMs("3", null, () => 0)).toBe(3000);
    expect(retryDelayMs(null, { retry_s: 5 }, () => 1)).toBe(6500);
    expect(retryDelayMs(null, null, () => 0)).toBe(2000);
    const waits: number[] = [];
    let n = 0;
    const r = await hubGet("https://hub.example/rooms", {
      fetchImpl: async () => (n++ < 2 ? res(429, { why: "slow_down", retry_s: 1 }, { "retry-after": "1" }) : res(200, { rooms: [] })),
      wait: async (ms) => void waits.push(ms),
      random: () => 0,
    });
    expect(r?.status).toBe(200);
    expect(waits).toEqual([1000, 1000]);
    // Still limited after the tries: nothing, never an error for a person.
    const r2 = await hubGet("https://hub.example/rooms", { fetchImpl: async () => res(429, {}), wait: async () => {}, tries: 2 });
    expect(r2).toBeNull();
  });

  it("lists, maps 404 to an old hub and `off`", async () => {
    const src = { base: "https://hub.example", viaEngine: false };
    const urls: string[] = [];
    const ok = await fetchRooms(src, DEFAULT_QUERY, {
      fetchImpl: async (u) => {
        urls.push(String(u));
        return res(200, { rooms: [{ room: "A".repeat(22), name: "Couch", slots: [1, 4] }], next: null, proto: { min: 2, latest: 2 } });
      },
    });
    expect(urls[0]).toBe("https://hub.example/rooms?free=1&proto=2&locked=1");
    expect(typeof ok === "object" && ok.rooms.length).toBe(1);
    expect(await fetchRooms(src, DEFAULT_QUERY, { fetchImpl: async () => res(404, {}) })).toBe("old_hub");
    expect(await fetchRooms(src, DEFAULT_QUERY, { fetchImpl: async () => res(200, { off: true, rooms: [] }) })).toBe("off");
    expect(await fetchRooms(src, DEFAULT_QUERY, { fetchImpl: async () => Promise.reject(new Error("x")) })).toBe("unreachable");
  });

  it("goes through the engine's proxy in the apps", async () => {
    const urls: string[] = [];
    await fetchStatus({ base: "http://127.0.0.1:19113", viaEngine: true }, ["B".repeat(22), "bad!"], {
      fetchImpl: async (u) => {
        urls.push(String(u));
        return res(200, { every_s: 60, rooms: {} });
      },
    });
    expect(urls).toEqual([`http://127.0.0.1:19113/api/join/rooms/status?r=${"B".repeat(22)}`]);
  });

  it("falls back to the hub itself when the engine can't reach it, or doesn't answer", async () => {
    const asked: string[] = [];
    const hub = { base: "https://hub.example", viaEngine: false };
    const src = { base: "http://127.0.0.1:19113", viaEngine: true, fallback: hub };
    const fetchImpl = (engine: () => Response | Promise<Response>) => async (u: RequestInfo | URL) => {
      asked.push(String(u));
      return String(u).startsWith("http://127.0.0.1") ? engine() : res(200, { rooms: [], proto: { latest: 2, min: 2 } });
    };
    expect(typeof (await fetchRooms(src, DEFAULT_QUERY, { fetchImpl: fetchImpl(() => res(502, { error: "hub" })) }))).toBe("object");
    expect(asked).toEqual(["http://127.0.0.1:19113/api/join/rooms?free=1&proto=2&locked=1", "https://hub.example/rooms?free=1&proto=2&locked=1"]);
    asked.length = 0;
    const down = fetchImpl(() => Promise.reject(new TypeError("Load failed")));
    expect(typeof (await fetchRooms(src, DEFAULT_QUERY, { fetchImpl: down }))).toBe("object");
    expect(asked).toHaveLength(2);
    // Any other engine answer is the engine's to give (no second ask).
    asked.length = 0;
    expect(await fetchRooms(src, DEFAULT_QUERY, { fetchImpl: fetchImpl(() => res(403, { error: "host_not_local" })) })).toBe("unreachable");
    expect(asked).toHaveLength(1);
  });

  it("gives up on a silent address", async () => {
    const never = (_u: RequestInfo | URL, init?: RequestInit) =>
      new Promise<Response>((_, rej) => init?.signal?.addEventListener("abort", () => rej(new DOMException("aborted", "AbortError"))));
    expect(await hubGet("http://10.9.9.9/rooms", { fetchImpl: never, timeoutMs: 20 })).toBeNull();
  });

  it("reads the friends lookup", () => {
    const s = readStatus({ every_s: 300, rooms: { ["C".repeat(22)]: { listed: false, locked: true, slots: [2, 4], pw: true, proto: 2, pk: "x" }, bad: {} } });
    expect(s.everyS).toBe(300);
    expect(Object.keys(s.rooms)).toEqual(["C".repeat(22)]);
    expect(s.rooms["C".repeat(22)]).toMatchObject({ locked: true, inRoom: 2, size: 4, pw: true });
  });

  it("preview misses", async () => {
    const src = { base: "https://hub.example", viaEngine: false };
    const room = "D".repeat(22);
    expect(await fetchHubPreview(src, room, { fetchImpl: async () => res(503, { why: "off" }) })).toBe("needs_direct");
    expect(await fetchHubPreview(src, room, { fetchImpl: async () => res(504, {}) })).toBe("no_answer");
    expect(await fetchHubPreview(src, room, { fetchImpl: async () => res(404, {}) })).toBe("no_room");
    expect(await fetchHubPreview(src, "x", {})).toBe("no_room");
  });

  it("hub http base", () => {
    expect(hubHttpBase("wss://hub.phantomptr.com/ws")).toBe("https://hub.phantomptr.com");
    expect(hubHttpBase("ws://127.0.0.1:9000")).toBe("http://127.0.0.1:9000");
    expect(hubHttpBase("nope")).toBeNull();
  });
});

describe("why the rooms list can't be reached", () => {
  const src = { base: "https://hub.example", viaEngine: false };
  const quiet = { wait: async () => {}, random: () => 0, online: () => true };
  const why = async (fetchImpl: typeof fetch, o: object = {}) => {
    const r = await fetchRoomsWhy(src, DEFAULT_QUERY, { ...quiet, ...o, fetchImpl });
    return [r.list, r.fail?.why, r.fail?.code];
  };
  afterEach(() => vi.useRealTimers());

  it("names each failure, with a short code", async () => {
    const thrown = async () => Promise.reject(new TypeError("Load failed"));
    expect(await why(thrown)).toEqual(["unreachable", "network", "network"]);
    expect(await why(thrown, { online: () => false })).toEqual(["unreachable", "offline", "offline"]);
    expect(await why(async () => res(403, null))).toEqual(["unreachable", "refused", "http 403"]);
    expect(await why(async () => res(429, { retry_s: 1 }))).toEqual(["unreachable", "busy", "http 429"]);
    expect(await why(async () => res(503, null))).toEqual(["unreachable", "server", "http 503"]);
    expect(await why(async () => res(400, {}))).toEqual(["unreachable", "bad_answer", "http 400"]);
    // 200 with a page that is no list: not "no rooms right now".
    const notJson = { status: 200, json: async () => Promise.reject(new SyntaxError("<")), headers: new Headers() } as unknown as Response;
    expect(await why(async () => notJson)).toEqual(["unreachable", "bad_answer", "not json"]);
    expect(await why(async () => res(200, []))).toEqual(["unreachable", "bad_answer", "not json"]);
    // The misses that are answers keep their own words and carry no failure.
    expect(await why(async () => res(404, {}))).toEqual(["old_hub", undefined, undefined]);
    expect(await why(async () => res(200, { off: true, rooms: [] }))).toEqual(["off", undefined, undefined]);
    // What every other caller sees is what it always saw.
    expect(await fetchRooms(src, DEFAULT_QUERY, { ...quiet, fetchImpl: async () => res(403, null) })).toBe("unreachable");
  });

  it("a silent address is a timeout, asked once more and no more", async () => {
    let asks = 0;
    const never = (_u: RequestInfo | URL, init?: RequestInit) => {
      asks++;
      return new Promise<Response>((_, rej) => init?.signal?.addEventListener("abort", () => rej(new DOMException("aborted", "AbortError"))));
    };
    expect(await why(never, { timeoutMs: 10 })).toEqual(["unreachable", "timeout", "timeout"]);
    expect(asks).toBe(2);
    // A body that never comes is one too.
    const stuck = async (_u: RequestInfo | URL, init?: RequestInit) =>
      ({
        status: 200,
        headers: new Headers(),
        json: () => new Promise((_, rej) => init?.signal?.addEventListener("abort", () => rej(new DOMException("aborted", "AbortError")))),
      }) as unknown as Response;
    expect(await why(stuck, { timeoutMs: 10 })).toEqual(["unreachable", "timeout", "timeout"]);
  });

  it("asks again after an ask that failed, with a short wait, three asks at most", async () => {
    expect(backoffMs(1, () => 0)).toBe(500);
    expect(backoffMs(2, () => 0)).toBe(1000);
    const waits: number[] = [];
    const wait = async (ms: number) => void waits.push(ms);
    let n = 0;
    // One thrown ask (a phone put away mid-ask, a network that just changed): the next one answers.
    const once = async () => (n++ === 0 ? Promise.reject(new TypeError("Load failed")) : res(200, { rooms: [] }));
    const r = await fetchRoomsWhy(src, DEFAULT_QUERY, { ...quiet, wait, fetchImpl: once });
    expect(typeof r.list).toBe("object");
    expect(r.fail).toBeNull();
    expect(waits).toEqual([500]);
    // Never there: three asks, two waits, then the reason.
    n = 0;
    waits.length = 0;
    const down = async () => (n++, Promise.reject(new TypeError("Load failed")));
    expect((await hubAsk("https://hub.example/rooms", { ...quiet, wait, fetchImpl: down })).fail?.why).toBe("network");
    expect(n).toBe(3);
    expect(waits).toEqual([500, 1000]);
    // A 5xx is asked again too, after the hub's own Retry-After when it gives one.
    n = 0;
    waits.length = 0;
    const sick = async () => (n++ === 0 ? res(503, null, { "retry-after": "4" }) : res(200, { rooms: [] }));
    expect((await hubGet("https://hub.example/rooms", { ...quiet, wait, fetchImpl: sick }))?.status).toBe(200);
    expect(waits).toEqual([4000]);
    // Offline: no asking again (the page asks when the browser says it is back).
    n = 0;
    await hubAsk("https://hub.example/rooms", { ...quiet, online: () => false, fetchImpl: down });
    expect(n).toBe(1);
  });

  it("never asks more than the 429 handling allows, whatever goes wrong", async () => {
    let n = 0;
    const waits: number[] = [];
    // Limited, then thrown, then limited: still three asks in all, and Retry-After is waited.
    const mix = async () => {
      n++;
      if (n === 2) throw new TypeError("Load failed");
      return res(429, {}, { "retry-after": "7" });
    };
    const r = await hubAsk("https://hub.example/rooms", { ...quiet, wait: async (ms) => void waits.push(ms), fetchImpl: mix });
    expect(n).toBe(3);
    expect(r.fail).toEqual({ why: "busy", code: "http 429", retryMs: 7000 });
    expect(waits).toEqual([7000, 1000]);
    // One try means one ask (the app's look for its engine, a room's details).
    n = 0;
    expect(await hubGet("https://hub.example/rooms", { ...quiet, tries: 1, fetchImpl: mix })).toBeNull();
    expect(n).toBe(1);
  });

  it("a source with a fallback is asked once before the fallback", async () => {
    const asked: string[] = [];
    const hub = { base: "https://hub.example", viaEngine: false };
    const engine = { base: "http://127.0.0.1:19113", viaEngine: true, fallback: hub };
    const fetchImpl = async (u: RequestInfo | URL) => {
      asked.push(String(u).slice(0, 12));
      if (String(u).startsWith("http://127")) throw new TypeError("refused");
      return res(503, null);
    };
    const r = await fetchRoomsWhy(engine, DEFAULT_QUERY, { ...quiet, fetchImpl });
    expect(asked).toEqual(["http://127.0", "https://hub.", "https://hub.", "https://hub."]);
    expect(r.fail).toEqual({ why: "server", code: "http 503" });
  });

  it("waits with real timers between asks", async () => {
    vi.useFakeTimers();
    let n = 0;
    const p = hubAsk("https://hub.example/rooms", { random: () => 0, online: () => true, fetchImpl: async () => (n++, Promise.reject(new TypeError("x"))) });
    await vi.advanceTimersByTimeAsync(0);
    expect(n).toBe(1);
    await vi.advanceTimersByTimeAsync(499);
    expect(n).toBe(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(n).toBe(2);
    await vi.advanceTimersByTimeAsync(1000);
    expect(n).toBe(3);
    expect((await p).fail?.code).toBe("network");
  });
});
