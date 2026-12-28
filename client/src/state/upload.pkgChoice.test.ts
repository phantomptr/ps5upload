import { beforeEach, describe, expect, it, vi } from "vitest";

// The package header read: one part, or a split package's part.
let parts = 1;
let contentId = "UP0000-PPSA01234_00-GAME000000000000";
let head: { kind?: { kind: string }; platform?: string } = {};
const invoke = vi.fn(async (cmd: string) => {
  if (cmd !== "pkg_metadata_split") throw new Error(`unexpected ${cmd}`);
  return {
    head: { content_id: contentId, title: "Game", category: "gd", platform: "PS5", ...head },
    parts: Array.from({ length: parts }, () => ({})),
    total_size: 10,
  };
});
vi.mock("../lib/invokeLogged", () => ({ invoke: (cmd: string) => invoke(cmd) }));

import { PKG_CHOICE_KEY } from "../lib/pkgUploadChoice";
import { useUploadStore } from "./upload";
import { inspectSource, setBatchInspector, useUploadBatch } from "./uploadBatch";

// vitest's node env has no `window`; safeStorage reads `window.localStorage`. An in-memory stub,
// set after the imports so the modules load as they do in node.
const stored = new globalThis.Map<string, string>();
const localStorage = {
  getItem: (k: string) => (stored.has(k) ? (stored.get(k) as string) : null),
  setItem: (k: string, v: string) => void stored.set(k, String(v)),
  removeItem: (k: string) => void stored.delete(k),
};
(globalThis as { window?: unknown }).window = { localStorage };

const flush = () => new Promise((r) => setTimeout(r, 0));

describe("a .pkg picked on Upload", () => {
  beforeEach(() => {
    parts = 1;
    invoke.mockClear();
    localStorage.removeItem(PKG_CHOICE_KEY);
    useUploadStore.setState({ source: null, detecting: false, detectError: null, pkgChoice: "install" });
  });

  it("installs by default: a pkg source with its header", async () => {
    await useUploadStore.getState().pickFile("/d/Game.pkg");
    const s = useUploadStore.getState();
    expect(s.source?.kind).toBe("pkg");
    expect(s.source?.pkgInfo?.title).toBe("Game");
    expect(s.detectError).toBeNull();
  });

  it("copied, is a plain file source and its header is not read", async () => {
    useUploadStore.setState({ pkgChoice: "copy" });
    await useUploadStore.getState().pickFile("/d/Game.pkg");
    expect(useUploadStore.getState().source?.kind).toBe("file");
    expect(invoke).not.toHaveBeenCalled();
  });

  it("takes a split package for install as one package (#1295), and copies a part", async () => {
    parts = 3;
    await useUploadStore.getState().pickFile("/d/Game_0.pkg");
    expect(useUploadStore.getState().detectError).toBeNull();
    expect(useUploadStore.getState().source).toMatchObject({ kind: "pkg", pkgInfo: { parts: 3, totalBytes: 10 } });
    await useUploadStore.getState().setPkgChoice("copy");
    const s = useUploadStore.getState();
    expect(s.source).toMatchObject({ kind: "file", path: "/d/Game_0.pkg" });
    expect(s.detectError).toBeNull();
  });

  it("a set's _sc.pkg on its own says the same, although it has a header (#1391)", async () => {
    head = { kind: { kind: "cnt_container" }, platform: "ps5" };
    try {
      await useUploadStore.getState().pickFile("/d/Game_sc.pkg");
      expect(useUploadStore.getState().detectError).toMatch(/^This file is a later part.*install the first one\.$/);
      await expect(inspectSource("C:\\d\\Game_sc.pkg", false, null)).rejects.toThrow(/later part/);
      expect((await inspectSource("/d/Game_sc.pkg", false, null, "copy")).kind).toBe("file");
      // A PS4 package that is only named so is one.
      head = { kind: { kind: "cnt_container" }, platform: "ps4" };
      await useUploadStore.getState().pickFile("/d/Game_sc.pkg");
      expect(useUploadStore.getState().detectError).toBeNull();
    } finally {
      head = {};
    }
  });

  it("a later part on its own says what to do instead", async () => {
    contentId = "";
    try {
      await useUploadStore.getState().pickFile("/d/Game_1.pkg");
      expect(useUploadStore.getState().detectError).toMatch(/^This file is a later part.*install the first one\.$/);
      await expect(inspectSource("C:\\d\\Game_02.pkg", false, null)).rejects.toThrow(/later part/);
      // Another file without an id is not called one.
      await useUploadStore.getState().pickFile("/d/Game.pkg");
      expect(useUploadStore.getState().detectError).toBeNull();
    } finally {
      contentId = "UP0000-PPSA01234_00-GAME000000000000";
    }
  });

  it("remembers the choice and picks the package again that way", async () => {
    await useUploadStore.getState().pickFile("/d/Game.pkg");
    await useUploadStore.getState().setPkgChoice("copy");
    expect(localStorage.getItem(PKG_CHOICE_KEY)).toBe("copy");
    expect(useUploadStore.getState().source?.kind).toBe("file");
    await useUploadStore.getState().setPkgChoice("install");
    expect(localStorage.getItem(PKG_CHOICE_KEY)).toBe("install");
    expect(useUploadStore.getState().source?.kind).toBe("pkg");
  });

  it("leaves other files alone", async () => {
    useUploadStore.setState({ pkgChoice: "copy" });
    await useUploadStore.getState().pickFile("/d/notes.txt");
    expect(useUploadStore.getState().source?.kind).toBe("file");
    await useUploadStore.getState().setPkgChoice("install");
    expect(useUploadStore.getState().source?.kind).toBe("file");
  });
});

