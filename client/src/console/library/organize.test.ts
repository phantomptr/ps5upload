import { describe, expect, it, vi } from "vitest";
import { entriesOf, type LibItem, type LibScan } from "./model";
import { cleanName, contentSuffix, groupTitle, parseOrg, planOrganize, regionOf, sanitize, scopeOf, titleFolder, DUPLICATE_TAG } from "./organize";

vi.mock("../api", async (orig) => ({ ...(await orig<typeof import("../api")>()), call: vi.fn() }));

const item = (over: Partial<LibItem>): LibItem => ({
  kind: "pkg",
  path: "x.pkg",
  name: "x.pkg",
  title: "Astro Bot",
  title_id: "PPSA01650",
  content_id: "UP9000-PPSA01650_00-ASTROBOT00000000",
  version: "01.000.000",
  type: "game",
  platform: "ps5",
  fw: "",
  sdk: "",
  backport: false,
  fake: false,
  size: 1,
  icon: "",
  meta: "",
  ...over,
});
const scan = (items: LibItem[]): LibScan => ({ scanned: 1, complete: true, stopped: null, items });
const entries = (items: LibItem[]) => entriesOf([{ id: "console", name: "This PS5" }], new Map([["console", scan(items)]]));

describe("names (the app's rules, organize.rs)", () => {
  it("sanitizes like the engine", () => {
    expect(sanitize('a<b>:c"/d\\e|f?g*')).toBe("a b c d e f g");
    expect(sanitize("  .dots.  ")).toBe("dots");
    expect(Array.from(sanitize("x".repeat(200))).length).toBe(120);
  });
  it("content id segment, region", () => {
    expect(contentSuffix("UP1001-PPSA14251_00-DONPACK")).toBe("DONPACK");
    expect(contentSuffix("UP1001-PPSA14251_00-BAD.NAME")).toBe("");
    expect(regionOf("EP9000-X")).toBe("EU");
    expect(regionOf("UP9000-X")).toBe("US");
    expect(regionOf("JP9000-X")).toBe("JP");
    expect(regionOf("HP9000-X")).toBe("AS");
    expect(regionOf("KP9000-X")).toBe("KP");
  });
  it("Title - ID - vVersion - Region - KIND, DLC with its segment", () => {
    expect(cleanName({ title_id: "PPSA01650", version: "01.000.000", content_id: "UP9000-PPSA01650_00-ASTROBOT00000000", type: "game" }, "Astro Bot")).toBe(
      "Astro Bot - PPSA01650 - v01.000.000 - US - BASE",
    );
    expect(cleanName({ title_id: "CUSA1", version: "1.02", content_id: "EP0001-CUSA00001_00-PACK1", type: "dlc" }, "G")).toBe("G - CUSA1 - v1.02 - EU - DLC (PACK1)");
    expect(titleFolder("CUSA03041", "Red Dead Redemption 2")).toBe("CUSA03041 - Red Dead Redemption 2");
    expect(titleFolder("CUSA03041", "")).toBe("CUSA03041");
  });
  it("group title: base, then patch, then the DLC's common prefix", () => {
    expect(groupTitle([{ type: "dlc", title: "X - Pack" }, { type: "game", title: "X" }])).toBe("X");
    expect(groupTitle([{ type: "dlc", title: "Mafia - Padrino Pack" }, { type: "dlc", title: "Mafia - Other Pack" }])).toBe("Mafia");
  });
});

