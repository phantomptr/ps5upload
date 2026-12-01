import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const set = vi.fn();
vi.mock("../api/saveBackup", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../api/saveBackup")>()),
  saveBackupApi: { set: (...a: unknown[]) => set(...a), view: vi.fn() },
}));

import {
  backupHosts,
  clampKeep,
  consoleChoicePatch,
  legacySettings,
  newConsoles,
  numberBoxLeft,
  perConsoleSupported,
  startSaveBackupSync,
} from "./autoSaveBackup";
import { useRosterStore } from "./roster";

describe("automatic save backup (engine-run)", () => {
  it("hands over an older version's settings only when a folder was set", () => {
    expect(legacySettings(JSON.stringify({ enabled: true, dir: "/Users/me/saves", keep: 99 }))).toEqual({
      enabled: true,
      dir: "/Users/me/saves",
      keep: 50,
    });
    expect(legacySettings(JSON.stringify({ enabled: true, dir: " " }))).toBeNull();
    expect(legacySettings(null)).toBeNull();
    expect(legacySettings("not json")).toBeNull();
  });

  it("lists every console in the app once, by bare address", () => {
    expect(backupHosts([{ host: "192.168.1.9" }, { host: "192.168.1.9:9021" }, { host: "10.0.0.2" }, { host: "" }])).toEqual([
      "10.0.0.2",
      "192.168.1.9",
    ]);
  });

  it("keeps the version count between 1 and 50", () => {
    expect(clampKeep(0)).toBe(1);
    expect(clampKeep(80)).toBe(50);
    expect(clampKeep("x")).toBe(5);
  });

  it("an emptied Versions to keep box saves nothing and goes back, where it saved 1", () => {
    // Selected to retype, deleted, then a click elsewhere.
    expect(numberBoxLeft("", 5, clampKeep)).toEqual({ save: null, show: "5" });
    expect(numberBoxLeft("  ", 5, clampKeep)).toEqual({ save: null, show: "5" });
    expect(numberBoxLeft("abc", 5, clampKeep)).toEqual({ save: null, show: "5" });
    // A real choice is saved; the same number is not sent again.
    expect(numberBoxLeft("3", 5, clampKeep)).toEqual({ save: 3, show: "3" });
    expect(numberBoxLeft("5", 5, clampKeep)).toEqual({ save: null, show: "5" });
    // Out of range: the nearest allowed, and the box says so (999 stayed on screen at 50).
    expect(numberBoxLeft("999", 50, clampKeep)).toEqual({ save: null, show: "50" });
    expect(numberBoxLeft("999", 5, clampKeep)).toEqual({ save: 50, show: "50" });
    expect(numberBoxLeft("0", 5, clampKeep)).toEqual({ save: 1, show: "1" });
  });
});


describe("which consoles the automatic backups copy (#1047)", () => {
  const roster = ["10.0.0.2", "10.0.0.3", "100.64.0.9"];

  it("a console added later is not included until turned on", () => {
    // 10.0.0.2 and 10.0.0.3 were on the engine's list before; 100.64.0.9 (a friend's PS5) is new.
    const settings = { hosts: ["10.0.0.2", "10.0.0.3"], skipped_hosts: [] };
    expect(newConsoles(roster, settings)).toEqual(["100.64.0.9"]);
    // Left out on purpose: no longer asked about.
    expect(newConsoles(roster, { ...settings, skipped_hosts: ["100.64.0.9"] })).toEqual([]);
  });

  it("the consoles on the engine's list when upgrading stay included", () => {
    // An engine's list from before: every console the app had, nothing left out yet.
    const upgraded = { hosts: ["10.0.0.2", "10.0.0.3", "100.64.0.9"], skipped_hosts: [] };
    expect(newConsoles(roster, upgraded)).toEqual([]);
    // An older engine (no per-console choice): nothing to ask, nothing changes.
    expect(newConsoles(roster, { hosts: ["10.0.0.2"] })).toEqual([]);
    expect(perConsoleSupported({ hosts: [] } as never)).toBe(false);
    expect(perConsoleSupported({ skipped_hosts: [] })).toBe(true);
  });

  it("turning a console on asks for its first backup; off keeps it off", () => {
    expect(consoleChoicePatch("10.0.0.9", true, true)).toEqual({
      add_hosts: ["10.0.0.9"],
      include_hosts: ["10.0.0.9"],
    });
    expect(consoleChoicePatch("10.0.0.9", false, true)).toEqual({ skip_hosts: ["10.0.0.9"] });
    // An older engine knows only remove_hosts.
    expect(consoleChoicePatch("10.0.0.9", false, false)).toEqual({ remove_hosts: ["10.0.0.9"] });
  });
});

