// A screen maps over these lists as they come. An answer that is no list (an older engine, a proxy's
// page) took the whole window down with it.
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("../state/engine", () => ({ getEngineUrl: () => "http://engine" }));

import { collection } from "./collection";
import { gamesApi } from "./games";
import { pkgLinks } from "./pkgLinks";

const answers = (body: unknown) =>
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => new Response(JSON.stringify(body), { status: 200 })),
  );
afterEach(() => vi.unstubAllGlobals());

const lists: [string, () => Promise<unknown>][] = [
  ["installed games", () => gamesApi.installed()],
  ["Organize runs", () => collection.organizeRuns()],
  ["shared links", () => pkgLinks.list()],
];

describe("a list the engine does not give", () => {
  it.each(lists)("%s: none, instead of an answer no screen can show", async (_name, ask) => {
    answers({});
    expect(await ask()).toEqual([]);
  });
  it.each(lists)("%s: a list comes through", async (_name, ask) => {
    answers([{ id: "a" }]);
    expect(await ask()).toEqual([{ id: "a" }]);
  });
});
