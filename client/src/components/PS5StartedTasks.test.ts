import { describe, expect, it } from "vitest";
import { ps5StartedTasks, PS5_TASK_KEEP_MS } from "./PS5StartedTasks";
import type { Task } from "../state/tasks";

const NOW = 1_800_000_000_000;
const row = (id: string, over: Partial<Task>): Task =>
  ({ id, kind: "console-task", consoleId: "192.168.0.5", status: "running", label: id, createdAt: "", ...over }) as Task;

describe("ps5StartedTasks", () => {
  it("lists this console's running PS5 tasks, then recent endings newest first", () => {
    const got = ps5StartedTasks(
      [
        row("old-done", { status: "done", endedAtMs: NOW - PS5_TASK_KEEP_MS - 1 }),
        row("done-1", { status: "done", endedAtMs: NOW - 60_000 }),
        row("done-2", { status: "failed", endedAtMs: NOW - 1_000 }),
        row("running", {}),
        row("other-console", { consoleId: "192.168.0.9" }),
        row("own-upload", { kind: "upload" as Task["kind"] }),
      ],
      "192.168.0.5",
      NOW,
    );
    expect(got.map((t) => t.id)).toEqual(["running", "done-2", "done-1"]);
  });
});
