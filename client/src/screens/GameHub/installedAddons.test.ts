import { describe, expect, it } from "vitest";

import type { InstalledPkgArtifact } from "../../api/ps5";
import type { CollectionLocation } from "../../api/collection";
import { addonLabel, installedAddons } from "./installedAddons";

const art = (
  p: Partial<InstalledPkgArtifact> & { path: string },
): InstalledPkgArtifact => ({
  kind: "dlc",
  size: 1_376_256,
  fingerprint: "",
  contentId: "",
  ...p,
});

const copy = (
  contentId: string,
  title: string,
  kind = "dlc",
): CollectionLocation => ({
  root: "/games",
  container: "Game",
  name: `${contentId}.pkg`,
  type: "pkg",
  path: `Game/${contentId}.pkg`,
  absolute_path: `/games/Game/${contentId}.pkg`,
  size_bytes: 1,
  added_ts: 0,
  pkg: { content_id: contentId, title, kind },
});

describe("the add-ons a console has installed for a game", () => {
  it("takes the label from the end of the content ID", () => {
    expect(addonLabel("UP0000-PPSA00001_00-SEASONPASS000001")).toBe(
      "SEASONPASS000001",
    );
    expect(addonLabel("")).toBe("");
  });

  it("lists only add-ons, by the name in their package header, sorted", () => {
    const rows = installedAddons([
      art({
        kind: "base",
        path: "/user/app/PPSA00001/app.pkg",
        contentId: "UP0000-PPSA00001_00-GAME000000000000",
      }),
      art({ kind: "patch", path: "/user/patch/PPSA00001/patch.pkg" }),
      art({
        path: "/user/addcont/PPSA00001/SKINPACK00000002/ac.pkg",
        contentId: "UP0000-PPSA00001_00-SKINPACK00000002",
        title: "Skin Pack",
      }),
      art({
        path: "/user/addcont/PPSA00001/ARENAMODE0000001/ac.pkg",
        contentId: "UP0000-PPSA00001_00-ARENAMODE0000001",
        title: "Arena Mode",
      }),
    ]);
    expect(rows.map((r) => [r.name, r.label, r.drive])).toEqual([
      ["Arena Mode", "ARENAMODE0000001", ""],
      ["Skin Pack", "SKINPACK00000002", ""],
    ]);
  });

  it("names an add-on whose header was unreadable from the collection, else by its label", () => {
    const rows = installedAddons(
      [
        art({
          path: "/user/addcont/PPSA00001/SEASONPASS000001/ac.pkg",
          contentId: "UP0000-PPSA00001_00-SEASONPASS000001",
        }),
        art({ path: "/user/addcont/PPSA00001/NOCOPY0000000001/ac.pkg" }),
      ],
      [
        copy("UP0000-PPSA00001_00-seasonpass000001", "Season Pass"),
        copy("UP0000-PPSA00001_00-NOCOPY0000000001", "Base", "base"),
      ],
    );
    expect(rows.map((r) => [r.name, r.label])).toEqual([
      ["NOCOPY0000000001", "NOCOPY0000000001"],
      ["Season Pass", "SEASONPASS000001"],
    ]);
  });

  it("keeps the drive of an add-on on an extended drive, and lists one row per add-on per drive", () => {
    const rows = installedAddons([
      art({
        path: "/mnt/ext1/user/addcont/PPSA00001/SKINPACK00000002/ac.pkg",
        title: "Skin Pack",
      }),
      art({
        path: "/mnt/ext1/user/addcont/PPSA00001/SKINPACK00000002/sub/ac.pkg",
        title: "Skin Pack",
      }),
      art({
        path: "/user/addcont/PPSA00001/SKINPACK00000002/ac.pkg",
        title: "Skin Pack",
      }),
    ]);
    expect(rows.map((r) => r.drive).sort()).toEqual(["", "/mnt/ext1"]);
  });
});
