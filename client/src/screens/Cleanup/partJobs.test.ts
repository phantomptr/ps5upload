import { describe, expect, it } from "vitest";

import type { CleanupItem } from "../../api/cleanup";
import type { InstalledTitle } from "../../api/ps5";
import { gameJob, partJob, updateAgain, whereToRemove, type GameRow, type PartsContext } from "./partJobs";

const ID = "PPSA00001";
const pkg = { titleId: ID, titleName: "A", origin: "pkg", imageBacked: false, source: "", system: false } as InstalledTitle;
const folder = { ...pkg, origin: "registered", source: "/data/homebrew/A" } as InstalledTitle;
const base = { kind: "base" as const, path: `/user/app/${ID}/app.pkg`, size: 90, fingerprint: "", contentId: "" };
const dlc = { ...base, kind: "dlc" as const, path: `/user/addcont/${ID}/PACK/ac.pkg`, size: 5, contentId: `UP0-${ID}_00-PACK` };
const row = (title: InstalledTitle | null, over: Partial<GameRow> = {}): GameRow => ({
  titleId: ID,
  name: "A",
  title,
  parts: { game: { bytes: 90 }, update: { bytes: 7 }, addons: { bytes: 5 }, saves: { bytes: 1 }, screenshots: { bytes: 2 } },
  files: [base, dlc],
  ...over,
});
const item = (over: Partial<CleanupItem> = {}) =>
  ({ id: 3, cat: "A", title_id: ID, path: `/user/patch/${ID}`, action: "sony", state: "update_installed", bytes: 7, alloc_bytes: 7, ...over }) as CleanupItem;
const ctx = (over: Partial<PartsContext> = {}): PartsContext => ({
  scan: { id: 7, items: [item()] },
  canAddons: true,
  kraken: new Set(),
  userFiles: { saves: [], screenshots: [{ path: `/user/av_contents/photo/NPXS40087/${ID}/0/a.jxr`, size: 2 }], clips: [] },
  ...over,
});
const keepsNothing = () => false;

describe("which parts can be ticked", () => {
  it("only those with a call of their own; a save never", () => {
    const r = row(pkg);
    for (const k of ["game", "update", "addons", "screenshots"] as const) expect(whereToRemove(r, k, ctx()), k).toBe("tick");
    expect(whereToRemove(r, "saves", ctx())).toBe("saves");
  });

  it("nothing on a guess: not while the scan runs, the helper is asked or the mounter is read", () => {
    expect(whereToRemove(row(pkg), "update", ctx({ scan: null }))).toBe("wait");
    expect(whereToRemove(row(pkg), "addons", ctx({ canAddons: null }))).toBe("wait");
    expect(whereToRemove(row(pkg), "game", ctx({ kraken: null }))).toBe("wait");
  });

  it("where the PS5 or the game's page has to do it", () => {
    expect(whereToRemove(row(pkg), "addons", ctx({ canAddons: false }))).toBe("ps5");
    expect(whereToRemove(row(pkg), "update", ctx({ scan: { id: 7, items: [item({ action: "none" })] } }))).toBe("ps5");
    expect(whereToRemove(row(pkg), "game", ctx({ kraken: new Set([ID]) }))).toBe("page");
    expect(whereToRemove(row({ ...folder, source: "/mnt/shadowmnt/A_12345678" }), "game", ctx())).toBe("page");
    expect(whereToRemove(row(folder), "game", ctx())).toBe("tick");
  });
});

describe("what removing the game means", () => {
  it("a package: uninstalled; a folder: uninstalled and deleted, as the engine named it", () => {
    expect(gameJob(row(pkg), null, keepsNothing)?.job).toMatchObject({ bytes: 90, action: { do: "uninstall" } });
    const g = gameJob(row(folder), { offer: true, kind: "folder", path: "/data/homebrew/A", bytes: 40 }, keepsNothing);
    expect(g).toMatchObject({ job: { bytes: 40, action: { deleteSource: "/data/homebrew/A" } }, path: { goes: "/data/homebrew/A" } });
  });

  it("both (#1416): the package goes, and the folder is said to stay", () => {
    const g = gameJob(row(folder), { offer: false, reason: "package_installed" }, keepsNothing);
    expect(g?.job).toMatchObject({ bytes: 90, action: { do: "uninstall" } });
    expect(g?.job.action).not.toHaveProperty("deleteSource");
    expect(g?.path).toEqual({ stays: "/data/homebrew/A" });
  });

  it("left to its page when the engine won't delete the files, or a mounter uses them", () => {
    for (const reason of ["shared_folder", "unsafe_path", "unreadable"]) expect(gameJob(row(folder), { offer: false, reason }, keepsNothing), reason).toBeNull();
    expect(gameJob(row(folder), { offer: true, kind: "folder", path: "/data/homebrew/A" }, () => true)).toBeNull();
  });
});

describe("the other parts", () => {
  it("name exactly what goes", () => {
    expect(partJob(row(pkg), "update", ctx())?.action).toEqual({ do: "update", scanId: 7, items: [{ id: 3, path: `/user/patch/${ID}` }] });
    expect(partJob(row(pkg), "addons", ctx())?.action).toEqual({ do: "addons", addons: [{ label: "PACK", name: "PACK" }] });
    expect(partJob(row(pkg), "screenshots", ctx())?.action).toMatchObject({ do: "captures", paths: [expect.stringContaining("a.jxr")] });
    expect(partJob(row(pkg), "clips", ctx())).toBeNull();
  });

  it("an update tried again is found in the new scan by its path; gone from it, it is done", () => {
    const job = partJob(row(pkg), "update", ctx())!;
    expect(updateAgain(job, { id: 8, items: [item({ id: 11 }), item({ id: 12, path: "/other" })] })?.action).toEqual({
      do: "update", scanId: 8, items: [{ id: 11, path: `/user/patch/${ID}` }],
    });
    expect(updateAgain(job, { id: 8, items: [] })).toBeNull();
  });
});
