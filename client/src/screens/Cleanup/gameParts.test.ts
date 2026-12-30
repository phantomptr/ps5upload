import { describe, expect, it } from "vitest";

import { notInstalledIds, programParts, totalOf, userParts, type UserFiles } from "./gameParts";

const pkg = { titleId: "PPSA00001", titleName: "A", origin: "pkg" as const, source: "" };
const folder = { ...pkg, origin: "registered" as const, source: "/data/homebrew/A" };
const installed = [
  { kind: "base", path: "/user/app/PPSA00001/app.pkg", size: 90 },
  { kind: "patch", path: "/user/patch/PPSA00001/patch.pkg", size: 7 },
  { kind: "dlc", path: "/user/addcont/PPSA00001/X/ac.pkg", size: 2 },
  { kind: "dlc", path: "/user/addcont/PPSA00001/Y/ac.pkg", size: 3 },
];

describe("what an installed game takes in all", () => {
  it("is its package, its update and its add-ons, each on its own", () => {
    expect(programParts(pkg, null, installed)).toEqual({ game: { bytes: 90 }, update: { bytes: 7 }, addons: { bytes: 5 } });
  });

  it("counts a folder and the package installed beside it (#1416)", ()  => {
    const parts = programParts(folder, { bytes: 40, path: folder.source }, installed);
    expect(parts.game).toEqual({ bytes: 130 });
  });

  it("is unknown for a folder nobody measured, and at least the package where one is there", () => {
    expect(programParts(folder, null, [])).toEqual({ game: null });
    expect(programParts(folder, null, installed).game).toEqual({ bytes: 90, atLeast: true });
  });

  it("a PS5 that doesn't answer is unknown, not empty", () => {
    expect(programParts(pkg, null, null)).toEqual({ game: null });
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

  it("finds the saves and captures of games that aren't installed", () => {
    const with2: UserFiles = {
      ...files,
      saves: [...files.saves!, { title_id: "PPSA00007.bak", size: 1 }],
      screenshots: [...files.screenshots!, { path: "/user/av_contents/photo/NPXS40087/NPXS40002/0/c.jxr", size: 1 }],
    };
    expect(notInstalledIds([pkg], with2)).toEqual(["PPSA00002", "PPSA00007", "PPSA00009"]);
    // The save folder an installed edition uses is that game's.
    expect(notInstalledIds([{ ...pkg, saveTitleId: "PPSA00009" }], files)).toEqual(["PPSA00002"]);
  });

  it("totals what is known and says when it may be more", () => {
    expect(totalOf({ game: { bytes: 90 }, saves: { bytes: 10 } })).toEqual({ bytes: 100 });
    expect(totalOf({ game: { bytes: 90 }, clips: null })).toEqual({ bytes: 90, atLeast: true });
    expect(totalOf({ game: null, saves: { bytes: 10 } })).toBeNull();
  });
});