describe("the plan", () => {
  it("files every game under PS5/<ID - Title>/, keeps nothing outside the folder chosen", () => {
    const plan = planOrganize(
      entries([
        item({ path: "/data/homebrew/astro.pkg", name: "astro.pkg" }),
        item({ path: "/data/homebrew/upd.pkg", name: "upd.pkg", type: "patch", version: "01.002.000" }),
        item({ kind: "folder", path: "/data/homebrew/AstroDump", name: "AstroDump", platform: "ps5" }),
        item({ kind: "image", path: "/data/homebrew/astro.FFPKG", name: "astro.FFPKG", content_id: "" }),
        item({ path: "/mnt/usb0/other.pkg", name: "other.pkg" }),
      ]),
      "/data/homebrew",
      { registered: [], mounted: [] },
    );
    const to = Object.fromEntries(plan.moves.map((m) => [m.entry.name, m.to]));
    const dir = "/data/homebrew/PS5/PPSA01650 - Astro Bot";
    expect(to["astro.pkg"]).toBe(`${dir}/Astro Bot - PPSA01650 - v01.000.000 - US - BASE.pkg`);
    expect(to["upd.pkg"]).toBe(`${dir}/Astro Bot - PPSA01650 - v01.002.000 - US - PATCH.pkg`);
    expect(to["AstroDump"]).toBe(`${dir}/Astro Bot - PPSA01650 - v01.000.000 - US - BASE`);
    expect(to["astro.FFPKG"]).toBe(`${dir}/Astro Bot - PPSA01650 - v01.000.000 - BASE.ffpkg`);
    expect(plan.moves.some((m) => m.entry.name === "other.pkg")).toBe(false);
  });

  it("the same release twice: the second is marked DUPLICATE, never overwrites", () => {
    const plan = planOrganize(
      entries([item({ path: "/data/g/a.pkg", name: "a.pkg", size: 5 }), item({ path: "/data/g/b.pkg", name: "b.pkg", size: 5 })]),
      "/data/g",
      null,
    );
    const names = plan.moves.map((m) => m.to.split("/").pop());
    expect(names).toEqual(["Astro Bot - PPSA01650 - v01.000.000 - US - BASE.pkg", `Astro Bot - PPSA01650 - v01.000.000 - US - BASE${DUPLICATE_TAG}.pkg`]);
    expect(plan.moves[1].duplicate).toBe(true);
  });

  it("a name taken by another copy gets its content id, then (2)", () => {
    const plan = planOrganize(
      entries([item({ path: "/data/g/a.pkg", name: "a.pkg", size: 5 }), item({ path: "/data/g/b.pkg", name: "b.pkg", size: 6 })]),
      "/data/g",
      null,
    );
    expect(plan.moves[1].to.split("/").pop()).toBe("Astro Bot - PPSA01650 - v01.000.000 - US - BASE (ASTROBOT00000000).pkg");
  });

  it("an organized folder stays as it is (nothing moves twice)", () => {
    const dir = "/data/g/PS5/PPSA01650 - Astro Bot";
    const plan = planOrganize(entries([item({ path: `${dir}/Astro Bot - PPSA01650 - v01.000.000 - US - BASE.pkg`, name: "Astro Bot - PPSA01650 - v01.000.000 - US - BASE.pkg" })]), "/data/g", null);
    expect(plan.moves).toEqual([]);
    expect(plan.skipped.map((s) => s.reason)).toEqual(["in_place"]);
  });

  it("skips what it cannot name, archives, and copies the console uses", () => {
    const plan = planOrganize(
      entries([
        item({ path: "/data/g/noid.pkg", name: "noid.pkg", title_id: "", content_id: "" }),
        item({ kind: "archive", path: "/data/g/x.7z", name: "x.7z", title_id: "", content_id: "" }),
        item({ kind: "folder", path: "/data/g/Reg", name: "Reg" }),
      ]),
      "/data/g",
      { registered: ["/data/g/Reg"], mounted: [] },
    );
    expect(plan.moves).toEqual([]);
    expect(plan.skipped.map((s) => s.reason).sort()).toEqual(["archive", "in_use", "no_id"]);
  });

  it("scopes: a drive, or a share", () => {
    expect(scopeOf("/data/homebrew")).toBe("/data");
    expect(scopeOf("/mnt/usb1/games")).toBe("/mnt/usb1");
    expect(scopeOf("smb://abc123/PS5")).toBe("smb://abc123");
    expect(scopeOf("/system/x")).toBe("");
  });

  it("reads the helper's plan", () => {
    const r = parseOrg({ token: "ab", scope: "/data", when: 5, total: 2, done: 1, undone: 0, skipped: 1, moves: [{ from: "/a", to: "/b", state: "D", why: "" }, { from: "/c", to: "/d", state: "Q" }] });
    expect(r?.moves.map((m) => m.state)).toEqual(["D", "S"]);
    expect(parseOrg({ none: true })).toBe(null);
  });
});
