import { afterEach, beforeEach, expect, it, vi } from "vitest";

const tail = vi.fn();
vi.mock("../api/ps5", () => ({ engineLogsTail: (since: number) => tail(since) }));

import { installEngineLogBridge } from "./engineLogBridge";
import { useLogsStore } from "./logs";

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

it("starts over when the engine restarted, and keeps the time each line was written", async () => {
  const now = Date.now();
  // The engine's lines; a cursor asks for what comes after it.
  let lines = [1, 2, 3].map((seq) => ({ seq, ts_ms: now - 60_000 + seq, level: "info", msg: `old ${seq}` }));
  tail.mockImplementation(async (since: number) => {
    const entries = lines.filter((l) => l.seq > since);
    return { entries, next_seq: entries[entries.length - 1]?.seq ?? since, latest_seq: lines[lines.length - 1].seq };
  });
  installEngineLogBridge();
  await vi.advanceTimersByTimeAsync(1100);
  const messages = () => useLogsStore.getState().entries.map((e) => e.message);
  expect(messages()).toEqual(["old 1", "old 2", "old 3"]);
  expect(useLogsStore.getState().entries[0].timestamp).toBe(now - 60_000 + 1);

  lines = [{ seq: 1, ts_ms: now, level: "warn", msg: "new 1" }];
  await vi.advanceTimersByTimeAsync(2200);
  expect(messages()).toEqual(["old 1", "old 2", "old 3", "new 1"]);
});
