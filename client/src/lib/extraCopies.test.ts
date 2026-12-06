import { describe, expect, it } from "vitest";

import type { CollectionLocation } from "../api/collection";
import { duplicateSets, identicalCopies } from "./extraCopies";

const CID = "UP9000-PPSA01650_00-ASTROBOT00000000";

function copy(path: string, type: string, size: number): CollectionLocation {
  return {
    root: "/r",
    container: "",
    name: path,
    type,
    path,
    absolute_path: `/r/${path}`,
    size_bytes: size,
    added_ts: 0,
    pkg: { kind: "base", content_id: CID, version: "01.000.000" },
  };
}

const hashes = (m: Record<string, string>) => (l: CollectionLocation) =>
  m[l.path] ?? null;

describe("duplicate cleanup: keep one by itself only for identical copies (#1096)", () => {
  it("identical copies (same kind, size and hash) may keep one by itself", () => {
    const a = copy("a.pkg", "pkg", 500);
    const b = copy("b.pkg", "pkg", 500);
    expect(identicalCopies([a, b], hashes({ "a.pkg": "ABC1", "b.pkg": "abc1" }))).toBe(true);
  });

  it("a package and a bigger game image: the user picks", () => {
    const pkg = copy("game.pkg", "pkg", 300);
    const img = copy("game.exfat", "mount.exfat", 900);
    expect(identicalCopies([img, pkg], hashes({ "game.pkg": "x", "game.exfat": "x" }))).toBe(false);
  });

  it("two sizes, or two hashes: the user picks", () => {
    const a = copy("a.pkg", "pkg", 500);
    const b = copy("b.pkg", "pkg", 400);
    expect(identicalCopies([a, b], hashes({ "a.pkg": "x", "b.pkg": "x" }))).toBe(false);
    const c = copy("c.pkg", "pkg", 500);
    expect(identicalCopies([a, c], hashes({ "a.pkg": "x", "c.pkg": "y" }))).toBe(false);
  });

  it("same kind and size but no hash known: the user picks", () => {
    const a = copy("a.pkg", "pkg", 500);
    const b = copy("b.pkg", "pkg", 500);
    expect(identicalCopies([a, b])).toBe(false);
    expect(identicalCopies([a, b], hashes({ "a.pkg": "x" }))).toBe(false);
  });

  it("lists each release with more than one copy, largest first", () => {
    const sets = duplicateSets({
      locations: [
        copy("small.pkg", "pkg", 300),
        copy("big.exfat", "mount.exfat", 900),
        { ...copy("patch.pkg", "pkg", 50), pkg: { kind: "patch", content_id: CID } },
      ],
    });
    expect(sets.map((s) => s.map((l) => l.path))).toEqual([["big.exfat", "small.pkg"]]);
    expect(duplicateSets({ locations: [copy("one.pkg", "pkg", 1)] })).toEqual([]);
  });
});
