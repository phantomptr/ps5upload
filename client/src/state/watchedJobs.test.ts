import { beforeEach, describe, expect, it } from "vitest";

// The task store persists through `window.localStorage`; vitest's node env has no window.
const mem = new globalThis.Map<string, string>();
(globalThis as { window?: unknown }).window = {
  localStorage: {
    getItem: (k: string) => (mem.has(k) ? (mem.get(k) as string) : null),
    setItem: (k: string, v: string) => void mem.set(k, String(v)),
    removeItem: (k: string) => void mem.delete(k),
    clear: () => mem.clear(),
  },
  location: { origin: "http://127.0.0.1:19113", pathname: "/" },
  addEventListener: () => {},
  removeEventListener: () => {},
};

const { useTaskStore } = await import("./tasks");
const {
  useWatchedJobStore,
  watchedJob,
  watchJob,
  stopWatchedJob,
  dismissWatchedJob,
} = await import("./watchedJobs");
type Deps = import("./watchedJobs").WatchedJobDeps;
type Snap = Awaited<ReturnType<Deps["jobStatus"]>>;

const KEY = "linkdl:192.168.0.5:https://x/y.bin";
const INIT = {
  key: KEY,
  kind: "download" as const,
  origin: "install",
  label: "y.bin",
  host: "192.168.0.5",
};

function engine(snaps: Snap[]) {
  const cancelled: string[] = [];
  let gate: Promise<void> | null = null;
  const deps: Deps = {
    jobStatus: async () => {
      if (gate) await gate;
      return snaps.length > 0
        ? (snaps.shift() as Snap)
        : ({ status: "done" } as Snap);
    },
    jobCancel: async (id) => void cancelled.push(id),
    sleep: async () => {},
  };
  return {
    deps,
    cancelled,
    hold() {
      let release!: () => void;
      gate = new Promise<void>((r) => (release = r));
      return () => {
        gate = null;
        release();
      };
    },
  };
}

const state = () => watchedJob(useWatchedJobStore.getState(), KEY);
const tick = () => new Promise((r) => setTimeout(r, 0));

