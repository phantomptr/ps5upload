import { describe, expect, it } from "vitest";

import type { SaveEntry } from "../../api/ps5";
import { comparableName, convertTargets } from "./convertTargets";

const save = (title_id: string, user_id = 1, kind: SaveEntry["kind"] = "ps4") =>
  ({ title_id, user_id, path: `/p/${title_id}`, size: 1, mtime: 1, kind }) as SaveEntry;

const names: Record<string, string> = {
  CUSA01234: "Space Game",
  CUSA05678: "Space Game™",
  CUSA00001: "Another Game",
};

describe("convertTargets", () => {
  it("offers the same user's other PS4 saves, the same game first", () => {
    const from = save("CUSA01234");
    const saves = [from, save("CUSA00001"), save("CUSA05678"), save("CUSA05678", 2), save("PPSA01234", 1, "ps5")];
    const got = convertTargets(saves, from, (id) => names[id] ?? null);
    expect(got.map((t) => [t.save.title_id, t.sameGame])).toEqual([
      ["CUSA05678", true],
      ["CUSA00001", false],
    ]);
  });

  it("compares names without case, marks or punctuation", () => {
    expect(comparableName("Space Game™")).toBe(comparableName("SPACE GAME"));
    expect(comparableName("Space Game")).not.toBe(comparableName("Space Game 2"));
  });
});
