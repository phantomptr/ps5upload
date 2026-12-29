import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { saveBackupRunsApi, type BackupRunsNow, type BackupRunSummary } from "../api/saveBackup";
import { anyAwakeWork } from "../lib/awakeWork";
import * as engine from "./engine";
import { routeForTask, summarize } from "./activitySummary";
import { anyWorkRunning, runningWorkName } from "./runningWork";
import {
  applySaveBackupRuns,
  IDLE_MS,
  lookAtSaveBackups,
  resetSaveBackupWatch,
  RUN_MS,
  saveBackupChanged,
  startSaveBackupWatch,
} from "./saveBackupRuns";
import { workLeft } from "./shutdownAfter";
import { commandTask, taskCapabilities } from "./taskControls";
import { useTaskStore } from "./tasks";
import { busyTasks } from "./update";

const run = (over: Partial<BackupRunSummary> = {}): BackupRunSummary => ({
  id: "local-1",
  trigger: "auto",
  started_at: 1_000_000,
  ended_at: 0,
  state: "running",
  reason_code: null,
  reason: null,
  total: 113,
  verified: 31,
  failed: 0,
  skipped: 0,
  left: 82,
  read_failed: 0,
  bytes_total: 13_000,
  bytes_done: 3_900,
  first_error: null,
  places: {},
  ...over,
});
const now = (over: Partial<BackupRunsNow> = {}): BackupRunsNow => ({ share: null, local: null, now: 1_060_000, ...over });
const rows = () => useTaskStore.getState().tasks;
const strip = () =>
  summarize(rows(), { now: Date.now(), sessionStart: 0, seen: new Set() });

