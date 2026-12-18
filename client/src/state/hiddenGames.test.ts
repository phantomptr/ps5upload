import { beforeEach, expect, it, vi } from "vitest";
import { installWindowStub } from "../test-utils/storage";

const KEY = "ps5upload.games.hidden.v1";

/** The store reads storage at module load: seed, then re-import. */
async function fresh() {
  vi.resetModules();
  return (await import("./hiddenGames")).useHiddenGamesStore;
}

beforeEach(() => {
  installWindowStub();
});

it("hides by title ID whatever its case, each once, and remembers it", async () => {
  const s = (await fresh()).getState;
  s().toggle("ppsa00001");
  s().setHidden(["PPSA00001", "cusa00002"], true);
  expect(s().hidden).toEqual(["PPSA00001", "CUSA00002"]);

  const again = (await fresh()).getState;
  expect(again().hidden).toEqual(["PPSA00001", "CUSA00002"]);
  again().toggle("Ppsa00001");
  again().setHidden(["CUSA00002"], false);
  expect(again().hidden).toEqual([]);
});

it("reads a damaged or hand-edited list as what it can", async () => {
  const storage = installWindowStub();
  storage.setItem(KEY, "not json");
  expect((await fresh()).getState().hidden).toEqual([]);
  storage.setItem(KEY, JSON.stringify(["ppsa1", 7, "", "PPSA1", null]));
  expect((await fresh()).getState().hidden).toEqual(["PPSA1"]);
});
