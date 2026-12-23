import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// The run reports into the real task store, which persists through `window.localStorage`;
// vitest's node env has no window.
vi.hoisted(() => {
  const mem = new Map<string, string>();
  (globalThis as { window?: unknown }).window = {
    localStorage: {
      getItem: (k: string) => (mem.has(k) ? (mem.get(k) as string) : null),
      setItem: (k: string, v: string) => void mem.set(k, String(v)),
      removeItem: (k: string) => void mem.delete(k),
      clear: () => mem.clear(),
    },
    location: { origin: "http://127.0.0.1:19113" },
    addEventListener: () => {},
    removeEventListener: () => {},
  };
});

const build = vi.fn();
const extract = vi.fn();
const cleanupExtract = vi.fn(async () => ({ ok: true }));
const deletePackage = vi.fn(async () => ({ ok: true }));
const unchecked = vi.fn(async (..._a: unknown[]): Promise<unknown[]> => []);
const finishWritten = vi.fn();
const jobStatus = vi.fn();
const jobCancel = vi.fn();
const jobPause = vi.fn();
const jobResume = vi.fn();
const installStream = vi.fn();
const runningJobs = vi.fn(async (..._a: unknown[]): Promise<unknown[]> => []);
const inspect = vi.fn(async (..._a: unknown[]): Promise<{ content_id?: string | null }> => ({}));
const uploadInstall = vi.fn();
// The staged row an upload install reports through; the test drives it.
type Listener = (s: { entries: { path: string; status: string; bytes?: number; totalBytes?: number }[] }) => void;
const listeners = new Set<Listener>();
const emitRow = (row: { path: string; status: string; bytes?: number; totalBytes?: number }) =>
  listeners.forEach((l) => l({ entries: [row] }));

vi.mock("../api/fpkg", () => ({
  fpkg: {
    build: (...a: unknown[]) => build(...a),
    extract: (...a: unknown[]) => extract(...a),
    cleanupExtract: (...a: unknown[]) => cleanupExtract(...(a as [])),
    runningJobs: (...a: unknown[]) => runningJobs(...a),
    inspect: (...a: unknown[]) => inspect(...a),
    deletePackage: (...a: unknown[]) => deletePackage(...(a as [])),
    unchecked: (...a: unknown[]) => unchecked(...a),
    finishWritten: (...a: unknown[]) => finishWritten(...a),
  },
}));
vi.mock("../api/ps5", () => ({
  jobStatus: (...a: unknown[]) => jobStatus(...a),
  jobCancel: (...a: unknown[]) => jobCancel(...a),
  jobPause: (...a: unknown[]) => jobPause(...a),
  jobResume: (...a: unknown[]) => jobResume(...a),
  fetchVolumes: async () => [],
}));
vi.mock("./pkgLibrary", () => ({
  pkgLibraryStore: () => ({
    getState: () => ({
      installStream: (...a: unknown[]) => installStream(...a),
      uploadInstall: (...a: unknown[]) => uploadInstall(...a),
    }),
    subscribe: (l: Listener) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
  }),
}));
vi.mock("./notifications", () => ({ pushNotification: vi.fn() }));
const runSwap = vi.fn();
const finishSwap = vi.fn(async () => {});
vi.mock("../lib/dumpSwap", () => ({
  runSwap: (...a: unknown[]) => runSwap(...a),
  finishSwap: (...a: unknown[]) => finishSwap(...(a as [])),
}));
vi.mock("../lib/dumpSwapConsole", () => ({ consoleSwapDeps: () => ({}) }));
const remoteFetch = vi.fn();
const cleanupFetched = vi.fn(async () => {});
vi.mock("../api/remote", () => ({
  remoteApi: {
    fetch: (...a: unknown[]) => remoteFetch(...a),
    cleanupFetched: (...a: unknown[]) => cleanupFetched(...(a as [])),
  },
}));
// The console of the moment: what the connection bar says when the install starts.
// (Hoisted: the Upload form reads it as it loads.)
const conn = vi.hoisted(() => ({
  host: "10.0.0.2",
  payloadStatus: "up",
  ps5Kernel: null as string | null,
  runtimeByHost: {} as Record<string, { ps5Kernel: string | null }>,
}));
vi.mock("./connection", () => ({ useConnectionStore: { getState: () => conn } }));
// The roster the recorded install target is checked against.
const roster = { profiles: [] as { id: string; name: string; host: string }[] };
vi.mock("./roster", async (orig) => ({
  ...(await orig<typeof import("./roster")>()),
  useRosterStore: { getState: () => roster },
}));

import {
  LOST_AFTER_MS,
  POLL_MS,
  archiveIsUnpacked,
  archiveStem,
  failureText,
  pausedSoFar,
  sameFolder,
  sourceNoteOf,
  stagePausedSoFar,
  useFpkgConversion,
} from "./fpkgConversion";
import { useConvertPrefs } from "./convertPrefs";
import { commandTask, taskCapabilities } from "./taskControls";
import { interruptedAtLoad, useTaskStore } from "./tasks";

const req = { source: "/games/a", outputDir: "/out" };
const tick = () => vi.advanceTimersByTimeAsync(POLL_MS + 50);

