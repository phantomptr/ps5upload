import { describe, expect, it } from "vitest";
import { hasInstallable, planBulkInstall, withoutReadParts } from "./bulkPkgInstall";
import { isContainerPart, isFirstOfParts, isPartOf, namedAsLaterPart, partsErrorText, readAsContainer } from "./pkgParts";
import { splitPkgBytes } from "./splitPkgSize";

const f = (...names: string[]) => names.map((name) => ({ name }));

describe("a package in parts on the PS5 (#1317)", () => {
  it("only the first part of either layout is one, also when a part is missing", () => {
    expect(isFirstOfParts("Game.pkg", f("Game.pkg", "Game.pkg.0"))).toBe(true);
    expect(isFirstOfParts("Game_0.pkg", f("Game_0.pkg", "game_1.pkg"))).toBe(true);
    expect(isFirstOfParts("Game_00.pkg", f("Game_00.pkg", "Game_02.pkg"))).toBe(true);
    expect(isFirstOfParts("Game_1.pkg", f("Game_0.pkg", "Game_1.pkg", "Game_2.pkg"))).toBe(false);
    expect(isFirstOfParts("Game_0.pkg", f("Game_0.pkg", "Other_1.pkg"))).toBe(false);
    expect(isFirstOfParts("Game.pkg", f("Game.pkg", "Game.pkg.json", "Game_1.pkg"))).toBe(false);
    expect(isFirstOfParts("Game.zip", f("Game.zip", "Game.zip.0"))).toBe(false);
  });

  it("knows a set counted from .001 or .000, on its own name", () => {
    expect(isFirstOfParts("Game.pkg.001", f("Game.pkg.001", "Game.pkg.002"))).toBe(true);
    expect(isFirstOfParts("Game.PKG.001", f("Game.PKG.001"))).toBe(true);
    expect(isFirstOfParts("Game.pkg.000", f("Game.pkg.000", "Game.pkg.001"))).toBe(true);
    expect(isFirstOfParts("Game.pkg.001", f("Game.pkg.000", "Game.pkg.001"))).toBe(false);
    expect(isFirstOfParts("Game.pkg.002", f("Game.pkg.001", "Game.pkg.002"))).toBe(false);
    expect(isFirstOfParts("Game.rar.001", f("Game.rar.001", "Game.rar.002"))).toBe(false);
    // The joined package beside its parts is whole: they are not its parts.
    expect(isFirstOfParts("Game.pkg", f("Game.pkg", "Game.pkg.001", "Game.pkg.002"))).toBe(false);
  });

  it("installs a counted set once, with all its bytes", () => {
    const entries = [
      { name: "Game.pkg.001", kind: "file", size: 30 },
      { name: "Game.pkg.002", kind: "file", size: 30 },
      { name: "Game.pkg.003", kind: "file", size: 10 },
      { name: "Game.pkg", kind: "file", size: 70 },
    ];
    const plan = planBulkInstall(entries.map((e) => e.name), entries);
    expect(plan.pkgs).toEqual([
      { name: "Game.pkg.001", size: 70, parts: true },
      { name: "Game.pkg", size: 70 },
    ]);
    expect(plan.skipped.map((x) => x.reason)).toEqual(["split_part", "split_part"]);
    expect(splitPkgBytes("Game.pkg.002", 30, entries)).toBe(30);
    expect(hasInstallable(["Game.pkg.002"], entries)).toBe(false);
  });

  it("takes a _sc.pkg as the last part of the set it is beside (#1391)", () => {
    const entries = [
      { name: "Up_0.pkg", kind: "file", size: 40 },
      { name: "Up_1.pkg", kind: "file", size: 10 },
      { name: "Up_sc.pkg", kind: "file", size: 5 },
      { name: "Lone_sc.pkg", kind: "file", size: 7 },
    ];
    const plan = planBulkInstall(entries.map((e) => e.name), entries);
    expect(plan.pkgs).toEqual([
      { name: "Up_0.pkg", size: 55, parts: true },
      { name: "Up_sc.pkg", size: 5 },
      { name: "Lone_sc.pkg", size: 7 },
    ]);
    // Its name does not say whether it is a package of its own: once read, it is left out by name.
    expect(hasInstallable(["Up_sc.pkg"], entries)).toBe(true);
    const read = withoutReadParts(plan.pkgs, plan.skipped, new Set(["Up_sc.pkg"]));
    expect(read.pkgs.map((x) => x.name)).toEqual(["Up_0.pkg", "Lone_sc.pkg"]);
    expect(read.skipped.map((x) => x.name)).toEqual(["Up_1.pkg", "Up_sc.pkg"]);
    expect(readAsContainer("Up_sc.pkg", { platform: "ps5", authenticity: "unknown" })).toBe(true);
    expect(readAsContainer("Up_SC.pkg", { platform: "ps5" })).toBe(true);
    expect(readAsContainer("Up_sc.pkg", { platform: "ps5", authenticity: "retail" })).toBe(false);
    expect(readAsContainer("Up_sc.pkg", { platform: "ps4", authenticity: "unknown" })).toBe(false);
    expect(readAsContainer("Up.pkg", { platform: "ps5" })).toBe(false);
    expect(readAsContainer("Up_sc.pkg", null)).toBe(false);
    expect(isContainerPart("UP_SC.pkg", entries)).toBe(true);
    expect(isContainerPart("Lone_sc.pkg", entries)).toBe(false);
    expect(isContainerPart("Up_0.pkg", entries)).toBe(false);
    expect(isFirstOfParts("Up_0.pkg", f("Up_0.pkg", "Up_sc.pkg"))).toBe(true);
    expect(isFirstOfParts("Up_sc.pkg", f("Up_0.pkg", "Up_sc.pkg"))).toBe(false);
    expect(isFirstOfParts("Up.pkg", f("Up.pkg", "Up_sc.pkg"))).toBe(false);
  });

  it("names the part that is wrong, from a bare token or inside an engine error", () => {
    expect(partsErrorText("pkg_part_missing: Game_2.pkg")).toEqual({
      key: "cw_pkg_err_part_missing",
      vars: { file: "Game_2.pkg" },
    });
    expect(partsErrorText("payload rejected PKG_INSTALL(/mnt/usb0/a: b_0.pkg): pkg_part_size: a: b_1.pkg")).toEqual({
      key: "cw_pkg_err_part_size",
      vars: { file: "a: b_1.pkg" },
    });
    expect(partsErrorText("pkg_part_foreign: x_1.pkg")?.key).toBe("cw_pkg_err_part_foreign");
    expect(partsErrorText("pkg_install_parts_stopped")?.key).toBe("cw_pkg_err_parts_stopped");
    expect(partsErrorText("pkg_install_parts_no_space: 5")?.key).toBe("cw_pkg_err_parts_no_space");
    expect(partsErrorText("pkg_install_parts_unavailable: loader_unreachable")?.vars).toEqual({
      reason: "loader_unreachable",
    });
    expect(partsErrorText("pkg_install_stalled")).toBeNull();
  });
});

