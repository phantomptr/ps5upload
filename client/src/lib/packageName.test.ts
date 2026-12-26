import { describe, expect, it } from "vitest";

import { packageNameOf } from "./packageName";

describe("a package named like its source", () => {
  it.each([
    ["/games/Ember Knights [v1.02]", "Ember Knights [v1.02]"],
    ["C:\\Games\\Some.Game.2024\\", "Some.Game.2024"],
    ["/g/Copper Canyon.exfat", "Copper Canyon"],
    ["/g/Copper Canyon.FFPFSC", "Copper Canyon"],
    ["/g/Set.part01.rar", "Set"],
    ["/g/Dump.tar.zst", "Dump"],
    ["remote://nas/games/Neon%20Drift%20%231.zip", "Neon Drift #1"],
    ["/g/100% Orange Juice", "100% Orange Juice"],
    ["/g/What: a \"game\"?", "What a game"],
    ["/g/Dots...", "Dots"],
    ["/g/ゲーム.exfat", "ゲーム"],
  ])("%s -> %s", (source, name) => expect(packageNameOf(source)).toBe(name));

  it.each(["", "/", "/g/..", "/g/con", "/g/???", "/g/.zip"])("%j leaves the name to the game's id", (source) =>
    expect(packageNameOf(source)).toBeUndefined());

  it("is short enough for every disk, cut between letters", () => {
    const name = packageNameOf(`/g/${"ゲ".repeat(300)}`)!;
    expect(new TextEncoder().encode(name).length).toBeLessThanOrEqual(200);
    expect(name).toMatch(/^ゲ+$/);
  });
});
