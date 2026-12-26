import { describe, expect, it } from "vitest";

import type { HomebrewApp } from "../api/homebrew";
import { homebrewMatches, shelfFallback, shelves } from "./homebrewList";

const app = (id: string, over: Partial<HomebrewApp>): HomebrewApp => ({ id, name: id, ...over });
const apps = [
  app("PPSA00001", { name: "Pokédex", category: "utilities", updated: "2026-01-01", description: "A list" }),
  app("PPSA00002", { name: "Player", category: "music", updated: "2026-12-01", description: "Plays lists", author: "Ann" }),
  app("PPSA00003", { name: "List maker", category: "utilities", updated: "2025-01-01" }),
];
const ids = (q: string, shelf: string | null = null) => homebrewMatches(apps, q, shelf).map((a) => a.id);

describe("the homebrew list", () => {
  it("shows everything, the newest first, without a search", () => {
    expect(ids("")).toEqual(["PPSA00002", "PPSA00001", "PPSA00003"]);
  });

  it("puts a match in the name before one in the description", () => {
    expect(ids("list")).toEqual(["PPSA00003", "PPSA00002", "PPSA00001"]);
  });

  it("finds without accents, by author, by title ID, and needs every word", () => {
    expect(ids("pokedex")).toEqual(["PPSA00001"]);
    expect(ids("ann")).toEqual(["PPSA00002"]);
    expect(ids("ppsa00003")).toEqual(["PPSA00003"]);
    expect(ids("ann pokedex")).toEqual([]);
  });

  it("keeps to the chosen shelf; the fullest shelf comes first", () => {
    expect(ids("list", "music")).toEqual(["PPSA00002"]);
    expect(shelves(apps)).toEqual(["utilities", "music"]);
    expect(shelfFallback("retro-tools")).toBe("Retro tools");
  });
});
