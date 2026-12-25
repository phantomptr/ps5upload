import { describe, expect, it } from "vitest";

import type { SavedShot } from "../../lib/captureScreenshot";
import { shotsOnReturn } from "./ScreenshotsSection";

const s = (name: string) => ({ name, path: `/x/${name}`, bytes: 1, data_url: "" }) as SavedShot;
const names = (l: SavedShot[]) => l.map((x) => x.name);

describe("the report's captures after a look at another page", () => {
  it("takes in what was captured there, oldest first, once", () => {
    // The list is newest first.
    expect(names(shotsOnReturn([s("a")], new Set(["a", "b"]), [s("d"), s("c"), s("b"), s("a")]))).toEqual(["a", "c", "d"]);
    expect(names(shotsOnReturn([s("a"), s("c")], new Set(["a"]), [s("c"), s("a")]))).toEqual(["a", "c"]);
  });
  it("drops what was deleted there, and adds nothing that was left out before", () => {
    expect(names(shotsOnReturn([s("a"), s("b")], new Set(["a", "b"]), [s("b")]))).toEqual(["b"]);
    expect(names(shotsOnReturn([], new Set(["a"]), [s("a")]))).toEqual([]);
  });
});
