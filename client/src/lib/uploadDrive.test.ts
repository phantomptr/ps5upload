import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));

import type { Volume } from "../api/ps5";
import { usePkgStorageStore } from "./pkgStorage";
import { fitOnDrive, loadUploadDest, saveUploadDest, uploadDrive } from "./uploadDrive";

const GB = 1e9;
const HOST = "192.168.1.10";
const vol = (path: string, free = 500 * GB, over: Partial<Volume> = {}) =>
  ({ path, fs_type: "bfs", total_bytes: 2000 * GB, free_bytes: free, allocatable_bytes: free, writable: true, is_placeholder: false, ...over }) as Volume;

beforeEach(() => {
  const store = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => void store.set(k, v),
    removeItem: (k: string) => void store.delete(k),
  });
  vi.stubGlobal("window", { localStorage });
  usePkgStorageStore.setState({ defaults: {} });
});

describe("the remembered destination", () => {
  it("is kept per console, whatever the port in its address", () => {
    expect(loadUploadDest(HOST)).toBeNull();
    saveUploadDest(`${HOST}:9113`, { volume: "/mnt/ext1", subpath: "exfat" });
    expect(loadUploadDest(HOST)).toEqual({ volume: "/mnt/ext1", subpath: "exfat" });
    expect(loadUploadDest("192.168.1.20")).toBeNull();
  });
});

describe("uploadDrive", () => {
  const drives = [vol("/data"), vol("/mnt/ext1")];

  it("uses the chosen drive while it is there, or can't be checked", () => {
    expect(uploadDrive(HOST, "/mnt/ext1", drives)).toEqual({ volume: "/mnt/ext1", fellBack: false });
    expect(uploadDrive(HOST, "/mnt/ext1", null)).toEqual({ volume: "/mnt/ext1", fellBack: false });
    // A mounted image takes files too.
    const image = vol("/mnt/ps5upload/Game", 0, { source_image: "/data/Game.ffpkg" });
    expect(uploadDrive(HOST, image.path, [...drives, image]).volume).toBe(image.path);
  });

  it("with none chosen, goes where packages go on that console", () => {
    expect(uploadDrive(HOST, null, drives)).toEqual({ volume: "/data", fellBack: false });
    usePkgStorageStore.setState({ defaults: { [HOST]: "/mnt/ext1" } });
    expect(uploadDrive(HOST, null, drives).volume).toBe("/mnt/ext1");
    expect(uploadDrive("192.168.1.20", null, drives).volume).toBe("/data");
  });

  it("falls back, and says so, when the chosen drive is away", () => {
    expect(uploadDrive(HOST, "/mnt/usb0", drives)).toEqual({ volume: "/data", fellBack: true });
    expect(uploadDrive(HOST, "/mnt/ext1", [vol("/data"), vol("/mnt/ext1", 0, { is_placeholder: true })]).fellBack).toBe(true);
  });
});

describe("fitOnDrive", () => {
  const drives = [vol("/data", 40 * GB), vol("/mnt/ext1", 900 * GB), vol("/mnt/usb0", 300 * GB)];

  it("says by how much it is too big, and names the roomiest drive that takes it", () => {
    expect(fitOnDrive(100 * GB, "/data", drives)).toEqual({ verdict: "bad", shortBy: 60 * GB, better: "/mnt/ext1" });
    expect(fitOnDrive(2000 * GB, "/mnt/ext1", drives)?.better).toBeNull();
    expect(fitOnDrive(GB, "/mnt/ext1", drives)).toEqual({ verdict: "ok", shortBy: 0, better: null });
  });

  it("says nothing without a size or a reading of the drive", () => {
    expect(fitOnDrive(null, "/data", drives)).toBeNull();
    expect(fitOnDrive(GB, "/mnt/ext0", drives)).toBeNull();
  });
});
