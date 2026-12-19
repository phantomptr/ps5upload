import { describe, expect, it } from "vitest";
import { isPackage, nextPollMs, parseLibrary, sendState, type TorboxItem } from "./model";

describe("parseLibrary", () => {
  it("reads TorBox's library answer, keeping each item's files", () => {
    const items = parseLibrary({
      success: true,
      data: [
        {
          id: 77,
          name: "Game Pack",
          download_finished: true,
          files: [{ id: 3, name: "GAME.pkg", size: 2048 }],
        },
      ],
    });
    expect(items).toEqual([
      { id: 77, name: "Game Pack", finished: true, files: [{ id: 3, name: "GAME.pkg", size: 2048 }] },
    ]);
  });

  it("skips malformed entries and treats a missing finished flag as not finished", () => {
    const items = parseLibrary({
      data: [
        null,
        { name: "no id" },
        { id: 5, name: "partial", files: [{ id: "x", name: "bad" }, { id: 6, name: "ok.pkg" }] },
      ],
    });
    expect(items).toEqual([{ id: 5, name: "partial", finished: false, files: [{ id: 6, name: "ok.pkg", size: 0 }] }]);
  });

  it("gives no items for an answer without a data list", () => {
    expect(parseLibrary({ success: false })).toEqual([]);
    expect(parseLibrary(null)).toEqual([]);
    expect(parseLibrary({ data: "nope" })).toEqual([]);
  });
});

describe("send rules", () => {
  const item = (finished: boolean): TorboxItem => ({ id: 1, name: "x", finished, files: [] });
  const file = (name: string) => ({ id: 2, name, size: 1 });

  it("sends a finished package and nothing else", () => {
    expect(sendState(item(true), file("GAME.PKG"))).toBe("send");
    expect(sendState(item(true), file("readme.txt"))).toBe("notPackage");
    expect(sendState(item(false), file("GAME.pkg"))).toBe("unfinished");
  });

  it("recognises a package by its extension only", () => {
    expect(isPackage("a.pkg")).toBe(true);
    expect(isPackage("a.pkg.zip")).toBe(false);
    expect(isPackage("pkg")).toBe(false);
  });
});

describe("nextPollMs", () => {
  it("waits TorBox's interval, longer after each slow-down, at most 30 seconds", () => {
    expect(nextPollMs(5, 0)).toBe(5000);
    expect(nextPollMs(5, 2)).toBe(15000);
    expect(nextPollMs(20, 3)).toBe(30000);
    expect(nextPollMs(0, 0)).toBe(1000);
  });
});
