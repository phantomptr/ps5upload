import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("../state/engine", () => ({ getEngineUrl: () => "http://engine" }));

import type { Volume } from "../api/ps5";
import {
  canNameDrive,
  driveLabel,
  driveNameFor,
  namedDriveOf,
  needsDriveMarker,
  setDriveName,
  volumeHolding,
} from "./driveNames";

const vol = (path: string, over: Partial<Volume> = {}): Volume => ({
  path,
  fs_type: "exfatfs",
  total_bytes: 2e12,
  free_bytes: 1e12,
  writable: true,
  ...over,
});

// #1161: two same-size USB drives that swap /mnt/usb0 and /mnt/usb1 when reconnected.
const games = vol("/mnt/usb0", { drive_id: "exfat-1111aaaa-100", drive_name: "Games SSD" });
const backup = vol("/mnt/usb1", { drive_id: "exfat-2222bbbb-100", drive_name: "Backup HDD" });
const internal = vol("/data", { fs_type: "nullfs", drive_id: "internal" });

describe("drive names (#1161)", () => {
  it("finds the drive holding a path by the longest mount", () => {
    const list = [internal, games, backup, vol("/mnt/usb10", { drive_name: "Other" })];
    expect(volumeHolding("/mnt/usb1/homebrew/Game", list)).toBe(backup);
    expect(volumeHolding("/mnt/usb10/x", list)?.path).toBe("/mnt/usb10");
    expect(volumeHolding("/mnt/usb1", list)).toBe(backup);
    expect(volumeHolding("/mnt/usb1/", list)).toBe(backup);
    expect(volumeHolding("/data/homebrew", list)).toBe(internal);
    expect(volumeHolding("/system/x", list)).toBeNull();
    expect(volumeHolding("/mnt/usb1", null)).toBeNull();
  });

  it("says the name with the path it is mounted at now", () => {
    expect(namedDriveOf("/mnt/usb1/homebrew/Game", [games, backup])).toBe("Backup HDD (/mnt/usb1)");
    // Swapped: the engine put the names on by the drives' ids; the label follows.
    const swapped = [
      { ...backup, path: "/mnt/usb0" },
      { ...games, path: "/mnt/usb1" },
    ];
    expect(namedDriveOf("/mnt/usb0/homebrew/Game", swapped)).toBe("Backup HDD (/mnt/usb0)");
    expect(driveNameFor("/mnt/usb1/x", swapped)).toBe("Games SSD");
  });

  it("shows only the path for a drive without a name", () => {
    expect(namedDriveOf("/data/homebrew", [internal])).toBeNull();
    expect(driveLabel(internal)).toBe("/data");
    expect(driveLabel({ path: "/mnt/usb0", drive_name: "  " })).toBe("/mnt/usb0");
    expect(driveNameFor("/mnt/usb0/x", [vol("/mnt/usb0")])).toBeNull();
  });

  it("offers naming only for a drive the helper identified", () => {
    expect(canNameDrive(games)).toBe(true);
    expect(canNameDrive(internal)).toBe(true);
    expect(canNameDrive(vol("/mnt/usb0"))).toBe(false);
    expect(canNameDrive(vol("/mnt/usb0", { drive_id: "" }))).toBe(false);
  });

  it("offers a marker file only for a writable USB / M.2 drive the new helper couldn't identify", () => {
    const why = "ident /dev/da1p1: open errno 1; mark: none";
    const unknown = vol("/mnt/usb0", { drive_id: "", drive_id_why: why });
    expect(needsDriveMarker(unknown)).toBe(true);
    expect(canNameDrive(unknown)).toBe(true);
    expect(needsDriveMarker(vol("/mnt/ext1", { fs_type: "bfs", drive_id_why: why }))).toBe(true);
    // Identified already, an older helper (no why), read-only, or not a drive slot: no marker.
    expect(needsDriveMarker(games)).toBe(false);
    expect(needsDriveMarker(vol("/mnt/usb0"))).toBe(false);
    expect(needsDriveMarker(vol("/mnt/usb0", { drive_id_why: why, writable: false }))).toBe(false);
    expect(needsDriveMarker(vol("/mnt/ps5upload/x", { drive_id_why: why }))).toBe(false);
    expect(needsDriveMarker(vol("/data", { drive_id_why: why }))).toBe(false);
  });
});

describe("setDriveName", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("sends the drive id and name to the engine", async () => {
    const fetch = vi.fn(async () => new Response(JSON.stringify({ drive_id: "x", name: "Backup HDD" }), { status: 200 }));
    vi.stubGlobal("fetch", fetch);
    await expect(setDriveName("192.0.2.5", "exfat-2222bbbb-100", " Backup HDD ")).resolves.toBe("Backup HDD");
    const [url, init] = fetch.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("http://engine/api/ps5/drive-name");
    expect(init.method).toBe("PUT");
    expect(JSON.parse(String(init.body))).toEqual({ addr: "192.0.2.5", drive_id: "exfat-2222bbbb-100", name: " Backup HDD " });
  });

  it("sends the path of a drive without an id, so the engine can mark it", async () => {
    const fetch = vi.fn(async () => new Response(JSON.stringify({ drive_id: "mark-x", name: "USB" }), { status: 200 }));
    vi.stubGlobal("fetch", fetch);
    await setDriveName("h", "", "USB", "/mnt/usb0");
    await setDriveName("h", "disk-abcd1234-p1", "USB", "/mnt/usb0");
    const bodies = fetch.mock.calls.map((c) => JSON.parse(String((c as unknown as [string, RequestInit])[1].body)));
    expect(bodies[0]).toEqual({ addr: "h", drive_id: "", name: "USB", path: "/mnt/usb0" });
    expect(bodies[1]).toEqual({ addr: "h", drive_id: "disk-abcd1234-p1", name: "USB" });
  });

  it("passes on the engine's refusal", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ error: "can't be named" }), { status: 400 })));
    await expect(setDriveName("h", "", "x")).rejects.toThrow("can't be named");
  });
});
