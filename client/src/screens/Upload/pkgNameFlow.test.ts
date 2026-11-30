import { describe, expect, it, vi } from "vitest";

import type { PkgNames, PkgRenamed } from "../../api/pkgName";
import {
  createNameFlow,
  eachChanges,
  eachOffered,
  eachRoom,
  languageLabel,
  nameRoom,
  saveBlocked,
  storedLen,
} from "./pkgNameFlow";

const names = (over: Partial<PkgNames> = {}): PkgNames => ({
  platform: "ps5",
  content_id: "UP0000-PPSA01234_00-TESTGAME00000000",
  name: "A Game-example.invalid",
  entries: [{ key: "en-US", name: "A Game-example.invalid" }],
  other_names: 0,
  refusal: null,
  max_bytes: 127,
  ...over,
});

const renamed = (name: string, changed = 1): PkgRenamed => ({
  platform: "ps5",
  previous: "A Game-example.invalid",
  name,
  changed,
  written_bytes: 2000,
});

describe("the Name on the PS5 field", () => {
  it("reads a picked package's name into the field", async () => {
    const read = vi.fn().mockResolvedValue(names());
    const flow = createNameFlow({ read, set: vi.fn() });
    const seen: boolean[] = [];
    flow.subscribe(() => seen.push(flow.get().loading));
    await flow.load("/games/a.pkg");
    expect(read).toHaveBeenCalledWith("/games/a.pkg");
    expect(flow.get()).toMatchObject({ path: "/games/a.pkg", value: "A Game-example.invalid", loading: false });
    expect(seen).toEqual([true, false]);
    // The same name is nothing to change; another one is.
    expect(saveBlocked(flow.get())).toBe("same");
    flow.setValue("   ");
    expect(saveBlocked(flow.get())).toBe("empty");
    flow.setValue(" A Game ");
    expect(saveBlocked(flow.get())).toBeNull();
    // No package: back to nothing.
    await flow.load(null);
    expect(flow.get()).toMatchObject({ path: null, names: null, value: "" });
  });

  it("changes the name, reads the package again and says it was renamed", async () => {
    const read = vi
      .fn()
      .mockResolvedValueOnce(names({ other_names: 2 }))
      .mockResolvedValueOnce(names({ name: "A Game", entries: [{ key: "en-US", name: "A Game" }] }));
    const set = vi.fn().mockResolvedValue(renamed("A Game", 3));
    const onRenamed = vi.fn();
    const flow = createNameFlow({ read, set, renamed: onRenamed });
    await flow.load("/games/a.pkg");
    flow.setValue("  A Game ");
    flow.setAllLanguages(true);
    const saving: boolean[] = [];
    flow.subscribe(() => saving.push(flow.get().saving));
    await flow.save();
    expect(set).toHaveBeenCalledWith("/games/a.pkg", "A Game", true);
    expect(saving[0]).toBe(true);
    expect(flow.get()).toMatchObject({
      saving: false,
      value: "A Game",
      allLanguages: false,
      saved: { changed: 3 },
      error: null,
    });
    expect(flow.get().names?.name).toBe("A Game");
    expect(onRenamed).toHaveBeenCalledWith("/games/a.pkg");
    expect(saveBlocked(flow.get())).toBe("same");
  });

  it("every language can be asked for with the name unchanged", async () => {
    const flow = createNameFlow({ read: vi.fn().mockResolvedValue(names({ other_names: 3 })), set: vi.fn() });
    await flow.load("/games/a.pkg");
    expect(saveBlocked(flow.get())).toBe("same");
    flow.setAllLanguages(true);
    expect(saveBlocked(flow.get())).toBeNull();
  });

  it("keeps what was typed and gives the reason when the engine refuses", async () => {
    const set = vi.fn().mockRejectedValue(new Error("a PS5 is installing from this package"));
    const onRenamed = vi.fn();
    const flow = createNameFlow({ read: vi.fn().mockResolvedValue(names()), set, renamed: onRenamed });
    await flow.load("/games/a.pkg");
    flow.setValue("A Game");
    await flow.save();
    expect(flow.get()).toMatchObject({
      saving: false,
      value: "A Game",
      saved: null,
      error: { during: "save", reason: "a PS5 is installing from this package" },
    });
    expect(onRenamed).not.toHaveBeenCalled();
    // Typing again clears the reason.
    flow.setValue("A Game 2");
    expect(flow.get().error).toBeNull();
  });

  it("never asks to rename a package that refuses, or with nothing to change", async () => {
    const set = vi.fn();
    const refused = names({ refusal: { code: "retail", reason: "this is an official package" } });
    const flow = createNameFlow({ read: vi.fn().mockResolvedValue(refused), set });
    await flow.load("/games/official.pkg");
    flow.setValue("Another");
    expect(saveBlocked(flow.get())).toBe("refused");
    await flow.save();
    expect(set).not.toHaveBeenCalled();
  });

  it("counts the name in bytes against the package's own room, and never sends one that is too long", async () => {
    const set = vi.fn();
    const read = vi.fn().mockResolvedValue(
      names({ other_names: 2, room: { default_name: 30, all_languages: 12 } }),
    );
    const flow = createNameFlow({ read, set });
    await flow.load("/games/a.pkg");
    // The name it has: 22 bytes of the 30 that fit.
    expect(nameRoom(flow.get())).toEqual({ limit: 30, used: 22, left: 8 });
    // Thirty letters fit; one more does not.
    flow.setValue("x".repeat(30));
    expect(nameRoom(flow.get())?.left).toBe(0);
    expect(saveBlocked(flow.get())).toBeNull();
    flow.setValue("x".repeat(31));
    expect(nameRoom(flow.get())?.left).toBe(-1);
    expect(saveBlocked(flow.get())).toBe("too_long");
    // Bytes, not letters: eleven Japanese letters are 33 bytes.
    flow.setValue("テ".repeat(11));
    expect(nameRoom(flow.get())).toEqual({ limit: 30, used: 33, left: -3 });
    expect(saveBlocked(flow.get())).toBe("too_long");
    await flow.save();
    expect(set).not.toHaveBeenCalled();
    // Spaces around the name are not stored, so they are not counted.
    flow.setValue("  " + "x".repeat(30) + "  ");
    expect(saveBlocked(flow.get())).toBeNull();
    // Every language has less room in this package.
    flow.setValue("A longer name");
    expect(saveBlocked(flow.get())).toBeNull();
    flow.setAllLanguages(true);
    expect(nameRoom(flow.get())).toEqual({ limit: 12, used: 13, left: -1 });
    expect(saveBlocked(flow.get())).toBe("too_long");
  });

  it("without a room from the engine, the overall limit is the room", async () => {
    const flow = createNameFlow({ read: vi.fn().mockResolvedValue(names()), set: vi.fn() });
    await flow.load("/games/a.pkg");
    flow.setValue("é".repeat(63));
    expect(nameRoom(flow.get())).toEqual({ limit: 127, used: 126, left: 1 });
    expect(saveBlocked(flow.get())).toBeNull();
    flow.setValue("é".repeat(64));
    expect(saveBlocked(flow.get())).toBe("too_long");
    // A room larger than the overall limit does not raise it.
    const big = createNameFlow({
      read: vi.fn().mockResolvedValue(names({ room: { default_name: 500, all_languages: 500 } })),
      set: vi.fn(),
    });
    await big.load("/games/a.pkg");
    expect(nameRoom(big.get())?.limit).toBe(127);
    // A package that refuses has no room to show.
    const refused = createNameFlow({
      read: vi.fn().mockResolvedValue(names({ refusal: { code: "retail", reason: "official" } })),
      set: vi.fn(),
    });
    await refused.load("/games/a.pkg");
    expect(nameRoom(refused.get())).toBeNull();
  });

  it("a name that could not be read leaves no field", async () => {
    const flow = createNameFlow({
      read: vi.fn().mockRejectedValue(new Error("this is not a PS4 or PS5 package")),
      set: vi.fn(),
    });
    await flow.load("/games/x.pkg");
    expect(flow.get()).toMatchObject({ names: null, loading: false, error: { during: "read" } });
    expect(saveBlocked(flow.get())).toBe("busy");
  });

  it("drops the answer for a package picked before", async () => {
    let first: (n: PkgNames) => void = () => {};
    const read = vi
      .fn()
      .mockImplementationOnce(() => new Promise<PkgNames>((resolve) => (first = resolve)))
      .mockResolvedValueOnce(names({ name: "Second" }));
    const flow = createNameFlow({ read, set: vi.fn() });
    const slow = flow.load("/games/first.pkg");
    await flow.load("/games/second.pkg");
    first(names({ name: "First" }));
    await slow;
    expect(flow.get()).toMatchObject({ path: "/games/second.pkg", value: "Second" });
  });
});

