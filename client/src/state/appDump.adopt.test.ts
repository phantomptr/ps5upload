import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
vi.mock("../api/ps5", async (orig) => ({
  ...(await orig<typeof import("../api/ps5")>()),
  fsOpStatus: vi.fn(async () => ({ total_bytes: 200, bytes_copied: 100 })),
  fsPathExists: vi.fn(async () => false),
  fsListDir: vi.fn(async () => []),
}));

import { lookAtDumps, useAppDumpStore } from "./appDump";
import { interruptedAtLoad, useTaskStore, type Task } from "./tasks";

const RESULT = { path: "/mnt/usb0/d/PPSA01234-app", files: 3, bytes: 200 };
const run = (over: object = {}) => ({
  op_id: 7, addr: "10.0.0.2:9120", title_id: "PPSA01234", name: "Game", dest: "/mnt/usb0/d",
  decrypt: false, fself: false, dlc: true, to_computer: null, state: "running", started_at: 1000, result: null, error: null, ...over,
});
let dumps: object[] | null = [];
/** What POST /api/ps5/dump does. */
let post: () => Promise<Response> = async () => Response.json({ ok: true, ...RESULT });

const jobs = () => useAppDumpStore.getState().jobs;
const tasks = () => useTaskStore.getState().tasks;
/** The task a closed page left behind, as the next page load finds it. */
const leftBehind = (dumpId = 7) => {
  useTaskStore.setState({
    tasks: [{ id: "t1", kind: "app-dump", origin: "games", label: "Dump Game", consoleId: "10.0.0.2", createdAt: "", updatedAtMs: 1, status: "interrupted", payload: { dumpId } } as Task],
  });
  interruptedAtLoad.add("t1");
};

