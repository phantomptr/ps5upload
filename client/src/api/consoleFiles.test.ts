import { afterEach, describe, expect, it, vi } from "vitest";
import {
  consoleFileGetUrl,
  fetchConsoleStat,
  folderRebindSet,
  importLocalCheat,
  minionSet,
  openGameHub,
  putAmprEmu,
} from "./consoleFiles";
vi.mock("../state/engine", () => ({ getEngineUrl: () => "http://engine" }));
afterEach(() => vi.unstubAllGlobals());
function reply(body: object, status = 200) {
  const fetcher = vi
    .fn()
    .mockImplementation(
      async (_input: RequestInfo | URL, _init?: RequestInit) =>
        new Response(JSON.stringify(body), { status }),
    );
  vi.stubGlobal("fetch", fetcher);
  return fetcher;
}
describe("paired console controls", () => {
  it("opens a game's Game Hub and tells an older helper apart", async () => {
    const fetcher = reply({ ok: true });
    expect(await openGameHub("10.0.0.2", "PPSA01234")).toBe(true);
    expect(fetcher.mock.calls[0][0]).toBe("http://engine/api/ps5/app/hub");
    expect(JSON.parse(fetcher.mock.calls[0][1].body)).toEqual({ addr: "10.0.0.2", title_id: "PPSA01234" });
    reply({ error: "unsupported" }, 501);
    expect(await openGameHub("10.0.0.2", "PPSA01234")).toBe(false);
    reply({ error: "This PS5's firmware cannot open console links" }, 502);
    await expect(openGameHub("10.0.0.2", "PPSA01234")).rejects.toThrow("firmware");
  });
  it("reads and sets the folder game re-bind setting (#1184)", async () => {
    const fetcher = reply({ supported: true, enabled: false, mounter: "kraken" });
    expect(await folderRebindSet("10.0.0.2", false)).toEqual({
      supported: true,
      enabled: false,
      mounter: "kraken",
    });
    expect(fetcher.mock.calls[0][0]).toBe("http://engine/api/ps5/folder-rebind");
    expect(JSON.parse(fetcher.mock.calls[0][1].body)).toEqual({ addr: "10.0.0.2", enabled: false });
    await folderRebindSet("10.0.0.2");
    expect(JSON.parse(fetcher.mock.calls[1][1].body)).toEqual({ addr: "10.0.0.2" });
    reply({ supported: false });
    expect(await folderRebindSet("10.0.0.2")).toEqual({ supported: false });
    reply({ supported: true });
    await expect(folderRebindSet("10.0.0.2")).rejects.toThrow();
  });
  it("reads and sets Minion without changing LAN access", async () => {
    const fetcher = reply({
      supported: true,
      tile: true,
      tile_busy: true,
      tile_failed: false,
    });
    await minionSet("10.0.0.2", { tile: true });
    expect(fetcher.mock.calls[0][0]).toBe("http://engine/api/ps5/minion/tile");
    expect(JSON.parse(fetcher.mock.calls[0][1].body)).toEqual({
      addr: "10.0.0.2",
      tile: true,
    });
    await minionSet("10.0.0.2", {});
    expect(JSON.parse(fetcher.mock.calls[1][1].body)).not.toHaveProperty(
      "tile",
    );
  });
  it("passes the helper's tile result through when it sends one", async () => {
    reply({
      supported: true,
      tile: false,
      tile_busy: false,
      tile_failed: false,
      tile_result: "hidden",
    });
    expect(await minionSet("h", { tile: false })).toMatchObject({
      tile: false,
      tile_result: "hidden",
    });
    reply({ supported: true, tile: false, tile_busy: false, tile_failed: false });
    expect(await minionSet("h", {})).not.toHaveProperty("tile_result");
  });
  it("passes why adding the tile failed through, and drops an empty reason", async () => {
    reply({
      supported: true,
      tile: true,
      tile_busy: false,
      tile_failed: true,
      tile_result: "failed",
      tile_error: "not_listed",
    });
    expect(await minionSet("h", {})).toMatchObject({ tile_failed: true, tile_error: "not_listed" });
    reply({ supported: true, tile: true, tile_busy: false, tile_failed: false, tile_error: "" });
    expect(await minionSet("h", {})).not.toHaveProperty("tile_error");
  });
  it("turns Minion off and on and reports whether the helper can", async () => {
    const fetcher = reply({
      supported: true,
      tile: true,
      enabled: false,
      tile_busy: true,
      tile_failed: false,
      tile_result: "",
    });
    expect(await minionSet("10.0.0.2", { enabled: false })).toMatchObject({
      enabled: false,
      tile: true,
      tile_busy: true,
    });
    expect(JSON.parse(fetcher.mock.calls[0][1].body)).toEqual({
      addr: "10.0.0.2",
      enabled: false,
    });
    // A helper without the switch sends no `enabled`: the screen then keeps only the tile buttons.
    reply({ supported: true, tile: true, tile_busy: false, tile_failed: false });
    expect(await minionSet("h")).not.toHaveProperty("enabled");
  });
  it("feature detects old helpers and rejects malformed settings", async () => {
    reply({ supported: false });
    expect(await minionSet("h", {})).toEqual({ supported: false });
    reply({ supported: true });
    await expect(minionSet("h", {})).rejects.toThrow("Invalid Minion");
  });
  it("rejects invalid stats and surfaces helper errors", async () => {
    reply({ kind: "file", mode: "0644" });
    await expect(fetchConsoleStat("h", "/data/x")).rejects.toThrow(
      "Invalid file stat",
    );
    reply({ error: "permission denied" }, 502);
    await expect(fetchConsoleStat("h", "/data/x")).rejects.toThrow(
      "permission denied",
    );
  });
  it("imports via the engine and requires a confirmed destination", async () => {
    const fetcher = reply({
      ok: true,
      path: "/data/ps5upload/cheats/json/PPSA00001.json",
    });
    expect((await importLocalCheat("h", "/tmp/PPSA00001.json")).path).toContain(
      "PPSA00001.json",
    );
    expect(JSON.parse(fetcher.mock.calls[0][1].body).path).toBe(
      "/tmp/PPSA00001.json",
    );
    reply({ ok: false, error: "already exists" });
    await expect(importLocalCheat("h", "/tmp/PPSA00001.json")).rejects.toThrow(
      "already exists",
    );
  });
  it("puts the AMPR emulator on the console only when asked, and says why it could not", async () => {
    const fetcher = reply({ version: "0.4.2.1", path: "/data/ps5upload/convert/runtime/ampr_emu-0.4.2.1/libSceAmpr.sprx", written: true });
    expect(await putAmprEmu("ps5-test")).toEqual({
      version: "0.4.2.1",
      path: "/data/ps5upload/convert/runtime/ampr_emu-0.4.2.1/libSceAmpr.sprx",
      written: true,
    });
    expect(fetcher.mock.calls[0][0]).toBe("http://engine/api/ps5/convert-ampr-emu");
    expect(fetcher.mock.calls[0][1].method).toBe("POST");
    expect(JSON.parse(fetcher.mock.calls[0][1].body)).toEqual({ host: "ps5-test" });
    reply({ error: "ampr_emu 0.4.2.1 could not be had on this computer: offline" }, 502);
    await expect(putAmprEmu("ps5-test")).rejects.toThrow("could not be had");
    reply({ version: 1 });
    await expect(putAmprEmu("ps5-test")).rejects.toThrow("Invalid AMPR emulator reply");
  });
});

describe("consoleFileGetUrl", () => {
  it("names the console and the path, escaped", () => {
    const url = new URL(consoleFileGetUrl("192.168.1.5", "/data/My Game & co/a#1.pkg"));
    expect(url.origin + url.pathname).toBe("http://engine/api/ps5/fs/get");
    expect(url.searchParams.get("addr")).toBe("192.168.1.5");
    expect(url.searchParams.get("path")).toBe("/data/My Game & co/a#1.pkg");
  });
});
