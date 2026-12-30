import { beforeEach, describe, expect, it, vi } from "vitest";

const owners = vi.hoisted(() => ({
  transfer: {
    phasesByHost: {} as Record<string, { kind: string }>,
    cancel: vi.fn(),
  },
  bulk: {
    byHost: {} as Record<string, { op: string | null; cancelRequested: boolean }>,
    requestCancel: vi.fn(),
  },
  queue: {
    items: [] as Array<{ id: string; status: string; sourceKind?: string; stopping?: boolean }>,
    cancelItem: vi.fn(),
    retryItem: vi.fn(() => true),
    startHost: vi.fn(async () => {}),
  },
}));

vi.mock("./transfer", () => ({
  useTransferStore: { getState: () => owners.transfer },
}));
vi.mock("./fsBulkOp", () => ({
  useFsBulkOpStore: { getState: () => owners.bulk },
}));
const invoke = vi.hoisted(() => vi.fn(async () => ({})));
vi.mock("../lib/invokeLogged", () => ({ invoke }));
vi.mock("./uploadQueue", () => ({
  useUploadQueueStore: { getState: () => owners.queue },
  isInstallWork: (it: { sourceKind?: string; uploadDone?: boolean }) =>
    it.sourceKind === "install" || (it.sourceKind === "pkg" && it.uploadDone === true),
}));
const askInstall = vi.hoisted(() => vi.fn(async () => true));
vi.mock("./installAsk", () => ({ askInstall }));
const consoleCancel = vi.hoisted(() => ({
  can: vi.fn(async () => false),
  cancel: vi.fn(async () => ({ ok: true, reason: "" })),
}));
vi.mock("../api/installCancel", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../api/installCancel")>()),
  consoleCanCancelInstall: consoleCancel.can,
  consoleCancelInstall: consoleCancel.cancel,
}));

import { commandTask, stopRunningInstall, taskCapabilities } from "./taskControls";
import { cancelKindOf } from "../api/installCancel";
import { useArchiveInstallStore } from "./archiveInstall";
import type { Task } from "./tasks";

const task = (control: Task["control"], status: Task["status"] = "running") =>
  ({ id: "task", status, control } as Task);

describe("real task controls", () => {
  beforeEach(() => {
    owners.transfer.phasesByHost = {};
    owners.bulk.byHost = {};
    owners.queue.items = [];
    owners.transfer.cancel.mockClear();
    owners.bulk.requestCancel.mockClear();
    owners.queue.cancelItem.mockClear();
    owners.queue.retryItem.mockReset().mockReturnValue(true);
    owners.queue.startHost.mockClear();
    askInstall.mockReset().mockResolvedValue(true);
  });

  // #1430: the parts of an archive downloading from links.
  it("stops an archive's download from links", async () => {
    const byHost = { "10.0.0.5": { downloading: { index: 1, count: 2, written: 0, total: 9, stopRequested: false } } };
    useArchiveInstallStore.setState({ byHost: byHost as never });
    const current = task({ owner: "archive-download", host: "10.0.0.5" });
    expect(taskCapabilities(current)).toMatchObject({ canCancel: true, canRetry: false });
    expect(await commandTask(current, "cancel")).toBe(true);
    const now = useArchiveInstallStore.getState().byHost["10.0.0.5"];
    expect(now?.downloading?.stopRequested).toBe(true);
    expect(taskCapabilities({ ...current, status: "done" }).canCancel).toBe(false);
  });

  // #992: a stream install's row (Activity, the task list) had no Cancel, so on a phone it could
  // only be stopped on the PS5. Its task now names the queue item running it.
  it("offers Cancel on a running install row and stops it through the queue after asking", async () => {
    owners.queue.items = [{ id: "inst", status: "running", sourceKind: "install" }];
    const current = task({ owner: "upload-queue", host: "ps5", itemId: "inst" });
    expect(taskCapabilities(current)).toMatchObject({ canCancel: true, canRetry: false });
    expect(await commandTask(current, "cancel")).toBe(true);
    expect(askInstall).toHaveBeenCalledTimes(1);
    expect(owners.queue.cancelItem).toHaveBeenCalledWith("inst");
  });

  it("leaves the install running when the stop is not confirmed", async () => {
    owners.queue.items = [{ id: "inst", status: "running", sourceKind: "install" }];
    askInstall.mockResolvedValue(false);
    const current = task({ owner: "upload-queue", host: "ps5", itemId: "inst" });
    expect(await commandTask(current, "cancel")).toBe(false);
    expect(owners.queue.cancelItem).not.toHaveBeenCalled();
  });

  it("offers no second Cancel while an install is stopping, and no Retry when it failed", () => {
    owners.queue.items = [{ id: "inst", status: "running", sourceKind: "install", stopping: true }];
    const current = task({ owner: "upload-queue", host: "ps5", itemId: "inst" });
    expect(taskCapabilities(current).canCancel).toBe(false);
    owners.queue.items = [{ id: "inst", status: "failed", sourceKind: "install" }];
    expect(taskCapabilities(task(current.control, "failed"))).toMatchObject({
      canCancel: false,
      canRetry: false,
    });
  });

  it("never advertises controls for an unowned facade task", () => {
    expect(taskCapabilities(task(undefined))).toEqual({
      canCancel: false,
      canRetry: false,
      canPause: false,
      canResume: false,
    });
  });

  it("delegates transfer cancellation to the transfer owner", async () => {
    owners.transfer.phasesByHost.ps5 = { kind: "running" };
    const current = task({ owner: "transfer", host: "ps5" });
    expect(taskCapabilities(current).canCancel).toBe(true);
    expect(await commandTask(current, "cancel")).toBe(true);
    expect(owners.transfer.cancel).toHaveBeenCalledWith("ps5");
  });

  it("advertises and runs retry only for a failed queue row", async () => {
    owners.queue.items = [{ id: "row", status: "failed" }];
    const current = task(
      { owner: "upload-queue", host: "ps5", itemId: "row" },
      "failed",
    );
    expect(taskCapabilities(current)).toMatchObject({
      canCancel: false,
      canRetry: true,
    });
    expect(await commandTask(current, "retry")).toBe(true);
    expect(owners.queue.retryItem).toHaveBeenCalledWith("row");
    expect(owners.queue.startHost).toHaveBeenCalledWith("ps5", { onlyIds: ["row"] });
  });

  it("offers no retry for a row whose destination is taken (its row asks Replace or elsewhere)", () => {
    owners.queue.items = [
      { id: "row", status: "failed", sourceKind: "folder", errorReason: "ava1_commit_exists" } as never,
    ];
    const current = task({ owner: "upload-queue", host: "ps5", itemId: "row" }, "failed");
    expect(taskCapabilities(current).canRetry).toBe(false);
  });

  it("does not start a queue when retry was rejected by its owner", async () => {
    owners.queue.retryItem.mockReturnValue(false);
    const current = task({
      owner: "upload-queue",
      host: "ps5",
      itemId: "missing",
    });
    expect(await commandTask(current, "retry")).toBe(false);
    expect(owners.queue.startHost).not.toHaveBeenCalled();
  });

  it("cancels a running NAS copy through the engine's job cancel", async () => {
    invoke.mockClear();
    const current = task({ owner: "remote-fetch", jobId: "j-9" });
    expect(taskCapabilities(current).canCancel).toBe(true);
    expect(await commandTask(current, "cancel")).toBe(true);
    expect(invoke).toHaveBeenCalledWith("job_cancel", { jobId: "j-9" });
    expect(taskCapabilities(task({ owner: "remote-fetch", jobId: "j-9" }, "done")).canCancel).toBe(false);
  });
});

