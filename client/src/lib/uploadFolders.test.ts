import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  UPLOAD_FOLDERS_KEY,
  UPLOAD_FOLDERS_MAX,
  canSaveFolder,
  cleanFolder,
  readUploadFolders,
  removeUploadFolder,
  saveUploadFolder,
} from "./uploadFolders";

describe("uploadFolders", () => {
  const kept = new Map<string, string>();
  const storage = {
    getItem: (k: string) => kept.get(k) ?? null,
    setItem: (k: string, v: string) => void kept.set(k, v),
    removeItem: (k: string) => void kept.delete(k),
  };
  beforeEach(() => {
    kept.clear();
    vi.stubGlobal("window", { localStorage: storage });
    vi.stubGlobal("localStorage", storage);
  });

  it("cleans a typed folder, and refuses one that leaves the drive", () => {
    expect(cleanFolder(" /ps5upload//pkg_library/ ")).toBe("ps5upload/pkg_library");
    expect(cleanFolder("My Games/PS4")).toBe("My Games/PS4");
    for (const bad of ["", " / ", "a/../b", "..", "./a"]) expect(cleanFolder(bad)).toBeNull();
  });

  it("saves, keeps the order, and removes", () => {
    saveUploadFolder("ps5upload/pkg_library");
    saveUploadFolder("/games/");
    saveUploadFolder("ps5upload/pkg_library/"); // the same one again
    expect(readUploadFolders()).toEqual(["ps5upload/pkg_library", "games"]);
    expect(removeUploadFolder("ps5upload/pkg_library")).toEqual(["games"]);
    expect(readUploadFolders()).toEqual(["games"]);
  });

  it("offers to save only a new folder that is not built in, while there is room", () => {
    expect(canSaveFolder("ps5upload/pkg_library", [], ["ps5upload"])).toBe(true);
    expect(canSaveFolder("ps5upload/", [], ["ps5upload"])).toBe(false);
    expect(canSaveFolder("games", ["games"], [])).toBe(false);
    expect(canSaveFolder("", [], [])).toBe(false);
    const full = Array.from({ length: UPLOAD_FOLDERS_MAX }, (_, i) => `f${i}`);
    expect(canSaveFolder("one-more", full, [])).toBe(false);
  });

  it("reads a damaged list as what is still good in it", () => {
    localStorage.setItem(UPLOAD_FOLDERS_KEY, "{not json");
    expect(readUploadFolders()).toEqual([]);
    localStorage.setItem(UPLOAD_FOLDERS_KEY, JSON.stringify(["a", 3, "../x", "a", "b"]));
    expect(readUploadFolders()).toEqual(["a", "b"]);
  });
});