beforeEach(() => {
  useTaskStore.setState({ tasks: [] });
  resetSaveBackupWatch();
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("a save backup the engine runs, in Activity (#1412)", () => {
  it("shows with its progress, and opens Backup progress", () => {
    const place = { verified: 1, failed: 0, skipped: 0, left: 1, first_error: null };
    applySaveBackupRuns(now({ local: run({ places: { local: place, drive: place } }) }));
    expect(rows()).toHaveLength(1);
    const p = strip().primary!;
    expect(p.pct).toBeCloseTo(30);
    expect(p.staleMin).toBeNull();
    expect(p.task).toMatchObject({
      kind: "save-backup",
      status: "running",
      label: "Automatic save backup",
      detail: "31 of 113 saves · This computer, PS5 drive",
    });
    // Counted from when it began, not from when this window saw it.
    expect(Date.now() - Date.parse(p.task.createdAt)).toBeGreaterThanOrEqual(60_000);
    expect(routeForTask(p.task)).toBe("/saves?backup=local");

    applySaveBackupRuns(now({ share: run({ id: "share-1" }), local: run({ bytes_done: 6_500 }), now: 1_070_000 }));
    expect(rows()).toHaveLength(2);
    const local = rows().find((t) => t.id === p.id)!;
    expect(local.progress).toEqual({ current: 6_500, total: 13_000, unit: "bytes" });
    // 2,600 bytes in 10 s, as Backup progress works it out.
    expect(local.rate).toEqual({ bytesPerSec: 260 });
    expect(local.eta).toBe(25);
    const share = rows().find((t) => t.id !== p.id)!;
    expect(share.label).toBe("Save backup to the network share");
    expect(routeForTask(share)).toBe("/saves?backup=share");
  });

  it("says nothing of a round still looking for what changed, nor of one that ended unseen", () => {
    applySaveBackupRuns(now({ local: run({ total: 0, bytes_total: 0, bytes_done: 0 }) }));
    applySaveBackupRuns(now({ local: run({ state: "done", ended_at: 5 }) }));
    expect(rows()).toEqual([]);
  });

  it("doesn't read as stalled while a big save is read off the PS5", () => {
    vi.useFakeTimers();
    for (let i = 0; i < 40; i++) {
      applySaveBackupRuns(now({ local: run(), now: 1_060_000 + i * 3000 }));
      vi.advanceTimersByTime(3000);
    }
    expect(rows()[0].rate?.stalled).toBeUndefined();
    expect(strip().primary?.staleMin).toBeNull();
  });

  it.each([
    [{ state: "done" }, "done", undefined],
    [{ state: "cancelled", reason_code: "cancelled" }, "cancelled", undefined],
    [{ state: "done", failed: 2, first_error: "PPSA1: no room" }, "failed", /^2 failed: PPSA1: no room$/],
    [{ state: "stopped", reason_code: "console_gone" }, "failed", /31 of 113 saves: the PS5 stopped answering/],
    [{ state: "interrupted", reason_code: "interrupted" }, "failed", /engine stopped/],
  ] as const)("goes when the run ends: %o", (end, status, why) => {
    applySaveBackupRuns(now({ local: run() }));
    applySaveBackupRuns(now({ local: run({ ...end, ended_at: 1_090_000 }) }));
    expect(strip().running).toEqual([]);
    expect(rows()[0].status).toBe(status);
    if (why) expect(rows()[0].lastError?.message).toMatch(why);
    else expect(rows()[0].lastError).toBeUndefined();
  });

  it("keeps one finished row for each kind: a backup every few minutes doesn't fill the list", () => {
    for (let i = 0; i < 5; i++) {
      applySaveBackupRuns(now({ local: run({ id: `local-${i}` }) }));
      applySaveBackupRuns(now({ local: run({ id: `local-${i}`, state: "done" }) }));
    }
    expect(rows()).toHaveLength(1);
    // Another run in its place before this one's end was seen: over, and not said how.
    applySaveBackupRuns(now({ local: run({ id: "local-8" }) }));
    applySaveBackupRuns(now({ local: run({ id: "local-9" }) }));
    expect(rows().map((t) => t.payload.runId)).toEqual(["local-9"]);
    applySaveBackupRuns(now());
    expect(rows()[0].status).toBe("unverified");
  });

  it("is work to the questions before a shutdown, an update and a restart, and no upload", () => {
    applySaveBackupRuns(now({ local: run() }));
    expect(workLeft()).toBe(true);
    expect(busyTasks(rows())).toBe(true);
    // The app's own engine: closing the app or a sleeping computer would stop it.
    const here = vi.spyOn(engine, "engineIsOnThisDevice").mockReturnValue(true);
    expect(anyWorkRunning()).toBe(true);
    expect(runningWorkName()).toBe("Automatic save backup");
    // An engine elsewhere goes on by itself: a phone looking on doesn't keep its screen lit.
    here.mockReturnValue(false);
    expect(anyAwakeWork(rows())).toBe(false);
    expect(rows().some((t) => t.kind.startsWith("upload-"))).toBe(false);
    applySaveBackupRuns(now({ local: run({ state: "cancelled" }) }));
    expect(workLeft()).toBe(false);
  });

  it("is cancelled from its row", async () => {
    applySaveBackupRuns(now({ share: run({ id: "share-1" }) }));
    const cancel = vi.spyOn(saveBackupRunsApi, "cancel").mockResolvedValue({ cancelled: true });
    expect(taskCapabilities(rows()[0]).canCancel).toBe(true);
    expect(await commandTask(rows()[0], "cancel")).toBe(true);
    expect(cancel).toHaveBeenCalledWith("share");
    // Not over yet: it stops after the step it is on, and the next look says so.
    expect(rows()[0].status).toBe("running");
  });

  it("leaves no interrupted row behind when the page is loaded again", async () => {
    const store = new Map<string, string>();
    vi.stubGlobal("window", {
      localStorage: { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => void store.set(k, v) },
    });
    vi.stubGlobal("localStorage", (globalThis as unknown as { window: { localStorage: Storage } }).window.localStorage);
    applySaveBackupRuns(now({ local: run() }));
    expect([...store.values()].join()).toContain("save-backup-run");
    vi.resetModules();
    const again = await import("./tasks");
    expect(again.useTaskStore.getState().tasks).toEqual([]);
  });
});

describe("how often the engine is asked", () => {
  let visibility = "visible";
  const events: Record<string, () => void> = {};
  beforeEach(() => {
    visibility = "visible";
    vi.useFakeTimers();
    vi.stubGlobal("document", {
      get visibilityState() {
        return visibility;
      },
      addEventListener: (k: string, f: () => void) => (events[k] = f),
      removeEventListener: () => {},
    });
  });

  it("seldom while nothing runs, often while a backup runs, once more to see it end when hidden", async () => {
    let answer = now();
    const ask = vi.spyOn(saveBackupRunsApi, "now").mockImplementation(async () => answer);
    const stop = startSaveBackupWatch();
    await vi.advanceTimersByTimeAsync(0);
    expect(ask).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(4 * IDLE_MS);
    expect(ask).toHaveBeenCalledTimes(5);

    // Started here: looked at at once, then every few seconds.
    answer = now({ local: run() });
    saveBackupChanged();
    await vi.advanceTimersByTimeAsync(1000);
    expect(ask).toHaveBeenCalledTimes(6);
    expect(strip().primary?.pct).toBeCloseTo(30);
    await vi.advanceTimersByTimeAsync(2 * RUN_MS);
    expect(ask).toHaveBeenCalledTimes(8);

    // Hidden: still looked at, seldom, until its row has ended; then not at all.
    visibility = "hidden";
    answer = now({ local: run({ state: "done" }) });
    await vi.advanceTimersByTimeAsync(IDLE_MS);
    expect(rows()[0].status).toBe("done");
    const asked = ask.mock.calls.length;
    await vi.advanceTimersByTimeAsync(20 * IDLE_MS);
    expect(ask).toHaveBeenCalledTimes(asked);
    visibility = "visible";
    events.visibilitychange();
    await vi.advanceTimersByTimeAsync(0);
    expect(ask).toHaveBeenCalledTimes(asked + 1);

    stop();
    await vi.advanceTimersByTimeAsync(20 * IDLE_MS);
    expect(ask).toHaveBeenCalledTimes(asked + 1);
  });

  it("leaves an engine without the route alone, and the rows as they are when it doesn't answer", async () => {
    const ask = vi.spyOn(saveBackupRunsApi, "now").mockRejectedValue(new Error("Failed to fetch"));
    applySaveBackupRuns(now({ local: run() }));
    await lookAtSaveBackups();
    expect(rows()[0].status).toBe("running");
    ask.mockRejectedValue(new Error("HTTP 404"));
    await lookAtSaveBackups();
    await lookAtSaveBackups();
    expect(ask).toHaveBeenCalledTimes(2);
    expect(rows()[0].status).toBe("unverified");
  });
});
