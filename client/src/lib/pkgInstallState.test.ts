import { describe, expect, it } from "vitest";
import { kindOfCategory, pkgInstallState, titleFromConsoleEntry, type TitleOnConsole } from "./pkgInstallState";

const cid = (label: string) => `UP1018-PPSA16833_00-${label}`;
const on: TitleOnConsole = { installed: true, version: "01.010.000", dlcLabels: ["LEGOBATMANCP0001"] };
const off: TitleOnConsole = { installed: false, version: null, dlcLabels: [] };

describe("pkgInstallState", () => {
  it("a base package is installed whatever version the console runs", () => {
    expect(pkgInstallState({ kind: "base", version: "01.000.000" }, on)).toBe("installed");
    expect(pkgInstallState({ kind: "base" }, off)).toBe("missing");
  });

  it("an update is installed, older or missing by its version", () => {
    expect(pkgInstallState({ kind: "patch", version: "1.10.0" }, on)).toBe("installed");
    expect(pkgInstallState({ kind: "patch", version: "01.005.000" }, on)).toBe("older");
    expect(pkgInstallState({ kind: "patch", version: "01.020.000" }, on)).toBe("missing");
    expect(pkgInstallState({ kind: "patch", version: "" }, on)).toBe("unknown");
    expect(pkgInstallState({ kind: "patch", version: "01.020.000" }, { ...on, version: null })).toBe("unknown");
    expect(pkgInstallState({ kind: "patch", version: "01.020.000" }, off)).toBe("missing");
  });

  it("an add-on is installed when its label is among the console's", () => {
    expect(pkgInstallState({ kind: "dlc", contentId: cid("legobatmancp0001") }, on)).toBe("installed");
    expect(pkgInstallState({ kind: "dlc", contentId: cid("LEGOBATMANCP0002") }, on)).toBe("missing");
    expect(pkgInstallState({ kind: "dlc", contentId: cid("LEGOBATMANCP0002") }, { ...on, dlcLabels: null })).toBe("unknown");
    expect(pkgInstallState({ kind: "dlc", contentId: "" }, on)).toBe("unknown");
  });

  it("says nothing without a console read or a known kind", () => {
    expect(pkgInstallState({ kind: "base" }, null)).toBe("unknown");
    expect(pkgInstallState({ kind: "base" }, { ...on, installed: null })).toBe("unknown");
    expect(pkgInstallState({ kind: "" }, on)).toBe("unknown");
  });
});

describe("kindOfCategory", () => {
  it("maps PARAM.SFO categories", () => {
    expect(["gd", "GP", "ac", "", undefined].map(kindOfCategory)).toEqual(["base", "patch", "dlc", "", ""]);
  });
});

describe("titleFromConsoleEntry", () => {
  it("takes the collection's add-ons the engine does not list as missing as installed", () => {
    const t = titleFromConsoleEntry(
      { installed: true, version: "01.010.000", dlc_missing: [{ content_id: cid("LEGOBATMANCP0002") }] },
      [{ content_id: cid("LEGOBATMANCP0001") }, { content_id: cid("LEGOBATMANCP0002") }],
    );
    expect(t).toEqual({ installed: true, version: "01.010.000", dlcLabels: ["LEGOBATMANCP0001"] });
    expect(titleFromConsoleEntry(undefined, [])).toBeNull();
  });
});
