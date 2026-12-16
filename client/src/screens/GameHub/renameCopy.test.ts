import { describe, expect, it } from "vitest";

import { nameProblem, renamedFiles } from "./renameCopy";

describe("a copy's new name", () => {
  it("is what the engine takes: trimmed, visible, short enough, nothing a file system refuses", () => {
    expect(nameProblem("  Game - PPSA00001 - v01.000 - EU - BASE ", 120)).toBeNull();
    expect(nameProblem("Café 50%", 120)).toBeNull();
    expect(nameProblem("   ", 120)).toBe("empty");
    expect(nameProblem(".hidden", 120)).toBe("hidden");
    expect(nameProblem("x".repeat(121), 120)).toBe("long");
    expect(nameProblem("x".repeat(120), 120)).toBeNull();
    for (const device of ["CON", "nul.x", "Com1"]) expect(nameProblem(device, 120)).toBe("reserved");
    for (const fine of ["Com10", "CONSOLE", "Nullpo"]) expect(nameProblem(fine, 120)).toBeNull();
    // 100 characters but 300 bytes.
    expect(nameProblem("ゲ".repeat(100), 120, ["ゲ".repeat(100) + ".pkg"])).toBe("bytes");
    for (const bad of ["a/b", "a\\b", "a:b", 'a"b', "a?b", "a*b", "a<b", "a|b", "a  b", "a\tb", "x.", "a b"]) {
      expect(nameProblem(bad, 120), JSON.stringify(bad)).toBe("chars");
    }
  });

  it("renames a split package's parts with it, keeping their numbering", () => {
    expect(renamedFiles({ stem: "G", files: ["G_0.pkg", "G_1.pkg"] }, " New ")).toEqual([
      "New_0.pkg",
      "New_1.pkg",
    ]);
    expect(renamedFiles({ stem: "G", files: ["G.pkg", "G.pkg.0", "G.pkg.1"] }, "New")).toEqual([
      "New.pkg",
      "New.pkg.0",
      "New.pkg.1",
    ]);
    expect(renamedFiles({ stem: "dl_1", files: ["dl_1.pkg"] }, "Game")).toEqual(["Game.pkg"]);
    expect(renamedFiles({ stem: "PPSA00001-app", files: ["PPSA00001-app"] }, "Game")).toEqual(["Game"]);
  });

});
