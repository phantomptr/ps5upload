import { afterEach, describe, expect, it, vi } from "vitest";

import { convertToMp4, isWebm, mp4Status } from "./videoMp4";

const answer = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const now = () => Promise.resolve();

afterEach(() => vi.unstubAllGlobals());

describe("clips as MP4 (#1260)", () => {
  it("converts only .webm clips", () => {
    expect(isWebm("/user/av_contents/video/a.WebM")).toBe(true);
    expect(isWebm("/user/av_contents/video/a.mp4")).toBe(false);
  });

  it("follows the conversion to its file, over a missed answer", async () => {
    const replies = [
      answer({ ok: true, id: 7 }),
      answer({ state: "running", percent: null }),
      answer({ error: "busy" }, 503),
      answer({ state: "running", percent: 41.5 }),
      answer({ state: "done", percent: 100, out: "/tmp/a.mp4" }),
    ];
    const fetch = vi.fn((_url: string, _init?: RequestInit) => Promise.resolve(replies.shift()!));
    vi.stubGlobal("fetch", fetch);
    const seen: (number | null)[] = [];
    await expect(convertToMp4("/tmp/a.webm", (p) => seen.push(p), now)).resolves.toBe("/tmp/a.mp4");
    expect(seen).toEqual([null, 41.5]);
    expect(JSON.parse(String(fetch.mock.calls[0][1]?.body))).toEqual({ path: "/tmp/a.webm", remove_source: true });
    expect(fetch.mock.calls[4][0]).toContain("/api/video/mp4/job?id=7");
  });

  it("says why it failed, and gives up on an engine that is gone", async () => {
    let replies = [answer({ id: 1 }), answer({ state: "failed", error: "disk", message: "No space left" })];
    vi.stubGlobal("fetch", vi.fn(() => Promise.resolve(replies.shift()!)));
    await expect(convertToMp4("/tmp/a.webm", () => {}, now)).rejects.toThrow("No space left");
    replies = [answer({ id: 2 })];
    vi.stubGlobal("fetch", vi.fn(() => (replies.length ? Promise.resolve(replies.shift()!) : Promise.reject(new Error("gone")))));
    await expect(convertToMp4("/tmp/a.webm", () => {}, now)).rejects.toThrow("gone");
  });

  it("gives up on one that is stuck, not on one waiting its turn", async () => {
    const asked: string[] = [];
    let n = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn((url: string) => {
        asked.push(url);
        if (!url.includes("/job")) return Promise.resolve(answer({ id: 3 }));
        n++;
        return Promise.resolve(answer(n <= 1000 ? { state: "waiting", percent: null } : { state: "running", percent: 12 }));
      }),
    );
    await expect(convertToMp4("/tmp/a.webm", () => {}, now)).rejects.toThrow("no progress");
    expect(n).toBeGreaterThan(1200);
    expect(asked[asked.length - 1]).toContain("/api/video/mp4/stop");
  });

  it("an engine from before it offers nothing", async () => {
    vi.stubGlobal("fetch", vi.fn(() => Promise.resolve(answer({ error: "no such route" }, 404))));
    await expect(mp4Status()).resolves.toBeNull();
  });
});
