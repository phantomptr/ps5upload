import { describe, expect, it } from "vitest";
import type { CheatMod } from "../../api/ps5";
import { lockedOff, versionLocks } from "./versionLock";

const mod = (over: Partial<CheatMod>): CheatMod => ({ index: 0, name: "A", desc: "", type: "checkbox", on: false, ...over });

describe("version-locked cheat files (#1175)", () => {
  it("lists each made-for / game pair once", () => {
    const mods = [
      mod({ index: 0, version_locked: true, made_for: "01.004.000", game_version: "01.005.000" }),
      mod({ index: 1, version_locked: true, made_for: "01.004.000", game_version: "01.005.000" }),
      mod({ index: 2, version_locked: true, made_for: "", game_version: "" }),
      mod({ index: 3 }),
    ];
    expect(versionLocks(mods)).toEqual([
      { made: "01.004.000", have: "01.005.000" },
      { made: "?", have: "?" },
    ]);
  });

  it("a file without the lock is as before", () => {
    expect(versionLocks([mod({}), mod({ other_version: true })])).toEqual([]);
    expect(lockedOff(mod({}))).toBe(false);
  });

  it("a locked cheat cannot go on, but one that is on can go off", () => {
    expect(lockedOff(mod({ version_locked: true }))).toBe(true);
    expect(lockedOff(mod({ version_locked: true, on: true }))).toBe(false);
  });
});