describe("the console list and the engine", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    set.mockReset();
    useRosterStore.setState({ profiles: [{ host: "10.0.0.2" }] as never });
  });
  afterEach(() => vi.useRealTimers());

  it("never gives the engine a console added to the app (#1047)", async () => {
    set.mockResolvedValue({});
    const stop = startSaveBackupSync();
    await vi.advanceTimersByTimeAsync(0);
    useRosterStore.setState({ profiles: [{ host: "10.0.0.2" }, { host: "100.64.0.9" }] as never });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(set).not.toHaveBeenCalled();
    stop();
  });

  it("takes a console the app forgets off, trying again until the engine is up", async () => {
    set.mockRejectedValueOnce(new Error("engine not up")).mockRejectedValueOnce(new Error("engine not up")).mockResolvedValue({});
    useRosterStore.setState({ profiles: [{ host: "10.0.0.2" }, { host: "10.0.0.3" }] as never });
    const stop = startSaveBackupSync();
    useRosterStore.setState({ profiles: [{ host: "10.0.0.2" }] as never });
    await vi.advanceTimersByTimeAsync(0);
    expect(set).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(set).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(20_000);
    expect(set).toHaveBeenCalledTimes(3);
    expect(set).toHaveBeenLastCalledWith({ remove_hosts: ["10.0.0.3"] });
    await vi.advanceTimersByTimeAsync(600_000);
    expect(set).toHaveBeenCalledTimes(3);
    stop();
  });

  it("a console removed while another removal is on its way is still taken off", async () => {
    useRosterStore.setState({ profiles: [{ host: "10.0.0.2" }, { host: "10.0.0.3" }, { host: "10.0.0.4" }] as never });
    let land: (v: unknown) => void = () => {};
    set.mockImplementationOnce(() => new Promise((r) => (land = r))).mockResolvedValue({});
    const stop = startSaveBackupSync();
    useRosterStore.setState({ profiles: [{ host: "10.0.0.2" }, { host: "10.0.0.4" }] as never });
    await vi.advanceTimersByTimeAsync(0);
    expect(set).toHaveBeenCalledTimes(1);
    useRosterStore.setState({ profiles: [{ host: "10.0.0.2" }] as never });
    await vi.advanceTimersByTimeAsync(0);
    expect(set).toHaveBeenCalledTimes(1);
    land({});
    await vi.advanceTimersByTimeAsync(0);
    expect(set).toHaveBeenLastCalledWith({ remove_hosts: ["10.0.0.4"] });
    stop();
  });

  it("stops trying when stopped", async () => {
    set.mockRejectedValue(new Error("engine not up"));
    useRosterStore.setState({ profiles: [{ host: "10.0.0.2" }, { host: "10.0.0.3" }] as never });
    const stop = startSaveBackupSync();
    useRosterStore.setState({ profiles: [{ host: "10.0.0.2" }] as never });
    await vi.advanceTimersByTimeAsync(0);
    stop();
    const calls = set.mock.calls.length;
    await vi.advanceTimersByTimeAsync(600_000);
    expect(set).toHaveBeenCalledTimes(calls);
  });
});
