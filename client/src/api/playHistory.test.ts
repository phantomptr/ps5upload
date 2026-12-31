import { beforeEach, describe, expect, it, vi } from "vitest";

const engineFetch = vi.hoisted(() => vi.fn());
vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
vi.mock("../lib/engineFetch", async (real) => ({ ...(await real<object>()), engineFetch }));

import { playHistory } from "./playHistory";

const reply = (body: unknown) => new Response(JSON.stringify(body), { status: 200 });
/** What the last call asked the engine. */
const asked = () => {
  const calls = engineFetch.mock.calls;
  return Object.fromEntries(new URL(calls[calls.length - 1][0] as string).searchParams);
};

describe("asking the engine for the play time", () => {
  beforeEach(() => engineFetch.mockReset());

  it("asks about all time with the PS5 alone", async () => {
    engineFetch.mockResolvedValueOnce(reply({}));
    expect(await playHistory("192.0.2.1:9114")).toEqual({ titles: [] });
    expect(asked()).toEqual({ addr: "192.0.2.1" });
  });

  it("asks about a year by its days and by its moments here", async () => {
    engineFetch.mockImplementation(async () => reply({ titles: [], by: "sessions", users: [{ id: 11, secs: {} }] }));
    const h = await playHistory("192.0.2.1", 100, 200, { from: 90, to: 190 });
    expect(asked()).toEqual({ addr: "192.0.2.1", from: "100", to: "200", from_local: "90", to_local: "190" });
    // Who played comes back with the answer: a user is never part of the question.
    expect(h.users).toEqual([{ id: 11, secs: {} }]);
    await playHistory("192.0.2.1", 100, undefined, { from: 90 });
    expect(asked()).toEqual({ addr: "192.0.2.1", from: "100", from_local: "90" });
    // Moments without the days beside them ask about no time.
    await playHistory("192.0.2.1", undefined, undefined, { from: 90 });
    expect(asked()).toEqual({ addr: "192.0.2.1" });
  });
});
