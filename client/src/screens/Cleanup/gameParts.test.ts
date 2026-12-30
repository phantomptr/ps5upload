import { describe, expect, it } from "vitest";

import { programParts, totalOf, userParts, type UserFiles } from "./gameParts";

const pkg = { titleId: "PPSA00001", titleName: "A", origin: "pkg" as const, source: "" };
const folder = { ...pkg, origin: "registered" as const, source: "/data/homebrew/A" };
const inventory = async () => [
  { kind: "base", path: "/user/app/PPSA00001/app.pkg", size: 90 },
  { kind: "patch", path: "/user/patch/PPSA00001/patch.pkg", size: 7 },
  { kind: "dlc", path: "/user/addcont/PPSA00001/X/ac.pkg", size: 2 },
  { kind: "dlc", path: "/user/addcont/PPSA00001/Y/ac.pkg", size: 3 },
];

describe("what an installed game takes in all", () => {
  it("is its package, its update and its add-ons, each on its own", async () => {
    expect(await programParts(pkg, null, inventory)).toEqual({ game: { bytes: 90 }, update: { bytes: 7 }, addons: { bytes: 5 } });
  });

  it("counts a folder and the package installed beside it (#1416)", async () => {
    const parts = await programParts(folder, { bytes: 40, path: folder.source }, inventory);
    expect(parts.game).toEqual({ bytes: 130 });
  });

  it("is unknown for a folder nobody measured, and at least the package where one is there", async () => {
    expect(await programParts(folder, null, async () => [])).toEqual({ game: null });
    expect((await programParts(folder, null, inventory)).game).toEqual({ bytes: 90, atLeast: true });
  });

  it("a PS5 that doesn't answer is unknown, not empty", async () => {
    const down = async () => Promise.reject(new Error("down"));
    expect(await programParts(pkg, null, down)).toEqual({ game: null });
  });

  const files: UserFiles = {
    saves: [
      { title_id: "PPSA00001", size: 4 },
      { title_id: "PPSA00001", size: 6 },
      { title_id: "PPSA00009", size: 100 },
    ],
    screenshots: [
      { path: "/user/av_contents/photo/NPXS40087/PPSA00001/0ff/a.jxr", size: 1 },
      { path: "/user/av_contents/photo/NPXS40087/PPSA00002/0ff/b.jxr", size: 50 },
    ],
    clips: null,
  };

  it("adds every user's saves and its own captures; a list that can't be read is unknown", () => {
    expect(userParts(pkg, new Set(["PPSA00001"]), files)).toEqual({ saves: { bytes: 10 }, screenshots: { bytes: 1 }, clips: null });
    // An edition that keeps its saves under another ID.
    expect(userParts(pkg, new Set(["PPSA00009"]), files).saves).toEqual({ bytes: 100 });
    expect(userParts(pkg, new Set(["PPSA00001"]), { ...files, cut: { saves: true } }).saves).toEqual({ bytes: 10, atLeast: true });
  });

  it("totals what is known and says when it may be more", () => {
    expect(totalOf({ game: { bytes: 90 }, saves: { bytes: 10 } })).toEqual({ bytes: 100 });
    expect(totalOf({ game: { bytes: 90 }, clips: null })).toEqual({ bytes: 90, atLeast: true });
    expect(totalOf({ game: null, saves: { bytes: 10 } })).toBeNull();
  });
});