describe("a .pkg in the review list", () => {
  beforeEach(() => {
    parts = 1;
    invoke.mockClear();
    localStorage.removeItem(PKG_CHOICE_KEY);
    useUploadStore.setState({ pkgChoice: "install" });
    setBatchInspector(inspectSource);
    useUploadBatch.getState().clear();
  });

  it("inspectSource routes by the choice; a split package installs as one (#1295)", async () => {
    expect((await inspectSource("/d/Game.pkg", false, null)).kind).toBe("pkg");
    expect((await inspectSource("/d/Game.pkg", false, null, "copy")).kind).toBe("file");
    parts = 2;
    expect(await inspectSource("/d/Game_0.pkg", false, null, "install")).toMatchObject({ kind: "pkg", pkgInfo: { parts: 2 } });
    expect((await inspectSource("/d/Game_0.pkg", false, null, "copy")).kind).toBe("file");
  });

  it("the later parts of a package on the list go with its first part", async () => {
    const paths = () => useUploadBatch.getState().rows.map((r) => r.path);
    parts = 2;
    useUploadBatch.getState().add(
      ["/d/Game_1.pkg", "/d/Game_0.pkg", "/d/Game_2.pkg", "/e/Game_1.pkg"].map((path) => ({ path, isDir: false })),
    );
    await flush();
    // Two files belong to it: the third is something else, and so is one in another folder.
    expect(paths()).toEqual(["/d/Game_0.pkg", "/d/Game_2.pkg", "/e/Game_1.pkg"]);
    useUploadBatch.getState().add([{ path: "/d/Game_1.pkg", isDir: false }]);
    expect(paths()).not.toContain("/d/Game_1.pkg");
    // Copied as files, each part is a file of its own.
    useUploadBatch.getState().clear();
    localStorage.setItem(PKG_CHOICE_KEY, "copy");
    useUploadBatch.getState().add(["/d/Game_0.pkg", "/d/Game_1.pkg"].map((path) => ({ path, isDir: false })));
    await flush();
    expect(paths()).toHaveLength(2);
  });

  it("a _sc.pkg goes with its set once its header says so; a package named so stays (#1391)", async () => {
    const paths = () => useUploadBatch.getState().rows.map((r) => r.path);
    const pick = ["/d/Game_0.pkg", "/d/Game_sc.pkg"];
    parts = 3;
    try {
      head = { kind: { kind: "cnt_container" }, platform: "ps5" };
      useUploadBatch.getState().add(pick.map((path) => ({ path, isDir: false })));
      await flush();
      expect(paths()).toEqual(["/d/Game_0.pkg"]);
      useUploadBatch.getState().clear();
      head = { kind: { kind: "cnt_container" }, platform: "ps4" };
      useUploadBatch.getState().add(pick.map((path) => ({ path, isDir: false })));
      await flush();
      expect(paths()).toEqual(pick);
    } finally {
      head = {};
    }
  });

  it("new rows take the remembered choice; other rows have none", async () => {
    localStorage.setItem(PKG_CHOICE_KEY, "copy");
    useUploadBatch.getState().add([
      { path: "/d/A.pkg", isDir: false },
      { path: "/d/b.txt", isDir: false },
    ]);
    await flush();
    const [a, b] = useUploadBatch.getState().rows;
    expect(a).toMatchObject({ pkgChoice: "copy", status: "ready" });
    expect(a.source?.kind).toBe("file");
    expect(b.pkgChoice).toBeNull();
  });

  it("a row's choice is remembered and re-reads the row", async () => {
    parts = 2;
    useUploadBatch.getState().add([{ path: "/d/Game_0.pkg", isDir: false }]);
    await flush();
    let row = useUploadBatch.getState().rows[0];
    // A split package is a package to install like any other (#1295).
    expect(row).toMatchObject({ pkgChoice: "install", status: "ready", include: true });
    expect(row.source?.pkgInfo?.parts).toBe(2);
    useUploadBatch.getState().setPkgChoice(row.id, "copy");
    await flush();
    row = useUploadBatch.getState().rows[0];
    expect(row).toMatchObject({ pkgChoice: "copy", status: "ready", include: true, error: null });
    expect(row.source?.kind).toBe("file");
    expect(localStorage.getItem(PKG_CHOICE_KEY)).toBe("copy");
    expect(useUploadStore.getState().pkgChoice).toBe("copy");
  });
});
