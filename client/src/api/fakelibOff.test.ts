import { beforeEach, describe, expect, it, vi } from "vitest";

const files = new Map<string, string>();
const writes: Array<{ path: string; text: string }> = [];
let readFails = false;
const dirs = new Set<string>();
const failing = new Set<string>();

vi.mock("./ps5", () => ({
  fsPathPresent: vi.fn(async (_addr: string, path: string) => {
    if (failing.has(path)) throw new Error("busy");
    return files.has(path) || dirs.has(path);
  }),
  fsReadPreview: vi.fn(async (_addr: string, path: string) => {
    if (readFails) throw new Error("timeout");
    const text = files.get(path) ?? "";
    return { size: text.length, base64: btoa(text) };
  }),
  fsWriteText: vi.fn(async (_addr: string, path: string, text: string) => {
    writes.push({ path, text });
    files.set(path, text);
    return { ok: true };
  }),
}));

import {
  FAKELIB_CRASH_PATH,
  FAKELIB_OFF_PATH,
  FAKELIB_ON_PATH,
  FAKELIB_SEEN_PATH,
  fakelibCandidates,
  fakelibChoiceOf,
  hasFakelibFolder,
  parseTitleList,
  readFakelibLists,
  setFakelibChoice,
  withTitleListed,
} from "./fakelibOff";

describe("title lists the helper reads (#1064)", () => {
  it("reads ids the way the helper does", () => {
    expect(parseTitleList("PPSA38500\r\n  cusa00900 # a note\n# PPSA11111\n\nPPSA38500\n")).toEqual([
      "PPSA38500",
      "CUSA00900",
    ]);
    expect(parseTitleList("")).toEqual([]);
  });

  it("adds and removes one id, keeping the rest", () => {
    expect(withTitleListed("", "ppsa38500", true)).toBe("PPSA38500\n");
    expect(withTitleListed("CUSA00900", "PPSA38500", true)).toBe("CUSA00900\nPPSA38500\n");
    expect(withTitleListed("PPSA38500\n", "PPSA38500", true)).toBeNull();
    expect(withTitleListed("# mine\nPPSA38500 # crashed\nCUSA00900\n", "PPSA38500", false)).toBe(
      "# mine\nCUSA00900\n",
    );
    expect(withTitleListed("CUSA00900\n", "PPSA38500", false)).toBeNull();
  });
});

describe("the switch on the console", () => {
  beforeEach(() => {
    files.clear();
    writes.length = 0;
    readFails = false;
    dirs.clear();
    failing.clear();
  });

  it("finds a fakelib folder without starting the game", async () => {
    expect(fakelibCandidates("ppsa38500", "/mnt/ext0/games/Game/")).toEqual([
      "/system_ex/app/PPSA38500/fakelib",
      "/user/app/PPSA38500/fakelib",
      "/mnt/ext0/games/Game/fakelib",
    ]);
    expect(fakelibCandidates("PPSA38500", null)).toHaveLength(2);
    expect(await hasFakelibFolder("10.0.0.2:9114", "PPSA38500")).toBe(false);
    // An installed package: its contents are mounted under /system_ex/app.
    dirs.add("/system_ex/app/PPSA38500/fakelib");
    expect(await hasFakelibFolder("10.0.0.2:9114", "PPSA38500")).toBe(true);
    // A folder game: found in the folder it was registered from, even when another place fails.
    dirs.clear();
    dirs.add("/data/games/Game/fakelib");
    failing.add("/system_ex/app/PPSA38500/fakelib");
    expect(await hasFakelibFolder("10.0.0.2:9114", "PPSA38500", "/data/games/Game")).toBe(true);
  });

  it("reads every list; missing files name nobody", async () => {
    files.set(FAKELIB_SEEN_PATH, "PPSA38500\n");
    files.set(FAKELIB_CRASH_PATH, "PPSA38500 # 1764000000\n");
    expect(await readFakelibLists("10.0.0.2:9114")).toEqual({
      off: [],
      on: [],
      seen: ["PPSA38500"],
      crashed: ["PPSA38500"],
    });
  });

  it("reads the setting the way the helper does: off wins over on", () => {
    expect(fakelibChoiceOf({ off: [], on: [] }, "PPSA38500")).toBe("default");
    expect(fakelibChoiceOf({ off: ["PPSA38500"], on: [] }, "ppsa38500")).toBe("off");
    expect(fakelibChoiceOf({ off: [], on: ["PPSA38500"] }, "PPSA38500")).toBe("on");
    expect(fakelibChoiceOf({ off: ["PPSA38500"], on: ["PPSA38500"] }, "PPSA38500")).toBe("off");
  });

  it("sets each of the three settings, keeping the off list as older helpers read it", async () => {
    const addr = "10.0.0.2:9114";
    await setFakelibChoice(addr, "PPSA38500", "off");
    expect(files.get(FAKELIB_OFF_PATH)).toBe("PPSA38500\n");
    expect(files.has(FAKELIB_ON_PATH)).toBe(false);
    await setFakelibChoice(addr, "PPSA38500", "off");
    expect(writes).toHaveLength(1);
    await setFakelibChoice(addr, "PPSA38500", "on");
    expect(files.get(FAKELIB_ON_PATH)).toBe("PPSA38500\n");
    expect(files.get(FAKELIB_OFF_PATH)).toBe("");
    await setFakelibChoice(addr, "PPSA38500", "default");
    expect(files.get(FAKELIB_ON_PATH)).toBe("");
    expect(files.get(FAKELIB_OFF_PATH)).toBe("");
  });

  it("never passes through a setting that was not picked", async () => {
    const addr = "10.0.0.2:9114";
    files.set(FAKELIB_OFF_PATH, "PPSA38500\n");
    await setFakelibChoice(addr, "PPSA38500", "on");
    // The on list was written first: while both named the game, off still won.
    expect(writes.map((w) => w.path)).toEqual([FAKELIB_ON_PATH, FAKELIB_OFF_PATH]);
    writes.length = 0;
    await setFakelibChoice(addr, "PPSA38500", "off");
    expect(writes.map((w) => w.path)).toEqual([FAKELIB_OFF_PATH, FAKELIB_ON_PATH]);
  });

  it("takes the game's crash note out once a setting is picked, and only its own", async () => {
    files.set(FAKELIB_CRASH_PATH, "CUSA00900 # 1700000000\nPPSA38500 # 1764000000\n");
    await setFakelibChoice("10.0.0.2:9114", "PPSA38500", "off");
    expect(files.get(FAKELIB_CRASH_PATH)).toBe("CUSA00900 # 1700000000\n");
  });

  it("never replaces a list it could not read", async () => {
    files.set(FAKELIB_OFF_PATH, "CUSA00900\n");
    readFails = true;
    await expect(setFakelibChoice("10.0.0.2:9114", "PPSA38500", "off")).rejects.toThrow("timeout");
    expect(writes).toHaveLength(0);
  });

  it("shows the switch with an older helper's lists when the new ones cannot be read", async () => {
    files.set(FAKELIB_OFF_PATH, "PPSA38500\n");
    failing.add(FAKELIB_ON_PATH);
    failing.add(FAKELIB_CRASH_PATH);
    expect(await readFakelibLists("10.0.0.2:9114")).toEqual({ off: ["PPSA38500"], on: [], seen: [], crashed: [] });
  });
});
