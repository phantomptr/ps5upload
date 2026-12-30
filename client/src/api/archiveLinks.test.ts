import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("../state/engine", () => ({ getEngineUrl: () => "http://engine" }));
const box = vi.hoisted(() => new Map<string, string>());
vi.mock("../lib/safeStorage", () => ({
  safeGetItem: (k: string) => box.get(k) ?? null,
  safeSetItem: (k: string, v: string) => void box.set(k, v),
}));

import { usePkgStorageStore } from "../lib/pkgStorage";
import { archiveLinksApi, NoArchiveLinks } from "./archiveLinks";

const answers = (status: number, body: unknown) =>
  vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify(body), { status })));
afterEach(() => vi.unstubAllGlobals());

describe("the engine's lists of links, asked for", () => {
  it("knows an engine from before the lists by its answer for an unknown route", async () => {
    // Since 11.1.0 every unknown route is answered so.
    answers(404, { error: "no such route: /api/archive-links", code: "not_found" });
    await expect(archiveLinksApi.lists()).rejects.toBeInstanceOf(NoArchiveLinks);
    await expect(
      archiveLinksApi.add("10.0.0.5", ["https://example.com/a.zip"], { install: true, insecureTls: false }),
    ).rejects.toBeInstanceOf(NoArchiveLinks);
    // Before that, with no body worth the name.
    vi.stubGlobal("fetch", vi.fn(async () => new Response("Not Found", { status: 404 })));
    await expect(archiveLinksApi.lists()).rejects.toBeInstanceOf(NoArchiveLinks);
  });

  it("takes a list that is gone for what it is, not for an old engine", async () => {
    answers(404, { error: "no such list or entry", code: "no_such_list" });
    const gone = await archiveLinksApi.cancel("l1").catch((e: unknown) => e);
    expect(gone).not.toBeInstanceOf(NoArchiveLinks);
    expect((gone as Error).message).toBe("no such list or entry");
    answers(409, { error: "this list is being worked on: cancel it first", code: "list_running" });
    await expect(archiveLinksApi.remove("l1")).rejects.toThrow("cancel it first");
  });

  it("passes on that a typed password is to be remembered, only when it is", async () => {
    const sent: Record<string, unknown>[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: string, init: RequestInit) => {
        sent.push(JSON.parse(String(init.body)));
        return new Response("{}", { status: 200 });
      }),
    );
    await archiveLinksApi.password("l1", "open sesame");
    await archiveLinksApi.password("l1", "open sesame", true);
    expect(sent).toEqual([{ password: "open sesame" }, { password: "open sesame", remember: true }]);
  });

  it("tells the engine which drive this console keeps its packages on", async () => {
    const sent: Record<string, unknown>[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: string, init: RequestInit) => {
        sent.push(JSON.parse(String(init.body)));
        return new Response("{}", { status: 201 });
      }),
    );
    const opts = { install: true, insecureTls: false };
    await archiveLinksApi.add("10.0.0.5:9113", ["https://example.com/a.zip"], opts);
    expect(sent[0]).not.toHaveProperty("drive");
    usePkgStorageStore.getState().setDefault("10.0.0.5", "/mnt/ext1");
    await archiveLinksApi.add("10.0.0.5:9113", ["https://example.com/a.zip"], opts);
    expect(sent[1]).toMatchObject({ console: "10.0.0.5", drive: "/mnt/ext1", install: true });
    // Another console has its own, and a caller can say internal storage.
    await archiveLinksApi.add("10.0.0.6", ["https://example.com/a.zip"], opts);
    await archiveLinksApi.add("10.0.0.5", ["https://example.com/a.zip"], { ...opts, drive: null });
    expect(sent[2]).not.toHaveProperty("drive");
    expect(sent[3]).not.toHaveProperty("drive");
  });

  it("gives back the lists", async () => {
    answers(200, { lists: [{ id: "l1" }] });
    expect(await archiveLinksApi.lists()).toEqual([{ id: "l1" }]);
  });
});
