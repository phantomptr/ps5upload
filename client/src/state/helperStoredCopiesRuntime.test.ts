import { afterEach, describe, expect, it, vi } from "vitest";

const replaced = vi.fn(async (..._a: unknown[]) => "updated" as const);
const dirs: Record<string, Array<{ name: string; kind: string }>> = {
  "/mnt": [{ name: "usb0", kind: "dir" }],
  "/data/ps5_autoloader": [
    { name: "autoload.txt", kind: "file" },
    { name: "ps5upload-13.1.56.elf", kind: "file" },
    { name: "kstuff.elf", kind: "file" },
  ],
};
vi.mock("../api/payloadManager", () => ({ pmOverview: async () => ({ present: false }) }));
vi.mock("../api/ps5", () => ({
  bundledPayloadPath: async () => "/app/ps5upload.elf",
  fsListDir: async (_h: string, path: string) => {
    if (!dirs[path]) throw new Error("no such folder");
    return dirs[path];
  },
  fsReadPreview: async () => ({ base64: btoa("kstuff.elf\n!5000\nps5upload-13.1.56.elf\n") }),
  helperReplaceCopy: (...a: unknown[]) => replaced(...a),
}));

import { updateHelperForRestart } from "./helperStoredCopiesRuntime";

afterEach(() => replaced.mockClear());

describe("updating the copy an autoloader starts, for a PS5 whose loader takes nothing from here (#1335, #1353)", () => {
  it("replaces the helper's file only, and keeps the old one beside it", async () => {
    const got = await updateHelperForRestart("192.0.2.1");
    expect(got).toEqual([
      { copy: { path: "/data/ps5_autoloader/ps5upload-13.1.56.elf", place: "autoloader", atBoot: true }, status: "updated" },
    ]);
    expect(replaced).toHaveBeenCalledTimes(1);
    expect(replaced.mock.calls[0].slice(0, 2)).toEqual(["192.0.2.1", "/data/ps5_autoloader/ps5upload-13.1.56.elf"]);
    expect(replaced.mock.calls[0][3]).toBe(true);
  });

  it("says which file could not be replaced", async () => {
    replaced.mockRejectedValueOnce(new Error("disk full"));
    const got = await updateHelperForRestart("192.0.2.1");
    expect(got[0]).toMatchObject({ status: "failed", error: "disk full" });
  });
});
