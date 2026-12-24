import { describe, expect, it } from "vitest";

import { fsKeyAction, keysBelongElsewhere, nextSort, normalizeTypedPath, pathSuggestions, sortEntries } from "./fsBrowse";

describe("keysBelongElsewhere", () => {
  // Just enough of an element: its tag and which of the selectors it sits inside.
  const el = (tagName: string, inside: string[] = []) => ({
    tagName,
    isContentEditable: false,
    closest: (sel: string) => (sel.split(",").some((s) => inside.includes(s)) ? {} : null),
  });

  it("the list keeps a row's keys; a field, a dialog and the two panes' other side keep their own", () => {
    expect(keysBelongElsewhere(el("LI") as unknown as EventTarget)).toBe(false);
    expect(keysBelongElsewhere(el("INPUT") as unknown as EventTarget)).toBe(true);
    expect(keysBelongElsewhere(el("BUTTON", ['[role="dialog"]']) as unknown as EventTarget)).toBe(true);
    expect(keysBelongElsewhere(el("LI", ["[data-keys-own]"]) as unknown as EventTarget)).toBe(true);
  });
});

const key = (k: string, mods: Partial<{ ctrl: boolean; meta: boolean; alt: boolean }> = {}) => ({
  key: k,
  ctrlKey: !!mods.ctrl,
  metaKey: !!mods.meta,
  altKey: !!mods.alt,
  shiftKey: false,
});

describe("sortEntries", () => {
  const list = [
    { name: "b.pkg", kind: "file", size: 30, mtime: 3 },
    { name: "Game10", kind: "dir", size: 0, mtime: 1 },
    { name: "a.bin", kind: "file", size: 10, mtime: 9 },
    { name: "Game2", kind: "dir", size: 0, mtime: 5 },
  ];

  it("puts folders first and orders names naturally", () => {
    expect(sortEntries(list, { key: "name", desc: false }).map((e) => e.name)).toEqual([
      "Game2",
      "Game10",
      "a.bin",
      "b.pkg",
    ]);
  });

  it("sorts by size and by date, either way, folders still first", () => {
    expect(sortEntries(list, { key: "size", desc: true }).map((e) => e.name)).toEqual([
      "Game2",
      "Game10",
      "b.pkg",
      "a.bin",
    ]);
    expect(sortEntries(list, { key: "mtime", desc: false }).map((e) => e.name)).toEqual([
      "Game10",
      "Game2",
      "b.pkg",
      "a.bin",
    ]);
  });

  it("sorts folders by their known size, unknown ones last either way (#974)", () => {
    const dirs = [
      { name: "Unknown", kind: "dir", size: 0 },
      { name: "Big", kind: "dir", size: 0 },
      { name: "z.pkg", kind: "file", size: 5 },
      { name: "Small", kind: "dir", size: 0 },
      { name: "Also unknown", kind: "dir", size: 0 },
    ];
    const known: Record<string, number> = { Big: 50e9, Small: 2e6 };
    const by = (desc: boolean) =>
      sortEntries(dirs, { key: "size", desc }, (n) => known[n]).map((e) => e.name);
    expect(by(false)).toEqual(["Small", "Big", "Also unknown", "Unknown", "z.pkg"]);
    expect(by(true)).toEqual(["Big", "Small", "Also unknown", "Unknown", "z.pkg"]);
    // By name, a known size changes nothing.
    expect(
      sortEntries(dirs, { key: "name", desc: false }, (n) => known[n]).map((e) => e.name),
    ).toEqual(["Also unknown", "Big", "Small", "Unknown", "z.pkg"]);
  });

  it("flips the order on the same column, starts ascending on a new one", () => {
    expect(nextSort({ key: "name", desc: false }, "name")).toEqual({ key: "name", desc: true });
    expect(nextSort({ key: "name", desc: true }, "size")).toEqual({ key: "size", desc: false });
  });
});

describe("fsKeyAction", () => {
  it("maps the clipboard and selection shortcuts with Ctrl or Cmd", () => {
    expect(fsKeyAction(key("c", { ctrl: true }))).toBe("copy");
    expect(fsKeyAction(key("X", { meta: true }))).toBe("cut");
    expect(fsKeyAction(key("v", { ctrl: true }))).toBe("paste");
    expect(fsKeyAction(key("a", { meta: true }))).toBe("select-all");
    expect(fsKeyAction(key("Backspace", { meta: true }))).toBe("delete");
  });

  it("maps the plain keys file-manager users expect", () => {
    expect(fsKeyAction(key("Delete"))).toBe("delete");
    expect(fsKeyAction(key("F2"))).toBe("rename");
    expect(fsKeyAction(key("F5"))).toBe("refresh");
    expect(fsKeyAction(key("Backspace"))).toBe("up");
    expect(fsKeyAction(key("Enter"))).toBe("open");
    expect(fsKeyAction(key("Escape"))).toBe("clear");
    expect(fsKeyAction(key("q"))).toBeNull();
    expect(fsKeyAction(key("c", { alt: true }))).toBeNull();
  });
});

describe("pathSuggestions", () => {
  it("lists each folder once, in the order given", () => {
    expect(pathSuggestions(["/a", "/b"], ["/b", "/c"], ["/data", "/a"])).toEqual(["/a", "/b", "/c", "/data"]);
  });
});

describe("normalizeTypedPath", () => {
  it("accepts absolute paths and tidies slashes", () => {
    expect(normalizeTypedPath(" /data//homebrew/ ")).toBe("/data/homebrew");
    expect(normalizeTypedPath("/")).toBe("/");
    expect(normalizeTypedPath("data/homebrew")).toBe("/data/homebrew");
    for (const no of ["", "  ", "C:\\games", "smb://nas/games"]) expect(normalizeTypedPath(no)).toBeNull();
  });
});
