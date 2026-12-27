import { beforeEach, describe, expect, it, vi } from "vitest";

const engineFetch = vi.hoisted(() => vi.fn());
vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
vi.mock("../lib/engineFetch", async (real) => ({ ...(await real<object>()), engineFetch }));

import { loadKeptPlay, saveKeptTotal, shownSeconds, useKeptPlayStore } from "./keptPlay";

const HOST = "192.0.2.1";
const reply = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const history = (total_secs: number) => ({
  kept: true,
  titles: [{ title_id: "PPSA00001", secs: 3600, total_secs, chosen: false }],
});
const shown = () => useKeptPlayStore.getState().byHost[HOST]?.titles.get("PPSA00001");

beforeEach(() => {
  engineFetch.mockReset();
  useKeptPlayStore.setState({ byHost: {} });
});

describe("the kept play time", () => {
  it("goes before what was seen, which only fills in what the PS5 forgot before", () => {
    const k = { secs: 3600, total: 7200, chosen: false };
    expect(shownSeconds(undefined, 50)).toBe(50);
    expect(shownSeconds(k, 3600)).toBe(7200);
    expect(shownSeconds(k, 9000)).toBe(9000);
    expect(shownSeconds({ ...k, chosen: true }, 9000)).toBe(7200);
  });

  it("is read once for everyone who asks at the same time, and stays when a read fails", async () => {
    engineFetch.mockResolvedValueOnce(reply(history(360_000)));
    await Promise.all([loadKeptPlay(HOST), loadKeptPlay(`${HOST}:9114`)]);
    expect(engineFetch).toHaveBeenCalledTimes(1);
    expect(shown()).toEqual({ secs: 3600, total: 360_000, chosen: false });
    engineFetch.mockResolvedValueOnce(reply({ error: "asleep" }, 502));
    await loadKeptPlay(HOST);
    expect(shown()?.total).toBe(360_000);
  });

  it("takes an older engine's answer as what the PS5 says, with nothing to set", async () => {
    engineFetch.mockResolvedValueOnce(reply({ titles: [{ title_id: "PPSA00001", secs: 60 }] }));
    await loadKeptPlay(HOST);
    expect(shown()).toEqual({ secs: 60, total: 60, chosen: false });
    expect(useKeptPlayStore.getState().byHost[HOST].canSet).toBe(false);
  });

  it("shows a total that was set, also when an older answer arrives after it", async () => {
    let arrive = (_: Response) => {};
    engineFetch.mockReturnValueOnce(new Promise<Response>((r) => (arrive = r)));
    const slow = loadKeptPlay(HOST);
    engineFetch.mockResolvedValueOnce(
      reply({ title_id: "PPSA00001", secs: 3600, total_secs: 900_000, chosen: true }),
    );
    await saveKeptTotal(HOST, "PPSA00001", 900_000);
    const [url, init] = engineFetch.mock.calls[1];
    expect(url).toMatch(/\/api\/play-history\/total$/);
    expect(JSON.parse(init.body)).toEqual({ addr: HOST, title_id: "PPSA00001", secs: 900_000 });
    arrive(reply(history(3600)));
    await slow;
    expect(shown()).toEqual({ secs: 3600, total: 900_000, chosen: true });
  });

  it("says why a total could not be set, and leaves the old one", async () => {
    engineFetch.mockResolvedValueOnce(reply({ error: "this PS5's play time can't be read right now" }, 502));
    await expect(saveKeptTotal(HOST, "PPSA00001", null)).rejects.toThrow("can't be read right now");
    expect(shown()).toBeUndefined();
  });
});
