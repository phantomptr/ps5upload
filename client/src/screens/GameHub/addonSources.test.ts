import { describe, expect, it } from "vitest";
import type { CollectionLocation } from "../../api/collection";
import type { ExternalPkg, PkgConsoleMetadata } from "../../api/ps5";
import type { PkgEntry } from "../../state/pkgLibrary";
import {
  addonRows,
  contentIdOf,
  foundPackages,
  sourceKinds,
  sourceRequest,
  updateRows,
} from "./addonSources";
import type { InstalledAddon } from "./installedAddons";

const TID = "PPSA16833";
const cid = (label: string) => `UP1018-${TID}_00-${label}`;

function usb(label: string, extra: Partial<ExternalPkg> = {}): ExternalPkg {
  return {
    path: `/mnt/usb1/homebrew/DLC/${cid(label)}.pkg`,
    drive: "/mnt/usb1",
    name: `${cid(label)}.pkg`,
    size: 1386378,
    contentId: "",
    titleId: TID,
    platform: "ps5",
    ...extra,
  };
}

function copy(label: string, kind: string, version = "01.000.000"): CollectionLocation {
  return {
    root: "/files",
    container: "",
    name: `${cid(label)}.pkg`,
    type: "pkg",
    path: `DLC/${cid(label)}.pkg`,
    absolute_path: `/files/DLC/${cid(label)}.pkg`,
    size_bytes: 1386378,
    added_ts: 0,
    pkg: { title_id: TID, content_id: cid(label), kind, version, title: `Copy ${label}`, complete: true },
  };
}

function lib(label: string, category: string, appVer = "01.000.000"): PkgEntry {
  return {
    name: `${label}.pkg`,
    path: `/user/data/ps5upload/pkg_library/${label}.pkg`,
    size: 100,
    contentId: cid(label),
    titleId: TID,
    category,
    appVer,
    status: "idle",
  } as PkgEntry;
}

function inst(label: string, name: string): InstalledAddon {
  return {
    label,
    name,
    contentId: cid(label),
    size: 1,
    path: `/user/addcont/${TID}/${label}/ac.pkg`,
    drive: "",
  };
}

describe("sourceRequest", () => {
  // The request each kind's Install queues (GamePackages' `install`): the row finds its install
  // in the queue by it, so a different shape leaves the row on Install while it installs.
  it("is the request the install of each kind of file queues", () => {
    const found = foundPackages(TID, {
      external: [usb("DLCA")],
      library: [lib("DLCB", "ac")],
      copies: [copy("DLCC", "dlc")],
    });
    const by = (kind: string) => found.find((f) => f.source.kind === kind)!.source;
    expect(sourceRequest(by("console"))).toEqual({ via: "external", pkg: usb("DLCA") });
    expect(sourceRequest(by("library"))).toEqual({
      via: "library",
      path: "/user/data/ps5upload/pkg_library/DLCB.pkg",
    });
    // installOffers streams the offer's path: the collection copy's absolute path.
    expect(sourceRequest(by("computer"))).toEqual({
      via: "stream",
      source: `/files/DLC/${cid("DLCC")}.pkg`,
    });
  });
});

describe("contentIdOf", () => {
  it("takes the header's, else the one in the file name", () => {
    expect(contentIdOf("x.pkg", "EP0001-CUSA00001_00-ABCDEFGHIJKLMNOP")).toBe(
      "EP0001-CUSA00001_00-ABCDEFGHIJKLMNOP",
    );
    expect(contentIdOf("up1018-ppsa16833_00-legobatmancp0001.pkg")).toBe(cid("LEGOBATMANCP0001"));
    expect(contentIdOf("Resident Evil 4.pkg")).toBe("");
  });
});

describe("addonRows", () => {
  it("merges one add-on found in three places into one row, nearest copy first", () => {
    const meta: Record<string, PkgConsoleMetadata> = {
      [usb("LEGOBATMANCP0001").path]: {
        contentId: cid("LEGOBATMANCP0001"),
        title: "Arkham Trilogy Pack",
        titleId: TID,
        category: "ac",
        appVer: "01.000.000",
        platform: "ps5",
        fingerprint: "",
      },
    };
    const found = foundPackages(TID, {
      external: [usb("LEGOBATMANCP0001")],
      meta,
      library: [lib("LEGOBATMANCP0001", "ac")],
      copies: [copy("LEGOBATMANCP0001", "dlc")],
    });
    const { installed, missing } = addonRows([inst("LEGOBATMANCP0001", "Arkham Trilogy Pack")], found);
    expect(missing).toEqual([]);
    expect(installed).toHaveLength(1);
    expect(installed[0].sources.map((s) => s.kind)).toEqual(["console", "library", "computer"]);
    expect(sourceKinds(installed[0].sources)).toEqual(["console", "library", "computer"]);
  });

  it("lists an add-on only a file has as not installed, named from that file", () => {
    const { installed, missing } = addonRows([], foundPackages(TID, { copies: [copy("LEGOBATMANCP0004", "dlc")] }));
    expect(installed).toEqual([]);
    expect(missing.map((r) => [r.label, r.name])).toEqual([["LEGOBATMANCP0004", "Copy LEGOBATMANCP0004"]]);
  });

  it("keeps a USB file whose header is not read yet on the row the console already has", () => {
    const found = foundPackages(TID, { external: [usb("LEGOBATMANVM0000")] });
    const { installed, missing } = addonRows([inst("LEGOBATMANVM0000", "Mayhem Mode")], found);
    expect(missing).toEqual([]);
    expect(installed[0].sources.map((s) => s.path)).toEqual([usb("LEGOBATMANVM0000").path]);
  });

  it("does not take an unread file of an unknown add-on, nor another game's, nor an update", () => {
    const found = foundPackages(TID, {
      external: [usb("LEGOBATMANXX0000"), usb("OTHER0000000000A", { titleId: "PPSA00001" })],
      copies: [copy("LEGOBATMANUPDATE", "patch")],
    });
    expect(addonRows([], found)).toEqual({ installed: [], missing: [] });
  });

  it("puts the newer of two versions first", () => {
    const found = foundPackages(TID, {
      library: [lib("LEGOBATMANCP0002", "ac", "01.000.000")],
      copies: [copy("LEGOBATMANCP0002", "dlc", "01.010.000")],
    });
    const row = addonRows([], found).missing[0];
    expect(row.sources.map((s) => [s.kind, s.version])).toEqual([
      ["computer", "01.010.000"],
      ["library", "01.000.000"],
    ]);
  });
});

describe("updateRows", () => {
  it("marks each update package against the version the console has", () => {
    const found = foundPackages(TID, {
      library: [lib("PATCHA", "gp", "01.010.000")],
      copies: [copy("PATCHB", "patch", "1.10.0"), copy("PATCHC", "patch", "01.020.000"), copy("PATCHD", "patch", "01.005.000")],
    });
    const rows = updateRows(found, "01.010.000");
    expect(rows.map((r) => [r.version, r.state, r.sources.length])).toEqual([
      ["01.020.000", "newer", 1],
      ["01.010.000", "installed", 2],
      ["01.005.000", "older", 1],
    ]);
  });

  it("says nothing about a version it cannot compare", () => {
    const rows = updateRows(foundPackages(TID, { copies: [copy("PATCHB", "patch", "01.020.000")] }), null);
    expect(rows.map((r) => r.state)).toEqual(["unknown"]);
  });
});
