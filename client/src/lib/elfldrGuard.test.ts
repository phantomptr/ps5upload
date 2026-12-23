import { beforeEach, describe, expect, it } from "vitest";

import { ourElfldrPid, resetElfldrGuard, swapElfldr, waitForLoader, type LoaderHealth } from "./elfldrGuard";

let now = 0;
const clock = { now: () => now, sleep: async (ms: number) => void (now += ms) };

beforeEach(() => {
  now = 1_000_000;
  resetElfldrGuard();
});

describe("waiting for the console's loader", () => {
  it("goes ahead at once when it answers", async () => {
    let asked = 0;
    const r = await waitForLoader("10.0.0.2", { health: async () => (asked++, "healthy"), ...clock });
    expect(r).toBe("healthy");
    expect(asked).toBe(1);
  });

  it("waits out a patched elfldr's 15 s deadline when it is stuck, then asks once more", async () => {
    const answers: LoaderHealth[] = ["stuck", "healthy"];
    let asked = 0;
    const r = await waitForLoader("10.0.0.2", {
      health: async () => (asked++, answers.shift() ?? "healthy"),
      ...clock,
    });
    expect(r).toBe("healthy");
    expect(asked).toBe(2);
    expect(now - 1_000_000).toBe(20_000);
  });

  it("gives up after 20 s on a stock elfldr that stays stuck, having asked it only twice", async () => {
    let asked = 0;
    const r = await waitForLoader("10.0.0.2", { health: async () => (asked++, "stuck"), ...clock });
    expect(r).toBe("stuck");
    expect(asked).toBe(2);
    expect(now - 1_000_000).toBeGreaterThanOrEqual(20_000);
  });

  it("never blocks a send on a check that fails", async () => {
    const r = await waitForLoader("10.0.0.2", {
      health: async () => {
        throw new Error("engine too old");
      },
      ...clock,
    });
    expect(r).toBe("unknown");
  });
});

describe("PS5Upload's own elfldr, when the person asks for it", () => {
  const with_ = (outcome: unknown, playlistRuns = false) => {
    const calls: string[] = [];
    return { calls, deps: { ensure: async (h: string) => (calls.push(h), outcome), playlistRuns: () => playlistRuns } };
  };

  it("says it runs now, and remembers which process it is", async () => {
    for (const action of ["upgraded", "current"]) {
      resetElfldrGuard();
      const { calls, deps } = with_({ action, pid: 51, reason: null });
      expect(await swapElfldr("10.0.0.2", deps)).toBe("ours");
      expect(calls).toEqual(["10.0.0.2"]);
      expect(ourElfldrPid("10.0.0.2")).toBe(51);
      expect(ourElfldrPid("10.0.0.3")).toBeNull();
    }
  });

  it("says the loader was left alone when the engine would not swap it", async () => {
    const { deps } = with_({ action: "skipped", pid: 84, reason: "game_running" });
    expect(await swapElfldr("10.0.0.2", deps)).toBe("left");
    expect(ourElfldrPid("10.0.0.2")).toBeNull();
  });

  it("does not swap under a playlist that is still sending", async () => {
    const { calls, deps } = with_({ action: "upgraded", pid: 51 }, true);
    expect(await swapElfldr("10.0.0.2", deps)).toBe("left");
    expect(calls).toEqual([]);
  });
});
