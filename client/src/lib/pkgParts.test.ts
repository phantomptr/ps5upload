import { describe, expect, it } from "vitest";
import { isFirstOfParts, partsErrorText } from "./pkgParts";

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
