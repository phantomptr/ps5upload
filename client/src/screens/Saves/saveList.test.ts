import { describe, expect, it } from "vitest";

import type { SaveEntry } from "../../api/ps5";
import type { SyncStatus } from "../../api/saveSync";
import { foldText, groupSyncRows, matchesQuery, searchSaves, sortSaves, syncGroup } from "./saveList";

const save = (title_id: string, over: Partial<SaveEntry> = {}): SaveEntry => ({
  title_id,
  user_id: 1,
  path: `/user/home/1/savedata_prospero/${title_id}`,
  size: 1000,
  mtime: 100,
  kind: "ps5",
  ...over,
});

const NAMES: Record<string, string> = {
  CUSA10872: "Shadow of the Tomb Raider",
  CUSA01433: "Rocket League®",
  PPSA01342: "Pokémon Lookalike",
};
const nameOf = (id: string) => NAMES[id] ?? null;

describe("foldText", () => {
  it("drops case, accents, trademark signs and punctuation", () => {
    expect(foldText("Rocket League®")).toBe("rocket league");
    expect(foldText("Pokémon: Lookalike!")).toBe("pokemon lookalike");
    expect(foldText("  ")).toBe("");
  });
});

describe("matchesQuery", () => {
  it("needs every word somewhere in the fields", () => {
    expect(matchesQuery(["Shadow of the Tomb Raider", "CUSA10872"], "tomb raid")).toBe(true);
    expect(matchesQuery(["Shadow of the Tomb Raider", "CUSA10872"], "tomb league")).toBe(false);
  });

  it("finds a title ID by its start, in any case", () => {
    expect(matchesQuery([null, "PPSA01342"], "ppsa013")).toBe(true);
  });

  it("finds a name without its accents or trademark sign", () => {
    expect(matchesQuery(["Pokémon Lookalike"], "pokemon")).toBe(true);
    expect(matchesQuery(["Rocket League®"], "rocket league")).toBe(true);
  });

  it("matches everything when the query is empty or only spaces", () => {
    expect(matchesQuery(["anything"], "")).toBe(true);
    expect(matchesQuery([], "   ")).toBe(true);
  });
});

describe("searchSaves", () => {
  const saves = [save("CUSA10872"), save("CUSA01433", { user_id: 2 }), save("sce_backup")];
  const who = (e: SaveEntry) => (e.user_id === 2 ? "dschanaX" : "guest");

  it("searches the game name, the title ID and whose save it is", () => {
    expect(searchSaves(saves, "raider", nameOf, who).map((s) => s.title_id)).toEqual(["CUSA10872"]);
    expect(searchSaves(saves, "cusa014", nameOf, who).map((s) => s.title_id)).toEqual(["CUSA01433"]);
    expect(searchSaves(saves, "dschana", nameOf, who).map((s) => s.title_id)).toEqual(["CUSA01433"]);
    expect(searchSaves(saves, "sce backup", nameOf, who).map((s) => s.title_id)).toEqual(["sce_backup"]);
  });

  it("returns every save, as a copy, for an empty query", () => {
    const out = searchSaves(saves, "", nameOf, who);
    expect(out).toEqual(saves);
    expect(out).not.toBe(saves);
  });
});

describe("sortSaves", () => {
  const saves = [
    save("CUSA01433", { mtime: 50, size: 5 }),
    save("sce_backup", { mtime: 300, size: 1 }),
    save("CUSA10872", { mtime: 200, size: 900 }),
    save("PPSA01342", { mtime: 200, size: 10 }),
  ];
  const ids = (xs: SaveEntry[]) => xs.map((s) => s.title_id);

  it("recent: last changed first, ties by name", () => {
    expect(ids(sortSaves(saves, "recent", nameOf))).toEqual(["sce_backup", "PPSA01342", "CUSA10872", "CUSA01433"]);
  });

  it("name: by the game's name, the folders nothing names last", () => {
    expect(ids(sortSaves(saves, "name", nameOf))).toEqual(["PPSA01342", "CUSA01433", "CUSA10872", "sce_backup"]);
  });

  it("size: largest first", () => {
    expect(ids(sortSaves(saves, "size", nameOf))).toEqual(["CUSA10872", "PPSA01342", "CUSA01433", "sce_backup"]);
  });

  it("keeps two users' saves of one game in a fixed order", () => {
    const a = save("CUSA10872", { user_id: 1, path: "/a" });
    const b = save("CUSA10872", { user_id: 2, path: "/b" });
    expect(sortSaves([b, a], "name", nameOf)).toEqual([a, b]);
    expect(sortSaves([a, b], "name", nameOf)).toEqual([a, b]);
  });

  it("does not change the list it is given", () => {
    const before = [...saves];
    sortSaves(saves, "size", nameOf);
    expect(saves).toEqual(before);
  });
});

describe("sync groups", () => {
  const row = (key: string, status: SyncStatus) => ({ key, status });

  it("puts changes first, first copies next, the rest last", () => {
    expect(syncGroup("both_changed")).toBe("needs_you");
    expect(syncGroup("a_newer")).toBe("needs_you");
    expect(syncGroup("first_time")).toBe("not_synced");
    expect(syncGroup("only_on_b")).toBe("not_synced");
    expect(syncGroup("in_step")).toBe("settled");
    expect(syncGroup("excluded")).toBe("settled");
    expect(syncGroup("unavailable")).toBe("settled");
  });

  it("keeps each group's order", () => {
    const rows = [row("1", "a_newer"), row("2", "first_time"), row("3", "in_step"), row("4", "both_changed")];
    const g = groupSyncRows(rows);
    expect(g.needs_you.map((r) => r.key)).toEqual(["1", "4"]);
    expect(g.not_synced.map((r) => r.key)).toEqual(["2"]);
    expect(g.settled.map((r) => r.key)).toEqual(["3"]);
  });

  it("a game kept in step that is newer on one side waits for the engine, not the user", () => {
    const rows = [row("kept", "a_newer"), row("hand", "b_newer"), row("both", "both_changed")];
    const g = groupSyncRows(rows, (r) => (r.key === "hand" ? null : "waiting"));
    expect(g.needs_you.map((r) => r.key)).toEqual(["hand", "both"]);
    expect(g.settled.map((r) => r.key)).toEqual(["kept"]);
  });

  it("a conflict in keeping in step needs the user, even while the game runs", () => {
    // Seen on a real pair: the game running on one PS5 makes the row "unavailable", and its
    // keeping in step still waits for the user to pick a side.
    const rows = [row("running", "unavailable"), row("calm", "unavailable"), row("first", "first_time")];
    const g = groupSyncRows(rows, (r) => (r.key === "running" || r.key === "first" ? "conflict" : "in_step"));
    expect(g.needs_you.map((r) => r.key)).toEqual(["running", "first"]);
    expect(g.settled.map((r) => r.key)).toEqual(["calm"]);
  });
});
