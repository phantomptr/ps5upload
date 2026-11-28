import { describe, expect, it, vi } from "vitest";

import { STALE_ASK_EVERY_MS, staleStep, staleWatch } from "./webUiStale";

describe("staleStep", () => {
  it("keeps a page whose engine is the one it started with, or can't be asked", () => {
    expect(staleStep({ first: "13.0.1", now: "13.0.1", reloadedFor: null, busy: false })).toBe("keep");
    expect(staleStep({ first: "13.0.1", now: null, reloadedFor: null, busy: false })).toBe("keep");
    expect(staleStep({ first: null, now: "13.0.2", reloadedFor: null, busy: false })).toBe("keep");
  });

  it("reloads for a new engine, but not under running work and not twice for one version", () => {
    expect(staleStep({ first: "13.0.1", now: "13.0.2", reloadedFor: null, busy: false })).toBe("reload");
    expect(staleStep({ first: "13.0.1", now: "13.0.2", reloadedFor: "13.0.1", busy: false })).toBe("reload");
    expect(staleStep({ first: "13.0.1", now: "13.0.2", reloadedFor: null, busy: true })).toBe("wait");
    expect(staleStep({ first: "13.0.1", now: "13.0.2", reloadedFor: "13.0.2", busy: false })).toBe("keep");
  });
});

describe("staleWatch", () => {
  function setup() {
    const s = { version: "13.0.1" as string | null, busy: false, t: 0, store: new Map<string, string>() };
    const reload = vi.fn();
    const version = vi.fn(async () => s.version);
    const step = staleWatch({
      version,
      busy: () => s.busy,
      reload,
      now: () => s.t,
      get: (k) => s.store.get(k) ?? null,
      set: (k, v) => void s.store.set(k, v),
    });
    return { s, reload, version, step };
  }

  it("asks at most once a minute and reloads once the engine changed", async () => {
    const { s, reload, version, step } = setup();
    await step();
    await step();
    expect(version).toHaveBeenCalledTimes(1);
    s.version = "13.0.2";
    s.t += STALE_ASK_EVERY_MS - 1;
    await step();
    expect(reload).not.toHaveBeenCalled();
    s.t += 1;
    await step();
    expect(reload).toHaveBeenCalledTimes(1);
    // Still this page (a cache in between served the old one): not a loop.
    s.t += STALE_ASK_EVERY_MS;
    await step();
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it("waits for running work, then reloads at the next look", async () => {
    const { s, reload, step } = setup();
    await step();
    s.version = "13.0.2";
    s.busy = true;
    s.t += STALE_ASK_EVERY_MS;
    await step();
    expect(reload).not.toHaveBeenCalled();
    s.busy = false;
    await step();
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it("an engine that is restarting is not a new engine", async () => {
    const { s, reload, step } = setup();
    await step();
    s.version = null;
    s.t += STALE_ASK_EVERY_MS;
    await step();
    s.version = "13.0.1";
    s.t += STALE_ASK_EVERY_MS;
    await step();
    expect(reload).not.toHaveBeenCalled();
  });
});
