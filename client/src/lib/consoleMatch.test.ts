import { describe, expect, it } from "vitest";

import type { InstalledTitle, LibraryEntry, SaveEntry } from "../api/ps5";
import { likelyUser, missingGames, missingSaves } from "./consoleMatch";

const title = (titleId: string, over: Partial<InstalledTitle> = {}): InstalledTitle => ({
  titleId,
  titleName: `Game ${titleId}`,
  origin: "registered",
  imageBacked: false,
  source: "",
  system: false,
  ...over,
});
const entry = (path: string, titleId: string, over: Partial<LibraryEntry> = {}): LibraryEntry => ({
  kind: "game",
  name: path.slice(path.lastIndexOf("/") + 1),
  path,
  volume: "/data",
  scope: "",
  size: 0,
  titleId,
  ...over,
});
const save = (title_id: string, user_id: number, kind = "ps5") =>
  ({ title_id, user_id, kind, path: `/u/${user_id}/${title_id}`, size: 1, mtime: 1 }) as SaveEntry;
const none = { titles: [], library: [] };

describe("what another PS5 is missing", () => {
  it("lists games it has neither installed nor on a drive, the ones that can be copied first", () => {
    const got = missingGames(
      {
        titles: [
          title("PPSA00001", { origin: "pkg", titleName: "A package" }),
          title("PPSA00002", { titleName: "Zed" }),
          title("PPSA00003"),
          title("PPSA00004"),
          title("NPXS00001", { system: true }),
        ],
        library: [entry("/data/homebrew/Zed", "PPSA00002"), entry("/data/homebrew/Four", "PPSA00004")],
      },
      { titles: [title("ppsa00003")], library: [entry("/mnt/ext1/Four", "PPSA00004")] },
    );
    expect(got.map((g) => [g.titleId, g.name, g.item?.path ?? null])).toEqual([
      ["PPSA00002", "Zed", "/data/homebrew/Zed"],
      ["PPSA00001", "A package", null],
    ]);
  });

  it("sends the copy a game was registered from, and never one seen through a mount", () => {
    const image = entry("/mnt/ext1/five.exfat", "PPSA00005", { kind: "image", size: 9_000 });
    const mounted = entry("/mnt/shadowmnt/five_0a0b0c0d", "PPSA00005");
    const old = entry("/data/old/five", "PPSA00005");
    const from = (source: string, library: LibraryEntry[]) =>
      missingGames({ titles: [title("PPSA00005", { source })], library }, none)[0].item;
    expect(from("/mnt/shadowmnt/five_0a0b0c0d", [mounted, image])).toEqual({
      path: "/mnt/ext1/five.exfat",
      name: "five.exfat",
      size: 9_000,
      isDir: false,
    });
    expect(from("/mnt/ext1/five.exfat", [old, image])?.path).toBe(image.path);
    expect(from("", [image, old])).toMatchObject({ path: old.path, isDir: true });
    expect(from("/mnt/shadowmnt/five_0a0b0c0d", [mounted])).toBeNull();
  });

  it("offers only saves the other user has none of, never one that would be replaced", () => {
    const from = [save("PPSA2", 1), save("PPSA1", 1), save("PPSA3", 1), save("CUSA1", 1, "ps4"), save("PPSA9", 2)];
    const to = [save("ppsa1", 7), save("PPSA3", 8), save("PPSA2", 7, "ps4")];
    expect(missingSaves(from, 1, to, 7).map((s) => s.title_id)).toEqual(["PPSA2", "PPSA3"]);
    // A user id the console gives as a negative number is the same user.
    expect(missingSaves([save("PPSA1", -1)], 0xffffffff, [], 7)).toHaveLength(1);
  });

  it("guesses the user only when it is clear", () => {
    const users = [
      { uid: 5, username: "Kid" },
      { uid: 6, username: "sam " },
    ];
    expect(likelyUser("Sam", users)).toBe(6);
    expect(likelyUser("Someone", users)).toBe(0);
    expect(likelyUser("Someone", [users[0]])).toBe(5);
    expect(likelyUser("Kid", [users[0], users[0]])).toBe(0);
  });
});
