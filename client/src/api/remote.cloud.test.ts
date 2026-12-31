import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("../state/engine", () => ({ getEngineUrl: () => "http://engine" }));
const engineFetch = vi.hoisted(() => vi.fn());
vi.mock("../lib/engineFetch", () => ({ engineFetch, ENGINE_TIMEOUT_MS: 1000 }));

import { remoteApi, RemoteApiError } from "./remote";

const answer = (status: number, body: unknown) =>
  engineFetch.mockResolvedValueOnce(new Response(JSON.stringify(body), { status }));
const asked = () => {
  const [url, init] = engineFetch.mock.calls[engineFetch.mock.calls.length - 1];
  return [init.method, url.replace("http://engine/api/remote", ""), init.body && JSON.parse(init.body)];
};

afterEach(() => engineFetch.mockReset());

describe("cloud drives", () => {
  it("asks the engine's sign-in routes", async () => {
    answer(200, { status: "waiting" });
    await remoteApi.startSignIn("d/1", "Done", "Not done");
    expect(asked()).toEqual([
      "POST",
      "/connections/d%2F1/sign-in",
      { done_text: "Done", failed_text: "Not done" },
    ]);
    answer(200, { status: "none" });
    await remoteApi.signInStatus("d");
    expect(asked()).toEqual(["GET", "/connections/d/sign-in", undefined]);
    answer(200, { ok: true });
    await remoteApi.cancelSignIn("d");
    expect(asked()[0]).toBe("DELETE");
    answer(200, { status: "done", account: null });
    await remoteApi.finishSignIn("d", "x");
    expect(asked()).toEqual(["POST", "/connections/d/sign-in/finish", { pasted: "x" }]);
    answer(200, { services: [] });
    expect(await remoteApi.cloudServices()).toEqual([]);
  });

  it("asks for a new listing only when told to", async () => {
    answer(200, { entries: [], next_cursor: null });
    await remoteApi.listDir("remote://d/");
    expect(asked()[2]).toEqual({ path: "remote://d/", cursor: null });
    answer(200, { entries: [], next_cursor: null });
    await remoteApi.listDir("remote://d/", undefined, true);
    expect(asked()[2]).toEqual({ path: "remote://d/", cursor: null, refresh: true });
  });

  it("keeps an error's code", async () => {
    answer(429, { error: "later", code: "rate_limited" });
    const e = await remoteApi.listDir("remote://d/").catch((x) => x);
    expect(e).toBeInstanceOf(RemoteApiError);
    expect(e.code).toBe("rate_limited");
  });
});
