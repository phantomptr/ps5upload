import { describe, expect, it } from "vitest";

import type { CollectionGame, CollectionLocation } from "../api/collection";
import {
  addOnCount,
  consoleCounts,
  consoleFilterOf,
  filterCounts,
  formatCollectionBytes,
  locationKind,
  viewGames,
  type CollectionQuery,
} from "./collectionView";
import { extraCopies } from "./extraCopies";

function loc(type: string, kind?: string, path = "x"): CollectionLocation {
  return {
    root: "/r",
    container: "",
    name: path,
    type,
    path,
    absolute_path: `/r/${path}`,
    size_bytes: 1,
    added_ts: 0,
    pkg: kind
      ? { kind, content_id: "UP9000-CUSA00900_00-BLOODBORNE000000" }
      : undefined,
  };
}

function game(
  id: string,
  title: string,
  over: Partial<CollectionGame> = {},
): CollectionGame {
  return {
    game_id: id,
    title,
    platform: id.startsWith("PP") ? "PS5" : "PS4",
    sources: [],
    locations: [loc("pkg", "base")],
    total_size_bytes: 10,
    copies: 1,
    is_duplicate: false,
    added_ts: 0,
    ...over,
  };
}

const q = (over: Partial<CollectionQuery> = {}): CollectionQuery => ({
  search: "",
  filter: "all",
  platform: "all",
  sort: "title-asc",
  ...over,
});

const games = [
  game("CUSA00900", "Bloodborne", {
    added_ts: 5,
    total_size_bytes: 35,
    locations: [loc("pkg", "base"), loc("pkg", "patch"), loc("pkg", "dlc")],
  }),
  game("PPSA01234", "Astro", {
    added_ts: 9,
    total_size_bytes: 5,
    is_duplicate: true,
    locations: [loc("folder"), loc("mount.exfat")],
  }),
  game("PPSA05555", "zeta", {
    added_ts: 1,
    total_size_bytes: 50,
    locations: [loc("zip", undefined, "games/zeta.zip")],
  }),
];

describe("viewing the collection", () => {
  it("sorts every way PS Game Library does", () => {
    expect(viewGames(games, q()).map((g) => g.title)).toEqual([
      "Astro",
      "Bloodborne",
      "zeta",
    ]);
    expect(viewGames(games, q({ sort: "added-desc" }))[0].title).toBe("Astro");
    expect(viewGames(games, q({ sort: "size-desc" }))[0].title).toBe("zeta");
    expect(viewGames(games, q({ sort: "locations-desc" }))[0].title).toBe(
      "Bloodborne",
    );
    expect(viewGames(games, q({ sort: "id-desc" }))[0].game_id).toBe(
      "PPSA05555",
    );
  });

  it("tells apps and homebrew from games, with the platform (#1233)", () => {
    // Titles off a real PS5: what they say, and what is expected.
    const t = (game_id: string, app?: boolean) => ({ ...games[0], game_id, title: game_id, app });
    const list = [
      t("PPSA38500"), // a game
      t("PPSA01650", true), // YouTube says it is an app
      t("FAKE99260"), // homebrew that says it is a game
      t("PLDM00001", true),
      t("CUSA00900"),
      t("SLUS20946"), // an old disc
      t("some folder"), // no title ID
    ];
    const ids = (p: Partial<CollectionQuery>) => viewGames(list, q(p)).map((g) => g.game_id).sort();
    expect(ids({ kind: "apps" })).toEqual(["FAKE99260", "PLDM00001", "PPSA01650"]);
    expect(ids({ kind: "games" })).toEqual(["CUSA00900", "PPSA38500", "SLUS20946", "some folder"]);
    expect(ids({ kind: "all" })).toHaveLength(7);
  });

  it("filters by firmware only while the console's is known", () => {
    const newer = games.map((g, i) =>
      i === 1 ? { ...g, locations: [{ ...loc("pkg", "base"), pkg: { kind: "base", min_fw: "12.00" } }] } : g,
    ) as CollectionGame[];
    const ids = (consoleFw: string | null) =>
      viewGames(newer, q({ console: "firmware", consoleFw })).map((g) => g.game_id);
    expect(ids("9.60")).toEqual(["PPSA01234"]);
    // Asleep: every game, not a blank grid.
    expect(ids(null)).toHaveLength(newer.length);
  });

  it("filters by what a copy is, by duplicates and by platform", () => {
    expect(
      viewGames(games, q({ filter: "mount" })).map((g) => g.game_id),
    ).toEqual(["PPSA01234"]);
    expect(viewGames(games, q({ filter: "duplicates" }))).toHaveLength(1);
    expect(
      viewGames(games, q({ platform: "PS4" })).map((g) => g.game_id),
    ).toEqual(["CUSA00900"]);
    expect(filterCounts(games)).toMatchObject({
      all: 3,
      pkg: 1,
      mount: 1,
      folder: 1,
      zip: 1,
      duplicates: 1,
    });
  });

  it("searches titles, IDs, content IDs and paths", () => {
    expect(viewGames(games, q({ search: "blood" }))).toHaveLength(1);
    expect(viewGames(games, q({ search: "ppsa012" }))).toHaveLength(1);
    expect(viewGames(games, q({ search: "BLOODBORNE000000" }))).toHaveLength(1);
    expect(viewGames(games, q({ search: "games/zeta" }))).toHaveLength(1);
  });

  it("counts add-ons and names what a location is", () => {
    expect(addOnCount(games[0])).toBe(2);
    expect(locationKind("mount.ffpkg")).toBe("Game image (.ffpkg)");
    expect(locationKind("rar")).toBe("RAR archive");
    expect(formatCollectionBytes(1536)).toBe("1.5 KB");
    expect(formatCollectionBytes(0)).toBe("0 B");
  });
});

