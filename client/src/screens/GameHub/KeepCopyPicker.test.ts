import { describe, expect, it } from "vitest";

import type { CollectionLocation } from "../../api/collection";
import { othersOf } from "./KeepCopyPicker";

const copy = (path: string, type: string, size: number): CollectionLocation => ({
  root: "/r",
  container: "",
  name: path,
  type,
  path,
  absolute_path: `/r/${path}`,
  size_bytes: size,
  added_ts: 0,
});

describe("duplicate cleanup's picker (#1096)", () => {
  it("the picked copy stays, whatever its size; every other copy of the set goes", () => {
    const img = copy("game.exfat", "mount.exfat", 900);
    const pkg = copy("game.pkg", "pkg", 300);
    const folder = copy("GAME", "folder", 800);
    expect(othersOf([[img, folder, pkg]], [pkg])).toEqual([img, folder]);
  });

  it("one pick per release", () => {
    const a1 = copy("a1.pkg", "pkg", 10);
    const a2 = copy("a2.pkg", "pkg", 20);
    const b1 = copy("b1.pkg", "pkg", 30);
    const b2 = copy("b2.exfat", "mount.exfat", 40);
    expect(othersOf([[a2, a1], [b2, b1]], [a1, b2])).toEqual([a2, b1]);
  });
});
