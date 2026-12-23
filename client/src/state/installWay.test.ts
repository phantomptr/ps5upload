import { beforeEach, describe, expect, it, vi } from "vitest";

const engine = vi.hoisted(() => ({ fetch: vi.fn() }));
vi.mock("../lib/engineFetch", () => ({ engineFetch: engine.fetch }));
vi.mock("./engine", () => ({ getEngineUrl: () => "http://engine" }));

import { installWay, reachForPress, readStreamReach, resetStreamReach } from "./installWay";

const HOST = "192.168.1.10";
const reply = (body: unknown, ok = true) => engine.fetch.mockResolvedValue({ ok, json: async () => body });

beforeEach(() => {
  resetStreamReach();
  engine.fetch.mockReset();
});

describe("installWay", () => {
  it("copies first only on a definite no; not known keeps streaming", async () => {
    reply({ blocked: true, reach: null, net_diag: null });
    expect(installWay(await readStreamReach(HOST))).toBe("upload");
    resetStreamReach();
    reply({ blocked: false });
    expect(installWay(await readStreamReach(HOST))).toBe("stream");
    resetStreamReach();
    // An older engine has no such route.
    reply({ error: "not found" }, false);
    expect(await readStreamReach(HOST)).toBeNull();
    resetStreamReach();
    engine.fetch.mockRejectedValue(new Error("offline"));
    expect(installWay(await readStreamReach(HOST))).toBe("stream");
  });

  it("a package in parts can only be streamed", () => {
    expect(installWay({ blocked: true, reach: null, netDiag: null }, true)).toBe("stream");
  });
});

describe("the check", () => {
  it("is asked once per console, and again when asked to", async () => {
    reply({ blocked: true });
    await readStreamReach(HOST);
    await readStreamReach(`${HOST}:9113`);
    expect(engine.fetch).toHaveBeenCalledTimes(1);
    expect(engine.fetch.mock.calls[0][0]).toBe(`http://engine/api/pkg/install/reach?addr=${HOST}`);
    reply({ blocked: false });
    expect((await readStreamReach(HOST, true))?.blocked).toBe(false);
    expect((await readStreamReach(HOST))?.blocked).toBe(false);
    await readStreamReach("192.168.1.20");
    expect(engine.fetch).toHaveBeenCalledTimes(3);
  });

  it("never holds a press for long", async () => {
    engine.fetch.mockReturnValue(new Promise(() => {}));
    expect(await reachForPress(HOST, 10)).toBeNull();
  });
});
