import { describe, expect, it } from "vitest";

import type { InstalledTitle, LibraryEntry, Volume } from "../../api/ps5";
import type { Translator } from "../../state/lang";
import { linkRegistered } from "../../state/library";
import { driveWords, folderOf, gameLocations } from "./whereStored";

const ID = "PPSA01234";
const PKG = `/mnt/ext1/user/app/${ID}/app.pkg`;
const entry = (path: string, kind: "game" | "image", titleId: string | null = kind === "game" ? ID : null) =>
  ({ path, kind, titleId, name: path.split("/").pop(), size: 1 }) as unknown as LibraryEntry;
const app = (source = "", imageBacked = false) =>
  ({ titleId: ID, titleName: "Astro", source, imageBacked }) as InstalledTitle;
const slot = (entries: LibraryEntry[], a = app(), volumes: { path: string; source_image?: string }[] = []) => ({
  entries,
  pendingMounts: new Map<string, string>(),
  ...linkRegistered([a], volumes),
});

describe("gameLocations", () => {
  it("shows an installed package at its real path", () => {
    expect(gameLocations(app(), slot([]), { pkg: PKG })).toEqual({
      places: [{ kind: "package", path: PKG }],
      unknown: false,
    });
  });

  it("shows the package and every folder of the game, each once, and no other game's", () => {
    const a = app("/data/homebrew/Astro/");
    const entries = [
      entry("/data/homebrew/Astro", "game"),
      entry("/mnt/usb0/homebrew/Astro", "game"),
      entry("/mnt/usb0/homebrew/Other", "game", "PPSA09999"),
    ];
    expect(gameLocations(a, slot(entries, a), { pkg: PKG }).places.map((p) => p.path)).toEqual([
      PKG,
      "/data/homebrew/Astro",
      "/mnt/usb0/homebrew/Astro",
    ]);
  });

  it("shows the image, not the folder it is mounted at", () => {
    const mount = "/mnt/ps5upload/astro";
    const image = "/mnt/ext1/games/astro.exfat";
    const a = app(mount, true);
    const s = slot([entry(image, "image"), entry(mount, "game")], a, [{ path: mount, source_image: image }]);
    expect(gameLocations(a, s, {})).toEqual({ places: [{ kind: "image", path: image }], unknown: false });
  });

  it("finds the image behind a ShadowMount+ mount by its name", () => {
    const a = app("/mnt/shadowmnt/astro_ca51a0d7", true);
    const s = slot([entry("/mnt/usb1/homebrew/astro.exfat", "image")], a);
    expect(gameLocations(a, s, {})).toEqual({
      places: [{ kind: "image", path: "/mnt/usb1/homebrew/astro.exfat" }],
      unknown: false,
    });
  });

  it("never shows a mount point as the place: an image that was not found is unknown", () => {
    const a = app("/mnt/shadowmnt/astro_ca51a0d7", true);
    const folder = entry("/data/homebrew/Astro", "game");
    expect(gameLocations(a, slot([], a), {})).toEqual({ places: [], unknown: true });
    expect(gameLocations(a, slot([folder], a), {})).toEqual({
      places: [{ kind: "folder", path: folder.path }],
      unknown: true,
    });
  });

  it("is unknown when no package was found, and shows what Kraken Mount mounts", () => {
    expect(gameLocations(app(), slot([]), {})).toEqual({ places: [], unknown: true });
    expect(gameLocations(app(), slot([]), { kraken: "/mnt/usb0/homebrew/a.pkg" })).toEqual({
      places: [{ kind: "package", path: "/mnt/usb0/homebrew/a.pkg" }],
      unknown: false,
    });
  });
});

describe("driveWords", () => {
  const tr = ((_k: string, vars: Record<string, string> | undefined, en: string) =>
    en.replace("{path}", vars?.path ?? "")) as unknown as Translator;
  it("names each kind of drive", () => {
    expect(driveWords(`/user/app/${ID}/app.pkg`, [], tr)).toBe("Internal storage");
    expect(driveWords("/data/homebrew/A", [], tr)).toBe("Internal storage");
    expect(driveWords(PKG, [], tr)).toBe("M.2 drive");
    expect(driveWords("/mnt/ext0/user/app/x/app.pkg", [], tr)).toBe("USB extended storage");
    expect(driveWords("/mnt/usb0/A", [], tr)).toBe("USB drive (/mnt/usb0)");
  });
  it("puts the user's own name for the drive first", () => {
    expect(driveWords(PKG, [{ path: "/mnt/ext1", drive_name: "Games SSD" } as Volume], tr)).toBe(
      "Games SSD · M.2 drive",
    );
  });
  it("says nothing for a path on no known drive", () => {
    expect(driveWords("/mnt/shadowmnt/a_ca51a0d7", [], tr)).toBeNull();
  });
});

describe("folderOf", () => {
  it("opens the game's folder, or the one holding its file", () => {
    expect(folderOf({ kind: "folder", path: "/data/homebrew/A" })).toBe("/data/homebrew/A");
    expect(folderOf({ kind: "package", path: PKG })).toBe(`/mnt/ext1/user/app/${ID}`);
    expect(folderOf({ kind: "image", path: "/mnt/usb0/a.exfat" })).toBe("/mnt/usb0");
  });
});