// #1017: once the PS5 has taken an install, the app's Stop alone leaves its download running.
describe("stopping an install the PS5 has taken", () => {
  const item = { addr: "192.168.1.2", contentId: "UP0000-PPSA01234_00-ABCDEFGHIJKLMNOP", category: "gd" };

  beforeEach(() => {
    consoleCancel.can.mockReset().mockResolvedValue(false);
    consoleCancel.cancel.mockReset().mockResolvedValue({ ok: true, reason: "" });
  });

  it("maps a package's category to the helper's kind, and leaves others alone", () => {
    expect(["gd", "gp", "dp", "ac", "gde", "", null].map(cancelKindOf)).toEqual(["game", "patch", "patch", "dlc", "app", null, null]);
  });

  it("asks the PS5 to cancel it too, after a question that says it deletes", async () => {
    consoleCancel.can.mockResolvedValue(true);
    const ask = vi.fn(async (_: { confirmLabel: string; destructive: boolean }) => true);
    const stop = vi.fn();
    expect(await stopRunningInstall(item, ask, stop)).toBe(true);
    expect(ask.mock.calls[0][0]).toMatchObject({ confirmLabel: "Stop and delete", destructive: true });
    expect(consoleCancel.cancel).toHaveBeenCalledWith("192.168.1.2", item.contentId, "game");
    expect(stop).toHaveBeenCalledTimes(1);
  });

  it("changes nothing when the user says no", async () => {
    consoleCancel.can.mockResolvedValue(true);
    const stop = vi.fn();
    expect(await stopRunningInstall(item, vi.fn(async () => false), stop)).toBe(false);
    expect(consoleCancel.cancel).not.toHaveBeenCalled();
    expect(stop).not.toHaveBeenCalled();
  });

  it("stops only the app's job when the console cannot, or the package has no content id", async () => {
    const stop = vi.fn();
    const ask = vi.fn(async (_: { confirmLabel: string }) => true);
    expect(await stopRunningInstall(item, ask, stop)).toBe(true);
    expect(ask.mock.calls[0][0]).toMatchObject({ confirmLabel: "Stop install" });
    consoleCancel.can.mockResolvedValue(true);
    expect(await stopRunningInstall({ ...item, contentId: null }, ask, stop)).toBe(true);
    expect(consoleCancel.can).toHaveBeenCalledTimes(1);
    expect(consoleCancel.cancel).not.toHaveBeenCalled();
    expect(stop).toHaveBeenCalledTimes(2);
  });
});
