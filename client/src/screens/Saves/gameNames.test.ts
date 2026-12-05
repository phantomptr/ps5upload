import { describe, expect, it } from "vitest";

import type { InstalledTitle } from "../../api/ps5";
import { consoleNames, saveGameName, saveGameNameNow, saveGames } from "./gameNames";

const title = (titleId: string, titleName: string): InstalledTitle => ({
  titleId,
  titleName,
  origin: "pkg",
  imageBacked: false,
  source: "",
  system: false,
});

describe("Save Data game names", () => {
  const names = consoleNames([
    title("PPSA01650", "Quiet Ocean"),
    // app.db had no name: appsInstalled puts the id in its place.
    title("PPSA00001", "PPSA00001"),
  ]);

  it("uses the name the console gives the game, as Games does", () => {
    expect(saveGameName("PPSA01650", names)).toBe("Quiet Ocean");
    expect(saveGameName("ppsa01650", names, "Online name")).toBe("Quiet Ocean");
  });

  it("names a backup folder after its game", () => {
    expect(saveGameName("PPSA01650.bak", names)).toBe("Quiet Ocean");
  });

  it("falls back to the online name, then to nothing (the caller shows the id)", () => {
    expect(names.has("PPSA00001")).toBe(false);
    expect(saveGameName("PPSA00001", names, "Online name")).toBe("Online name");
    expect(saveGameName("PPSA00001", names, "  ")).toBeNull();
    expect(saveGameName("PPSA00001", consoleNames(null))).toBeNull();
  });

  it("names a notification's game like the prompt, else its title ID", async () => {
    const names = new Map([["PPSA00002", "Console name"]]);
    const online = async (id: string) => (id === "PPSA00001" ? { title: "Online name" } : null);
    expect(await saveGameNameNow("PPSA00001", names, online)).toBe("Online name");
    expect(await saveGameNameNow("PPSA00002", names, online)).toBe("Console name");
    expect(await saveGameNameNow("PPSA00003", names, online)).toBe("PPSA00003");
    const down = async () => {
      throw new Error("offline");
    };
    expect(await saveGameNameNow("PPSA00003", names, down)).toBe("PPSA00003");
  });

  it("names a save folder another edition shares after the installed game (#1119)", () => {
    const asia = { ...title("PPSA27500", "Pirate Warriors"), saveTitleId: "PPSA27499" };
    const titles = [asia, title("PPSA01650", "Quiet Ocean")];
    const n = consoleNames(titles);
    expect(saveGameName("PPSA27499", n)).toBe("Pirate Warriors");
    expect(saveGameName("PPSA27499.bak", n)).toBe("Pirate Warriors");
    expect(saveGames(titles).get("PPSA27499")).toBe("PPSA27500");
    // the edition whose own ID the folder is, when installed, keeps it
    const both = [...titles, title("PPSA27499", "Pirate Warriors (EU)")];
    expect(saveGameName("PPSA27499", consoleNames(both))).toBe("Pirate Warriors (EU)");
    expect(saveGames(both).has("PPSA27499")).toBe(false);
    // two editions sharing one folder: one entry, the first one listed
    const two = [asia, { ...title("PPSA27501", "Pirate Warriors JP"), saveTitleId: "PPSA27499" }];
    expect(saveGames(two).get("PPSA27499")).toBe("PPSA27500");
  });
});
