import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// The automatic install restarts the app, which ends everything the engine carries for it.
// A stream registers no task, so "idle" has to look at it directly.

import { saveBackupRunsApi, type BackupRunSummary } from "../api/saveBackup";
import * as engine from "./engine";
import { useGoLiveStore } from "./goLive";
import { useRemotePlayStore } from "./remotePlay";
import { appIdle } from "./update";

const join = vi.hoisted(() => ({ active: false }));
vi.mock("./joinSession", async (orig) => ({
  ...(await orig<typeof import("./joinSession")>()),
  activeJoin: () => (join.active ? {} : null),
}));

describe("appIdle", () => {
  beforeEach(() => {
    join.active = false;
    useRemotePlayStore.setState({ stream: null });
    useGoLiveStore.setState({ status: null } as never);
  });
  afterEach(() => {
    useRemotePlayStore.setState({ stream: null });
    useGoLiveStore.setState({ status: null } as never);
  });

  it("is idle with nothing going on", async () => {
    await expect(appIdle()).resolves.toBe(true);
  });

  it("is not idle during Remote Play (a host's Play Together included)", async () => {
    useRemotePlayStore.setState({ stream: {} as never });
    await expect(appIdle()).resolves.toBe(false);
  });

  it("is not idle while in a friend's game", async () => {
    join.active = true;
    await expect(appIdle()).resolves.toBe(false);
  });

  it("is not idle during Go live, and is once it stopped", async () => {
    useGoLiveStore.setState({ status: { live: { phase: "live" } } } as never);
    await expect(appIdle()).resolves.toBe(false);
    useGoLiveStore.setState({ status: { live: { phase: "ended" } } } as never);
    await expect(appIdle()).resolves.toBe(true);
  });

  it("is not idle while this app's engine backs up saves, looked up then and there", async () => {
    const run = { id: "local-1", state: "running", total: 3, started_at: 1, places: {} } as unknown as BackupRunSummary;
    const ask = vi.spyOn(saveBackupRunsApi, "now").mockResolvedValue({ share: null, local: run, now: 2 });
    // An engine elsewhere goes on by itself.
    await expect(appIdle()).resolves.toBe(true);
    vi.spyOn(engine, "engineIsOnThisDevice").mockReturnValue(true);
    await expect(appIdle()).resolves.toBe(false);
    ask.mockResolvedValue({ share: null, local: { ...run, state: "done" }, now: 3 });
    // The row it left is asked about again by the watch; here the next look ends it.
    const { lookAtSaveBackups } = await import("./saveBackupRuns");
    await lookAtSaveBackups();
    await expect(appIdle()).resolves.toBe(true);
    vi.restoreAllMocks();
  });
});
