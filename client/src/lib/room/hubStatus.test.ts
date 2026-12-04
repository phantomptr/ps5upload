import { describe, expect, it } from "vitest";

import { fetchHubStatus, hubStatusExplain, hubStatusLabel, probeHubDirect, readEngineStatus, type HubStatusView } from "./hubStatus";

const res = (status: number, body: unknown) => ({ status, json: async () => body, headers: new Headers() }) as unknown as Response;
const tr = (_k: string, vars: Record<string, string | number> | undefined, fallback: string) =>
  vars ? fallback.replace(/\{(\w+)\}/g, (_, k: string) => String(vars[k])) : fallback;
const view = (v: Partial<HubStatusView>): HubStatusView => ({ state: "checking", ms: null, cause: null, detail: null, checkedAt: null, ...v });

describe("rooms server status", () => {
  it("reads the engine's answer, defensively", () => {
    expect(readEngineStatus({ state: "online", ms: 41.6, cause: null, detail: null, checked_at: 5, url: "wss://h/ws", via: "probe" })).toEqual({
      state: "online",
      ms: 42,
      cause: null,
      detail: null,
      checkedAt: 5,
    });
    expect(readEngineStatus({ state: "unreachable", cause: "internet", detail: "dns error" })?.cause).toBe("internet");
    expect(readEngineStatus({ state: "update", ms: 10 })?.ms).toBeNull();
    expect(readEngineStatus({ state: "nope" })).toBeNull();
    expect(readEngineStatus(null)).toBeNull();
  });

  // No timers here: the longer limit only covers a slowed-down runner loading the module.
  it("asks the engine, and the hub itself when the engine has no such route", { timeout: 30_000 }, async () => {
    const urls: string[] = [];
    const src = { base: "http://127.0.0.1:19113", viaEngine: true, fallback: { base: "https://hub.example", viaEngine: false } };
    const v = await fetchHubStatus(src, true, {
      fetchImpl: async (u) => {
        urls.push(String(u));
        return res(200, { state: "update", detail: "update_app", checked_at: 1 });
      },
    });
    expect(urls).toEqual(["http://127.0.0.1:19113/api/join/hub-status?refresh=1"]);
    expect(v.state).toBe("update");
    urls.length = 0;
    const old = await fetchHubStatus(src, false, {
      fetchImpl: async (u) => {
        urls.push(String(u));
        return String(u).includes("/api/") ? res(404, null) : res(200, { rooms: {} });
      },
    });
    expect(urls).toEqual(["http://127.0.0.1:19113/api/join/hub-status", "https://hub.example/rooms/status"]);
    expect(old.state).toBe("online");
    // No fallback (a custom hub): says the engine didn't answer, never "online".
    const none = await fetchHubStatus({ base: "http://e", viaEngine: true }, false, { fetchImpl: async () => res(404, null) });
    expect([none.state, none.detail]).toEqual(["unreachable", "engine http 404"]);
  });

  it("probes the hub from a browser", async () => {
    let t = 0;
    const clock = () => (t += 30);
    const go = (r: Response | Error, online = true) =>
      probeHubDirect(
        "https://hub.example",
        {
          fetchImpl: async () => {
            if (r instanceof Error) throw r;
            return r;
          },
          online: () => online,
        },
        clock,
      );
    const ok = await go(res(200, { rooms: {} }));
    expect([ok.state, ok.ms]).toEqual(["online", 30]);
    expect((await go(res(429, {}))).state).toBe("online");
    const old = await go(res(403, { why: "update_app" }));
    expect([old.state, old.detail]).toEqual(["update", "update_app"]);
    expect((await go(res(403, { why: "unknown_client" }))).state).toBe("update");
    const blocked = await go(res(403, { why: "blocked" }));
    expect([blocked.state, blocked.cause]).toEqual(["unreachable", "server"]);
    const down = await go(res(503, null));
    expect([down.state, down.cause, down.detail]).toEqual(["unreachable", "server", "http 503"]);
    // No answer: only "offline" is this device's side for sure.
    const off = await go(new Error("x"), false);
    expect([off.state, off.cause]).toEqual(["unreachable", "internet"]);
    const silent = await go(new Error("x"), true);
    expect([silent.state, silent.cause]).toEqual(["unreachable", null]);
  });

  it("words every state", () => {
    expect(hubStatusLabel(tr, view({}))).toBe("Rooms server: checking…");
    expect(hubStatusLabel(tr, view({ state: "online", ms: 42 }))).toBe("Rooms server: online · 42 ms");
    expect(hubStatusLabel(tr, view({ state: "online" }))).toBe("Rooms server: online");
    expect(hubStatusLabel(tr, view({ state: "unreachable" }))).toBe("Rooms server unreachable");
    expect(hubStatusLabel(tr, view({ state: "update" }))).toBe("Update PS5Upload to use internet rooms");
    expect(hubStatusExplain(tr, view({ state: "unreachable", cause: "internet" }))).toMatch(/our website/);
    expect(hubStatusExplain(tr, view({ state: "unreachable", cause: "server" }))).toMatch(/Your internet works/);
    expect(hubStatusExplain(tr, view({ state: "unreachable" }))).toMatch(/Check your internet/);
  });
});
