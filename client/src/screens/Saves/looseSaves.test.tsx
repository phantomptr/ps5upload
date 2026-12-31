import { describe, expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";

import type { LooseSave } from "../../api/saveBackup";
import { LooseList, type LooseFound } from "./LooseSaveFiles";
import { looseFor, looseGames, looseSearchRoot } from "./looseSaves";

const file = (path: string, title_id: string | null): LooseSave => ({
  path,
  images: ["sdimg_A"],
  size: 1024,
  title_id,
  user: null,
});
const known = file("/mnt/usb0/PPSA01234", "PPSA01234");
const unknown = file("/mnt/usb0/my save", null);

describe("save files outside a backup", () => {
  it("looks through a whole USB or M.2 drive, but not all of the internal storage", () => {
    expect(looseSearchRoot("/mnt/usb0/ps5upload/saves")).toBe("/mnt/usb0");
    expect(looseSearchRoot("/data/ps5upload/saves")).toBe("/data/ps5upload/saves");
  });

  it("shows a game's own files and those that name no game, never another game's", () => {
    expect(looseFor([known, unknown], "PPSA09999")).toEqual([unknown]);
    expect(looseFor([known, unknown], "PPSA01234")).toEqual([known, unknown]);
    expect(looseFor([known, unknown])).toHaveLength(2);
  });

  it("offers PS5 games only, by name", () => {
    const name = (id: string) => (id === "PPSA00002" ? "Alpha" : id);
    expect(looseGames(["PPSA00001", "CUSA00001", "ppsa00002", "PPSA00002", "x"], name)).toEqual([
      { value: "PPSA00002", label: "Alpha (PPSA00002)" },
      { value: "PPSA00001", label: "PPSA00001" },
    ]);
  });

  const render = (result: Partial<LooseFound>, chosen: Record<string, string> = {}) =>
    renderToStaticMarkup(
      <LooseList
        result={{ where: "drive", path: "/mnt/usb0", found: [], cut: false, ...result }}
        games={[{ value: "PPSA00002", label: "Alpha" }]}
        gameName={() => "Astro Bot"}
        chosen={chosen}
        onChoose={() => {}}
        onRestore={() => {}}
      />,
    );

  it("asks for the game when nothing says it, and restores nothing before it is said", () => {
    const html = render({ found: [unknown] });
    expect(html).toContain("Which game are these files from?");
    expect(html).toMatch(/<button[^>]*disabled=""[^>]*loose-restore|loose-restore[^>]*disabled=""/);
    const said = render({ found: [unknown] }, { [unknown.path]: "PPSA00002" });
    expect(said).not.toMatch(/<button[^>]*disabled=""/);
    const sure = render({ found: [known] });
    expect(sure).toContain("Astro Bot");
    expect(sure).not.toContain("Which game");
  });

  it("says when nothing was found, and when not everything was looked at", () => {
    expect(render({})).toContain("No PS5 save files (sdimg_…) found in /mnt/usb0.");
    expect(render({ cut: true })).toContain("Not every folder was looked at");
  });
});