describe("watchJob", () => {
  beforeEach(() => {
    useTaskStore.setState({ tasks: [] });
    useWatchedJobStore.setState({ byKey: {} });
  });

  it("names its task, so a screen can show the task's speed and time left (#1062)", async () => {
    const e = engine([{ status: "running", bytes_sent: 5, total_bytes: 10 } as Snap]);
    const release = e.hold();
    const p = watchJob(INIT, async () => "job-1", e.deps);
    await tick();
    const id = state()?.taskId;
    expect(id).toBeTruthy();
    expect(useTaskStore.getState().tasks.find((t) => t.id === id)?.kind).toBe("download");
    release();
    await p;
  });

  it("names no task when untracked", async () => {
    await watchJob({ ...INIT, track: false }, async () => "job-2", engine([]).deps);
    expect(state()?.taskId ?? null).toBeNull();
  });

  it("is running, with the job id, before the job ends and with no screen mounted", async () => {
    const e = engine([
      { status: "running", bytes_sent: 5, total_bytes: 10 } as Snap,
    ]);
    const release = e.hold();
    const p = watchJob(INIT, async () => "job-9", e.deps);
    await tick();
    expect(state()?.phase).toBe("running");
    expect(state()?.jobId).toBe("job-9");
    release();
    await p;
  });

  it("ends done with where the file landed and the bytes moved", async () => {
    const e = engine([
      { status: "running", bytes_sent: 5, total_bytes: 10 } as Snap,
      {
        status: "done",
        bytes_sent: 10,
        total_bytes: 10,
        dest: "/data/y.bin",
      } as Snap,
    ]);
    await watchJob(INIT, async () => "job-9", e.deps);
    expect(state()).toMatchObject({
      phase: "done",
      sent: 10,
      total: 10,
      dest: "/data/y.bin",
    });
    expect(useTaskStore.getState().tasks[0].status).toBe("done");
  });

  it("ends failed with the engine's error", async () => {
    const e = engine([{ status: "failed", error: "no route" } as Snap]);
    await watchJob(INIT, async () => "job-9", e.deps);
    expect(state()).toMatchObject({ phase: "failed", error: "no route" });
    expect(useTaskStore.getState().tasks[0].status).toBe("failed");
  });

  it("promises that a lost download goes on only where the engine keeps it", async () => {
    const lost = () =>
      engine([
        { status: "running", bytes_sent: 4, total_bytes: 9 } as Snap,
        { status: "failed", error: "raw", error_reason: "ava1_no_progress" } as Snap,
      ]);
    await watchJob({ ...INIT, goesOn: true }, async () => "job-9", lost().deps);
    expect(state()?.error).toMatch(/No data got through.*4 B of 9 B had arrived/);
    // A download from a link to the PS5.
    await watchJob(INIT, async () => "job-9", lost().deps);
    expect(state()?.error).toContain("No data got through");
    expect(state()?.error).not.toContain("had arrived");
  });

  it("ends stopped when the engine says the job was stopped elsewhere", async () => {
    const e = engine([
      { status: "failed", error: "cancelled; nothing was written", error_reason: "cancelled" } as Snap,
    ]);
    await watchJob(INIT, async () => "job-9", e.deps);
    expect(state()?.phase).toBe("stopped");
  });

  it("ends failed when the job cannot be started", async () => {
    const e = engine([]);
    await watchJob(
      INIT,
      async () => {
        throw new Error("engine unreachable");
      },
      e.deps,
    );
    expect(state()).toMatchObject({
      phase: "failed",
      error: "engine unreachable",
    });
  });

  it("stop cancels the engine job and the run ends stopped, not failed", async () => {
    const e = engine([
      { status: "running", bytes_sent: 1, total_bytes: 9 } as Snap,
    ]);
    const release = e.hold();
    const p = watchJob(INIT, async () => "job-9", e.deps);
    await tick();
    stopWatchedJob(KEY, e.deps);
    e.deps.jobStatus = async () =>
      ({ status: "failed", error: "cancelled" }) as Snap;
    release();
    await p;
    expect(e.cancelled).toEqual(["job-9"]);
    expect(state()?.phase).toBe("stopped");
  });

  it("a failed status read does not end the run while the job goes on", async () => {
    const e = engine([]);
    const job = { status: "done", bytes_sent: 5, total_bytes: 5, dest: "/d" } as Snap;
    let reads = 0;
    e.deps.jobStatus = async () => {
      if (++reads < 3) throw new Error("engine restarting");
      return job;
    };
    await watchJob(INIT, async () => "job-3", e.deps);
    expect(reads).toBe(3);
    expect(state()?.phase).toBe("done");
  });

  it("gives up when the engine no longer knows the job", async () => {
    const e = engine([]);
    let reads = 0;
    e.deps.jobStatus = async () => {
      reads++;
      throw new Error("job not found");
    };
    await watchJob(INIT, async () => "job-4", e.deps);
    expect(reads).toBe(1);
    expect(state()?.phase).toBe("failed");
  });

  it("does not start the same key twice while it runs", async () => {
    const e = engine([]);
    const release = e.hold();
    let starts = 0;
    const start = async () => `job-${++starts}`;
    const first = watchJob(INIT, start, e.deps);
    await tick();
    await watchJob(INIT, start, e.deps);
    release();
    await first;
    expect(starts).toBe(1);
  });

  it("can run without a task of its own and reports progress and the end to its caller", async () => {
    const e = engine([
      { status: "running", bytes_sent: 5, total_bytes: 10 } as Snap,
      {
        status: "done",
        bytes_sent: 10,
        total_bytes: 10,
        dest: "/pc/y",
      } as Snap,
    ]);
    const seen: string[] = [];
    await watchJob({ ...INIT, track: false }, async () => "job-9", e.deps, {
      onProgress: (sent, total) => seen.push(`${sent}/${total}`),
      onEnd: (job) => seen.push(`end:${job.phase}:${job.dest}`),
    });
    expect(useTaskStore.getState().tasks).toHaveLength(0);
    expect(seen).toEqual(["5/10", "end:done:/pc/y"]);
  });

  it("tells its caller about a failure too", async () => {
    const e = engine([{ status: "failed", error: "boom" } as Snap]);
    let end = "";
    await watchJob(INIT, async () => "job-9", e.deps, {
      onEnd: (job) => (end = `${job.phase}:${job.error}`),
    });
    expect(end).toBe("failed:boom");
  });

  it("a failed run remembers where it was headed, so it can be started again there", async () => {
    const e = engine([{ status: "failed", error: "link dropped" } as Snap]);
    await watchJob({ ...INIT, fallbackDest: "/pc/Downloads" }, async () => "job-9", e.deps);
    expect(state()).toMatchObject({ phase: "failed", dest: "/pc/Downloads" });
  });

  it("dismiss forgets a finished run and leaves a running one alone", async () => {
    const e = engine([]);
    const release = e.hold();
    const p = watchJob(INIT, async () => "job-9", e.deps);
    await tick();
    dismissWatchedJob(KEY);
    expect(state()?.phase).toBe("running");
    release();
    await p;
    dismissWatchedJob(KEY);
    expect(state()).toBeNull();
  });
});
