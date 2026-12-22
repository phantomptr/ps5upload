import { describe, expect, it } from "vitest";

import type { LibraryEntry } from "../api/ps5";
import { noteScan, resetScanPace, SCAN_WAITS_MS, scanWaitMs } from "./libraryScanPace";

const game = (path: string, mtime = 1): LibraryEntry =>
  ({ kind: "game", name: path, path, volume: "/data", scope: "/data", size: 0, mtime }) as LibraryEntry;

describe("libraryScanPace", () => {
  it("waits longer while scans find the same, up to the longest wait", () => {
    const h = "192.168.1.60";
    expect(scanWaitMs(h)).toBe(SCAN_WAITS_MS[0]);
    const seen: number[] = [];
    for (let i = 0; i < 6; i++) {
      noteScan(h, [game("/data/b"), game("/data/a")]);
      seen.push(scanWaitMs(h));
    }
    expect(seen).toEqual([60_000, 120_000, 300_000, 600_000, 600_000, 600_000]);
  });

  it("goes back to a minute when something changed, but not for another order", () => {
    const h = "192.168.1.61";
    noteScan(h, [game("/data/a"), game("/data/b")]);
    noteScan(h, [game("/data/b"), game("/data/a")]);
    expect(scanWaitMs(h)).toBe(120_000);
    noteScan(h, [game("/data/a", 2), game("/data/b")]);
    expect(scanWaitMs(h)).toBe(60_000);
  });

  it("keeps each console's own pace, whatever port the address names", () => {
    noteScan("192.168.1.62:9120", []);
    noteScan("192.168.1.62", []);
    noteScan("192.168.1.63", []);
    expect(scanWaitMs("192.168.1.62")).toBe(120_000);
    expect(scanWaitMs("192.168.1.63")).toBe(60_000);
    resetScanPace("192.168.1.62");
    expect(scanWaitMs("192.168.1.62")).toBe(60_000);
  });
});