describe("fpkg pipeline", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    useFpkgConversion.setState({ pipeline: { phase: "idle" } });
    useTaskStore.setState({ tasks: [] });
    build.mockReset().mockResolvedValue({ job_id: "j1" });
    runningJobs.mockReset().mockResolvedValue([]);
    extract.mockReset().mockResolvedValue({ job_id: "x1" });
    runSwap.mockReset();
    finishSwap.mockClear();
    cleanupExtract.mockClear();
    jobStatus.mockReset();
    installStream.mockReset();
    uploadInstall.mockReset();
    listeners.clear();
    remoteFetch.mockReset().mockResolvedValue({ job_id: "c1" });
    cleanupFetched.mockClear();
    deletePackage.mockClear();
    unchecked.mockReset().mockResolvedValue([]);
    finishWritten.mockReset();
    conn.host = "10.0.0.2";
    conn.payloadStatus = "up";
    roster.profiles = [];
    jobCancel.mockReset().mockResolvedValue(undefined);
    jobPause.mockReset().mockResolvedValue(undefined);
    jobResume.mockReset().mockResolvedValue(undefined);
  });

  it("pauses and resumes the build job, keeping paused time out of its times (#631)", async () => {
    const running = {
      status: "running",
      stage: { id: "compress", index: 2, count: 5, done: 5, total: 10 },
    };
    jobStatus.mockResolvedValue(running);
    await useFpkgConversion.getState().start(req, { install: false, host: null });
    await tick();
    await useFpkgConversion.getState().pause();
    expect(jobPause).toHaveBeenCalledWith("j1");
    let p = useFpkgConversion.getState().pipeline;
    expect(p).toMatchObject({ phase: "running", paused: true });
    const taskId = p.phase === "running" ? p.taskId : null;
    expect(useTaskStore.getState().tasks.find((t) => t.id === taskId)?.status).toBe("paused");
    // The engine keeps saying paused: the pause holds across polls.
    jobStatus.mockResolvedValue({ ...running, paused: true, paused_ms: 1000 });
    await vi.advanceTimersByTimeAsync(3000);
    p = useFpkgConversion.getState().pipeline;
    expect(p).toMatchObject({ phase: "running", paused: true });
    if (p.phase !== "running") throw new Error("not running");
    const now = Date.now();
    expect(pausedSoFar(p, now)).toBeGreaterThanOrEqual(3000);
    expect(stagePausedSoFar(p, now)).toBeGreaterThanOrEqual(3000);
    // A second Pause does nothing; Resume asks the engine.
    await useFpkgConversion.getState().pause();
    expect(jobPause).toHaveBeenCalledTimes(1);
    await useFpkgConversion.getState().resume();
    expect(jobResume).toHaveBeenCalledWith("j1");
    p = useFpkgConversion.getState().pipeline;
    expect(p).toMatchObject({ phase: "running", paused: false, pausedAtMs: null });
    if (p.phase !== "running") throw new Error("not running");
    const kept = pausedSoFar(p, Date.now());
    expect(kept).toBeGreaterThanOrEqual(3000);
    // Not paused any more: the paused total stands still.
    jobStatus.mockResolvedValue(running);
    await vi.advanceTimersByTimeAsync(2000);
    p = useFpkgConversion.getState().pipeline;
    if (p.phase !== "running") throw new Error("not running");
    expect(pausedSoFar(p, Date.now())).toBe(kept);
    expect(useTaskStore.getState().tasks.find((t) => t.id === taskId)?.status).toBe("running");
  });

  it("follows a pause made elsewhere (another window, the API)", async () => {
    jobStatus.mockResolvedValue({ status: "running", stage: { id: "write", index: 3, count: 5, done: 1, total: 4 }, paused: true });
    await useFpkgConversion.getState().start(req, { install: false, host: null });
    await tick();
    expect(useFpkgConversion.getState().pipeline).toMatchObject({ phase: "running", paused: true });
    jobStatus.mockResolvedValue({ status: "done", dest: "/out/a.pkg", bytes_sent: 9 });
    await tick();
    expect(useFpkgConversion.getState().pipeline).toMatchObject({ phase: "done" });
  });

  it("converts through the stages and ends done", async () => {
    jobStatus
      .mockResolvedValueOnce({
        status: "running",
        stage: { id: "compress", index: 2, count: 5, done: 5, total: 10 },
      })
      .mockResolvedValueOnce({ status: "done", dest: "/out/a.pkg", bytes_sent: 99 });
    await useFpkgConversion.getState().start(req, { install: false, host: null });
    expect(useFpkgConversion.getState().pipeline).toMatchObject({ phase: "running", stage: "check" });
    await tick();
    expect(useFpkgConversion.getState().pipeline).toMatchObject({
      phase: "running",
      stage: "compress",
      stageDone: 5,
      stageTotal: 10,
    });
    await tick();
    expect(useFpkgConversion.getState().pipeline).toMatchObject({
      phase: "done",
      mode: "convert",
      packagePath: "/out/a.pkg",
      packageBytes: 99,
    });
  });

  it("chains into the install on the host of the moment, then ends done", async () => {
    jobStatus.mockResolvedValue({ status: "done", dest: "/out/a.pkg", bytes_sent: 1 });
    installStream.mockImplementation(async (_p: string, _h: string, opts?: { onTask?: (id: string) => void }) => {
      opts?.onTask?.("task-7");
      return { ok: true };
    });
    await useFpkgConversion.getState().start(req, { install: true, host: "10.0.0.2" });
    await tick();
    await tick();
    expect(installStream).toHaveBeenCalledWith("/out/a.pkg", "10.0.0.2", expect.anything());
    expect(useFpkgConversion.getState().pipeline).toMatchObject({
      phase: "done",
      mode: "convert-install",
      host: "10.0.0.2",
    });
  });

  it("keeps the package when the install fails, and retries on the new host", async () => {
    jobStatus.mockResolvedValue({ status: "done", dest: "/out/a.pkg", bytes_sent: 1 });
    installStream
      .mockResolvedValueOnce({ ok: false, message: "unreachable" })
      .mockResolvedValueOnce({ ok: true });
    await useFpkgConversion.getState().start(req, { install: true, host: "10.0.0.2" });
    await tick();
    await tick();
    expect(useFpkgConversion.getState().pipeline).toMatchObject({
      phase: "failed",
      stage: "install",
      message: "unreachable",
      packagePath: "/out/a.pkg",
    });
    await useFpkgConversion.getState().retryInstall("10.0.0.3");
    expect(installStream).toHaveBeenLastCalledWith("/out/a.pkg", "10.0.0.3", expect.anything());
    expect(build).toHaveBeenCalledTimes(1);
    expect(useFpkgConversion.getState().pipeline).toMatchObject({ phase: "done", host: "10.0.0.3" });
  });

  it("uploads then installs a converted package, with the upload's bytes on Send", async () => {
    jobStatus.mockResolvedValue({ status: "done", dest: "/out/a.pkg", bytes_sent: 1 });
    let seen: unknown;
    uploadInstall.mockImplementation(
      async (_p: string, _h: string, opts?: { onDest?: (d: string) => void }) => {
        opts?.onDest?.("/data/pkg/A.pkg");
        emitRow({ path: "/data/pkg/A.pkg", status: "uploading", bytes: 30, totalBytes: 100 });
        seen = useFpkgConversion.getState().pipeline;
        emitRow({ path: "/data/pkg/A.pkg", status: "installing" });
        return { ok: true };
      },
    );
    await useFpkgConversion.getState().start(req, { install: false, host: null });
    await tick();
    await useFpkgConversion.getState().retryInstall("10.0.0.2", "upload");
    expect(uploadInstall).toHaveBeenCalledWith("/out/a.pkg", "10.0.0.2", expect.anything());
    expect(installStream).not.toHaveBeenCalled();
    expect(seen).toMatchObject({ stage: "send", stageDone: 30, stageTotal: 100 });
    expect(useFpkgConversion.getState().pipeline).toMatchObject({
      phase: "done",
      mode: "install",
      packagePath: "/out/a.pkg",
    });
    expect(listeners.size).toBe(0);
  });

  it("keeps the package when an upload install fails", async () => {
    jobStatus.mockResolvedValue({ status: "done", dest: "/out/a.pkg", bytes_sent: 1 });
    uploadInstall.mockResolvedValue({ ok: false, message: "Upload failed: disk full" });
    await useFpkgConversion.getState().start(req, { install: true, host: "10.0.0.2", method: "upload" });
    await tick();
    await tick();
    expect(uploadInstall).toHaveBeenCalledTimes(1);
    expect(useFpkgConversion.getState().pipeline).toMatchObject({
      phase: "failed",
      message: "Upload failed: disk full",
      packagePath: "/out/a.pkg",
    });
  });

  it("deletes the package once its install is verified when asked, and only then", async () => {
    jobStatus.mockResolvedValue({ status: "done", dest: "/out/a.pkg", bytes_sent: 1 });
    installStream.mockResolvedValueOnce({ ok: false, message: "unreachable" });
    await useFpkgConversion.getState().start(req, { install: true, host: "10.0.0.2", deleteAfter: true });
    await tick();
    await tick();
    expect(deletePackage).not.toHaveBeenCalled();
    expect(useFpkgConversion.getState().pipeline).toMatchObject({ phase: "failed", packagePath: "/out/a.pkg" });

    installStream.mockResolvedValue({ ok: true });
    await useFpkgConversion.getState().start(req, { install: true, host: "10.0.0.2", deleteAfter: true });
    await tick();
    await tick();
    await vi.waitFor(() =>
      expect(useFpkgConversion.getState().pipeline).toMatchObject({ phase: "done", deleted: true }),
    );
    expect(deletePackage).toHaveBeenCalledWith("/out/a.pkg");

    // A later run that did not ask keeps its package.
    deletePackage.mockClear();
    await useFpkgConversion.getState().start(req, { install: true, host: "10.0.0.2" });
    await tick();
    await tick();
    expect(useFpkgConversion.getState().pipeline).toMatchObject({ phase: "done", deleted: false });
    expect(deletePackage).not.toHaveBeenCalled();
  });

  it("keeps the package, and says what to check, when the install could not be confirmed", async () => {
    jobStatus.mockResolvedValue({ status: "done", dest: "/out/a.pkg", bytes_sent: 1 });
    installStream.mockResolvedValue({
      ok: true,
      unverified: true,
      message: "It may still be installing, so check Downloads on the PS5. The package was kept.",
    });
    await useFpkgConversion.getState().start(req, { install: true, host: "10.0.0.2", deleteAfter: true });
    await tick();
    await tick();
    expect(useFpkgConversion.getState().pipeline).toMatchObject({
      phase: "done",
      deleted: false,
      packagePath: "/out/a.pkg",
      unverifiedNote: "It may still be installing, so check Downloads on the PS5. The package was kept.",
    });
    await tick();
    expect(deletePackage).not.toHaveBeenCalled();
    // The delete that was asked for does not carry over to the next run.
    installStream.mockResolvedValue({ ok: true });
    await useFpkgConversion.getState().start(req, { install: true, host: "10.0.0.2" });
    await tick();
    await tick();
    expect(useFpkgConversion.getState().pipeline).toMatchObject({ phase: "done", deleted: false });
    expect(deletePackage).not.toHaveBeenCalled();
  });

  it("installs again from a finished result, but not after the package is deleted", async () => {
    jobStatus.mockResolvedValue({ status: "done", dest: "/out/a.pkg", bytes_sent: 1 });
    installStream.mockResolvedValue({ ok: true });
    await useFpkgConversion.getState().start(req, { install: false, host: null });
    await tick();
    await useFpkgConversion.getState().retryInstall("10.0.0.2");
    expect(installStream).toHaveBeenCalledTimes(1);
    await useFpkgConversion.getState().deletePackage();
    expect(deletePackage).toHaveBeenCalledWith("/out/a.pkg");
    expect(useFpkgConversion.getState().pipeline).toMatchObject({ phase: "done", deleted: true });
    await useFpkgConversion.getState().retryInstall("10.0.0.2");
    expect(installStream).toHaveBeenCalledTimes(1);
  });

  it("installs on the console chosen when Convert & install was pressed, not the one switched to", async () => {
    jobStatus
      .mockResolvedValueOnce({ status: "running" })
      .mockResolvedValue({ status: "done", dest: "/out/a.pkg", bytes_sent: 1 });
    installStream.mockResolvedValue({ ok: true });
    roster.profiles = [
      { id: "a", name: "Pro", host: "10.0.0.2" },
      { id: "b", name: "Phat", host: "10.0.0.9" },
    ];
    await useFpkgConversion.getState().start(req, { install: true, host: "10.0.0.2" });
    expect(useFpkgConversion.getState().pipeline).toMatchObject({ phase: "running", host: "10.0.0.2" });
    await tick();
    conn.host = "10.0.0.9"; // the user switched consoles during the build
    await tick();
    await tick();
    expect(installStream).toHaveBeenCalledWith("/out/a.pkg", "10.0.0.2", expect.anything());
    expect(useFpkgConversion.getState().pipeline).toMatchObject({ phase: "done", host: "10.0.0.2" });
  });

  it("checks the package size against the firmware of the console the run is for, not the one on screen", async () => {
    conn.ps5Kernel = "FreeBSD 11.0 r218215/releases/09.60: Jul 18 2023";
    conn.runtimeByHost = { "10.0.0.9": { ps5Kernel: "FreeBSD 11.0 r218215/releases/13.60: Jul 18 2026" } };
    try {
      await useFpkgConversion.getState().start(req, { install: true, host: "10.0.0.9" });
      expect(build).toHaveBeenLastCalledWith(expect.objectContaining({ consoleFirmware: "13.60" }));
      useFpkgConversion.setState({ pipeline: { phase: "idle" } });
      // A console whose firmware is not known yet sends none, never the on-screen one's.
      await useFpkgConversion.getState().start(req, { install: true, host: "10.0.0.7" });
      expect(build.mock.calls[build.mock.calls.length - 1][0]).not.toHaveProperty("consoleFirmware");
      useFpkgConversion.setState({ pipeline: { phase: "idle" } });
      // No console named: the one on screen.
      await useFpkgConversion.getState().start(req, { install: false, host: null });
      expect(build).toHaveBeenLastCalledWith(expect.objectContaining({ consoleFirmware: "9.60" }));
    } finally {
      conn.ps5Kernel = null;
      conn.runtimeByHost = {};
    }
  });

  it("stops with the package kept when the chosen console left the roster during the build", async () => {
    jobStatus.mockResolvedValue({ status: "done", dest: "/out/a.pkg", bytes_sent: 1 });
    roster.profiles = [{ id: "b", name: "Phat", host: "10.0.0.9" }];
    await useFpkgConversion.getState().start(req, { install: true, host: "10.0.0.2" });
    await tick();
    await tick();
    expect(installStream).not.toHaveBeenCalled();
    expect(useFpkgConversion.getState().pipeline).toMatchObject({
      phase: "failed",
      stage: "send",
      packagePath: "/out/a.pkg",
      message: expect.stringContaining("no longer in your consoles"),
    });
  });

  it("keeps the built package's title id for Launch", async () => {
    jobStatus.mockResolvedValue({
      status: "done",
      dest: "/out/a.pkg",
      bytes_sent: 1,
      tx_id_hex: "UP4433-PPSA17221_00-MINECRAFTPS50000",
    });
    await useFpkgConversion.getState().start(req, { install: false, host: null });
    await tick();
    expect(useFpkgConversion.getState().pipeline).toMatchObject({ phase: "done", titleId: "PPSA17221" });
  });

  it("sends the fast check by default and the full one when it is on", async () => {
    const { useConvertPrefs } = await import("./convertPrefs");
    const req = { source: "/games/a", outputDir: "/out" };
    await useFpkgConversion.getState().start(req, { install: false, host: null });
    expect(build).toHaveBeenLastCalledWith(expect.objectContaining({ fullVerify: false }));
    useFpkgConversion.setState({ pipeline: { phase: "idle" } });
    useConvertPrefs.getState().setFullVerify(true);
    try {
      await useFpkgConversion.getState().start(req, { install: false, host: null });
      expect(build).toHaveBeenLastCalledWith(expect.objectContaining({ fullVerify: true }));
    } finally {
      useConvertPrefs.getState().setFullVerify(false);
    }
  });

  // A Discord report (on a build before 7.1.14): a game kept as a .rar could not become a
  // compressed image ("Make compressed image" greyed, the queue said "Skipped: 1"). A .rar is
  // read in place (nothing unpacked) and written straight into a .ffpfsc named after the
  // archive; its password and the Trash choice go with the build, which reads the archive itself.
  it("makes a compressed image from a .rar read in place, named after the archive", async () => {
    const buildImage = vi.fn().mockResolvedValue({ job_id: "i7" });
    const { fpkg } = await import("../api/fpkg");
    (fpkg as unknown as { buildImage: unknown }).buildImage = buildImage;
    jobStatus.mockResolvedValueOnce({ status: "done", dest: "/out/My Game.ffpfsc", bytes_sent: 4 });
    await useFpkgConversion
      .getState()
      .buildImage("/dl/My Game.part1.rar", "/out", true, "ffpkg", undefined, undefined, "pw", undefined, {
        deleteSource: true,
      });
    expect(useFpkgConversion.getState().pipeline).toMatchObject({ phase: "running", stage: "check" });
    expect(buildImage).toHaveBeenCalledWith(
      "/dl/My Game.part1.rar",
      "/out",
      "ffpkg",
      true,
      undefined,
      8192,
      false,
      "My Game",
      "balanced",
      undefined,
      { add: true, build: "ampr_emu" },
      undefined,
      undefined,
      { deleteSource: true, archivePassword: "pw" },
    );
    expect(extract).not.toHaveBeenCalled();
    await tick();
    expect(useFpkgConversion.getState().pipeline).toMatchObject({
      phase: "done",
      mode: "image",
      packagePath: "/out/My Game.ffpfsc",
    });
    expect(cleanupExtract).not.toHaveBeenCalled();
  });

  it("makes a game image from a folder, showing the bytes written", async () => {
    const buildImage = vi.fn().mockResolvedValue({ job_id: "i1" });
    const { fpkg } = await import("../api/fpkg");
    (fpkg as unknown as { buildImage: unknown }).buildImage = buildImage;
    jobStatus.mockResolvedValueOnce({
      status: "running",
      bytes_sent: 3,
      total_bytes: 9,
      stage: { id: "write", index: 1, count: 3, done: 3, total: 9 },
    });
    await useFpkgConversion.getState().buildImage("/games/PPSA1-app", "/out", false);
    await tick();
    expect(buildImage).toHaveBeenCalledWith("/games/PPSA1-app", "/out", "exfat", false, undefined, 8192, false, undefined, "balanced", undefined, { add: true, build: "ampr_emu" });
    expect(useFpkgConversion.getState().pipeline).toMatchObject({
      phase: "running",
      mode: "image",
      stage: "write",
      stageDone: 3,
      stageTotal: 9,
    });
    jobStatus.mockResolvedValueOnce({ status: "done", dest: "/out/PPSA1-app.exfat", bytes_sent: 9 });
    await tick();
    expect(useFpkgConversion.getState().pipeline).toMatchObject({
      phase: "done",
      mode: "image",
      packagePath: "/out/PPSA1-app.exfat",
    });
  });

  it("unpacks an image or package into a folder: write, then verify, ending at the folder", async () => {
    const buildFolder = vi.fn().mockResolvedValue({ job_id: "f1" });
    const { fpkg } = await import("../api/fpkg");
    (fpkg as unknown as { buildFolder: unknown }).buildFolder = buildFolder;
    jobStatus.mockResolvedValueOnce({
      status: "running",
      bytes_sent: 4,
      total_bytes: 9,
      stage: { id: "verify", index: 1, count: 2, done: 2, total: 5 },
    });
    await useFpkgConversion.getState().buildFolder("/games/Game.ffpfsc", "/out");
    expect(useFpkgConversion.getState().pipeline).toMatchObject({ phase: "running", mode: "folder", stage: "write" });
    await tick();
    expect(buildFolder).toHaveBeenCalledWith("/games/Game.ffpfsc", "/out", undefined, false, undefined, undefined, undefined);
    expect(useFpkgConversion.getState().pipeline).toMatchObject({ stage: "verify", stageDone: 2, stageTotal: 5 });
    jobStatus.mockResolvedValueOnce({ status: "done", dest: "/out/Game", bytes_sent: 9 });
    await tick();
    const p = useFpkgConversion.getState().pipeline;
    expect(p).toMatchObject({ phase: "done", mode: "folder", packagePath: "/out/Game" });
    // A folder is never installed.
    await useFpkgConversion.getState().retryInstall("10.0.0.2");
    expect(useFpkgConversion.getState().pipeline).toBe(p);
  });

  it("makes a folder straight from a .rar, its password sent, nothing unpacked", async () => {
    const buildFolder = vi.fn().mockResolvedValue({ job_id: "f2" });
    const { fpkg } = await import("../api/fpkg");
    (fpkg as unknown as { buildFolder: unknown }).buildFolder = buildFolder;
    jobStatus.mockResolvedValueOnce({ status: "done", dest: "/out/My Game", bytes_sent: 9 });
    await useFpkgConversion.getState().buildFolder("/dl/My Game.part1.rar", "/out", false, { password: "pw" });
    expect(useFpkgConversion.getState().pipeline).toMatchObject({ phase: "running", mode: "folder", stage: "check" });
    expect(buildFolder).toHaveBeenCalledWith(
      "/dl/My Game.part1.rar", "/out", "My Game", false, undefined, false, undefined, undefined, undefined,
      { archivePassword: "pw" },
    );
    expect(extract).not.toHaveBeenCalled();
    await tick();
    expect(useFpkgConversion.getState().pipeline).toMatchObject({ phase: "done", mode: "folder", packagePath: "/out/My Game" });
  });

  it("sends a PS4 update to merge with the game's folder or image build", async () => {
    const buildFolder = vi.fn().mockResolvedValue({ job_id: "m1" });
    const buildImage = vi.fn().mockResolvedValue({ job_id: "m2" });
    const { fpkg } = await import("../api/fpkg");
    (fpkg as unknown as { buildFolder: unknown }).buildFolder = buildFolder;
    (fpkg as unknown as { buildImage: unknown }).buildImage = buildImage;
    jobStatus.mockResolvedValue({ status: "done", dest: "/out/G", bytes_sent: 9 });
    await useFpkgConversion.getState().buildFolder("/games/G.pkg", "/out", false, { update: "/games/U.pkg" });
    expect(buildFolder).toHaveBeenCalledWith(
      "/games/G.pkg", "/out", undefined, false, undefined, false, undefined, "/games/U.pkg",
    );
    await tick();
    useFpkgConversion.getState().reset();
    await useFpkgConversion
      .getState()
      .buildImage("/games/G.pkg", "/out", false, "ffpkg", undefined, undefined, undefined, false, { update: "/games/U.pkg" });
    const call = buildImage.mock.calls[0] ?? [];
    expect(call[call.length - 1]).toBe("/games/U.pkg");
    await tick();
    jobStatus.mockReset();
  });

  it("asks for the source to go only when ticked, never for an archive, and says what became of it", async () => {
    const buildFolder = vi.fn().mockResolvedValue({ job_id: "d1" });
    const buildImage = vi.fn().mockResolvedValue({ job_id: "d2" });
    const { fpkg } = await import("../api/fpkg");
    (fpkg as unknown as { buildFolder: unknown }).buildFolder = buildFolder;
    (fpkg as unknown as { buildImage: unknown }).buildImage = buildImage;
    jobStatus.mockResolvedValue({
      status: "done",
      dest: "/out/G",
      bytes_sent: 9,
      commit_ack: { source_removed: true, source_note: "source moved to the Trash: /games/G.exfat" },
    });
    await useFpkgConversion.getState().buildFolder("/games/G.exfat", "/out", false, { deleteSource: true });
    const folderCall = buildFolder.mock.calls[0] ?? [];
    expect(folderCall[folderCall.length - 1]).toEqual({ deleteSource: true });
    await tick();
    expect(useFpkgConversion.getState().pipeline).toMatchObject({
      phase: "done",
      sourceNote: { removed: true, note: "source moved to the Trash: /games/G.exfat" },
    });
    useFpkgConversion.getState().reset();

    // A source that was kept says why; a run that never asked says nothing.
    jobStatus.mockResolvedValue({
      status: "done",
      dest: "/out/G.ffpkg",
      bytes_sent: 9,
      commit_ack: { source_removed: false, source_note: "source kept: another job is reading it" },
    });
    await useFpkgConversion
      .getState()
      .buildImage("/games/G-app", "/out", false, "ffpkg", undefined, undefined, undefined, false, {
        deleteSource: true,
        removeBackport: true,
      });
    const imageCall = buildImage.mock.calls[0] ?? [];
    expect(imageCall[imageCall.length - 1]).toEqual({ removeBackport: true, deleteSource: true });
    await tick();
    expect(useFpkgConversion.getState().pipeline).toMatchObject({
      sourceNote: { removed: false, note: "source kept: another job is reading it" },
    });
    useFpkgConversion.getState().reset();
    jobStatus.mockResolvedValue({ status: "done", dest: "/out/G.ffpkg", bytes_sent: 9, commit_ack: { ampr_runtime: {} } });
    await useFpkgConversion.getState().buildImage("/games/G-app", "/out", false, "ffpkg");
    await tick();
    expect(useFpkgConversion.getState().pipeline).not.toHaveProperty("sourceNote");
    expect(sourceNoteOf(undefined)).toBeUndefined();
    expect(sourceNoteOf({ source_removed: "yes" })).toBeUndefined();
    useFpkgConversion.getState().reset();
    jobStatus.mockReset();
  });

  it("asks for the backport to be left out only when that was ticked", async () => {
    const buildFolder = vi.fn().mockResolvedValue({ job_id: "b1" });
    const buildImage = vi.fn().mockResolvedValue({ job_id: "b2" });
    const { fpkg } = await import("../api/fpkg");
    (fpkg as unknown as { buildFolder: unknown }).buildFolder = buildFolder;
    (fpkg as unknown as { buildImage: unknown }).buildImage = buildImage;
    jobStatus.mockResolvedValue({ status: "done", dest: "/out/G", bytes_sent: 9 });
    await useFpkgConversion.getState().buildFolder("/games/G.exfat", "/out", false, { removeBackport: true });
    // After the update and the destination, which this build has none of.
    expect(buildFolder).toHaveBeenCalledWith(
      "/games/G.exfat", "/out", undefined, false, undefined, false, undefined, undefined, undefined,
      { removeBackport: true },
    );
    await tick();
    useFpkgConversion.getState().reset();
    await useFpkgConversion
      .getState()
      .buildImage("/games/G-app", "/out", false, "ffpkg", undefined, undefined, undefined, false, { removeBackport: true });
    const call = buildImage.mock.calls[0] ?? [];
    expect(call[call.length - 1]).toEqual({ removeBackport: true });
    await tick();
    useFpkgConversion.getState().reset();
    // Not ticked: the call is the one it always was.
    await useFpkgConversion
      .getState()
      .buildImage("/games/G-app", "/out", false, "ffpkg", undefined, undefined, undefined, false, { removeBackport: false });
    const plain = buildImage.mock.calls[1] ?? [];
    expect(plain[plain.length - 1]).toEqual({ add: true, build: "ampr_emu" });
    await tick();
    jobStatus.mockReset();
  });

  it("sends a PS4 update to merge with the game's package build, which offers install like any package", async () => {
    build.mockResolvedValueOnce({ job_id: "p1" });
    jobStatus.mockResolvedValue({
      status: "done",
      dest: "/out/UP0000-CUSA99990_00-TESTGAME00000000.pkg",
      bytes_sent: 9,
      tx_id_hex: "UP0000-CUSA99990_00-TESTGAME00000000",
    });
    await useFpkgConversion
      .getState()
      .start({ source: "/games/G.pkg", outputDir: "/out", update: "/games/U.pkg" }, { install: false, host: null });
    expect(build).toHaveBeenCalledWith(expect.objectContaining({ source: "/games/G.pkg", update: "/games/U.pkg" }));
    await tick();
    const p = useFpkgConversion.getState().pipeline;
    expect(p).toMatchObject({ phase: "done", mode: "convert", packagePath: "/out/UP0000-CUSA99990_00-TESTGAME00000000.pkg" });
    useFpkgConversion.getState().reset();
    jobStatus.mockReset();
  });

  it("unpacks a packed game's asset packs into a folder, with the emulator choice", async () => {
    const buildFolder = vi.fn().mockResolvedValue({ job_id: "u1" });
    const { fpkg } = await import("../api/fpkg");
    (fpkg as unknown as { buildFolder: unknown }).buildFolder = buildFolder;
    jobStatus.mockResolvedValue({ status: "done", dest: "/out/PPSA1-app", bytes_sent: 9 });
    await useFpkgConversion
      .getState()
      .buildFolder("/games/PPSA1-app", "/out", false, { unpackPacks: true, addAmprEmu: false, amprEmuBuild: "ampr-emu-ng" });
    // Written straight away (no pack stage), the game's own emulator choice after the unpack flag.
    expect(buildFolder).toHaveBeenCalledWith(
      "/games/PPSA1-app",
      "/out",
      undefined,
      false,
      undefined,
      false,
      undefined,
      undefined,
      undefined,
      { unpackPacks: true, amprEmu: { add: false, build: "ampr-emu-ng" } },
    );
    await tick();
    jobStatus.mockReset();
  });

  it("packs a game folder into a folder in zstd packs: pack first, the packs sent with the build", async () => {
    const buildFolder = vi.fn().mockResolvedValue({ job_id: "f2" });
    const { fpkg } = await import("../api/fpkg");
    (fpkg as unknown as { buildFolder: unknown }).buildFolder = buildFolder;
    jobStatus.mockResolvedValueOnce({
      status: "running",
      bytes_sent: 4,
      total_bytes: 9,
      stage: { id: "pack", index: 0, count: 3, done: 4, total: 18 },
    });
    const zstd = { level: 19, runtime: "pinned" as const };
    await useFpkgConversion.getState().buildFolder("/games/PPSA1-app", "/out", true, { zstd });
    expect(useFpkgConversion.getState().pipeline).toMatchObject({ phase: "running", mode: "folder", stage: "pack" });
    await tick();
    expect(buildFolder).toHaveBeenCalledWith("/games/PPSA1-app", "/out", undefined, false, undefined, true, zstd);
    jobStatus.mockResolvedValueOnce({ status: "done", dest: "/out/PPSA1-app", bytes_sent: 9 });
    await tick();
    expect(useFpkgConversion.getState().pipeline).toMatchObject({ phase: "done", mode: "folder" });
  });

  it("puts the finished image in the Upload queue when the run was asked to", async () => {
    const buildImage = vi.fn().mockResolvedValue({ job_id: "i9" });
    const { fpkg } = await import("../api/fpkg");
    (fpkg as unknown as { buildImage: unknown }).buildImage = buildImage;
    const { useUploadQueueStore } = await import("./uploadQueue");
    const added: unknown[] = [];
    const started: string[] = [];
    useUploadQueueStore.setState({
      add: (i: unknown) => void added.push(i),
      startAdded: (h: string) => void started.push(h),
    } as never);
    await useFpkgConversion.getState().buildImage("/games/W-app", "/out", true, "ffpkg", {
      host: "10.0.0.2",
      volume: null,
      subpath: "homebrew",
      deleteAfter: true,
    });
    jobStatus.mockResolvedValueOnce({ status: "done", dest: "/out/W-app.ffpfsc", bytes_sent: 9 });
    await tick();
    await tick(); // Its drive is decided with the console's drive list (#673).
    expect(added).toEqual([
      expect.objectContaining({
        sourceKind: "image",
        sourcePath: "/out/W-app.ffpfsc",
        resolvedDest: "/data/homebrew/W-app.ffpfsc",
        deleteSourceAfterUpload: true,
      }),
    ]);
    expect(started).toEqual(["10.0.0.2"]);
    expect(useFpkgConversion.getState().pipeline).toMatchObject({ phase: "done", uploadQueued: true });
    // A plain image run after it queues nothing.
    added.length = 0;
    useFpkgConversion.setState({ pipeline: { phase: "idle" } });
    await useFpkgConversion.getState().buildImage("/games/X-app", "/out", false);
    jobStatus.mockResolvedValueOnce({ status: "done", dest: "/out/X-app.exfat", bytes_sent: 9 });
    await tick();
    expect(added).toEqual([]);
  });

  it("asks the engine for the chosen image format", async () => {
    const buildImage = vi.fn().mockResolvedValue({ job_id: "i2" });
    const { fpkg } = await import("../api/fpkg");
    (fpkg as unknown as { buildImage: unknown }).buildImage = buildImage;
    jobStatus.mockResolvedValueOnce({ status: "done", dest: "/out/G.ffpkg", bytes_sent: 9 });
    await useFpkgConversion.getState().buildImage("/games/G", "/out", false, "ffpkg");
    await tick();
    expect(buildImage).toHaveBeenCalledWith("/games/G", "/out", "ffpkg", false, undefined, 8192, false, undefined, "balanced", undefined, { add: true, build: "ampr_emu" });
    expect(useFpkgConversion.getState().pipeline).toMatchObject({
      phase: "done",
      packagePath: "/out/G.ffpkg",
    });
  });

  it("writes an image straight to the PS5 when it is saved there, and queues no upload", async () => {
    const buildImage = vi.fn().mockResolvedValue({ job_id: "i9" });
    const { fpkg } = await import("../api/fpkg");
    (fpkg as unknown as { buildImage: unknown }).buildImage = buildImage;
    jobStatus.mockResolvedValueOnce({ status: "done", dest: "/data/homebrew/G.exfat", bytes_sent: 9 });
    const plan = { host: "10.0.0.2", volume: "/data", subpath: "homebrew", deleteAfter: false };
    await useFpkgConversion
      .getState()
      .buildImage("/games/G", "/out", false, "exfat", undefined, undefined, undefined, false, { toConsole: plan });
    await tick();
    expect(buildImage).toHaveBeenCalledWith(
      "/games/G",
      "/out",
      "exfat",
      false,
      undefined,
      8192,
      false,
      undefined,
      "balanced",
      false,
      { add: true, build: "ampr_emu" },
      { kind: "console", addr: "10.0.0.2", dir: "/data/homebrew" },
    );
    expect(useFpkgConversion.getState().pipeline).toMatchObject({
      phase: "done",
      packagePath: "/data/homebrew/G.exfat",
      onConsole: true,
      uploadQueued: false,
    });
  });

  it("writes an image straight to a server folder, and queues no upload nor offers a delete", async () => {
    const buildImage = vi.fn().mockResolvedValue({ job_id: "s1" });
    const deletePackage = vi.fn().mockResolvedValue({ ok: true });
    const { fpkg } = await import("../api/fpkg");
    (fpkg as unknown as { buildImage: unknown }).buildImage = buildImage;
    (fpkg as unknown as { deletePackage: unknown }).deletePackage = deletePackage;
    jobStatus.mockResolvedValueOnce({ status: "done", dest: "remote://nas1/games/ps5/G.exfat", bytes_sent: 9 });
    const plan = { host: "10.0.0.2", volume: "/data", subpath: "homebrew", deleteAfter: false };
    await useFpkgConversion
      .getState()
      .buildImage("/games/G", "/out", false, "exfat", plan, undefined, undefined, false, {
        toServer: "remote://nas1/games/ps5",
      });
    await tick();
    const call = buildImage.mock.calls[0] ?? [];
    expect(call[call.length - 1]).toEqual({ kind: "server", source_id: "nas1", dir: "/games/ps5" });
    expect(useFpkgConversion.getState().pipeline).toMatchObject({
      phase: "done",
      packagePath: "remote://nas1/games/ps5/G.exfat",
      uploadQueued: false,
    });
    await useFpkgConversion.getState().deletePackage();
    expect(deletePackage).not.toHaveBeenCalled();
  });

  it("writes a game folder straight to a server folder: the destination after the update slot", async () => {
    const buildFolder = vi.fn().mockResolvedValue({ job_id: "s2" });
    const { fpkg } = await import("../api/fpkg");
    (fpkg as unknown as { buildFolder: unknown }).buildFolder = buildFolder;
    jobStatus.mockResolvedValueOnce({ status: "done", dest: "remote://nas1/games/G", bytes_sent: 9 });
    await useFpkgConversion
      .getState()
      .buildFolder("/games/G.ffpkg", "/out", false, { toServer: "remote://nas1/games" });
    await tick();
    expect(buildFolder).toHaveBeenCalledWith(
      "/games/G.ffpkg",
      "/out",
      undefined,
      false,
      undefined,
      false,
      undefined,
      undefined,
      { kind: "server", source_id: "nas1", dir: "/games" },
    );
    expect(useFpkgConversion.getState().pipeline).toMatchObject({ phase: "done", packagePath: "remote://nas1/games/G" });
  });

  it("sends a PS4 game merged with its update straight to the PS5: the destination, then the update", async () => {
    const buildImage = vi.fn().mockResolvedValue({ job_id: "i10" });
    const { fpkg } = await import("../api/fpkg");
    (fpkg as unknown as { buildImage: unknown }).buildImage = buildImage;
    jobStatus.mockResolvedValueOnce({ status: "done", dest: "/data/homebrew/G.ffpkg", bytes_sent: 9 });
    const plan = { host: "10.0.0.2", volume: "/data", subpath: "homebrew", deleteAfter: false };
    await useFpkgConversion
      .getState()
      .buildImage("/games/G.pkg", "/out", false, "ffpkg", undefined, undefined, undefined, false, {
        toConsole: plan,
        update: "/games/U.pkg",
      });
    await tick();
    const call = buildImage.mock.calls[0] ?? [];
    expect(call.slice(-2)).toEqual([{ kind: "console", addr: "10.0.0.2", dir: "/data/homebrew" }, "/games/U.pkg"]);
  });

  it("packs LZ4 assets first when asked, and follows the engine's pack stage", async () => {
    const buildImage = vi.fn().mockResolvedValue({ job_id: "i3" });
    const { fpkg } = await import("../api/fpkg");
    (fpkg as unknown as { buildImage: unknown }).buildImage = buildImage;
    jobStatus.mockResolvedValueOnce({
      status: "running",
      stage: { id: "pack", index: 0, count: 4, done: 5, total: 10 },
    });
    const lz4 = { profileToml: "[pack]\n" };
    await useFpkgConversion.getState().buildImage("/games/A", "/out", false, "exfat", undefined, lz4);
    expect(useFpkgConversion.getState().pipeline).toMatchObject({ phase: "running", stage: "pack" });
    await tick();
    expect(buildImage).toHaveBeenCalledWith("/games/A", "/out", "exfat", false, lz4, 8192, false, undefined, "balanced", undefined, { add: true, build: "ampr_emu" });
    expect(useFpkgConversion.getState().pipeline).toMatchObject({
      stage: "pack",
      stageDone: 5,
      stageTotal: 10,
    });
    jobStatus.mockResolvedValueOnce({ status: "done", dest: "/out/A.exfat", bytes_sent: 9 });
    await tick();
    expect(useFpkgConversion.getState().pipeline).toMatchObject({ phase: "done", packagePath: "/out/A.exfat" });
  });

  it("fails at the pack stage when the engine refuses the packs", async () => {
    const buildImage = vi.fn().mockRejectedValue(new Error("the game's fakelib/libSceAmpr.sprx does not serve asset packs"));
    const { fpkg } = await import("../api/fpkg");
    (fpkg as unknown as { buildImage: unknown }).buildImage = buildImage;
    await useFpkgConversion.getState().buildImage("/games/B", "/out", false, "exfat", undefined, {});
    expect(useFpkgConversion.getState().pipeline).toMatchObject({
      phase: "failed",
      stage: "pack",
      message: expect.stringContaining("does not serve asset packs"),
    });
  });

  it("sends the chosen .ffpfsc level with a compressed image", async () => {
    const buildImage = vi.fn().mockResolvedValue({ job_id: "lv" });
    jobStatus.mockResolvedValue({ status: "done", dest: "/out/S.ffpfsc", bytes_sent: 1 });
    const { fpkg } = await import("../api/fpkg");
    (fpkg as unknown as { buildImage: unknown }).buildImage = buildImage;
    const { useConvertPrefs } = await import("./convertPrefs");
    useConvertPrefs.getState().setImageLevel("smallest");
    try {
      await useFpkgConversion.getState().buildImage("/games/S", "/out", true, "ffpkg");
      await tick();
      expect(buildImage).toHaveBeenCalledWith("/games/S", "/out", "ffpkg", true, undefined, 8192, false, undefined, "smallest", undefined, { add: true, build: "ampr_emu" });
    } finally {
      useConvertPrefs.getState().setImageLevel("balanced");
      useFpkgConversion.setState({ pipeline: { phase: "idle" } });
    }
  });

  it("compresses in the same engine job, with no second job or leftover image", async () => {
    const buildImage = vi.fn().mockResolvedValue({ job_id: "i1" });
    const { fpkg } = await import("../api/fpkg");
    (fpkg as unknown as { buildImage: unknown }).buildImage = buildImage;
    jobStatus.mockResolvedValueOnce({
      status: "running",
      bytes_sent: 4,
      total_bytes: 9,
      stage: { id: "compress", index: 1, count: 3, done: 4, total: 9 },
    });
    await useFpkgConversion.getState().buildImage("/games/G", "/out", true, "ffpkg");
    await tick();
    expect(buildImage).toHaveBeenCalledWith("/games/G", "/out", "ffpkg", true, undefined, 8192, false, undefined, "balanced", undefined, { add: true, build: "ampr_emu" });
    expect(useFpkgConversion.getState().pipeline).toMatchObject({
      phase: "running",
      mode: "image",
      stage: "compress",
      stageDone: 4,
    });
    jobStatus.mockResolvedValueOnce({ status: "done", dest: "/out/G.ffpfsc", bytes_sent: 5 });
    await tick();
    expect(useFpkgConversion.getState().pipeline).toMatchObject({
      phase: "done",
      packagePath: "/out/G.ffpfsc",
    });
    expect(deletePackage).not.toHaveBeenCalled();
  });

  it("without a console, Convert & install stops at send with the package kept", async () => {
    conn.payloadStatus = "down";
    jobStatus.mockResolvedValue({ status: "done", dest: "/out/a.pkg", bytes_sent: 1 });
    await useFpkgConversion.getState().start(req, { install: true, host: null });
    await tick();
    await tick();
    expect(useFpkgConversion.getState().pipeline).toMatchObject({
      phase: "failed",
      stage: "send",
      packagePath: "/out/a.pkg",
    });
    expect(installStream).not.toHaveBeenCalled();
  });

  it("fails, not spins, when the engine stops answering, and stops the build it gave up on", async () => {
    jobStatus.mockRejectedValue(new Error("connection refused"));
    await useFpkgConversion.getState().start(req, { install: false, host: null });
    // A few seconds without an answer is not the end of a build (#1002).
    for (let i = 0; i < 7; i++) await tick();
    expect(jobCancel).not.toHaveBeenCalled();
    expect(useFpkgConversion.getState().pipeline.phase).toBe("running");
    await vi.advanceTimersByTimeAsync(LOST_AFTER_MS + 5_000);
    expect(jobCancel).toHaveBeenCalledWith("j1");
    expect(useFpkgConversion.getState().pipeline).toMatchObject({
      phase: "failed",
      message: expect.stringContaining("conversion was stopped"),
    });
  });

  it("says the build may still run when even the stop cannot reach the engine", async () => {
    jobStatus.mockRejectedValue(new Error("connection refused"));
    jobCancel.mockRejectedValue(new Error("connection refused"));
    await useFpkgConversion.getState().start(req, { install: false, host: null });
    await vi.advanceTimersByTimeAsync(LOST_AFTER_MS + 5_000);
    expect(useFpkgConversion.getState().pipeline).toMatchObject({
      phase: "failed",
      message: expect.stringContaining("may still be running"),
    });
  });

  const verifying = { status: "running", stage: { id: "verify", index: 4, count: 5, done: 1, total: 2 } };
  const writtenNow = () => ({ path: "/out/a.pkg.partial", name: "a.pkg.partial", bytes: 210, modified_ms: Date.now() + 1000 });

  it("a busy engine that misses a dozen reads during Verify is not declared dead (#1002)", async () => {
    jobStatus.mockResolvedValueOnce(verifying);
    for (let i = 0; i < 12; i++) jobStatus.mockRejectedValueOnce(new Error("engine request failed: timed out"));
    jobStatus.mockResolvedValueOnce(verifying).mockResolvedValue({ status: "done", dest: "/out/a.pkg", bytes_sent: 210 });
    await useFpkgConversion.getState().start(req, { install: false, host: null });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(jobCancel).not.toHaveBeenCalled();
    expect(useFpkgConversion.getState().pipeline).toMatchObject({ phase: "done", packagePath: "/out/a.pkg" });
  });

  it("never stops a build during Verify when the engine gives no answer: the written package is kept", async () => {
    jobStatus.mockResolvedValueOnce(verifying).mockRejectedValue(new Error("connection refused"));
    unchecked.mockResolvedValue([writtenNow()]);
    await useFpkgConversion.getState().start(req, { install: false, host: null });
    await vi.advanceTimersByTimeAsync(LOST_AFTER_MS + 10_000);
    // Stopping a build at its read-back deletes the package it has just written.
    expect(jobCancel).not.toHaveBeenCalled();
    expect(useFpkgConversion.getState().pipeline).toMatchObject({
      phase: "failed",
      stage: "verify",
      message: expect.stringContaining("may still be running"),
      unchecked: { path: "/out/a.pkg.partial", bytes: 210 },
    });
    expect(unchecked).toHaveBeenCalledWith("/out");
  });

  it("an engine that restarted during Verify ends the run at once, and the written package is checked and installed without a rebuild", async () => {
    jobStatus.mockResolvedValueOnce(verifying).mockRejectedValue(new Error("engine 404: job not found"));
    // Another game's older leftover in the folder is not this run's.
    unchecked.mockResolvedValue([writtenNow(), { ...writtenNow(), path: "/out/old.pkg.partial", modified_ms: 1 }]);
    await useFpkgConversion.getState().start(req, { install: true, host: "10.0.0.2" });
    await tick();
    await vi.advanceTimersByTimeAsync(3_000);
    expect(jobCancel).not.toHaveBeenCalled();
    const failed = useFpkgConversion.getState().pipeline;
    expect(failed).toMatchObject({
      phase: "failed",
      stage: "verify",
      mode: "convert-install",
      message: expect.stringContaining("started again"),
      unchecked: { path: "/out/a.pkg.partial", bytes: 210 },
    });

    // "Check and finish": the one stage, then the install the run was for. Nothing is built.
    build.mockClear();
    finishWritten.mockResolvedValue({ job_id: "f1" });
    jobStatus.mockReset().mockResolvedValueOnce(verifying).mockResolvedValue({
      status: "done",
      dest: "/out/a.pkg",
      bytes_sent: 210,
      tx_id_hex: "UP0000-PPSA01234_00-TESTGAME00000000",
    });
    installStream.mockResolvedValue({ ok: true });
    await useFpkgConversion.getState().finishWritten();
    expect(finishWritten).toHaveBeenCalledWith("/out/a.pkg.partial", expect.any(Boolean));
    expect(useFpkgConversion.getState().pipeline).toMatchObject({ phase: "running", stage: "verify" });
    await tick();
    await tick();
    await tick();
    expect(build).not.toHaveBeenCalled();
    expect(installStream).toHaveBeenCalledWith("/out/a.pkg", "10.0.0.2", expect.anything());
    expect(useFpkgConversion.getState().pipeline).toMatchObject({ phase: "done", packagePath: "/out/a.pkg" });
  });

  it("a package found after a restart is checked on its own, and a refused check keeps it offered", async () => {
    finishWritten.mockResolvedValue({ job_id: "f2" });
    jobStatus.mockResolvedValue({ status: "done", dest: "/out/a.pkg", bytes_sent: 210 });
    await useFpkgConversion.getState().finishWritten("/out/a.pkg.partial", { outputDir: "/out" });
    await tick();
    expect(useFpkgConversion.getState().pipeline).toMatchObject({ phase: "done", mode: "convert", packagePath: "/out/a.pkg" });
    expect(installStream).not.toHaveBeenCalled();

    useFpkgConversion.setState({ pipeline: { phase: "idle" } });
    finishWritten.mockRejectedValue(new Error("/out/a.pkg.partial is in use"));
    unchecked.mockResolvedValue([writtenNow()]);
    await useFpkgConversion.getState().finishWritten("/out/a.pkg.partial", { outputDir: "/out" });
    expect(useFpkgConversion.getState().pipeline).toMatchObject({
      phase: "failed",
      stage: "verify",
      message: expect.stringContaining("in use"),
      unchecked: { path: "/out/a.pkg.partial" },
    });
    // Deleting it is the user's choice, and takes the offer away.
    // (An earlier test puts its own mock in the place of this one.)
    const { fpkg } = await import("../api/fpkg");
    (fpkg as unknown as { deletePackage: unknown }).deletePackage = deletePackage;
    await useFpkgConversion.getState().deleteUnchecked("/out/a.pkg.partial");
    expect(deletePackage).toHaveBeenCalledWith("/out/a.pkg.partial");
    expect(useFpkgConversion.getState().pipeline).not.toHaveProperty("unchecked");
  });

  it("a build that failed while writing has no package to offer", async () => {
    jobStatus
      .mockResolvedValueOnce({ status: "running", stage: { id: "compress", index: 2, count: 5, done: 1, total: 2 } })
      .mockResolvedValueOnce({ status: "failed", error: "disk full" });
    unchecked.mockResolvedValue([writtenNow()]);
    await useFpkgConversion.getState().start(req, { install: false, host: null });
    await tick();
    await tick();
    expect(useFpkgConversion.getState().pipeline).toMatchObject({ phase: "failed", stage: "compress" });
    expect(useFpkgConversion.getState().pipeline).not.toHaveProperty("unchecked");
    expect(unchecked).not.toHaveBeenCalled();
  });

  it("tolerates a few missed polls without failing", async () => {
    jobStatus
      .mockRejectedValueOnce(new Error("timeout"))
      .mockRejectedValueOnce(new Error("timeout"))
      .mockResolvedValue({ status: "done", dest: "/out/a.pkg", bytes_sent: 1 });
    await useFpkgConversion.getState().start(req, { install: false, host: null });
    // Each miss is asked about again a little later.
    await vi.advanceTimersByTimeAsync(10_000);
    expect(jobCancel).not.toHaveBeenCalled();
    expect(useFpkgConversion.getState().pipeline).toMatchObject({ phase: "done" });
  });

  it("reports a failed build at the stage it reached, with no package", async () => {
    jobStatus
      .mockResolvedValueOnce({ status: "running", stage: { id: "write", index: 3, count: 5, done: 1, total: 2 } })
      .mockResolvedValueOnce({ status: "failed", error: "disk full" });
    await useFpkgConversion.getState().start(req, { install: true, host: "10.0.0.2" });
    await tick();
    await tick();
    expect(useFpkgConversion.getState().pipeline).toMatchObject({
      phase: "failed",
      stage: "write",
      message: "disk full",
      packagePath: null,
      titleId: null,
    });
    expect(installStream).not.toHaveBeenCalled();
  });

  it("ignores a reset or a second start while running, and resets a result", async () => {
    jobStatus.mockResolvedValue({ status: "running" });
    await useFpkgConversion.getState().start(req, { install: false, host: null });
    useFpkgConversion.getState().reset();
    await useFpkgConversion.getState().start({ source: "/games/b" }, { install: false, host: null });
    expect(useFpkgConversion.getState().pipeline).toMatchObject({ phase: "running", source: "/games/a" });
    expect(build).toHaveBeenCalledTimes(1);
    useFpkgConversion.setState({
      pipeline: {
        phase: "failed",
        mode: "convert",
        source: "/games/a",
        host: null,
        stage: "write",
        message: "x",
        packagePath: null,
        stageMs: {},
        titleId: null,
      },
    });
    useFpkgConversion.getState().reset();
    expect(useFpkgConversion.getState().pipeline.phase).toBe("idle");
  });

  it("reports the run as a task through its stages to done", async () => {
    jobStatus
      .mockResolvedValueOnce({
        status: "running",
        stage: { id: "compress", index: 2, count: 5, done: 5, total: 10 },
      })
      .mockResolvedValueOnce({ status: "done", dest: "/out/a.pkg", bytes_sent: 1 });
    await useFpkgConversion.getState().start(req, { install: false, host: null });
    const t = () => useTaskStore.getState().tasks.find((x) => x.kind === "fpkg-convert");
    await tick();
    expect(t()).toMatchObject({
      status: "running",
      stage: "Compress",
      label: "Convert a",
      progress: { current: 5, total: 10 },
    });
    await tick();
    expect(t()?.status).toBe("done");
  });

  it("offers Cancel only while the build runs", async () => {
    jobStatus.mockResolvedValue({ status: "done", dest: "/out/a.pkg", bytes_sent: 1 });
    await useFpkgConversion.getState().start(req, { install: false, host: null });
    const t = () => useTaskStore.getState().tasks.find((x) => x.kind === "fpkg-convert")!;
    expect(taskCapabilities(t()).canCancel).toBe(true);
    await tick();
    expect(taskCapabilities(t()).canCancel).toBe(false);
    expect(await commandTask(t(), "cancel")).toBe(false); // a no-op, and says so
  });

  it("a cancel is said as a cancel: no error notification", async () => {
    const { pushNotification } = await import("./notifications");
    vi.mocked(pushNotification).mockClear();
    jobStatus.mockResolvedValueOnce({ status: "failed", error: "the build was cancelled" });
    await useFpkgConversion.getState().start(req, { install: false, host: null });
    await tick();
    expect(useFpkgConversion.getState().pipeline).toMatchObject({ phase: "failed", cancelled: true });
    expect(pushNotification).not.toHaveBeenCalled();
  });

  it("has nothing to follow when the engine answers no list", async () => {
    for (const answer of [null, {}, undefined]) {
      runningJobs.mockResolvedValueOnce(answer as never);
      await expect(useFpkgConversion.getState().attachRunning()).resolves.toBeUndefined();
      expect(useFpkgConversion.getState().pipeline.phase).toBe("idle");
    }
  });

  it("follows a build left running by a reload, and leaves its result for the queue", async () => {
    runningJobs.mockResolvedValueOnce([{ job_id: "j9", kind: "image", source: "/g/A", started_at_ms: 5 }]);
    await useFpkgConversion.getState().attachRunning();
    expect(useFpkgConversion.getState().pipeline).toMatchObject({
      phase: "running",
      mode: "image",
      source: "/g/A",
      jobId: "j9",
      attached: true,
    });
    jobStatus.mockResolvedValueOnce({ status: "done", dest: "/out/A.exfat", bytes_sent: 3 });
    await tick();
    expect(useFpkgConversion.getState().pipeline).toMatchObject({
      phase: "done",
      packagePath: "/out/A.exfat",
      attached: true,
    });
  });

  /** As a reload leaves things: the page's run is gone, and its task (which a fresh start-up
   *  loads from storage) is marked interrupted. */
  const reload = async () => {
    useFpkgConversion.setState({ pipeline: { phase: "idle" } });
    // The closed page's poll ends with it.
    await tick();
    useTaskStore.setState((s) => ({
      tasks: s.tasks.map((t) => {
        if (t.status !== "running" && t.status !== "paused") return t;
        interruptedAtLoad.add(t.id);
        return { ...t, status: "interrupted" as const, endedAtMs: t.updatedAtMs };
      }),
    }));
  };
  const convertTasks = () => useTaskStore.getState().tasks.filter((t) => t.kind === "fpkg-convert");

  it("a build still running after the page was closed goes on in its own task (#954)", async () => {
    const running = { status: "running", started_at_ms: 1000, stage: { id: "write", index: 2, count: 4, done: 5, total: 10 } };
    jobStatus.mockResolvedValue(running);
    await useFpkgConversion.getState().start(req, { install: false, host: null });
    await tick();
    const [task] = convertTasks();
    expect(task).toMatchObject({ engineJobId: "j1", payload: { jobKind: "build", source: "/games/a" } });
    await reload();
    expect(convertTasks()[0].status).toBe("interrupted");
    // The engine lists it as a Workshop run too: followed once, in the task it had.
    runningJobs.mockResolvedValueOnce([{ job_id: "j1", kind: "package", source: "/games/a", started_at_ms: 1000 }]);
    await useFpkgConversion.getState().attachRunning();
    expect(useFpkgConversion.getState().pipeline).toMatchObject({
      phase: "running",
      source: "/games/a",
      jobId: "j1",
      attached: true,
      taskId: task.id,
      startedMs: 1000,
    });
    expect(convertTasks()).toHaveLength(1);
    expect(convertTasks()[0]).toMatchObject({ id: task.id, status: "running" });
    expect(interruptedAtLoad.has(task.id)).toBe(false);
    await tick();
    expect(convertTasks()[0].progress).toMatchObject({ current: 5, total: 10 });
    jobStatus.mockResolvedValue({ status: "done", dest: "/out/a.pkg", bytes_sent: 9 });
    await tick();
    expect(useFpkgConversion.getState().pipeline).toMatchObject({ phase: "done", packagePath: "/out/a.pkg", attached: true });
    expect(convertTasks()[0].status).toBe("done");
  });

  it("a build that finished while the page was closed shows as finished, with its result (#954)", async () => {
    jobStatus.mockResolvedValue({ status: "running" });
    await useFpkgConversion.getState().start(req, { install: false, host: null });
    await tick();
    await reload();
    jobStatus.mockResolvedValue({ status: "done", dest: "/out/a.pkg", bytes_sent: 9, started_at_ms: 1 });
    await useFpkgConversion.getState().attachRunning();
    await tick();
    expect(useFpkgConversion.getState().pipeline).toMatchObject({
      phase: "done",
      source: "/games/a",
      packagePath: "/out/a.pkg",
      attached: true,
    });
    expect(convertTasks()).toHaveLength(1);
    expect(convertTasks()[0].status).toBe("done");
  });

  it("a build that failed while the page was closed says why (#954)", async () => {
    jobStatus.mockResolvedValue({ status: "running" });
    await useFpkgConversion.getState().start(req, { install: false, host: null });
    await tick();
    await reload();
    jobStatus.mockResolvedValue({ status: "failed", error: "disk full" });
    await useFpkgConversion.getState().attachRunning();
    await tick();
    expect(convertTasks()[0]).toMatchObject({ status: "failed", lastError: { message: "disk full" } });
  });

  it("a failed read is asked again before a run is called interrupted (#954)", async () => {
    jobStatus.mockResolvedValue({ status: "running" });
    await useFpkgConversion.getState().start(req, { install: false, host: null });
    await tick();
    await reload();
    jobStatus.mockReset().mockRejectedValueOnce(new Error("HTTP 503")).mockResolvedValue({ status: "running" });
    const attached = useFpkgConversion.getState().attachRunning();
    await vi.advanceTimersByTimeAsync(1500);
    await attached;
    expect(useFpkgConversion.getState().pipeline).toMatchObject({ phase: "running", jobId: "j1", attached: true });
    expect(convertTasks()).toHaveLength(1);
    expect(convertTasks()[0].status).toBe("running");
  });

  it("a run the engine no longer knows stays interrupted (#954)", async () => {
    jobStatus.mockResolvedValue({ status: "running" });
    await useFpkgConversion.getState().start(req, { install: false, host: null });
    await tick();
    await reload();
    // The engine restarted (the desktop app quit, the container was recreated): the job died.
    jobStatus.mockReset().mockRejectedValue(new Error("job not found"));
    await useFpkgConversion.getState().attachRunning();
    expect(useFpkgConversion.getState().pipeline.phase).toBe("idle");
    expect(convertTasks()).toHaveLength(1);
    expect(convertTasks()[0].status).toBe("interrupted");
    expect(jobStatus).toHaveBeenCalledTimes(1);
  });

  it("a Convert & install found after a reload is followed as a build: Install waits for the user (#954)", async () => {
    jobStatus.mockResolvedValue({ status: "running" });
    await useFpkgConversion.getState().start(req, { install: true, host: "10.0.0.2", method: "stream" });
    await tick();
    await reload();
    jobStatus.mockResolvedValue({ status: "done", dest: "/out/a.pkg", bytes_sent: 9 });
    await useFpkgConversion.getState().attachRunning();
    await tick();
    expect(useFpkgConversion.getState().pipeline).toMatchObject({ phase: "done", mode: "convert", packagePath: "/out/a.pkg" });
    expect(installStream).not.toHaveBeenCalled();
  });

  it("does not take over a window that is already busy", async () => {
    await useFpkgConversion.getState().start(req, { install: false, host: null });
    runningJobs.mockResolvedValueOnce([{ job_id: "j9", kind: "image", source: "/g/A", started_at_ms: 5 }]);
    await useFpkgConversion.getState().attachRunning();
    expect(useFpkgConversion.getState().pipeline).toMatchObject({ source: "/games/a" });
  });

  it("an unpack whose page closed is dropped and the user is told", async () => {
    runningJobs.mockResolvedValueOnce([{ job_id: "x9", kind: "extract", source: "/g/A.rar", started_at_ms: 5 }]);
    jobStatus.mockResolvedValueOnce({ status: "done", dest: "/out/.ps5upload-extract-1/G" });
    await useFpkgConversion.getState().attachRunning();
    await tick();
    expect(cleanupExtract).toHaveBeenCalled();
    expect(useFpkgConversion.getState().pipeline).toMatchObject({ phase: "failed", source: "/g/A.rar" });
  });

  it("ends a cancelled build as cancelled and a broken one as failed", async () => {
    jobStatus.mockResolvedValueOnce({ status: "failed", error: "the build was cancelled" });
    await useFpkgConversion.getState().start(req, { install: false, host: null });
    await tick();
    expect(useTaskStore.getState().tasks[0]?.status).toBe("cancelled");
    useFpkgConversion.setState({ pipeline: { phase: "idle" } });
    jobStatus.mockResolvedValueOnce({ status: "failed", error: "disk full" });
    await useFpkgConversion.getState().start(req, { install: false, host: null });
    await tick();
    const failed = useTaskStore.getState().tasks.find((x) => x.status === "failed");
    expect(failed?.lastError?.message).toBe("disk full");
  });

  it("never lets a finished Convert row cancel the conversion running now", async () => {
    jobStatus.mockResolvedValueOnce({ status: "done", dest: "/out/a.pkg", bytes_sent: 1 });
    await useFpkgConversion.getState().start(req, { install: false, host: null });
    await tick();
    const first = useTaskStore.getState().tasks.find((x) => x.kind === "fpkg-convert")!;
    useFpkgConversion.getState().reset();
    jobStatus.mockResolvedValue({ status: "running" });
    build.mockResolvedValueOnce({ job_id: "j2" });
    await useFpkgConversion.getState().start({ ...req, source: "/games/b" }, { install: false, host: null });
    const second = useTaskStore.getState().tasks.find((x) => x.label === "Convert b")!;
    expect(taskCapabilities(second).canCancel).toBe(true);
    expect(taskCapabilities(first).canCancel).toBe(false);
    expect(await commandTask(first, "cancel")).toBe(false);
  });

  it("builds a server folder in place, with no copy", async () => {
    jobStatus.mockResolvedValueOnce({ status: "done", dest: "/out/a.pkg", bytes_sent: 1 });
    await useFpkgConversion
      .getState()
      .start({ source: "remote://nas-1/games/a", outputDir: "/out" }, { install: false, host: null });
    expect(useFpkgConversion.getState().pipeline).toMatchObject({ phase: "running", stage: "check" });
    expect(remoteFetch).not.toHaveBeenCalled();
    expect(build).toHaveBeenCalledWith(
      expect.objectContaining({ source: "remote://nas-1/games/a", outputDir: "/out" }),
    );
    await tick();
    expect(useFpkgConversion.getState().pipeline).toMatchObject({ phase: "done", packagePath: "/out/a.pkg" });
    expect(cleanupFetched).not.toHaveBeenCalled();
  });

  it("fails at the copy when a server archive's copy fails, and keeps nothing to clean", async () => {
    jobStatus.mockResolvedValueOnce({ status: "failed", error: "Can't reach 10.0.0.9" });
    await useFpkgConversion
      .getState()
      .start({ source: "remote://nas-1/dl/a.zip", outputDir: "/out" }, { install: false, host: null });
    await tick();
    expect(useFpkgConversion.getState().pipeline).toMatchObject({
      phase: "failed",
      stage: "copy",
      message: "Can't reach 10.0.0.9",
    });
    expect(extract).not.toHaveBeenCalled();
    expect(build).not.toHaveBeenCalled();
  });

  it("copies each server archive into its own folder", async () => {
    jobStatus.mockResolvedValue({ status: "failed", error: "x" });
    await useFpkgConversion
      .getState()
      .start({ source: "remote://nas-1/dl/a.zip", outputDir: "/out" }, { install: false, host: null });
    await tick();
    const first = remoteFetch.mock.calls[0][1] as string;
    useFpkgConversion.setState({ pipeline: { phase: "idle" } });
    remoteFetch.mockClear();
    await useFpkgConversion
      .getState()
      .start({ source: "remote://nas-1/dl/a.zip", outputDir: "/out" }, { install: false, host: null });
    const second = remoteFetch.mock.calls[0][1] as string;
    expect(first.startsWith("/out/.ps5upload-source/")).toBe(true);
    expect(second).not.toBe(first);
  });

  it("unpacks a local archive, builds the game inside, then removes the unpack", async () => {
    const game = "/out/.ps5upload-extract-x1/My Game";
    jobStatus
      .mockResolvedValueOnce({ status: "running", bytes_sent: 5, total_bytes: 10 })
      .mockResolvedValueOnce({ status: "done", dest: game, bytes_sent: 10 })
      .mockResolvedValueOnce({ status: "done", dest: "/out/a.pkg", bytes_sent: 1 });
    await useFpkgConversion
      .getState()
      .start({ source: "/dl/game.7z", outputDir: "/out" }, { install: false, host: null });
    expect(useFpkgConversion.getState().pipeline).toMatchObject({ phase: "running", stage: "extract" });
    expect(extract).toHaveBeenCalledWith("/dl/game.7z", "/out", undefined);
    await vi.advanceTimersByTimeAsync(1);
    expect(useFpkgConversion.getState().pipeline).toMatchObject({
      stage: "extract",
      stageDone: 5,
      stageTotal: 10,
    });
    await tick();
    expect(build).toHaveBeenCalledWith(expect.objectContaining({ source: game, outputDir: "/out" }));
    await tick();
    expect(useFpkgConversion.getState().pipeline).toMatchObject({
      phase: "done",
      source: "/dl/game.7z",
      packagePath: "/out/a.pkg",
    });
    expect(cleanupExtract).toHaveBeenCalledWith(game);
  });

  it("copies a server archive, unpacks the copy, and removes both", async () => {
    const game = "/out/.ps5upload-extract-x1/G";
    jobStatus
      .mockResolvedValueOnce({ status: "done", dest: "/out/.ps5upload-source/r/g.zip", bytes_sent: 1 })
      .mockResolvedValueOnce({ status: "done", dest: game, bytes_sent: 1 })
      .mockResolvedValueOnce({ status: "failed", error: "disk full" });
    await useFpkgConversion
      .getState()
      .start({ source: "remote://nas-1/dl/g.zip", outputDir: "/out" }, { install: false, host: null });
    expect(useFpkgConversion.getState().pipeline).toMatchObject({ stage: "copy" });
    await tick();
    await tick();
    expect(extract).toHaveBeenCalledWith("/out/.ps5upload-source/r/g.zip", "/out", undefined);
    await tick();
    await tick();
    expect(build).toHaveBeenCalledWith(expect.objectContaining({ source: game }));
    expect(useFpkgConversion.getState().pipeline).toMatchObject({ phase: "failed", message: "disk full" });
    expect(cleanupFetched).toHaveBeenCalledWith("/out/.ps5upload-source/r/g.zip");
    expect(cleanupExtract).toHaveBeenCalledWith(game);
  });

  describe("with a work folder", () => {
    beforeEach(() => useConvertPrefs.setState({ workDir: "/work" }));
    afterEach(() => useConvertPrefs.setState({ workDir: "" }));
    const asked = () => build.mock.calls.filter(([r]) => (r as { resumeOnly?: boolean }).resumeOnly);

    it("asks for a build a stopped move left before copying, and only follows the move", async () => {
      build.mockResolvedValueOnce({ job_id: "m1" });
      jobStatus.mockResolvedValueOnce({ status: "done", dest: "/out/UP0000-PPSA01234_00-X.pkg", bytes_sent: 1 });
      await useFpkgConversion
        .getState()
        .start({ source: "remote://nas-1/dl/g.zip", outputDir: "/out" }, { install: false, host: null });
      await vi.advanceTimersByTimeAsync(1);
      expect(build).toHaveBeenCalledTimes(1);
      expect(build).toHaveBeenCalledWith(
        expect.objectContaining({ source: "remote://nas-1/dl/g.zip", resumeOnly: true }),
      );
      expect(remoteFetch).not.toHaveBeenCalled();
      expect(extract).not.toHaveBeenCalled();
      await tick();
      expect(useFpkgConversion.getState().pipeline).toMatchObject({
        phase: "done",
        packagePath: "/out/UP0000-PPSA01234_00-X.pkg",
      });
    });

    it("with nothing kept, copies into the work folder, unpacks, and names the server archive as the origin", async () => {
      build.mockResolvedValueOnce({ kept: false }).mockResolvedValueOnce({ job_id: "j1" });
      const game = "/work/ps5upload-work/h/.ps5upload-extract-x1/G";
      jobStatus
        .mockResolvedValueOnce({ status: "done", dest: "/work/ps5upload-work/.ps5upload-source/r/g.zip", bytes_sent: 1 })
        .mockResolvedValueOnce({ status: "done", dest: game, bytes_sent: 1 })
        .mockResolvedValueOnce({ status: "done", dest: "/out/a.pkg", bytes_sent: 1 });
      await useFpkgConversion
        .getState()
        .start({ source: "remote://nas-1/dl/g.zip", outputDir: "/out" }, { install: false, host: null });
      await vi.advanceTimersByTimeAsync(1);
      expect(String(remoteFetch.mock.calls[0][1])).toMatch(/^\/work\/ps5upload-work\/\.ps5upload-source\//);
      for (let i = 0; i < 6; i++) await tick();
      expect(asked()).toHaveLength(1);
      expect(build).toHaveBeenLastCalledWith(
        expect.objectContaining({ source: game, origin: "remote://nas-1/dl/g.zip" }),
      );
      expect(build.mock.calls[1][0]).not.toHaveProperty("resumeOnly");
      expect(useFpkgConversion.getState().pipeline).toMatchObject({ phase: "done", packagePath: "/out/a.pkg" });
    });

    it("asks before unpacking a local archive; an image read in place from one asks nothing", async () => {
      build.mockResolvedValueOnce({ kept: false });
      jobStatus.mockResolvedValue({ status: "failed", error: "stop" });
      await useFpkgConversion.getState().start({ source: "/dl/g.7z", outputDir: "/out" }, { install: false, host: null });
      await vi.advanceTimersByTimeAsync(1);
      expect(asked()).toHaveLength(1);
      expect(extract).toHaveBeenCalledWith("/dl/g.7z", "/out", undefined);

      useFpkgConversion.setState({ pipeline: { phase: "idle" } });
      const buildImage = vi.fn().mockResolvedValue({ job_id: "i1" });
      const { fpkg } = await import("../api/fpkg");
      (fpkg as unknown as { buildImage: unknown }).buildImage = buildImage;
      await useFpkgConversion.getState().buildImage("/dl/G.zip", "/out", false, "exfat");
      await vi.advanceTimersByTimeAsync(1);
      expect(buildImage).toHaveBeenCalledTimes(1);
      const run = (a: unknown) => !!a && typeof a === "object" && ("resumeOnly" in a || "origin" in a);
      expect(buildImage.mock.calls[0].some(run)).toBe(false);
    });

    it("asks nothing for an image sent straight to a server", async () => {
      const buildImage = vi.fn().mockResolvedValue({ job_id: "i1" });
      const { fpkg } = await import("../api/fpkg");
      (fpkg as unknown as { buildImage: unknown }).buildImage = buildImage;
      jobStatus.mockResolvedValue({ status: "failed", error: "stop" });
      await useFpkgConversion
        .getState()
        .buildImage("remote://nas-1/dl/G.zip", "/out", false, "exfat", undefined, undefined, undefined, undefined, {
          toServer: "remote://nas1/games/ps5",
        });
      await vi.advanceTimersByTimeAsync(1);
      expect(buildImage).not.toHaveBeenCalled();
      expect(remoteFetch).toHaveBeenCalled();
    });

    it("an answer it can't give (an engine refusing the question) goes on with the run", async () => {
      build.mockRejectedValueOnce(new Error("bad request")).mockResolvedValueOnce({ job_id: "j1" });
      jobStatus.mockResolvedValue({ status: "failed", error: "stop" });
      await useFpkgConversion.getState().start({ source: "/dl/g.7z", outputDir: "/out" }, { install: false, host: null });
      await vi.advanceTimersByTimeAsync(1);
      expect(extract).toHaveBeenCalled();
    });

    it("a work folder that is the output folder is none: the copy goes where it went before", async () => {
      useConvertPrefs.setState({ workDir: "/out/" });
      jobStatus.mockResolvedValue({ status: "failed", error: "x" });
      build.mockResolvedValueOnce({ kept: false });
      await useFpkgConversion
        .getState()
        .start({ source: "remote://nas-1/dl/a.zip", outputDir: "/out" }, { install: false, host: null });
      await vi.advanceTimersByTimeAsync(1);
      expect(String(remoteFetch.mock.calls[0][1]).startsWith("/out/.ps5upload-source/")).toBe(true);
    });
  });

  it("without a work folder, asks nothing and names no origin for a source it reads itself", async () => {
    jobStatus.mockResolvedValueOnce({ status: "done", dest: "/out/a.pkg", bytes_sent: 1 });
    await useFpkgConversion
      .getState()
      .start({ source: "remote://nas-1/games/a", outputDir: "/out" }, { install: false, host: null });
    expect(build).toHaveBeenCalledTimes(1);
    expect(build.mock.calls[0][0]).not.toHaveProperty("origin");
    expect(build.mock.calls[0][0]).not.toHaveProperty("resumeOnly");
  });

  it("tells the same folder written two ways", () => {
    expect(sameFolder("/out/", "/out")).toBe(true);
    expect(sameFolder("C:\\Games\\Out\\", "c:/games/out")).toBe(true);
    expect(sameFolder("/Out", "/out")).toBe(false);
    expect(sameFolder("/out/work", "/out")).toBe(false);
    expect(sameFolder("", "/out")).toBe(false);
  });

  it("passes a RAR password, and says plainly when one is needed", async () => {
    jobStatus.mockResolvedValueOnce({ status: "failed", error: "rar_password_required" });
    await useFpkgConversion
      .getState()
      .start(
        { source: "/dl/g.part1.rar", outputDir: "/out" },
        { install: false, host: null, password: "pw" },
      );
    expect(extract).toHaveBeenCalledWith("/dl/g.part1.rar", "/out", "pw");
    await tick();
    const p = useFpkgConversion.getState().pipeline;
    expect(p).toMatchObject({ phase: "failed", stage: "extract" });
    expect(p.phase === "failed" && p.message).toMatch(/password/i);
    expect(p.phase === "failed" && p.message).not.toMatch(/rar_password/);
    expect(build).not.toHaveBeenCalled();
  });

  it("unpacks a .rar the engine can't read in place, then makes the image, named after the archive", async () => {
    // Discord report: an archive source could not become an image at all. A game image inside
    // the archive is not read in place: the engine says so and the run unpacks it first.
    const buildImage = vi
      .fn()
      .mockRejectedValueOnce(new Error("archive_needs_unpack: the game in this archive is an image (G.exfat)"))
      .mockResolvedValue({ job_id: "i7" });
    const { fpkg } = await import("../api/fpkg");
    (fpkg as unknown as { buildImage: unknown }).buildImage = buildImage;
    const game = "/out/.ps5upload-extract-x1";
    jobStatus
      .mockResolvedValueOnce({ status: "done", dest: game, bytes_sent: 10 })
      .mockResolvedValueOnce({ status: "done", dest: "/out/My Game.ffpfsc", bytes_sent: 4 });
    await useFpkgConversion
      .getState()
      .buildImage("/dl/My Game.part1.rar", "/out", true, "exfat", undefined, undefined, "pw");
    expect(useFpkgConversion.getState().pipeline).toMatchObject({ phase: "running", mode: "image", stage: "check" });
    expect(buildImage).toHaveBeenNthCalledWith(
      1,
      "/dl/My Game.part1.rar",
      "/out",
      "exfat",
      true,
      undefined,
      8192,
      false,
      "My Game",
      "balanced",
      undefined,
      { add: true, build: "ampr_emu" },
      undefined,
      undefined,
      { archivePassword: "pw" },
    );
    await tick();
    expect(extract).toHaveBeenCalledWith("/dl/My Game.part1.rar", "/out", "pw");
    await tick();
    expect(buildImage).toHaveBeenCalledWith(game, "/out", "exfat", true, undefined, 8192, false, "My Game", "balanced", undefined, { add: true, build: "ampr_emu" });
    await tick();
    expect(useFpkgConversion.getState().pipeline).toMatchObject({
      phase: "done",
      mode: "image",
      source: "/dl/My Game.part1.rar",
      packagePath: "/out/My Game.ffpfsc",
    });
    expect(cleanupExtract).toHaveBeenCalledWith(game);
  });

  it("names an archive's image after the archive", () => {
    expect(archiveStem("/dl/My Game.part01.rar")).toBe("My Game");
    expect(archiveStem("C:\\dl\\G.v1.02.7z")).toBe("G.v1.02");
    expect(archiveStem("remote://nas-1/dl/a.ZIP")).toBe("a");
    expect(archiveStem("/dl/Game..rar")).toBe("Game");
  });

  it("swaps a console dump for its package instead of installing beside it", async () => {
    const journal = { v: 1, titleId: "PPSA30528", dump: "/data/homebrew/G.exfat", parked: "/data/ps5upload/parked/G.exfat" };
    jobStatus.mockResolvedValue({
      status: "done",
      dest: "/out/a.pkg",
      bytes_sent: 1,
      tx_id_hex: "UP0000-PPSA30528_00-X000000000000000",
    });
    runSwap.mockImplementation(async (_i: unknown, _d: unknown, onStep: (s: string) => void) => {
      onStep("park");
      onStep("install");
      return { ok: true, journal };
    });
    await useFpkgConversion
      .getState()
      .start({ source: "ps5://10.0.0.2/data/homebrew/G.exfat", outputDir: "/out" }, { install: true, host: "10.0.0.2" });
    await tick();
    await tick();
    expect(installStream).not.toHaveBeenCalled();
    expect(runSwap).toHaveBeenCalledWith(
      { titleId: "PPSA30528", dump: "/data/homebrew/G.exfat", packagePath: "/out/a.pkg" },
      expect.anything(),
      expect.any(Function),
    );
    expect(useFpkgConversion.getState().pipeline).toMatchObject({ phase: "done", swap: journal });
    // A double click (or Delete, then Keep) is one answer: the second does nothing.
    finishSwap.mockClear();
    await Promise.all([
      useFpkgConversion.getState().finishReplace("delete"),
      useFpkgConversion.getState().finishReplace("keep"),
    ]);
    expect(finishSwap).toHaveBeenCalledTimes(1);
    expect(finishSwap).toHaveBeenCalledWith(journal, "delete", expect.anything());
    expect(useFpkgConversion.getState().pipeline).toMatchObject({ phase: "done", swap: null });
  });

  it("reports a swap that was rolled back as a failed install", async () => {
    jobStatus.mockResolvedValue({
      status: "done",
      dest: "/out/a.pkg",
      bytes_sent: 1,
      tx_id_hex: "UP0000-PPSA30528_00-X000000000000000",
    });
    runSwap.mockResolvedValue({ ok: false, rolledBack: true, message: "The install did not finish. The dump is back where it was." });
    await useFpkgConversion
      .getState()
      .start({ source: "ps5://10.0.0.2/data/homebrew/G.exfat", outputDir: "/out" }, { install: true, host: "10.0.0.2" });
    await tick();
    await tick();
    expect(useFpkgConversion.getState().pipeline).toMatchObject({
      phase: "failed",
      message: "The install did not finish. The dump is back where it was.",
      packagePath: "/out/a.pkg",
    });
  });

  it("fails the run when the console does not answer as the swap starts, instead of running for good", async () => {
    jobStatus.mockResolvedValue({
      status: "done",
      dest: "/out/a.pkg",
      bytes_sent: 1,
      tx_id_hex: "UP0000-PPSA30528_00-X000000000000000",
    });
    runSwap.mockRejectedValue(new Error("connection refused"));
    await useFpkgConversion
      .getState()
      .start({ source: "ps5://10.0.0.2/data/homebrew/G.exfat", outputDir: "/out" }, { install: true, host: "10.0.0.2" });
    await tick();
    await tick();
    const p = useFpkgConversion.getState().pipeline;
    expect(p).toMatchObject({ phase: "failed", stage: "park", packagePath: "/out/a.pkg" });
    expect(p.phase === "failed" && p.message).toContain("connection refused");
  });

  // ── "Free the archive's space while it unpacks": the archive is deleted on the way ──────

  it("frees the archive only when asked, and drops the kept unpack once the package is made", async () => {
    const game = "/out/game.unpacked/My Game";
    jobStatus
      .mockResolvedValueOnce({ status: "done", dest: game, bytes_sent: 10 })
      .mockResolvedValueOnce({ status: "done", dest: "/out/a.pkg", bytes_sent: 1 });
    await useFpkgConversion
      .getState()
      .start({ source: "/dl/game.zip", outputDir: "/out" }, { install: false, host: null, freeArchive: true });
    expect(extract).toHaveBeenCalledWith("/dl/game.zip", "/out", undefined, true);
    await tick();
    expect(build).toHaveBeenCalledWith(expect.objectContaining({ source: game }));
    await tick();
    expect(useFpkgConversion.getState().pipeline).toMatchObject({ phase: "done", packagePath: "/out/a.pkg" });
    // The folder that held the only copy of the game goes now, asked for by name.
    expect(cleanupExtract).toHaveBeenCalledTimes(1);
    expect(cleanupExtract).toHaveBeenCalledWith(game, true);
  });

  it("keeps the unpacked game, and says where it is, when the build fails after the archive went", async () => {
    const game = "/out/game.unpacked/My Game";
    jobStatus
      .mockResolvedValueOnce({ status: "done", dest: game, bytes_sent: 10 })
      .mockResolvedValueOnce({ status: "failed", error: "disk full" });
    await useFpkgConversion
      .getState()
      .start({ source: "/dl/game.zip", outputDir: "/out" }, { install: false, host: null, freeArchive: true });
    await tick();
    await tick();
    const p = useFpkgConversion.getState().pipeline;
    expect(p).toMatchObject({
      phase: "failed",
      message: "disk full",
      archiveGone: { kept: game, partly: false },
    });
    expect(cleanupExtract).not.toHaveBeenCalled();
    // A list row says both: what went wrong, and where the game is.
    const text = p.phase === "failed" ? failureText(p) : "";
    expect(text).toContain("disk full");
    expect(text).toContain(game);
    expect(text).toMatch(/archive was deleted/i);
  });

  it("an unpack stopped with the archive partly deleted keeps what came out and says so, stopped or not", async () => {
    jobStatus.mockResolvedValueOnce({
      status: "failed",
      error:
        "cancelled. The archive is partly deleted and can't be used again. Everything unpacked before it stopped is kept in /out/game.unpacked. What is left of the archive: /dl/game.zip.partial-deleted.",
      error_reason: "archive_partly_deleted",
      error_detail: "/out/game.unpacked",
    });
    await useFpkgConversion
      .getState()
      .start({ source: "/dl/game.zip", outputDir: "/out" }, { install: false, host: null, freeArchive: true });
    await tick();
    const p = useFpkgConversion.getState().pipeline;
    expect(p).toMatchObject({
      phase: "failed",
      stage: "extract",
      // The cause alone: the rest is said in the user's language.
      message: "cancelled",
      cancelled: true,
      archiveGone: { kept: "/out/game.unpacked", partly: true },
    });
    expect(cleanupExtract).not.toHaveBeenCalled();
    expect(build).not.toHaveBeenCalled();
    expect(p.phase === "failed" ? failureText(p) : "").toMatch(/partly deleted.*\/out\/game\.unpacked/);
  });

  it("a failed unpack that left the archive whole is an ordinary failure", async () => {
    jobStatus.mockResolvedValueOnce({ status: "failed", error: "more than one game in the archive (a, b)" });
    await useFpkgConversion
      .getState()
      .start({ source: "/dl/game.zip", outputDir: "/out" }, { install: false, host: null, freeArchive: true });
    await tick();
    const p = useFpkgConversion.getState().pipeline;
    expect(p).toMatchObject({ phase: "failed", stage: "extract" });
    expect(p.phase === "failed" && p.archiveGone).toBeUndefined();
  });

  it("never deletes a copy fetched from a server, whatever was asked", async () => {
    const game = "/out/.ps5upload-extract-x1/G";
    jobStatus
      .mockResolvedValueOnce({ status: "done", dest: "/out/.ps5upload-source/r/g.zip", bytes_sent: 1 })
      .mockResolvedValueOnce({ status: "done", dest: game, bytes_sent: 1 })
      .mockResolvedValueOnce({ status: "done", dest: "/out/a.pkg", bytes_sent: 1 });
    await useFpkgConversion
      .getState()
      .start(
        { source: "remote://nas-1/dl/g.zip", outputDir: "/out" },
        { install: false, host: null, freeArchive: true },
      );
    await tick();
    await tick();
    expect(extract).toHaveBeenCalledWith("/out/.ps5upload-source/r/g.zip", "/out", undefined);
    await tick();
    await tick();
    expect(cleanupExtract).toHaveBeenCalledWith(game);
  });

  it("an unpack that freed its archive and lost its page keeps the folder and names it", async () => {
    runningJobs.mockResolvedValueOnce([{ job_id: "x9", kind: "extract", source: "/g/A.zip", started_at_ms: 5 }]);
    jobStatus.mockResolvedValueOnce({ status: "done", dest: "/out/A.unpacked/G" });
    await useFpkgConversion.getState().attachRunning();
    await tick();
    expect(cleanupExtract).not.toHaveBeenCalled();
    expect(useFpkgConversion.getState().pipeline).toMatchObject({
      phase: "failed",
      archiveGone: { kept: "/out/A.unpacked/G", partly: false },
    });
  });

  it("knows which runs unpack an archive to disk, so freeing it gives room back", () => {
    // A package is always made from the unpacked game; a tar is always unpacked.
    expect(archiveIsUnpacked("/dl/G.zip", "pkg")).toBe(true);
    expect(archiveIsUnpacked("/dl/G.part1.rar", "pkg")).toBe(true);
    expect(archiveIsUnpacked("/dl/G.tar.zst", "image")).toBe(true);
    // An image or folder is made straight from the archive, unless a game image is inside
    // or an update is merged in.
    expect(archiveIsUnpacked("/dl/G.zip", "image")).toBe(false);
    expect(archiveIsUnpacked("/dl/G.7z", "folder", { game: "folder" })).toBe(false);
    expect(archiveIsUnpacked("/dl/G.zip", "image", { game: "image" })).toBe(true);
    expect(archiveIsUnpacked("/dl/G.zip", "folder", { merge: true })).toBe(true);
    // Not an archive, or not on this computer.
    expect(archiveIsUnpacked("/dl/G.exfat", "pkg")).toBe(false);
    expect(archiveIsUnpacked("remote://nas-1/dl/G.zip", "pkg")).toBe(false);
    expect(archiveIsUnpacked("ps5://10.0.0.2/data/G.zip", "pkg")).toBe(false);
  });
});
