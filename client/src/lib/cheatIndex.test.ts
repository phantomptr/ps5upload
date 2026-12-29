import { beforeEach, expect, it, vi } from "vitest";

const search = vi.hoisted(() => vi.fn());
vi.mock("../api/ps5", () => ({ cheatsReposSearch: search }));

const entry = (title_id: string) => ({ title_id, filename: `${title_id}.json` });

beforeEach(() => {
  vi.resetModules();
  search.mockReset();
});

it("a list with sources missing is used once and asked for again; a whole one is kept", async () => {
  const { cachedCheatIndex, loadCheatIndex } = await import("./cheatIndex");
  search.mockResolvedValueOnce({ entries: [entry("PPSA00001")], error: "2 of the cheat lists could not be reached" });
  expect(await loadCheatIndex()).toHaveLength(1);
  expect(cachedCheatIndex()).toBeNull();
  search.mockResolvedValueOnce({ entries: [entry("PPSA00001"), entry("PPSA00002")], error: null });
  expect(await loadCheatIndex()).toHaveLength(2);
  expect(await loadCheatIndex()).toHaveLength(2);
  expect(search).toHaveBeenCalledTimes(2);
});
