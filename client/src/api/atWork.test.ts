import { afterEach, describe, expect, it, vi } from "vitest";
import { engineAtWork } from "./atWork";

const answers = (status: number, body: unknown) =>
  vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify(body), { status })));
afterEach(() => vi.unstubAllGlobals());

describe("whether the engine is at work", () => {
  it("believes a clear no, and only that", async () => {
    answers(200, { busy: false, why: [] });
    expect(await engineAtWork()).toBe(false);
    answers(200, { busy: true, why: ["stream"] });
    expect(await engineAtWork()).toBe(true);
    answers(200, {});
    expect(await engineAtWork()).toBe(true);
  });

  it("an engine that can't be asked counts as busy; one from before the route doesn't", async () => {
    answers(500, {});
    expect(await engineAtWork()).toBe(true);
    vi.stubGlobal("fetch", vi.fn(async () => { throw new TypeError("refused"); }));
    expect(await engineAtWork()).toBe(true);
    answers(404, {});
    expect(await engineAtWork()).toBe(false);
  });
});
