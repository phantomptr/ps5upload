import { describe, expect, it } from "vitest";
import { groupCheats } from "./cheatFiles";

const mods = [0, 1, 2, 3, 4].map((index) => ({ index }));
const file = (name: string, cheats: number, ours = true) => ({ name, cheats, ours });
const shape = (g: ReturnType<typeof groupCheats>) => g.map((x) => [x.file?.name ?? null, x.mods.map((m) => m.index)]);

describe("groupCheats", () => {
  it("puts each cheat under its own file, also one that has none", () => {
    expect(shape(groupCheats(mods, [file("a.json", 2), file("broken.shn", 0), file("b.mc4", 3)]))).toEqual([
      ["a.json", [0, 1]],
      ["broken.shn", []],
      ["b.mc4", [2, 3, 4]],
    ]);
  });

  it("goes by the cheats' positions: one left out of the list does not move the others", () => {
    expect(shape(groupCheats([{ index: 0 }, { index: 2 }], [file("a.json", 2), file("b.json", 2)]))).toEqual([
      ["a.json", [0]],
      ["b.json", [2]],
    ]);
  });

  it("is one plain list without files (an older helper)", () => {
    expect(shape(groupCheats(mods, undefined))).toEqual([[null, [0, 1, 2, 3, 4]]]);
    expect(groupCheats([], undefined)).toEqual([]);
  });

  it("keeps cheats no file accounts for", () => {
    expect(shape(groupCheats(mods, [file("a.json", 4)]))).toEqual([
      ["a.json", [0, 1, 2, 3]],
      [null, [4]],
    ]);
  });
});
