import { describe, expect, it } from "vitest";

import type { LogEntry, LogLevel } from "../state/logs";
import { aiHelpText, linesAround } from "./aiHelp";

const now = Date.UTC(2026, 11, 21, 12, 0, 0);
let id = 0;
const line = (level: LogLevel, agoMs: number, message: string): LogEntry => ({
  id: id++,
  timestamp: now - agoMs,
  level,
  source: "upload",
  message,
});
const base = { appVersion: "13.1.54", platform: "macOS", helperVersion: null, kernel: null, now };

describe("aiHelp", () => {
  it("keeps recent warnings and errors, and the last minute's other lines", () => {
    const entries = [
      line("error", 11 * 60_000, "too old"),
      line("warn", 5 * 60_000, "warned"),
      line("info", 5 * 60_000, "old info"),
      line("debug", 1_000, "noise"),
      line("info", 1_000, "started"),
      line("error", 500, "failed"),
    ];
    expect(linesAround(entries, now).map((e) => e.message)).toEqual(["warned", "started", "failed"]);
  });

  it("keeps the newest lines when there are too many", () => {
    const entries = Array.from({ length: 100 }, (_, n) => line("error", 100 - n, `e${n}`));
    const kept = linesAround(entries, now);
    expect(kept).toHaveLength(40);
    expect(kept[kept.length - 1]?.message).toBe("e99");
  });

  // Built here, not spelled out: a secret scanner cannot tell a made-up one.
  const madeUp = ["made", "up", "value"].join("-");

  it("says what happened and removes addresses, secrets and the user's folder", () => {
    const text = aiHelpText({
      ...base,
      title: "Upload to 192.168.1.50 failed",
      detail: "/Users/bob/games/a.pkg password=hunter2",
      entries: [line("error", 10, `POST http://192.168.1.50:9120 token="${madeUp}"`)],
    });
    expect(text).toContain("Error: Upload to <ip-1> failed");
    for (const secret of ["192.168.1.50", "bob", "hunter2", madeUp]) {
      expect(text).not.toContain(secret);
    }
    expect(text).toContain("App: 13.1.54 on macOS");
  });

  it("does not repeat a detail that says the same as the title", () => {
    const text = aiHelpText({ ...base, title: "Failed", detail: "Failed", entries: [] });
    expect(text).not.toContain("Details:");
    expect(text).toContain("(nothing logged)");
  });
});