beforeEach(() => {
  vi.useFakeTimers();
  dumps = [];
  useAppDumpStore.setState({ jobs: [] });
  useTaskStore.setState({ tasks: [] });
  interruptedAtLoad.clear();
  vi.stubGlobal("fetch", vi.fn(async (url: string) =>
    url.endsWith("/api/ps5/dumps")
      ? dumps ? Response.json({ now: 61_000, dumps }) : new Response("", { status: 404 })
      : post()));
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("a dump whose page was closed (#1456)", () => {
  it("runs on in the same entry when the page opens again, and ends there", async () => {
    leftBehind();
    dumps = [run()];
    await lookAtDumps();
    await vi.advanceTimersByTimeAsync(1100);
    expect(tasks()).toHaveLength(1);
    expect(tasks()[0]).toMatchObject({ id: "t1", status: "running", progress: { current: 100, total: 200 } });
    expect(jobs()).toMatchObject([{ id: 7, host: "10.0.0.2", state: "running", done: 100 }]);
    await lookAtDumps();
    expect(jobs()).toHaveLength(1);

    dumps = [run({ state: "done", result: RESULT })];
    await vi.advanceTimersByTimeAsync(5000);
    expect(tasks()[0]).toMatchObject({ id: "t1", status: "done" });
    expect(jobs()[0]).toMatchObject({ state: "done", result: { files: 3 } });
  });

  it("outlives a long sleep with no network right after it", async () => {
    dumps = [run()];
    await lookAtDumps();
    await vi.advanceTimersByTimeAsync(4000); // followed by now: the engine has answered
    const answers = vi.mocked(fetch).getMockImplementation()!;
    vi.setSystemTime(Date.now() + 3_600_000);
    vi.mocked(fetch).mockRejectedValue(new TypeError("Failed to fetch"));
    await vi.advanceTimersByTimeAsync(6500);
    vi.mocked(fetch).mockImplementation(answers);
    await vi.advanceTimersByTimeAsync(4000);
    expect(jobs()).toMatchObject([{ id: 7, state: "running" }]);

    dumps = [run({ state: "done", result: RESULT })];
    await vi.advanceTimersByTimeAsync(4000);
    expect(jobs()[0]).toMatchObject({ state: "done" });
  });

  it("gives up on an engine that stays away for 10 minutes", async () => {
    dumps = [run()];
    await lookAtDumps();
    vi.mocked(fetch).mockRejectedValue(new TypeError("Failed to fetch"));
    await vi.advanceTimersByTimeAsync(9 * 60_000);
    expect(jobs()[0]).toMatchObject({ state: "running" });
    await vi.advanceTimersByTimeAsync(2 * 60_000);
    expect(jobs()[0]).toMatchObject({ state: "failed" });
  });

  it("gives up in the same time on an engine that never says no", async () => {
    dumps = [run()];
    await lookAtDumps();
    await vi.advanceTimersByTimeAsync(4000);
    vi.mocked(fetch).mockImplementation((_url, init) => new Promise((_, no) => {
      init?.signal?.addEventListener("abort", () => no(new DOMException("stopped", "AbortError")));
    }));
    await vi.advanceTimersByTimeAsync(9 * 60_000);
    expect(jobs()[0]).toMatchObject({ state: "running" });
    await vi.advanceTimersByTimeAsync(2 * 60_000);
    expect(jobs()[0]).toMatchObject({ state: "failed" });
  });

  it("shows in a browser that never saw it, with the time it has run", async () => {
    dumps = [run()];
    await lookAtDumps();
    expect(tasks()).toMatchObject([{ label: "Dump Game", status: "running", consoleId: "10.0.0.2" }]);
    expect(Date.now() - Date.parse(tasks()[0].createdAt)).toBeGreaterThanOrEqual(60_000);
  });

  it("says how it ended when that was while the page was closed", async () => {
    leftBehind();
    dumps = [run({ state: "failed", error: "dump_no_space" })];
    await lookAtDumps();
    await vi.advanceTimersByTimeAsync(2000);
    expect(tasks()).toMatchObject([{ id: "t1", status: "failed" }]);
    expect(jobs()[0]).toMatchObject({ state: "failed", error: "dump_no_space" });
  });

  it("leaves finished dumps of others alone, and a dump the engine has forgotten", async () => {
    leftBehind(8);
    dumps = [run({ state: "done", result: RESULT })];
    await lookAtDumps();
    expect(jobs()).toHaveLength(0);
    expect(tasks()).toMatchObject([{ id: "t1", status: "interrupted" }]);
  });
});

describe("a dump whose answer never came", () => {
  const start = () =>
    useAppDumpStore.getState().add("10.0.0.2", "Game", { titleId: "PPSA01234", dest: "/mnt/usb0/d", decrypt: false, fself: false, dlc: true });

  it.each([
    ["the connection broke", async () => Promise.reject(new TypeError("Failed to fetch"))],
    ["a proxy gave up waiting", async () => new Response("<html>504</html>", { status: 504 })],
    ["the answer was cut off", async () => new Response('{"ok":tr', { status: 200 })],
  ])("goes on, and is done when the engine says so: %s", async (_why, answer) => {
    post = answer;
    start();
    dumps = [run({ op_id: jobs()[0].id })];
    await vi.advanceTimersByTimeAsync(4000);
    expect(jobs()[0].state).toBe("running");
    dumps = [run({ op_id: jobs()[0].id, state: "done", result: RESULT })];
    await vi.advanceTimersByTimeAsync(5000);
    expect(jobs()[0]).toMatchObject({ state: "done", result: { files: 3 } });
  });

  it("failed when the engine never got it, or is too old to know", async () => {
    post = async () => Promise.reject(new TypeError("Failed to fetch"));
    for (const list of [[], null]) {
      useAppDumpStore.setState({ jobs: [] });
      dumps = list;
      start();
      await vi.advanceTimersByTimeAsync(2000);
      expect(jobs()[0]).toMatchObject({ state: "failed", error: "Failed to fetch" });
    }
  });
});
