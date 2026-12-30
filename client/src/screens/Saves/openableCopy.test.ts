import { describe, expect, it } from "vitest";

import { openableMissing } from "./openableCopy";

const tr = (_k: string, _v: unknown, fallback?: string) => fallback ?? "";

describe("openableMissing", () => {
  it("says why a backup has no copy for other PS5s, and nothing when it has one or none was wanted", () => {
    expect(openableMissing({ made: false, why: "the game is running" }, tr as never)).toBe(
      "Backed up, but without a copy that other PS5s can open: the game is running",
    );
    expect(openableMissing({ made: false }, tr as never)).toBe(
      "Backed up, but without a copy that other PS5s can open",
    );
    expect(openableMissing({ made: true }, tr as never)).toBeNull();
    // Switched off, or an engine from before these copies.
    expect(openableMissing(null, tr as never)).toBeNull();
    expect(openableMissing(undefined, tr as never)).toBeNull();
  });
});
