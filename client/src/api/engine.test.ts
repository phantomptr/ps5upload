import { afterEach, describe, expect, it, vi } from "vitest";

import { engineRequest } from "../lib/engineUnreachable";
import { engineApi } from "./engine";

describe("engineApi.ping", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("cancels the /api/version response body on 200 OK and says up", async () => {
    const res = new Response('{"version":"12.6.16"}', { status: 200 });
    const cancelSpy = vi.spyOn(res.body!, "cancel");
    const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) => res);
    vi.stubGlobal("fetch", fetchMock);

    await expect(engineApi.ping()).resolves.toBe("up");
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0][0]).toMatch(/\/api\/version$/);
    expect(cancelSpy).toHaveBeenCalledTimes(1);
  });

  it("cancels the /api/version response body on non-404 error status and says none", async () => {
    const res = new Response("error", { status: 500 });
    const cancelSpy = vi.spyOn(res.body!, "cancel");
    const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) => res);
    vi.stubGlobal("fetch", fetchMock);

    await expect(engineApi.ping()).resolves.toBe("none");
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(cancelSpy).toHaveBeenCalledTimes(1);
  });

  it("cancels both /api/version (404) and fallback /api/jobs response bodies", async () => {
    const versionRes = new Response("not found", { status: 404 });
    const jobsRes = new Response("[]", { status: 200 });
    const versionCancel = vi.spyOn(versionRes.body!, "cancel");
    const jobsCancel = vi.spyOn(jobsRes.body!, "cancel");
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(versionRes)
      .mockResolvedValueOnce(jobsRes);
    vi.stubGlobal("fetch", fetchMock);

    await expect(engineApi.ping()).resolves.toBe("up");
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(String(fetchMock.mock.calls[1][0])).toMatch(/\/api\/jobs$/);
    expect(versionCancel).toHaveBeenCalledTimes(1);
    expect(jobsCancel).toHaveBeenCalledTimes(1);
  });

  it("does not stop a request that was answered (#1460)", async () => {
    let signal: AbortSignal | undefined;
    vi.stubGlobal("fetch", async (_url: string, init?: RequestInit) => {
      signal = init?.signal ?? undefined;
      return new Response("{}", { status: 200 });
    });
    await expect(engineApi.ping()).resolves.toBe("up");
    expect(signal?.aborted).toBe(false);
  });

  it("says none when fetch rejects", async () => {
    vi.stubGlobal("fetch", async () => {
      throw new TypeError("Failed to fetch");
    });

    await expect(engineApi.ping()).resolves.toBe("none");
  });

  const SAFARI = "Mozilla/5.0 (iPhone; CPU iPhone OS 18_7 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.0 Mobile/15E148 Safari/604.1";
  const CHROME = "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36";

  it("says queued when Safari gave it up behind six unanswered requests (#1406)", async () => {
    vi.useFakeTimers();
    vi.stubGlobal("navigator", { userAgent: SAFARI });
    try {
      vi.stubGlobal("fetch", (_url: string, init?: RequestInit) =>
        new Promise((_r, reject) => init?.signal?.addEventListener("abort", () => reject(new DOMException("", "AbortError")))),
      );
      const alone = engineApi.ping();
      await vi.advanceTimersByTimeAsync(2000);
      await expect(alone).resolves.toBe("none");

      const answer: Array<(r: Response) => void> = [];
      for (let i = 0; i < 6; i++) void engineRequest(new Promise<Response>((r) => answer.push(r)));
      const behind = engineApi.ping();
      await vi.advanceTimersByTimeAsync(2000);
      await expect(behind).resolves.toBe("queued");
      // Chrome's second request had a connection of its own: nobody answered that one either.
      vi.stubGlobal("navigator", { userAgent: CHROME });
      const chrome = engineApi.ping();
      await vi.advanceTimersByTimeAsync(2000);
      await expect(chrome).resolves.toBe("none");
      answer.forEach((r) => r(new Response("{}")));
    } finally {
      vi.useRealTimers();
    }
  });

  it("takes the engine's answer to a request without cookies while the first one waits (#1406)", async () => {
    vi.useFakeTimers();
    try {
      let login = true;
      vi.stubGlobal("fetch", (_url: string, init?: RequestInit) =>
        init?.credentials === "omit"
          ? Promise.resolve(
              login
                ? new Response("<html>Sign in</html>", { headers: { "content-type": "text/html" } })
                : new Response("{}", { headers: { "content-type": "application/json" } }),
            )
          : new Promise((_r, reject) => init?.signal?.addEventListener("abort", () => reject(new DOMException("", "AbortError")))),
      );
      // A proxy's login page says nothing about the engine.
      const signIn = engineApi.ping();
      await vi.advanceTimersByTimeAsync(2000);
      await expect(signIn).resolves.toBe("none");
      login = false;
      const waiting = engineApi.ping();
      await vi.advanceTimersByTimeAsync(700);
      await expect(waiting).resolves.toBe("up");
    } finally {
      vi.useRealTimers();
    }
  });
});
