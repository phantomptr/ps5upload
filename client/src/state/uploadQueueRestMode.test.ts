import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// The runner against a console that goes into rest mode: the row waits for the wake (no
// failure, no spent recovery attempt) and resumes on the helper-up edge, in both builds.
vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
vi.mock("../lib/materialize", () => ({
  releaseCopy: vi.fn(async () => {}),
  materializeRemote: vi.fn(async (p: string) => p),
}));
vi.mock("../lib/ensurePayloadCurrent", () => ({
  ensurePayloadCurrent: vi.fn(async () => {}),
}));
vi.mock("../api/ps5", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../api/ps5")>();
  return {
    ...actual,
    uploadQueueLoad: vi.fn(async () => ({ items: [] })),
    uploadQueueSave: vi.fn(async () => {}),
    startTransferFile: vi.fn(async () => "job"),
    startTransferDir: vi.fn(async () => "job"),
    startTransferDirReconcile: vi.fn(async () => "job"),
    jobStatus: vi.fn(async () => ({ status: "running" })),
    jobCancel: vi.fn(async () => {}),
    fsMkdir: vi.fn(async () => {}),
    fsDelete: vi.fn(async () => {}),
    powerStandby: vi.fn(async () => ({ ok: true })),
    powerWake: vi.fn(async () => ({ ok: true })),
    wakeAndSignIn: vi.fn(async () => ({ state: "signed_in" as const })),
  };
});

import { jobStatus, powerWake, startTransferFile } from "../api/ps5";
import { resetWakeForUpload } from "../lib/wakeForUpload";
import { useRosterStore } from "./roster";
import { ensurePayloadCurrent } from "../lib/ensurePayloadCurrent";
import { registerInstallExecutor, reportInstallJob } from "./consoleQueueBridge";
import { useUploadQueueStore, type AddQueueItem } from "./uploadQueue";
import { useUploadSettingsStore } from "./uploadSettings";
import { useConnectionStore } from "./connection";

const HOST = "192.168.1.10";
const mockedJobStatus = vi.mocked(jobStatus);
const mockedStartFile = vi.mocked(startTransferFile);
const mockedEnsure = vi.mocked(ensurePayloadCurrent);
const mockedWake = vi.mocked(powerWake);
type Snap = Awaited<ReturnType<typeof jobStatus>>;

function addItem(name: string) {
  const input: AddQueueItem = {
    sourceKind: "file",
    sourcePath: `/src/${name}`,
    displayName: name,
    resolvedDest: `/data/${name}`,
    addr: HOST,
    strategy: "overwrite",
    reconcileMode: "fast",
    excludes: [],
    mountAfterUpload: false,
    mountReadOnly: false,
    registerAfterUpload: false,
  };
  useUploadQueueStore.getState().add(input);
}

/** A saved console profile for HOST, with (or without) a wake credential. */
const setWakeCredential = (credential: string | null) =>
  useRosterStore.setState({
    profiles: [
      { id: "p1", name: "PS5", host: HOST, wake_credential: credential },
    ] as unknown as ReturnType<typeof useRosterStore.getState>["profiles"],
  });

/** Start the queue and let it run until it parks (the runner sleeps between steps). */
async function startAndSettle() {
  const p = useUploadQueueStore.getState().start();
  await vi.advanceTimersByTimeAsync(5_000);
  await p;
}

const row = () => useUploadQueueStore.getState().items[0];
const setPower = (power: "awake" | "rest" | "unknown") =>
  useConnectionStore.getState().setHostStatus(HOST, { power });

