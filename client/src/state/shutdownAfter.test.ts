import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const invoke = vi.fn(async (_cmd: string) => undefined as unknown);
vi.mock("../lib/invokeLogged", () => ({ invoke: (cmd: string) => invoke(cmd) }));
const atWork = vi.fn(async () => false);
vi.mock("../api/atWork", () => ({ engineAtWork: () => atWork() }));
const notify = vi.fn(async (..._: unknown[]) => undefined);
vi.mock("../lib/osNotify", () => ({ sendOsNotification: (...a: unknown[]) => notify(...a) }));

import { useConvertQueue, type ConvertItem } from "./convertQueue";
import { COUNTDOWN_S, QUIET_S, useShutdownAfter } from "./shutdownAfter";
import { useTaskStore, type Task } from "./tasks";

const item = (status: ConvertItem["status"]) => [{ id: "a", source: "/g", status } as ConvertItem];
const seconds = (n: number) => vi.advanceTimersByTimeAsync(n * 1000);
const shutDowns = () => invoke.mock.calls.filter(([c]) => c === "computer_shutdown").length;
const s = () => useShutdownAfter.getState();

beforeEach(() => {
  vi.useFakeTimers();
  invoke.mockReset().mockResolvedValue(undefined);
  atWork.mockReset().mockResolvedValue(false);
  notify.mockClear();
  useConvertQueue.setState({ items: item("done"), running: false, armed: false });
  useTaskStore.setState({ tasks: [] });
});
afterEach(() => {
  s().arm(false);
  vi.useRealTimers();
});

describe("shutting this computer down when everything is done", () => {
  it("does nothing unless it was switched on", async () => {
    await seconds(600);
    expect(shutDowns()).toBe(0);
  });

  it("waits for a quiet moment, counts down, and shuts down once", async () => {
    s().arm(true);
    await seconds(QUIET_S - 1);
    expect(s().left).toBeNull();
    await seconds(1);
    expect(s().left).toBe(COUNTDOWN_S);
    await seconds(COUNTDOWN_S - 1);
    expect(shutDowns()).toBe(0);
    await seconds(1);
    expect(shutDowns()).toBe(1);
    await seconds(600);
    expect(shutDowns()).toBe(1);
    expect(s().armed).toBe(false);
  });

  it.each(["pending", "running", "installing"] as const)("a game that is %s keeps it on", async (status) => {
    useConvertQueue.setState({ items: item(status) });
    s().arm(true);
    await seconds(600);
    expect(s().left).toBeNull();
    expect(shutDowns()).toBe(0);
  });

  it("so does a task on any PS5, a paused one too, and one that starts during the countdown", async () => {
    const task = (status: Task["status"]) => useTaskStore.setState({ tasks: [{ id: "t", status } as Task] });
    task("paused");
    s().arm(true);
    await seconds(600);
    expect(s().left).toBeNull();
    task("done");
    await seconds(QUIET_S + 5);
    expect(s().left).toBe(COUNTDOWN_S - 5);
    task("running");
    await seconds(1);
    expect(s().left).toBeNull();
    await seconds(600);
    expect(shutDowns()).toBe(0);
  });

  it("cancelled in the countdown, it stays off", async () => {
    s().arm(true);
    await seconds(QUIET_S + 10);
    s().arm(false);
    await seconds(600);
    expect(shutDowns()).toBe(0);
  });

  it("says when the computer refused", async () => {
    invoke.mockImplementation(async (c) => {
      if (c === "computer_shutdown") throw new Error("Access denied");
    });
    s().arm(true);
    await seconds(QUIET_S + COUNTDOWN_S);
    await vi.waitFor(() => expect(s().error).toBe("Access denied"));
  });

  it("stays on while the engine works for someone else: a stream, a room, a script's upload", async () => {
    atWork.mockResolvedValue(true);
    s().arm(true);
    await seconds(600);
    expect(s().left).toBeNull();
    expect(shutDowns()).toBe(0);
    atWork.mockResolvedValue(false);
    await seconds(QUIET_S + COUNTDOWN_S + 2);
    expect(shutDowns()).toBe(1);
  });

  it("asks once more at the end: what started in the last minute keeps it on", async () => {
    s().arm(true);
    await seconds(QUIET_S + COUNTDOWN_S - 2);
    expect(s().left).not.toBeNull();
    atWork.mockResolvedValue(true);
    await seconds(5);
    expect(s().left).toBeNull();
    expect(shutDowns()).toBe(0);
  });

  it("an answer that comes after Cancel does nothing", async () => {
    let answer = (_: boolean) => {};
    atWork.mockImplementation(() => new Promise<boolean>((r) => (answer = r)));
    s().arm(true);
    await seconds(QUIET_S + 1);
    s().arm(false);
    answer(false);
    await seconds(120);
    expect(s().left).toBeNull();
    expect(shutDowns()).toBe(0);
  });

  it("the last minute is announced outside the window too, once", async () => {
    s().arm(true);
    await seconds(QUIET_S + 10);
    expect(notify).toHaveBeenCalledTimes(1);
    expect(invoke.mock.calls.filter(([c]) => c === "computer_shutdown_soon")).toHaveLength(1);
  });

  it("a Mac that says no says it when the switch is turned on, not at the end", async () => {
    invoke.mockImplementation(async (c) => {
      if (c === "computer_shutdown_allowed") throw new Error("Not authorized to send Apple events to System Events. (-1743)");
    });
    s().arm(true);
    await seconds(1);
    expect(s().armed).toBe(false);
    expect(s().error).toContain("Automation");
    await seconds(600);
    expect(shutDowns()).toBe(0);
  });
});
