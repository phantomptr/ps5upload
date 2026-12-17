import { describe, expect, it } from "vitest";
import {
  categoryName,
  formatAge,
  formatSince,
  importKindLabel,
  loadSearchPrefs,
  importStatusTone,
  parentDir,
  parseCategoryIds,
  PLAYSTATION_CATEGORIES,
  parseMinSeeders,
  parseWatchFolders,
  joinWatchFolders,
  releaseKey,
  saveSearchPrefs,
  sortReleases,
} from "./prowlarrView";
import type { ProwlarrRelease } from "../../api/prowlarr";

function release(over: Partial<ProwlarrRelease>): ProwlarrRelease {
  return {
    guid: "g",
    title: "Title",
    indexer_id: 1,
    indexer: "Indexer",
    size: 100,
    seeders: 1,
    leechers: 0,
    publish_date: "2026-12-01T00:00:00Z",
    protocol: "torrent",
    categories: [],
    info_url: null,
    ...over,
  };
}

describe("PlayStation category choice", () => {
  it("covers Console, Console/PS3 and Console/PS4 together", () => {
    expect(PLAYSTATION_CATEGORIES).toEqual([1080, 1180]);
  });
});

describe("categoryName", () => {
  it("takes the first named category", () => {
    expect(
      categoryName([
        { id: 100018, name: "" },
        { id: 1080, name: "Console/PS3" },
      ]),
    ).toBe("Console/PS3");
  });
  it("falls back to the first id and then to empty", () => {
    expect(categoryName([{ id: 100018, name: "" }])).toBe("#100018");
    expect(categoryName([])).toBe("");
  });
});

describe("sortReleases", () => {
  const a = release({ guid: "a", title: "Alpha", seeders: 5, size: 50, indexer: "B", publish_date: "2026-12-01T00:00:00Z" });
  const b = release({ guid: "b", title: "Bravo", seeders: 20, size: 10, indexer: "A", publish_date: "2026-12-03T00:00:00Z" });
  const c = release({ guid: "c", title: "Charlie", seeders: null, size: 100, indexer: "A", publish_date: null });
  const all = [a, b, c];

  it("does not change the array it is given", () => {
    const before = [...all];
    sortReleases(all, "seeders");
    expect(all).toEqual(before);
  });
  it("sorts by seeders, missing seeders last", () => {
    expect(sortReleases(all, "seeders").map((r) => r.guid)).toEqual(["b", "a", "c"]);
  });
  it("sorts by size, date, title and indexer", () => {
    expect(sortReleases(all, "size").map((r) => r.guid)).toEqual(["c", "a", "b"]);
    expect(sortReleases(all, "date").map((r) => r.guid)).toEqual(["b", "a", "c"]);
    expect(sortReleases(all, "title").map((r) => r.guid)).toEqual(["a", "b", "c"]);
    expect(sortReleases(all, "indexer").map((r) => r.guid)).toEqual(["b", "c", "a"]);
  });
});

describe("formatAge", () => {
  const now = Date.parse("2026-12-17T12:00:00Z");
  it("shows minutes, hours, days and years", () => {
    expect(formatAge("2026-12-17T11:35:00Z", now)).toBe("25m");
    expect(formatAge("2026-12-17T07:00:00Z", now)).toBe("5h");
    expect(formatAge("2026-12-14T12:00:00Z", now)).toBe("3d");
    expect(formatAge("2024-12-17T12:00:00Z", now)).toBe("2y");
  });
  it("is empty for missing or unreadable dates, and never negative", () => {
    expect(formatAge(null, now)).toBe("");
    expect(formatAge("not a date", now)).toBe("");
    expect(formatAge("2027-01-01T00:00:00Z", now)).toBe("1m");
  });
});

