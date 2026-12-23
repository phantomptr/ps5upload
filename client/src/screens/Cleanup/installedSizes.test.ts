import { describe, expect, it } from "vitest";

import type { InstalledTitle } from "../../api/ps5";
import { bySize, installedSize, isOnDrive, type SizeSources } from "./installedSizes";

const from: SizeSources = {
  inventory: async (id) =>
    id === "PPSA00001"
      ? [
          { kind: "dlc", path: "/user/addcont/PPSA00001/X/ac.pkg", size: 5 },
          { kind: "base", path: "/mnt/ext0/user/app/PPSA00001/app.pkg", size: 90 },
        ]
      : [],
  foldersIn: async (dir): Promise<Record<string, { bytes: number }>> => (dir === "/data/homebrew" ? { Known: { bytes: 40 } } : {}),
  library: [{ kind: "image", path: "/mnt/usb0/homebrew/G.exfat", size: 70 }],
};
const title = (over: Partial<InstalledTitle>) =>
  ({ titleId: "PPSA00001", titleName: "A", origin: "pkg", imageBacked: false, source: "", system: false, ...over }) as InstalledTitle;

describe("how much room an installed game takes", () => {
  it("is its package with updates and add-ons, or its image or folder when that is known", async () => {
    expect(await installedSize(title({}), from)).toEqual({ bytes: 95, path: "/mnt/ext0/user/app/PPSA00001/app.pkg" });
    const run = (source: string) => installedSize(title({ origin: "registered", source }), from);
    expect((await run("/mnt/usb0/homebrew/G.exfat"))?.bytes).toBe(70);
    expect((await run("/data/homebrew/Known"))?.bytes).toBe(40);
  });

  it("is unknown, never 0, for a folder nobody measured or a package not found", async () => {
    expect(await installedSize(title({ origin: "registered", source: "/data/homebrew/New" }), from)).toBeNull();
    expect(await installedSize(title({ titleId: "PPSA00002" }), from)).toBeNull();
  });

  it("lists the largest first, then those of unknown size, the longest unplayed first", () => {
    const row = (titleName: string, bytes: number | null, lastPlayedMs: number | null) => ({
      title: title({ titleName }),
      size: bytes === null ? null : { bytes, path: "/data/x" },
      lastPlayedMs,
    });
    const rows = [row("New", null, 900), row("Small", 10, 1), row("Never", null, null), row("Big", 90, 5)];
    expect(rows.sort(bySize).map((r) => r.title.titleName)).toEqual(["Big", "Small", "Never", "New"]);
  });

  it("knows the drive a game is on, and leaves out one it can't place", () => {
    const vols = ["/data", "/mnt/ext0"];
    expect(isOnDrive({ bytes: 1, path: "/user/app/X/app.pkg" }, "/data", vols)).toBe(true);
    expect(isOnDrive({ bytes: 1, path: "/mnt/ext0/user/app/X/app.pkg" }, "/data", vols)).toBe(false);
    expect(isOnDrive(null, "/data", vols)).toBe(false);
  });
});
