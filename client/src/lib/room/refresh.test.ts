import { describe, expect, it } from "vitest";

import { minutesSince, REFRESH_BACK_MS, REFRESH_EVERY_MS, REFRESH_MAX_MS, refreshDelayMs } from "./refresh";

describe("the Rooms list's refresh", () => {
  it("never asks sooner than the hub's cache is worth", () => {
    expect(REFRESH_BACK_MS).toBeGreaterThanOrEqual(30_000);
    expect(refreshDelayMs(0)).toBe(REFRESH_EVERY_MS);
    expect(refreshDelayMs(0, true)).toBe(REFRESH_BACK_MS);
  });

  it("asks less often after each try that failed, up to a limit", () => {
    expect(refreshDelayMs(1)).toBe(2 * REFRESH_EVERY_MS);
    expect(refreshDelayMs(2)).toBe(4 * REFRESH_EVERY_MS);
    expect(refreshDelayMs(3)).toBe(REFRESH_MAX_MS);
    expect(refreshDelayMs(500)).toBe(REFRESH_MAX_MS);
    // Coming back to the page does not skip the wait after a failure.
    expect(refreshDelayMs(2, true)).toBe(4 * REFRESH_EVERY_MS);
  });

  it("counts whole minutes since the list was read", () => {
    expect(minutesSince(1000, 1000)).toBe(0);
    expect(minutesSince(0, 59_999)).toBe(0);
    expect(minutesSince(0, 60_000)).toBe(1);
    expect(minutesSince(0, 125_000)).toBe(2);
    // A clock set back: never negative.
    expect(minutesSince(5000, 0)).toBe(0);
  });
});