describe("the console overlay", () => {
  const st = (over: Partial<import("../api/collection").GameConsoleState>) => ({
    game_id: "x",
    installed: false,
    dlc_missing: [],
    non_package_copy: false,
    ...over,
  });
  const offer = {
    path: "/p",
    name: "p",
    version: "1.09",
    content_id: "c",
    title: "",
    size_bytes: 1,
    category: "gp",
  };
  const states = new Map([
    [
      "CUSA00900",
      st({
        game_id: "CUSA00900",
        installed: true,
        installed_version: "1.03",
        update: offer,
      }),
    ],
    [
      "PPSA01234",
      st({
        game_id: "PPSA01234",
        installed: true,
        dlc_missing: [{ ...offer, category: "ac" }],
      }),
    ],
    ["PPSA05555", st({ game_id: "PPSA05555" })],
  ]);

  it("filters games the console lacks, or has an update or DLC here to install", () => {
    const ids = (c: "missing" | "addons") =>
      viewGames(games, q({ console: c, consoleStates: states })).map(
        (g) => g.game_id,
      );
    expect(ids("missing")).toEqual(["PPSA05555"]);
    expect(ids("addons").sort()).toEqual(["CUSA00900", "PPSA01234"]);
    expect(consoleCounts(games, states)).toEqual({
      installed: 2,
      missing: 1,
      addons: 2,
      update: 1,
      dlc: 1,
      firmware: 0,
      drives: 0,
      unplayed: 2,
    });
  });

  it("reads old filter names as the merged one", () => {
    expect(consoleFilterOf("update")).toBe("addons");
    expect(consoleFilterOf("dlc")).toBe("addons");
    expect(consoleFilterOf("installed")).toBe("installed");
    expect(consoleFilterOf("bogus")).toBeNull();
    expect(consoleFilterOf(null)).toBeNull();
  });

  it("does not filter at all without a console", () => {
    expect(viewGames(games, q({ console: "missing" }))).toHaveLength(3);
  });

  it("finds games with files on the PS5's drives, and installed games never seen played", () => {
    const driveIds = new Set(["PPSA05555"]);
    const playSeconds = (id: string) => (id === "CUSA00900" ? 600 : undefined);
    const ids = (c: "drives" | "unplayed") =>
      viewGames(
        games,
        q({ console: c, consoleStates: states, driveIds, playSeconds }),
      ).map((g) => g.game_id);
    expect(ids("drives")).toEqual(["PPSA05555"]);
    expect(ids("unplayed")).toEqual(["PPSA01234"]);
    const n = consoleCounts(games, states, null, { driveIds, playSeconds });
    expect(n.drives).toBe(1);
    expect(n.unplayed).toBe(1);
  });
});

