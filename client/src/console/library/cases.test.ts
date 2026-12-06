/**
 * The shared library corpus (tests/library-cases/*.json, rules in docs/library-rules.md) through the
 * PS5 page's grouping. The console's own scan is checked to list each case's items as the case says
 * (payload/tests/library_cases_selftest.c); here those items are grouped into games, and each game's
 * parts, copies and duplicate checked. The PC app's reader runs the same cases (engine
 * collection::cases).
 */
import { describe, expect, it } from "vitest";

import { copiesOf, dlcToInstall, fileLabel, groupEntries, titleIdIn } from "./group";
import type { Entry, LibItem } from "./model";

const RUNNER = "minion";

interface CaseFile {
  path: string;
  size?: number;
  pkg?: { platform: string; type: string; title?: string; title_id?: string; content_id?: string; version?: string };
  param?: { category?: string; title?: string; title_id?: string; content_id?: string; version?: string };
}
interface CaseItem {
  path: string;
  kind: LibItem["kind"];
  type: "game" | "update" | "dlc" | null;
  title_id: string;
  version: string;
  backport?: boolean;
  size?: number;
}
interface CaseGame {
  id?: string;
  name?: string;
  parts: string[];
  copies: number;
  duplicate: boolean;
  skip?: Record<string, string>;
}
interface Case {
  about: string;
  files: CaseFile[];
  items: CaseItem[];
  games: CaseGame[];
  skip?: Record<string, string>;
}

// The corpus, read at test time (the case files sit at the repo's top, beside the other runners).
const files = import.meta.glob<Case>("../../../../tests/library-cases/*.json", { eager: true, import: "default" });
const cases = Object.keys(files)
  .sort()
  .map((p) => ({ name: (p.split("/").pop() ?? p).replace(/\.json$/, ""), c: files[p] }));

/** What the console's scan lists for a case's item (the fields the grouping reads). */
function entryOf(c: Case, it: CaseItem): Entry {
  const name = it.path.split("/").pop() ?? it.path;
  const pkg = c.files.find((f) => f.path === it.path)?.pkg;
  const param = c.files.find((f) => f.path.startsWith(`${it.path}/sce_sys/param.`))?.param;
  const said = pkg ?? param;
  // a split archive is as large as all its volumes; a folder's size is not known to the scan
  const size = it.size ?? (it.kind === "folder" ? 0 : (c.files.find((f) => f.path === it.path)?.size ?? 0));
  const id = it.title_id;
  return {
    kind: it.kind,
    path: it.path,
    name,
    title: said?.title ?? "",
    title_id: id,
    content_id: said?.content_id ?? "",
    version: it.version,
    type: it.type === "update" ? "patch" : (it.type ?? "game"),
    platform: pkg?.platform ?? (id.startsWith("CUSA") ? "ps4" : id.startsWith("PPSA") ? "ps5" : ""),
    fw: "",
    sdk: "",
    backport: it.backport ?? false,
    fake: false,
    size,
    icon: "",
    meta: "",
    key: `share:${it.path}`,
    source: "share",
    sourceName: "Share",
    at: `smb://share/${it.path}`,
  };
}

describe("the shared library cases (docs/library-rules.md)", () => {
  it("has the corpus", () => {
    expect(cases.length).toBeGreaterThanOrEqual(10);
  });

  for (const { name, c } of cases) {
    const why = c.skip?.[RUNNER];
    it.skipIf(!!why)(`${name}${why ? ` (not here: ${why})` : ""}`, () => {
      const groups = groupEntries(c.items.map((it) => entryOf(c, it)));
      const got = groups.map((g) => ({
        key: g.titleId || g.key,
        parts: g.parts.map((p) => p.entry.path).sort(),
        copies: copiesOf(g.parts),
      }));
      const want = c.games
        .filter((g) => !g.skip?.[RUNNER])
        .map((g) => ({ key: g.id ?? `name:${g.name}`, parts: [...g.parts].sort(), copies: g.copies }));
      expect(got.sort((a, b) => a.key.localeCompare(b.key))).toEqual(want.sort((a, b) => a.key.localeCompare(b.key)));
      for (const g of c.games) expect(g.duplicate).toBe(g.copies > 1);
    });
  }
});

describe("title ids in names", () => {
  it("are found in any case, beside - and _, never inside a longer word", () => {
    expect(titleIdIn("my game [ppsa07777].zip")).toBe("PPSA07777");
    expect(titleIdIn("EP0001-CUSA03333_00-SOMEGAME00000000.rar")).toBe("CUSA03333");
    expect(titleIdIn("CUSA00900")).toBe("CUSA00900");
    expect(titleIdIn("xCUSA00900")).toBe("");
    expect(titleIdIn("CUSA009001")).toBe("");
    expect(titleIdIn("CUSA00900x")).toBe("");
  });
});

describe("Install all DLC (#1096)", () => {
  const dlc = (key: string, content_id: string, version: string) => ({
    entry: { key, kind: "pkg", content_id, version, path: `/x/${key}.pkg`, name: key } as unknown as Entry,
    role: "dlc" as const,
    format: "pkg" as const,
    backport: false,
  });
  it("takes every add-on once, the newest copy, and leaves out queued ones and non-DLC parts", () => {
    const parts = [
      { ...dlc("base", "B", "1.0"), role: "base" as const },
      dlc("a1", "A", "01.000"),
      dlc("a2", "A", "01.020"),
      dlc("c", "C", "01.000"),
      dlc("d", "D", "01.000"),
      { ...dlc("folder", "E", "1"), entry: { ...dlc("folder", "E", "1").entry, kind: "folder" } as unknown as Entry },
    ];
    const got = dlcToInstall(parts, (e) => e.key === "d");
    expect(got.map((e) => e.key)).toEqual(["a2", "c"]);
  });
});

describe("the file or folder name on a card (#1140)", () => {
  const part = (name: string, role: "base" | "dlc" = "base") => ({
    entry: { key: name, kind: "pkg", path: `/x/${name}`, name } as unknown as Entry,
    role,
    format: "pkg" as const,
    backport: false,
  });
  it("shows the main file's name when it differs from the title", () => {
    expect(fileLabel([part("add-on.pkg", "dlc"), part("艾尔登法环 [PPSA04609].pkg")], "ELDEN RING")).toBe("艾尔登法环 [PPSA04609].pkg");
  });
  it("hides it when it only repeats the title", () => {
    expect(fileLabel([part("Elden_Ring.pkg")], "Elden Ring")).toBe("");
    expect(fileLabel([], "Elden Ring")).toBe("");
  });
});
