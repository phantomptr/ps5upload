// The margins on a real page, against the browser's own gap: e2e/flex-gap.spec.ts.
import { describe, expect, it } from "vitest";
import { gapMargins, type GapLayout } from "./flexGap";

const row: GapLayout = { display: "flex", direction: "row", wrap: "nowrap", rtl: false, rowGap: 8, columnGap: 6 };

describe("gapMargins", () => {
  it("puts a row's gap before each item but the first, and a column's above", () => {
    expect(gapMargins(row, "c", ["a", "b"])).toEqual([["b", { marginLeft: 6 }]]);
    expect(gapMargins({ ...row, direction: "column" }, "c", ["a", "b"])).toEqual([["b", { marginTop: 8 }]]);
  });
  it("turns around in right-to-left text and in reversed rows, and back when both", () => {
    expect(gapMargins({ ...row, rtl: true }, "c", ["a", "b"])).toEqual([["b", { marginRight: 6 }]]);
    expect(gapMargins({ ...row, direction: "row-reverse" }, "c", ["a", "b"])).toEqual([["b", { marginRight: 6 }]]);
    expect(gapMargins({ ...row, direction: "row-reverse", rtl: true }, "c", ["a", "b"])).toEqual([["b", { marginLeft: 6 }]]);
  });
  it("spaces an icon from the bare text beside it", () => {
    expect(gapMargins(row, "c", ["icon", null])).toEqual([["icon", { marginRight: 6 }]]);
    expect(gapMargins(row, "c", [null, "icon"])).toEqual([["icon", { marginLeft: 6 }]]);
  });
  it("leaves an auto margin alone when the item beside it can take the gap", () => {
    const pushed = (item: string) => item === "pushed";
    expect(gapMargins(row, "c", ["a", "pushed"], pushed)).toEqual([["a", { marginRight: 6 }]]);
    expect(gapMargins(row, "c", [null, "pushed"], pushed)).toEqual([["pushed", { marginLeft: 6 }]]);
  });
  it("keeps wrapped lines at the edge and apart, and the container's own size", () => {
    expect(gapMargins({ ...row, wrap: "wrap" }, "c", ["a", "b"])).toEqual([
      ["a", { marginRight: 6 }],
      ["a", { marginTop: 4, marginBottom: 4 }],
      ["b", { marginTop: 4, marginBottom: 4 }],
      ["c", { marginTop: -4, marginBottom: -4 }],
    ]);
  });
  it("ends every wrapped line at the edge where the container can give the space back", () => {
    const wrap = { ...row, rowGap: 0, wrap: "wrap" };
    const both = [["a", { marginRight: 6 }], ["b", { marginRight: 6 }]];
    expect(gapMargins({ ...wrap, stretches: true }, "c", ["a", "b"])).toEqual([...both, ["c", { marginRight: -6 }]]);
    expect(gapMargins({ ...wrap, padding: { paddingRight: 8 } }, "c", ["a", "b"])).toEqual([...both, ["c", { paddingRight: -6 }]]);
    expect(gapMargins({ ...wrap, stretches: true }, "c", ["a", null])).toEqual([["a", { marginRight: 6 }]]);
  });
  it("takes the lines' space out of a container's padding before its margins", () => {
    const back = (paddingTop: number, paddingBottom: number) =>
      gapMargins({ ...row, wrap: "wrap", padding: { paddingTop, paddingBottom } }, "c", ["a", "b"]).pop();
    expect(back(12, 4)).toEqual(["c", { paddingTop: -4, paddingBottom: -4 }]);
    expect(back(1, 0)).toEqual(["c", { paddingTop: -1, marginTop: -3, marginBottom: -4 }]);
  });
  it("leaves grids alone, which have gap", () => {
    expect(gapMargins({ ...row, display: "grid" }, "c", ["a", "b"])).toEqual([]);
  });
});