describe("freeing a duplicate's space", () => {
  it("offers every full copy but the largest, and never an add-on", () => {
    const big = { ...loc("pkg", "base", "big.pkg"), size_bytes: 30 };
    const small = {
      ...loc("mount.exfat", undefined, "small.exfat"),
      size_bytes: 20,
    };
    const patch = { ...loc("pkg", "patch", "patch.pkg"), size_bytes: 99 };
    const g = game("CUSA00900", "Bloodborne", {
      locations: [small, patch, big],
    });
    expect(extraCopies(g).map((l) => l.path)).toEqual(["small.exfat"]);
    expect(extraCopies(game("CUSA00001", "One"))).toEqual([]);
  });

  it("never offers a package of another release under the same Game ID (#638)", () => {
    const withCid = (l: CollectionLocation, cid: string, size: number) => ({
      ...l,
      size_bytes: size,
      pkg: { ...l.pkg, content_id: cid },
    });
    const gameA = withCid(
      loc("pkg", "base", "game.pkg"),
      "EP0700-CUSA12345_00-GAME000000000000",
      50,
    );
    const odd = withCid(
      loc("pkg", "base", "unlock.pkg"),
      "EP0700-CUSA12345_00-UNLOCKKEY0000003",
      1,
    );
    const dlc = withCid(
      loc("pkg", "dlc", "dlc.pkg"),
      "EP0700-CUSA12345_00-SEASONPASS000001",
      2,
    );
    const g = game("CUSA12345", "Game", { locations: [gameA, odd, dlc] });
    expect(extraCopies(g)).toEqual([]);
    const again = withCid(
      loc("pkg", "base", "again.pkg"),
      "ep0700-cusa12345_00-game000000000000",
      40,
    );
    const rar = { ...loc("rar", undefined, "g.rar"), size_bytes: 30 };
    const g2 = game("CUSA12345", "Game", {
      locations: [gameA, odd, dlc, again, rar],
    });
    expect(extraCopies(g2).map((l) => l.path)).toEqual(["again.pkg", "g.rar"]);
  });

  it("never offers an update built as a whole package, nor a package not read (#1093)", () => {
    const cid = "UP8103-PPSA25063_00-0363341581108235";
    const at = (path: string, size: number, version: string, kind = "base") => ({
      ...loc("pkg", kind, path),
      size_bytes: size,
      pkg: { kind, content_id: cid, version },
    });
    const base = at("game.pkg", 4890, "01.000.300");
    const backport = at("backport/game-4xx.pkg", 238, "01.000.301");
    const unread = { ...loc("pkg", undefined, "dropped.pkg"), size_bytes: 9, pkg: { error: "could not be read" } };
    const g = game("PPSA25063", "Game", { locations: [base, backport, unread] });
    expect(extraCopies(g)).toEqual([]);
    // The same version again is extra ("1.0.300" is "01.000.300"); one that names no version
    // joins the version stored most.
    const again = at("again.pkg", 4000, "1.0.300");
    const noVer = at("nover.pkg", 10, "");
    const g2 = game("PPSA25063", "Game", { locations: [base, backport, unread, again, noVer] });
    expect(extraCopies(g2).map((l) => l.path)).toEqual(["again.pkg", "nover.pkg"]);
  });

  it("never offers a small archive kept beside the game (#1093)", () => {
    // "Game [PPSA38500]_ALL DLC_(v.01.002).zip" (5 MB) beside the game's 205 GB package
    const base = {
      ...loc("pkg", "base", "GTA/GTA [PPSA38500].pkg"),
      size_bytes: 205_000,
      pkg: { kind: "base", content_id: "EP1004-PPSA38500_00-GRANDTHEFTAUTO00", version: "01.002" },
    };
    const dlcZip = { ...loc("zip", undefined, "GTA/GTA[PPSA38500]_ALL DLC.zip"), size_bytes: 5 };
    expect(extraCopies(game("PPSA38500", "GTA", { locations: [base, dlcZip] }))).toEqual([]);
    // a packed copy of the game is one, and the smaller copy is the extra one
    const packed = { ...loc("7z", undefined, "GTA/GTA [PPSA38500].7z"), size_bytes: 180_000 };
    expect(
      extraCopies(game("PPSA38500", "GTA", { locations: [base, dlcZip, packed] })).map((l) => l.path),
    ).toEqual(["GTA/GTA [PPSA38500].7z"]);
  });
});
