import { describe, expect, it, vi } from "vitest";

import { MAX_POLL_FAILURES, readWithRetries } from "./pollRead";

describe("readWithRetries", () => {
  const sleep = vi.fn(async () => {});

  it("rides out failures and returns the read that worked", async () => {
    const read = vi
      .fn<() => Promise<string>>()
      .mockRejectedValueOnce(new Error("engine restarting"))
      .mockRejectedValueOnce(new Error("engine restarting"))
      .mockResolvedValue("running");
    await expect(readWithRetries(read, sleep)).resolves.toBe("running");
    expect(read).toHaveBeenCalledTimes(3);
  });

  it("gives up with the last error after the limit", async () => {
    const read = vi.fn(async () => {
      throw new Error("still down");
    });
    await expect(readWithRetries(read, sleep)).rejects.toThrow("still down");
    expect(read).toHaveBeenCalledTimes(MAX_POLL_FAILURES);
  });

  it("does not ask again when the engine says it has no such job", async () => {
    const read = vi.fn(async () => {
      throw new Error("job not found");
    });
    await expect(readWithRetries(read, sleep)).rejects.toThrow("job not found");
    expect(read).toHaveBeenCalledTimes(1);
  });

  // 13.0.6: an archive's unpack was given up on after six reads, about five seconds, while its
  // job went on in the engine (and, set to free the archive, went on deleting it).
  it("keeps asking a long job for as long as it is told to, then gives up", async () => {
    let t = 0;
    const tick = async (ms: number) => void (t += ms);
    let reads = 0;
    const read = async () => {
      reads++;
      if (t < 60_000) throw new Error("no answer");
      return "running";
    };
    await expect(readWithRetries(read, tick, 180_000, () => t)).resolves.toBe("running");
    expect(reads).toBeGreaterThan(MAX_POLL_FAILURES);

    t = 0;
    const never = vi.fn(async () => {
      throw new Error("no answer");
    });
    await expect(readWithRetries(never, tick, 180_000, () => t)).rejects.toThrow("no answer");
    expect(t).toBeGreaterThanOrEqual(180_000);
    // An engine that says it has no such job is still final at once.
    const gone = vi.fn(async () => {
      throw new Error("job not found");
    });
    await expect(readWithRetries(gone, tick, 180_000, () => t)).rejects.toThrow("job not found");
    expect(gone).toHaveBeenCalledTimes(1);
  });
});
