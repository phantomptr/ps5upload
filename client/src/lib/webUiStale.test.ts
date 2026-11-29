import { describe, expect, it, vi } from "vitest";

import { buildStep, entryScripts, scriptName, STALE_ASK_EVERY_MS, staleStep, staleWatch } from "./webUiStale";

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

// 13.0.6: a page the browser restored from its cache after the engine was updated. The engine's
// first answer to it is already the new version, so only its own build tells.
describe("a page restored from the browser's cache after an update", () => {
  const OLD = `<!doctype html><html><head><script type="module" crossorigin src="./assets/index-AAAA1111.js"></script></head><body><div id="root"></div><script src="./boot-guard.js"></script></body></html>`;
  const NEW = OLD.replace("index-AAAA1111.js", "index-BBBB2222.js");

  it("reads a page's entry scripts by file name", () => {
    expect(entryScripts(OLD)).toEqual(["index-AAAA1111.js"]);
    // Under a prefix, with a query, single quotes, more than one; a plain script is not one.
    expect(
      entryScripts(`<script type='module' src='/ps5/assets/index-CC.js?v=1'></script><script src="x.js"></script><script type="module" src="/@vite/client"></script><script type="module">inline()</script>`),
    ).toEqual(["index-CC.js", "client"]);
    expect(entryScripts("<p>Sign in</p>")).toEqual([]);
    expect(scriptName("/src/main.tsx?t=17#x")).toBe("main.tsx");
  });

  it("reloads only when the page served now starts with other scripts", () => {
    const own = entryScripts(OLD);
    expect(buildStep({ own, served: entryScripts(NEW), reloadedFor: null, busy: false })).toBe("reload");
    expect(buildStep({ own, served: entryScripts(NEW), reloadedFor: null, busy: true })).toBe("wait");
    expect(buildStep({ own, served: entryScripts(OLD), reloadedFor: null, busy: false })).toBe("keep");
    // No answer, a page that is not the app's, or a page whose scripts could not be read.
    expect(buildStep({ own, served: null, reloadedFor: null, busy: false })).toBe("keep");
    expect(buildStep({ own, served: [], reloadedFor: null, busy: false })).toBe("keep");
    expect(buildStep({ own: [], served: entryScripts(NEW), reloadedFor: null, busy: false })).toBe("keep");
    // A dev server's page: several scripts, the same ones.
    expect(buildStep({ own: ["client", "main.tsx"], served: ["client", "main.tsx"], reloadedFor: null, busy: false })).toBe("keep");
    // Reloaded for that build and still the old page (a cache in between): not a loop.
    expect(buildStep({ own, served: entryScripts(NEW), reloadedFor: "index-BBBB2222.js", busy: false })).toBe("keep");
  });

  function setup(own: string, served: string | null) {
    const s = { version: "13.0.6" as string | null, served, busy: false, t: 0, store: new Map<string, string>() };
    const reload = vi.fn();
    const build = vi.fn(async () => ({ own: entryScripts(own), served: s.served === null ? null : entryScripts(s.served) }));
    const step = staleWatch({
      version: async () => s.version,
      build,
      busy: () => s.busy,
      reload,
      now: () => s.t,
      get: (k) => s.store.get(k) ?? null,
      set: (k, v) => void s.store.set(k, v),
    });
    return { s, reload, build, step };
  }

  it("reloads the old page at its first look, though the engine's version never changes under it", async () => {
    const { s, reload, step } = setup(OLD, NEW);
    await step();
    expect(reload).toHaveBeenCalledTimes(1);
    // Still the old page after that (a cache in between): once only.
    s.t += STALE_ASK_EVERY_MS;
    await step();
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it("keeps the page its origin serves, whatever version the engine it talks to has", async () => {
    // The legitimate case: this build, pointed at an engine of another version.
    const { s, reload, step } = setup(NEW, NEW);
    s.version = "12.0.0";
    await step();
    s.t += STALE_ASK_EVERY_MS;
    await step();
    expect(reload).not.toHaveBeenCalled();
  });

  it("keeps the page when its origin does not answer", async () => {
    const { reload, step } = setup(OLD, null);
    await step();
    expect(reload).not.toHaveBeenCalled();
  });

  it("waits for running work, then reloads at the next look", async () => {
    const { s, reload, step } = setup(OLD, NEW);
    s.busy = true;
    await step();
    expect(reload).not.toHaveBeenCalled();
    s.busy = false;
    await step();
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it("notices an update while the page is open even when the version stays the same", async () => {
    const { s, reload, step } = setup(OLD, OLD);
    await step();
    expect(reload).not.toHaveBeenCalled();
    s.served = NEW;
    s.t += STALE_ASK_EVERY_MS;
    await step();
    expect(reload).toHaveBeenCalledTimes(1);
  });
});
