import { describe, expect, it } from "vitest";

import { CATALOG_KEYS } from "../../lib/payloadCatalogText";
import { CATALOG_GROUPS, groupCatalog } from "./catalogGroups";

describe("the catalogue's groups", () => {
  it("place every payload once", () => {
    const placed = CATALOG_GROUPS.flatMap((g) => g.ids);
    expect(new Set(placed).size).toBe(placed.length);
    expect([...placed].sort()).toEqual(Object.keys(CATALOG_KEYS).sort());
  });

  it("keep the loading order, drop empty groups and put unknown ones last", () => {
    const got = groupCatalog(["new-one", "nanodns", "elfldr", "hush"].map((id) => ({ id })));
    expect(got.map((g) => [g.id, g.items.map((p) => p.id)])).toEqual([
      ["start", ["elfldr", "nanodns"]],
      ["online", ["hush"]],
      ["other", ["new-one"]],
    ]);
    expect(groupCatalog([])).toEqual([]);
  });
});