describe("later parts by name", () => {
  it.each([
    ["Game_1.pkg", true],
    ["Game_01.pkg", true],
    ["Game.pkg.0", true],
    ["Game.pkg.002", true],
    ["Game_0.pkg", false],
    ["Game.pkg.001", false],
    ["Game.pkg.000", false],
    ["Game.pkg", false],
    ["Game.zip", false],
  ])("%s: %s", (name, later) => expect(namedAsLaterPart(name)).toBe(later));

  it.each([
    ["/d/G_1.pkg", "/d/G_0.pkg", 2, true],
    ["C:\\d\\g_01.PKG", "C:\\d\\G_00.pkg", 3, true],
    ["/d/G.pkg.0", "/d/G.pkg", 2, true],
    ["/d/G.pkg.002", "/d/G.pkg.001", 2, true],
    ["/d/G_sc.pkg", "/d/G_0.pkg", 3, true],
    ["/d/H_sc.pkg", "/d/G_0.pkg", 3, false],
    ["/d/G_sc.pkg", "/d/G.pkg", 3, false],
    ["/d/G_2.pkg", "/d/G_0.pkg", 2, false],
    ["/e/G_1.pkg", "/d/G_0.pkg", 2, false],
    ["/d/H_1.pkg", "/d/G_0.pkg", 2, false],
    ["/d/G_0.pkg", "/d/G_0.pkg", 2, false],
    ["/d/G_1.pkg", "/d/G_0.pkg", 1, false],
    ["/d/G_2.pkg", "/d/G_1.pkg", 2, false],
  ])("%s with %s of %d: %s", (path, first, parts, yes) => expect(isPartOf(path, first, parts)).toBe(yes));
});
