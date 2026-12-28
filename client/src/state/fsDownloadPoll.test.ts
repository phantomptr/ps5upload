import { describe, expect, it, vi } from "vitest";

import type { JobSnapshot } from "../api/ps5";
import { pollFsDownload, type FsDownloadPollHooks } from "./fsDownloadPoll";
import { MAX_POLL_FAILURES } from "./transfer";

const running = (bytes: number) =>
  ({ status: "running", bytes_sent: bytes, total_bytes: 100 }) as unknown as JobSnapshot;
const done = { status: "done" } as unknown as JobSnapshot;

function hooks(): FsDownloadPollHooks & Record<string, ReturnType<typeof vi.fn>> {
  return {
    isLive: vi.fn(() => true),
    onProgress: vi.fn(),
    onLostContact: vi.fn(),
    onDone: vi.fn(),
    onFailed: vi.fn(),
  } as unknown as FsDownloadPollHooks & Record<string, ReturnType<typeof vi.fn>>;
}

describe("pollFsDownload", () => {
  it("rides out failed reads, reports lost contact, and finishes when the engine answers again", async () => {
    const answers: Array<JobSnapshot | Error> = [
      running(10),
      ...Array.from({ length: MAX_POLL_FAILURES + 2 }, () => new Error("fetch failed")),
      running(60),
      done,
    ];
    const h = hooks();
    await pollFsDownload(
      "j1",
      h,
      {
        jobStatus: async () => {
          const a = answers.shift()!;
          if (a instanceof Error) throw a;
          return a;
        },
        sleep: async () => {},
      },
    );
    expect(h.onFailed).not.toHaveBeenCalled();
    expect(h.onLostContact).toHaveBeenCalledWith("fetch failed");
    expect(h.onLostContact).toHaveBeenLastCalledWith(null);
    expect(h.onProgress).toHaveBeenLastCalledWith({ bytesReceived: 60, totalBytes: 100 });
    expect(h.onDone).toHaveBeenCalledTimes(1);
  });

  it("says how far a download got when the connection ended it", async () => {
    const failed = { status: "failed", error: "raw", error_reason: "ava1_no_progress" } as unknown as JobSnapshot;
    const answers = [running(40), failed];
    const h = { ...hooks(), goesOn: true };
    await pollFsDownload("j1", h, { jobStatus: async () => answers.shift()!, sleep: async () => {} });
    expect(vi.mocked(h.onFailed).mock.calls[0][0]).toMatch(/No data got through.*40 B of 100 B had arrived/);
  });

  it("says while this computer still saves what has arrived", async () => {
    const saving = { ...running(100), saving: true, save_files_left: 4, save_files_total: 9 } as JobSnapshot;
    const answers = [running(100), saving, done];
    const h = hooks();
    await pollFsDownload("j1", h, { jobStatus: async () => answers.shift()!, sleep: async () => {} });
    expect(vi.mocked(h.onProgress).mock.calls.map(([p]) => p.saving)).toEqual([
      undefined,
      { left: 4, total: 9 },
    ]);
  });

  it("does not report lost contact for a single dropped read", async () => {
    const answers: Array<JobSnapshot | Error> = [new Error("blip"), done];
    const h = hooks();
    await pollFsDownload("j1", h, {
      jobStatus: async () => {
        const a = answers.shift()!;
        if (a instanceof Error) throw a;
        return a;
      },
      sleep: async () => {},
    });
    expect(h.onLostContact).not.toHaveBeenCalled();
    expect(h.onDone).toHaveBeenCalled();
  });

  it("ends the download when the engine no longer knows the job", async () => {
    const h = hooks();
    await pollFsDownload("j1", h, {
      jobStatus: async () => {
        throw new Error("job not found");
      },
      sleep: async () => {},
    });
    expect(h.onFailed).toHaveBeenCalledWith("job not found");
  });

  it("stops quietly once the user cancelled", async () => {
    const h = hooks();
    h.isLive = vi.fn(() => false);
    const jobStatus = vi.fn();
    await pollFsDownload("j1", h, { jobStatus, sleep: async () => {} });
    expect(jobStatus).not.toHaveBeenCalled();
  });
});