for (const build of ["desktop", "browser"] as const) {
  describe(`uploads wait for the PS5 to wake (${build})`, () => {
    beforeEach(() => {
      const store = new Map<string, string>();
      vi.stubGlobal("localStorage", {
        getItem: (k: string) => store.get(k) ?? null,
        setItem: (k: string, v: string) => void store.set(k, v),
        removeItem: (k: string) => void store.delete(k),
      });
      vi.stubGlobal("window", build === "desktop" ? { isTauri: true } : {});
      vi.useFakeTimers();
      mockedJobStatus.mockReset();
      mockedStartFile.mockReset().mockResolvedValue("job");
      mockedEnsure.mockReset().mockResolvedValue(undefined as never);
      useUploadQueueStore.setState({
        items: [],
        running: false,
        runningHosts: {},
        loaded: true,
        isLeader: true,
      });
      useUploadSettingsStore.setState({ autoResume: true, wakeForUploads: true });
      mockedWake.mockReset().mockResolvedValue({ ok: true });
      resetWakeForUpload();
      setWakeCredential(null);
      setPower("awake");
    });
    afterEach(() => {
      useUploadQueueStore.getState().stop();
      vi.useRealTimers();
      vi.unstubAllGlobals();
    });

    it("a console_rest_mode failure parks the row without a recovery attempt", async () => {
      addItem("A");
      mockedJobStatus.mockResolvedValue({
        status: "failed",
        error: "The PS5 is in rest mode",
        error_reason: "console_rest_mode",
      } as Snap);

      const p = useUploadQueueStore.getState().start();
      await vi.advanceTimersByTimeAsync(60_000);
      await p;

      expect(row()).toMatchObject({
        status: "pending",
        waitingForWake: true,
        recovering: false,
        error: null,
      });
      // One attempt, no backoff-and-retry, no helper re-send aimed at a sleeping console.
      expect(mockedStartFile).toHaveBeenCalledTimes(1);
      expect(mockedEnsure.mock.calls.length).toBeLessThanOrEqual(1);
      expect(useUploadQueueStore.getState().runningHosts[HOST]).toBeUndefined();
    });

    it("a recoverable failure while the console reads rest parks too", async () => {
      addItem("A");
      // helper_not_ava1 is fatal in the browser build on its own; asleep, it is a wait.
      mockedJobStatus.mockResolvedValue({
        status: "failed",
        error: "nothing answers",
        error_reason: build === "browser" ? "helper_not_ava1" : undefined,
      } as Snap);
      mockedStartFile.mockImplementation(async () => {
        setPower("rest");
        return "job";
      });

      const p = useUploadQueueStore.getState().start();
      await vi.advanceTimersByTimeAsync(60_000);
      await p;

      expect(row()).toMatchObject({ status: "pending", waitingForWake: true });
      expect(mockedStartFile).toHaveBeenCalledTimes(1);
    });

    it("a console already asleep parks the row before sending anything", async () => {
      setPower("rest");
      addItem("A");
      const p = useUploadQueueStore.getState().start();
      await vi.advanceTimersByTimeAsync(5_000);
      await p;
      expect(row()).toMatchObject({ status: "pending", waitingForWake: true });
      expect(mockedStartFile).not.toHaveBeenCalled();
      expect(mockedEnsure).not.toHaveBeenCalled();
    });

    const addInstall = () => {
      useUploadQueueStore.getState().enqueueInstall({
        host: HOST,
        request: { via: "stream", source: "/pc/game.pkg" },
        displayName: "Game",
        start: false,
      });
    };

    it("an install not started yet waits for the wake too, then runs once", async () => {
      const ran = vi.fn(async () => ({ ok: true }));
      registerInstallExecutor(ran);
      setPower("rest");
      addInstall();
      await startAndSettle();
      expect(row()).toMatchObject({ status: "pending", waitingForWake: true, interrupted: false });
      expect(ran).not.toHaveBeenCalled();

      setPower("awake");
      const n = useUploadQueueStore.getState().resumeFailedRecoverable(HOST);
      await vi.advanceTimersByTimeAsync(10_000);
      expect(await n).toBe(1);
      expect(row()).toMatchObject({ status: "done", waitingForWake: false });
      expect(ran).toHaveBeenCalledTimes(1);
    });

    it("parks an install the sleep cut off before the engine had it, never one it had started", async () => {
      registerInstallExecutor(async () => {
        setPower("rest");
        return { ok: false, message: "nothing answers" };
      });
      addInstall();
      await startAndSettle();
      expect(row()).toMatchObject({ status: "pending", waitingForWake: true, error: null });

      useUploadQueueStore.setState({ items: [] });
      setPower("awake");
      registerInstallExecutor(async (_req, host) => {
        reportInstallJob(host, "job-9");
        setPower("rest");
        return { ok: false, message: "nothing answers" };
      });
      addInstall();
      await startAndSettle();
      expect(row()).toMatchObject({ status: "failed", installJobId: "job-9" });
      setPower("awake");
      expect(await useUploadQueueStore.getState().resumeFailedRecoverable(HOST)).toBe(0);
    });

    it("resumes on the helper-up edge after the wake", async () => {
      setPower("rest");
      addItem("A");
      await useUploadQueueStore.getState().start();
      expect(row().waitingForWake).toBe(true);

      // Awake again, helper back: the poller's up edge calls this.
      setPower("awake");
      mockedJobStatus.mockResolvedValue({ status: "done", bytes_sent: 10 } as Snap);
      const n = useUploadQueueStore.getState().resumeFailedRecoverable(HOST);
      await vi.advanceTimersByTimeAsync(10_000);
      expect(await n).toBe(1);
      expect(row()).toMatchObject({ status: "done", waitingForWake: false });
      expect(mockedStartFile).toHaveBeenCalledTimes(1);
    });

    it("carries on with the whole queue the user started, not only the row it was on", async () => {
      setPower("rest");
      addItem("A");
      addItem("B");
      addItem("C");
      await useUploadQueueStore.getState().start();

      setPower("awake");
      mockedJobStatus.mockResolvedValue({ status: "done", bytes_sent: 10 } as Snap);
      const n = useUploadQueueStore.getState().resumeFailedRecoverable(HOST);
      await vi.advanceTimersByTimeAsync(60_000);
      await n;
      expect(useUploadQueueStore.getState().items.map((it) => it.status)).toEqual([
        "done",
        "done",
        "done",
      ]);
    });

    it("after a Stop, the wake runs only the row that was parked", async () => {
      setPower("rest");
      addItem("A");
      addItem("B");
      await useUploadQueueStore.getState().start();
      useUploadQueueStore.getState().stop();

      setPower("awake");
      mockedJobStatus.mockResolvedValue({ status: "done", bytes_sent: 10 } as Snap);
      const n = useUploadQueueStore.getState().resumeFailedRecoverable(HOST);
      await vi.advanceTimersByTimeAsync(60_000);
      await n;
      expect(useUploadQueueStore.getState().items.map((it) => it.status)).toEqual([
        "done",
        "pending",
      ]);
    });

    it("wakes a sleeping console that has wake set up, once", async () => {
      setWakeCredential("1234");
      setPower("rest");
      addItem("A");
      await startAndSettle();
      expect(row().waitingForWake).toBe(true);
      expect(mockedWake).toHaveBeenCalledTimes(1);
      expect(mockedWake).toHaveBeenCalledWith(HOST, "1234");
    });

    it("sends no wake without a wake credential", async () => {
      setPower("rest");
      addItem("A");
      await startAndSettle();
      expect(row().waitingForWake).toBe(true);
      expect(mockedWake).not.toHaveBeenCalled();
    });

    it("sends no wake when the setting is off", async () => {
      useUploadSettingsStore.setState({ wakeForUploads: false });
      setWakeCredential("1234");
      setPower("rest");
      addItem("A");
      await startAndSettle();
      expect(row().waitingForWake).toBe(true);
      expect(mockedWake).not.toHaveBeenCalled();
    });

    it("reads the waiting console's own setting: off for it, though the default is on", async () => {
      useRosterStore.setState({
        profiles: [
          { id: "p1", name: "PS5", host: HOST, wake_credential: "1234", settings: { wake_for_uploads: false } },
          { id: "p2", name: "Other", host: "192.168.1.99", settings: { wake_for_uploads: true } },
        ] as unknown as ReturnType<typeof useRosterStore.getState>["profiles"],
        active_id: "p2",
      });
      useUploadSettingsStore.setState({ wakeForUploads: true });
      setPower("rest");
      addItem("A");
      await startAndSettle();
      expect(row().waitingForWake).toBe(true);
      expect(mockedWake).not.toHaveBeenCalled();
    });

    it("reads the waiting console's own setting: on for it, though the default is off", async () => {
      useRosterStore.setState({
        profiles: [
          { id: "p1", name: "PS5", host: HOST, wake_credential: "1234", settings: { wake_for_uploads: true } },
        ] as unknown as ReturnType<typeof useRosterStore.getState>["profiles"],
      });
      useUploadSettingsStore.setState({ wakeForUploads: false });
      setPower("rest");
      addItem("A");
      await startAndSettle();
      expect(mockedWake).toHaveBeenCalledWith(HOST, "1234");
    });

    it("Start all with two uploads for a sleeping console ends instead of looping", async () => {
      setPower("rest");
      addItem("A");
      addItem("B");
      await startAndSettle();
      await startAndSettle();
      expect(useUploadQueueStore.getState().items.every((it) => it.status === "pending")).toBe(true);
      expect(mockedStartFile).not.toHaveBeenCalled();
      expect(useUploadQueueStore.getState().runningHosts[HOST]).toBeUndefined();
    });
  });
}
