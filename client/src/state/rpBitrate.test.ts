import { describe, expect, it } from "vitest";
import { refusedAtBitrate, RP_BITRATES } from "./remotePlay";

describe("a bitrate the PS5 does not take", () => {
  it("offers up to 100 Mbps, Auto first", () => {
    expect(RP_BITRATES.slice(0, 4)).toEqual([0, 100000, 75000, 50000]);
  });

  it("is given up for Auto when no picture came", () => {
    for (const kbps of [20000, 50000, 75000, 100000]) expect(refusedAtBitrate("video_refused", kbps, null)).toBe(true);
    // Auto itself, and what else can go wrong, are not that.
    expect(refusedAtBitrate("video_refused", 15000, null)).toBe(false);
    expect(refusedAtBitrate("video_refused", 0, null)).toBe(false);
    expect(refusedAtBitrate("busy", 100000, null)).toBe(false);
  });

  it("and when the PS5 soon stops at more than a real one is known to take", () => {
    expect(refusedAtBitrate("console_ended", 100000, 4000)).toBe(true);
    expect(refusedAtBitrate("lost", 75000, 14_000)).toBe(true);
    expect(refusedAtBitrate("console_ended", 100000, 60_000)).toBe(false);
    expect(refusedAtBitrate("console_ended", 50000, 4000)).toBe(false);
  });
});
