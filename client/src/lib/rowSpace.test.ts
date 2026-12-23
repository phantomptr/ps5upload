import { describe, expect, it } from "vitest";

import { mayGoElsewhere, roomNeededFor } from "./rowSpace";

type Row = Parameters<typeof roomNeededFor>[0];
const GB = 1024 ** 3;
const row = (over: Partial<Row> = {}): Row => ({
  status: "failed",
  sourceKind: "game-folder",
  errorReason: "preflight_insufficient_space",
  resolvedDest: "/mnt/ext1/homebrew/Game",
  bytesSent: 0,
  totalBytes: 0,
  estimatedBytes: 80 * GB,
  ...over,
});

describe("roomNeededFor", () => {
  it("names the upload's own drive and what is still to send", () => {
    expect(roomNeededFor(row())).toEqual({ neededBytes: 80 * GB, drive: "/mnt/ext1" });
    expect(
      roomNeededFor(
        row({ errorReason: "ava1_no_space", resolvedDest: "/data/homebrew/Game", totalBytes: 80 * GB, bytesSent: 30 * GB }),
      ),
    ).toEqual({ neededBytes: 50 * GB, drive: "internal" });
  });

  it("is null when room is not why it failed, or freeing the drive would not help", () => {
    expect(roomNeededFor(row({ errorReason: "source_missing" }))).toBeNull();
    expect(roomNeededFor(row({ errorReason: "preflight_insufficient_space_image" }))).toBeNull();
    expect(roomNeededFor(row({ status: "pending" }))).toBeNull();
  });

  it("an install says itself what it was short of", () => {
    const noSpace = { neededBytes: 60 * GB, drive: "internal" };
    expect(roomNeededFor(row({ sourceKind: "install", errorReason: null, noSpace }))).toEqual(noSpace);
    expect(mayGoElsewhere(row({ sourceKind: "install", errorReason: null, noSpace }))).toBe(false);
  });
});

describe("mayGoElsewhere", () => {
  it("a full drive or a taken name, never a copy from another console", () => {
    expect(mayGoElsewhere(row())).toBe(true);
    expect(mayGoElsewhere(row({ errorReason: "ava1_exists" }))).toBe(true);
    expect(mayGoElsewhere(row({ errorReason: "source_missing" }))).toBe(false);
    expect(mayGoElsewhere(row({ sourceKind: "ps5" }))).toBe(false);
  });
});
