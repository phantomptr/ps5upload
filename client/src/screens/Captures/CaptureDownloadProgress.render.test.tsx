import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

vi.mock("../../state/lang", async (orig) => ({
  ...(await orig<typeof import("../../state/lang")>()),
  useTr:
    () =>
    (key: string, vars?: Record<string, string | number>, fallback?: string) => {
      let s = fallback ?? key;
      for (const [k, v] of Object.entries(vars ?? {})) s = s.replace(`{${k}}`, String(v));
      return s;
    },
}));

// A server render reads a store's state from here: the clip's watched job and its task.
const jobs: Record<string, unknown> = {};
const tasks: unknown[] = [];
vi.mock("../../state/watchedJobs", async (orig) => ({
  ...(await orig<typeof import("../../state/watchedJobs")>()),
  useWatchedJobStore: (pick: (s: { byKey: Record<string, unknown> }) => unknown) =>
    pick({ byKey: jobs }),
}));
vi.mock("../../state/tasks", async (orig) => ({
  ...(await orig<typeof import("../../state/tasks")>()),
  useTaskStore: (pick: (s: { tasks: unknown[] }) => unknown) => pick({ tasks }),
}));

import { CaptureDownloadProgress, captureDownloadKey } from "./CaptureDownloadProgress";

const KEY = captureDownloadKey("192.168.1.160", "/user/av_contents/video/a.webm");
const render = () =>
  renderToStaticMarkup(<CaptureDownloadProgress jobKey={KEY} name="a.webm" />);

describe("CaptureDownloadProgress (#1062)", () => {
  it("shows nothing when the clip is not downloading", () => {
    expect(render()).toBe("");
  });

  it("shows the bar, bytes, share, speed and time left of a running download", () => {
    jobs[KEY] = {
      phase: "running",
      jobId: "j",
      sent: 4 * 1024 ** 3,
      total: 16 * 1024 ** 3,
      dest: null,
      error: null,
      stopRequested: false,
      startedAtMs: 0,
      taskId: "t1",
    };
    tasks.push({ id: "t1", rate: { bytesPerSec: 80 * 1024 ** 2 }, eta: 150 });
    const html = render();
    expect(html).toContain('role="progressbar"');
    expect(html).toContain('aria-valuenow="25"');
    expect(html).toContain("25%");
    expect(html).toMatch(/\/s/);
    expect(html).toContain("left");
    expect(html).toContain('aria-label="Stop"');
  });
});