describe("labels and parsing", () => {
  it("tones import statuses", () => {
    expect(importStatusTone("done")).toBe("good");
    expect(importStatusTone("failed")).toBe("bad");
    expect(importStatusTone("queued")).toBe("accent");
    expect(importStatusTone("ready")).toBe("warn");
    expect(importStatusTone("ignored")).toBe("neutral");
  });
  it("labels import kinds", () => {
    expect(importKindLabel("pkg")).toBe("PKG");
    expect(importKindLabel("archive")).toBe("Archive");
    expect(importKindLabel("other")).toBe("File");
    expect(importKindLabel("folder")).toBe("Folder");
  });
  it("reads minimum seeders", () => {
    expect(parseMinSeeders("")).toBe(0);
    expect(parseMinSeeders(" 12 ")).toBe(12);
    expect(parseMinSeeders("5000")).toBe(1000);
    expect(parseMinSeeders("-1")).toBeNull();
    expect(parseMinSeeders("many")).toBeNull();
    expect(parseMinSeeders("1.5")).toBeNull();
  });
  it("keys a release by indexer and guid", () => {
    expect(releaseKey({ indexer_id: 2, guid: "abc" })).toBe("2:abc");
  });
});

describe("remembered search choices", () => {
  it("round-trips valid choices", () => {
    const prefs = {
      categories: [1080, 1180],
      indexers: [2, 3],
      customCategories: [100018],
      sort: "date" as const,
    };
    expect(loadSearchPrefs(saveSearchPrefs(prefs))).toEqual(prefs);
  });
  it("falls back to the console categories for missing or broken input", () => {
    const defaults = {
      categories: [1080, 1180],
      indexers: [],
      customCategories: [],
      sort: "date",
    };
    expect(loadSearchPrefs(null)).toEqual(defaults);
    expect(loadSearchPrefs("{not json")).toEqual(defaults);
    expect(loadSearchPrefs("42")).toEqual(defaults);
  });
  it("keeps an empty category list the user chose on purpose", () => {
    expect(
      loadSearchPrefs(
        JSON.stringify({ categories: [], indexers: [], customCategories: [], sort: "seeders" }),
      ),
    ).toEqual({ categories: [], indexers: [], customCategories: [], sort: "seeders" });
  });
  it("drops the old console-root category and unknown choices", () => {
    expect(
      loadSearchPrefs(
        JSON.stringify({
          categories: [1000, 2000, "x", 1000],
          indexers: [2, 2, -1, "a"],
          sort: "sideways",
        }),
      ),
    ).toEqual({ categories: [], indexers: [2], customCategories: [], sort: "date" });
  });
});

describe("custom category ids", () => {
  it("reads comma- or space-separated positive ids", () => {
    expect(parseCategoryIds("100018, 1080 4050,100018")).toEqual([100018, 4050]);
  });
  it("leaves the preset ids to their chips and ignores junk", () => {
    expect(parseCategoryIds("1000, 2000, abc, -5, 0, 3.5")).toEqual([1000, 2000]);
    expect(parseCategoryIds("")).toEqual([]);
  });
});

describe("time since and folders", () => {
  const now = Date.parse("2026-12-17T12:00:00Z");
  it("says just now, then minutes, hours and days", () => {
    expect(formatSince(now - 20_000, now)).toBe("just now");
    expect(formatSince(now - 12 * 60_000, now)).toBe("12m");
    expect(formatSince(now - 3 * 3_600_000, now)).toBe("3h");
    expect(formatSince(now - 2 * 86_400_000, now)).toBe("2d");
  });
  it("finds the folder that holds a path", () => {
    expect(parentDir("/storage/downloads/torrents/game.pkg")).toBe("/storage/downloads/torrents");
    expect(parentDir("/storage/downloads/torrents/")).toBe("/storage/downloads");
    expect(parentDir("game.pkg")).toBe("");
    expect(parentDir("/game.pkg")).toBe("/");
    expect(parentDir("C:\\Games\\game.pkg")).toBe("C:\\Games");
  });
});

describe("watch folders", () => {
  it("parses lines, trims and drops duplicates", () => {
    expect(parseWatchFolders(" /a \n\n/b\r\n/a ")).toEqual(["/a", "/b"]);
    expect(joinWatchFolders(["/a", " /b ", "/a", ""])).toBe("/a\n/b");
  });
});