describe("Per language (#1024)", () => {
  const three = (over: Partial<PkgNames> = {}) =>
    names({
      name: "Game",
      entries: [
        { key: "en-US", name: "Game" },
        { key: "ja-JP", name: "ゲーム" },
        { key: "zh-Hant", name: "遊戲" },
      ],
      other_names: 2,
      room: {
        default_name: 20,
        all_languages: 10,
        // The zh-Hant name is stored escaped: 12 bytes for 2 characters.
        shared: 40,
        languages: [
          { key: "en-US", used: 4, max: 20 },
          { key: "ja-JP", used: 9, max: 127 },
          { key: "zh-Hant", used: 12, max: 127 },
        ],
      },
      ...over,
    });

  it("counts stored bytes as the engine does", () => {
    expect(storedLen("ps5", "Game")).toBe(4);
    expect(storedLen("ps5", 'A "B" \\ C')).toBe(9 + 3);
    expect(storedLen("ps4", 'A "B"')).toBe(5);
    expect(storedLen("ps5", "ゲーム")).toBe(9);
  });

  it("is offered only for a package with several names, from an engine that says their room", () => {
    expect(eachOffered(three())).toBe(true);
    expect(eachOffered(names())).toBe(false);
    expect(eachOffered(three({ room: { default_name: 20, all_languages: 10 } }))).toBe(false);
    expect(eachOffered(three({ refusal: { code: "retail", reason: "" } }))).toBe(false);
    expect(eachOffered(null)).toBe(false);
  });

  it("fills each field, counts the shared room live and sends only what changed", async () => {
    const read = vi
      .fn()
      .mockResolvedValueOnce(three())
      .mockResolvedValueOnce(
        three({
          entries: [
            { key: "en-US", name: "Game" },
            { key: "ja-JP", name: "ゲームタイトル" },
            { key: "zh-Hant", name: "遊戲" },
          ],
        }),
      );
    const setEach = vi.fn().mockResolvedValue(renamed("Game", 1));
    const set = vi.fn();
    const flow = createNameFlow({ read, set, setEach });
    await flow.load("/games/a.pkg");
    expect(flow.get().each).toEqual({ "en-US": "Game", "ja-JP": "ゲーム", "zh-Hant": "遊戲" });
    flow.setMode("each");
    // Nothing changed yet: the names take what they take now.
    expect(eachRoom(flow.get())).toEqual({ shared: 40, used: 25, left: 15, over: [] });
    expect(saveBlocked(flow.get())).toBe("same");

    flow.setEachValue("ja-JP", " ゲームタイトル ");
    expect(eachRoom(flow.get())?.left).toBe(40 - (4 + 21 + 12));
    expect(eachChanges(flow.get())).toEqual({ "ja-JP": "ゲームタイトル" });
    expect(saveBlocked(flow.get())).toBeNull();

    // Past the shared room: Save is off; back within it: on.
    flow.setEachValue("en-US", "Game!!!!");
    expect(eachRoom(flow.get())?.left).toBe(-1);
    expect(saveBlocked(flow.get())).toBe("too_long");
    flow.setEachValue("en-US", "Game");

    // A field left empty is no name.
    flow.setEachValue("zh-Hant", "  ");
    expect(saveBlocked(flow.get())).toBe("empty");
    flow.setEachValue("zh-Hant", "遊戲");

    await flow.save();
    expect(set).not.toHaveBeenCalled();
    expect(setEach).toHaveBeenCalledWith("/games/a.pkg", { "ja-JP": "ゲームタイトル" });
    expect(flow.get()).toMatchObject({ mode: "each", saving: false, saved: { changed: 1 } });
    expect(flow.get().each["ja-JP"]).toBe("ゲームタイトル");
    expect(saveBlocked(flow.get())).toBe("same");
  });

  it("a name too long on its own is said for its language", async () => {
    const flow = createNameFlow({ read: vi.fn().mockResolvedValue(three()), set: vi.fn(), setEach: vi.fn() });
    await flow.load("/games/a.pkg");
    flow.setMode("each");
    // en-US may take 20 bytes alone (the package's manifest repeats the default name).
    flow.setEachValue("en-US", "x".repeat(21));
    flow.setEachValue("ja-JP", "y");
    expect(eachRoom(flow.get())?.over).toEqual([{ key: "en-US", max: 20 }]);
    expect(saveBlocked(flow.get())).toBe("too_long");
  });

  it("the one-name field still works beside it", async () => {
    const set = vi.fn().mockResolvedValue(renamed("Other", 1));
    const setEach = vi.fn();
    const flow = createNameFlow({ read: vi.fn().mockResolvedValue(three()), set, setEach });
    await flow.load("/games/a.pkg");
    flow.setMode("each");
    flow.setEachValue("ja-JP", "Z");
    flow.setMode("one");
    flow.setValue("Other");
    await flow.save();
    expect(set).toHaveBeenCalledWith("/games/a.pkg", "Other", false);
    expect(setEach).not.toHaveBeenCalled();
  });

  it("labels each field with its language", () => {
    expect(languageLabel("ja-JP", "en", "-")).toBe("Japanese (ja-JP)");
    expect(languageLabel("zh-Hans", "en", "-")).toBe("Simplified Chinese (zh-Hans)");
    expect(languageLabel("zh-Hant", "en", "-")).toBe("Traditional Chinese (zh-Hant)");
    expect(languageLabel("en-US", "en", "-")).toBe("English (en-US)");
    expect(languageLabel("ja-JP", "ja", "-")).toBe("日本語 (ja-JP)");
    // PS4 keys by the console's numbering; a key with no language.
    expect(languageLabel("TITLE_00", "en", "-")).toBe("Japanese (TITLE_00)");
    expect(languageLabel("TITLE_11", "en", "-")).toBe("Simplified Chinese (TITLE_11)");
    expect(languageLabel("TITLE", "en", "Default")).toBe("Default (TITLE)");
    expect(languageLabel("", "en", "Without a language")).toBe("Without a language");
    expect(languageLabel("xx-unknown-key", "en", "-")).toBe("xx-unknown-key");
  });
});
