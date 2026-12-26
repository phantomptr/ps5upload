import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const invoke = vi.fn(async (_cmd: string) => undefined as unknown);
vi.mock("../lib/invokeLogged", () => ({ invoke: (cmd: string) => invoke(cmd) }));

import { useConvertQueue, type ConvertItem } from "./convertQueue";
import { COUNTDOWN_S, QUIET_S, useShutdownAfter } from "./shutdownAfter";
import { useTaskStore, type Task } from "./tasks";

const item = (status: ConvertItem["status"]) => [{ id: "a", source: "/g", status } as ConvertItem];
const seconds = (n: number) => vi.advanceTimersByTime(n * 1000);
const s = () => useShutdownAfter.getState();

beforeEach(() => {
  vi.useFakeTimers();
  invoke.mockClear();
  useConvertQueue.setState({ items: item("done"), running: false, armed: false });
  useTaskStore.setState({ tasks: [] });
});
afterEach(() => {
  s().arm(false);
  vi.useRealTimers();
});

describe("shutting this computer down when everything is done", () => {
  it("does nothing unless it was switched on", () => {
    seconds(600);
    expect(invoke).not.toHaveBeenCalled();
  });

  it("waits for a quiet moment, counts down, and shuts down once", () => {
    s().arm(true);
    seconds(QUIET_S - 1);
    expect(s().left).toBeNull();
    seconds(1);
    expect(s().left).toBe(COUNTDOWN_S);
    seconds(COUNTDOWN_S - 1);
    expect(invoke).not.toHaveBeenCalled();
    seconds(1);
    expect(invoke.mock.calls).toEqual([["computer_shutdown"]]);
    seconds(600);
    expect(invoke).toHaveBeenCalledTimes(1);
    expect(s().armed).toBe(false);
  });

  it.each(["pending", "running", "installing"] as const)("a game that is %s keeps it on", (status) => {
    useConvertQueue.setState({ items: item(status) });
    s().arm(true);
    seconds(600);
    expect(s().left).toBeNull();
    expect(invoke).not.toHaveBeenCalled();
  });

  it("so does a task on any PS5, a paused one too, and one that starts during the countdown", () => {
    const task = (status: Task["status"]) => useTaskStore.setState({ tasks: [{ id: "t", status } as Task] });
    task("paused");
    s().arm(true);
    seconds(600);
    expect(s().left).toBeNull();
    task("done");
    seconds(QUIET_S + 5);
    expect(s().left).toBe(COUNTDOWN_S - 5);
    task("running");
    seconds(1);
    expect(s().left).toBeNull();
    seconds(600);
    expect(invoke).not.toHaveBeenCalled();
  });

  it("cancelled in the countdown, it stays off", () => {
    s().arm(true);
    seconds(QUIET_S + 10);
    s().arm(false);
    seconds(600);
    expect(invoke).not.toHaveBeenCalled();
  });

  it("says when the computer refused", async () => {
    invoke.mockRejectedValueOnce(new Error("Access denied"));
    s().arm(true);
    seconds(QUIET_S + COUNTDOWN_S);
    await vi.waitFor(() => expect(s().error).toBe("Access denied"));
  });
});
