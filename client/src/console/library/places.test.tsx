import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { t } from "../strings";
import { LibraryView, PlacePicker, placeText, type LibraryViewProps } from "./Library";
import { ALL_PLACES, driveOf, entriesIn, filterPlatform, groupEntries, placeOf, placesOf, platformOf, sourcesToScan } from "./group";
import { entriesOf, type LibItem, type LibScan } from "./model";
import { loadLibView, saveLibView } from "./view";

const item = (over: Partial<LibItem>): LibItem => ({
  kind: "pkg",
  path: "x.pkg",
  name: "x.pkg",
  title: "",
  title_id: "",
  content_id: "",
  version: "",
  type: "game",
  platform: "",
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

/** A PS4 share, a PS5 share, and this console with games on its internal drive and a USB drive. */
const SOURCES = [
  { id: "console", name: "This PS5" },
  { id: "aaaa1111", name: "PS4 games" },
  { id: "bbbb2222", name: "PS5 games" },
];
const SCANS = new Map<string, LibScan | null>([
  [
    "console",
    scan([
      item({ kind: "folder", path: "/data/homebrew/PPSA01650", name: "PPSA01650", title: "Astro Bot", title_id: "PPSA01650", platform: "ps5" }),
      item({ kind: "folder", path: "/mnt/usb0/homebrew/CUSA07842", name: "CUSA07842", title: "Jak X", title_id: "CUSA07842", platform: "ps4" }),
    ]),
  ],
  [
    "aaaa1111",
    scan([
      item({ path: "Jak.pkg", name: "Jak.pkg", title: "Jak X", title_id: "CUSA07842", platform: "ps4" }),
      // the scan could not tell: the title id does
      item({ kind: "image", path: "CUSA00001 Old.exfat", name: "CUSA00001 Old.exfat", title: "Old Game", title_id: "CUSA00001" }),
      // neither says: shown under every filter (#1096)
      item({ kind: "image", path: "Mystery.exfat", name: "Mystery.exfat" }),
    ]),
  ],
  ["bbbb2222", scan([item({ path: "Astro.pkg", name: "Astro.pkg", title: "Astro Bot", title_id: "PPSA01650", platform: "ps5" }), item({ path: "Venus.pkg", name: "Venus.pkg", title: "Venus", title_id: "PPSA09999", platform: "ps5" })])],
]);
const ENTRIES = entriesOf(SOURCES, SCANS);

const base = (over: Partial<LibraryViewProps> = {}): LibraryViewProps => ({
  sources: SOURCES,
  scans: SCANS,
  loaded: true,
  query: "",
  task: null,
  message: null,
  open: null,
  drives: [],
  copied: null,
  installed: null,
  firmware: null,
  sizes: new Map(),
  onQuery: vi.fn(),
  onScan: vi.fn(),
  onStop: vi.fn(),
  onOpen: vi.fn(),
  onInstall: vi.fn(),
  onCopy: vi.fn(),
  onRegister: vi.fn(),
  onShowInFiles: null,
  queue: { paused: false, reason: "", items: [] },
  onCancelQueued: vi.fn(),
  ...over,
});
const html = (over: Partial<LibraryViewProps> = {}) => renderToStaticMarkup(<LibraryView {...base(over)} />);
const names = (h: string) => Array.from(h.matchAll(/class="cw-libcard-name">([^<]*)</g)).map((m) => m[1]);

describe("Library places (#1003)", () => {
  it("knows the drive of a path on this console and the place of every entry", () => {
    expect(driveOf("/data/homebrew/x")).toBe("/data");
    expect(driveOf("/mnt/usb0/homebrew/x")).toBe("/mnt/usb0");
    expect(driveOf("/mnt/ext1")).toBe("/mnt/ext1");
    expect(driveOf("relative/x")).toBe("");
    expect(placeOf({ source: "console", path: "/mnt/usb0/a" })).toBe("console:/mnt/usb0");
    expect(placeOf({ source: "aaaa1111", path: "/mnt/usb0/a" })).toBe("aaaa1111");
  });

  it("offers all, this console, its drives when games are on more than one, and each share", () => {
    expect(placesOf(SOURCES, ENTRIES).map((p) => p.id)).toEqual([ALL_PLACES, "console", "console:/data", "console:/mnt/usb0", "aaaa1111", "bbbb2222"]);
    // one drive only: "this console" is that drive
    const one = ENTRIES.filter((e) => !e.path.startsWith("/mnt/usb0"));
    expect(placesOf(SOURCES, one).map((p) => p.id)).toEqual([ALL_PLACES, "console", "aaaa1111", "bbbb2222"]);
    expect(placeText({ id: "console:/mnt/usb0", kind: "drive", name: "", path: "/mnt/usb0" })).toBe(`${t("cw_home_vol_usb")} (/mnt/usb0)`);
    expect(placeText({ id: "console:/data", kind: "drive", name: "", path: "/data" })).toBe(t("cw_home_vol_internal"));
    expect(placeText({ id: "aaaa1111", kind: "share", name: "PS4 games", path: "" })).toBe("PS4 games");
  });

  it("keeps only one place's copies, so a game on two places is the one copy there", () => {
    expect(entriesIn(ENTRIES, ALL_PLACES).length).toBe(7);
    expect(entriesIn(ENTRIES, "console").map((e) => e.path)).toEqual(["/data/homebrew/PPSA01650", "/mnt/usb0/homebrew/CUSA07842"]);
    expect(entriesIn(ENTRIES, "console:/mnt/usb0").map((e) => e.path)).toEqual(["/mnt/usb0/homebrew/CUSA07842"]);
    const ps5 = groupEntries(entriesIn(ENTRIES, "bbbb2222"));
    expect(ps5.map((g) => g.title)).toEqual(["Astro Bot", "Venus"]);
    expect(ps5[0].parts.length).toBe(1);
    expect(entriesIn(ENTRIES, "gone")).toEqual([]);
  });

  it("#1001: Scan walks only the place chosen, and every source for all or a place that is gone", () => {
    const ids = (place: string) => sourcesToScan(SOURCES, place).map((s) => s.id);
    expect(ids(ALL_PLACES)).toEqual(["console", "aaaa1111", "bbbb2222"]);
    expect(ids("bbbb2222")).toEqual(["bbbb2222"]);
    expect(ids("console")).toEqual(["console"]);
    // one drive of this console: the console is scanned as one
    expect(ids("console:/mnt/usb0")).toEqual(["console"]);
    // a share removed since it was chosen
    expect(ids("gone0000")).toEqual(["console", "aaaa1111", "bbbb2222"]);
  });

  it("tells PS4 from PS5 by what the scan read, else by the title id, and never guesses", () => {
    expect(platformOf({ platform: "ps5", titleId: "CUSA00001" })).toBe("ps5");
    expect(platformOf({ platform: "", titleId: "CUSA00001" })).toBe("ps4");
    expect(platformOf({ platform: "", titleId: "PPSA00001" })).toBe("ps5");
    expect(platformOf({ platform: "", titleId: "" })).toBe("");
    expect(platformOf({ platform: "ps3", titleId: "NPUB00001" })).toBe("");
    const all = groupEntries(ENTRIES);
    expect(filterPlatform(all, "all").length).toBe(5);
    expect(filterPlatform(all, "ps4").map((g) => g.title)).toEqual(["Jak X", "Mystery", "Old Game"]);
    expect(filterPlatform(all, "ps5").map((g) => g.title)).toEqual(["Astro Bot", "Mystery", "Venus"]);
  });
});

describe("Library place and platform controls (#1003)", () => {
  it("shows everything by default, with the place button and the PS4 / PS5 buttons", () => {
    const h = html();
    expect(names(h)).toEqual(["Astro Bot", "Jak X", "Mystery", "Old Game", "Venus"]);
    expect(h).toContain('data-action="lib-place"');
    expect(h).toContain(t("cw_lib_place_all"));
    expect(h).toMatch(/data-action="lib-platform-all" aria-pressed="true"/);
    expect(h).toMatch(/data-action="lib-platform-ps4" aria-pressed="false"/);
  });

  it("narrows to one share, and counts only what is shown", () => {
    const h = html({ place: "aaaa1111" });
    expect(names(h)).toEqual(["Jak X", "Mystery", "Old Game"]);
    expect(h).toMatch(/<h1 class="cw-h1">[^<]*<span class="cw-tag">3<\/span>/);
    // a place with PS4 games only offers no PS4 / PS5 choice
    expect(h).not.toContain("lib-platform-ps4");
    expect(names(html({ place: "console:/mnt/usb0" }))).toEqual(["Jak X"]);
  });

  it("narrows to a platform inside the place", () => {
    // Mystery says neither: under both (#1096)
    expect(names(html({ platform: "ps4" }))).toEqual(["Jak X", "Mystery", "Old Game"]);
    expect(names(html({ platform: "ps5" }))).toEqual(["Astro Bot", "Mystery", "Venus"]);
    expect(names(html({ place: "console", platform: "ps5" }))).toEqual(["Astro Bot"]);
  });

  it("never hides everything behind a remembered choice that no longer applies", () => {
    // the share was removed since: all places
    expect(names(html({ place: "removed0" })).length).toBe(5);
    // "PS4" remembered, the place has PS5 games only: they show, and no button is left pressed
    const h = html({ place: "bbbb2222", platform: "ps4" });
    expect(names(h)).toEqual(["Astro Bot", "Venus"]);
    expect(h).not.toContain("lib-platform-");
  });

  it("offers no controls where there is nothing to choose", () => {
    const h = html({ sources: [SOURCES[0]], scans: new Map([["console", scan([item({ kind: "folder", path: "/data/homebrew/a", name: "a", title: "A", title_id: "PPSA00001", platform: "ps5" })])]]) });
    expect(h).not.toContain("lib-place");
    expect(h).not.toContain("lib-platform-");
  });

  it("lists the places in a sheet, the current one marked, a share's name as text", () => {
    const places = placesOf([...SOURCES, { id: "cccc3333", name: "<b>&NAS" }], ENTRIES);
    const h = renderToStaticMarkup(<PlacePicker places={places} current="aaaa1111" onPick={vi.fn()} onClose={vi.fn()} />);
    expect(h).toMatch(/aria-pressed="true" data-place="aaaa1111"/);
    expect(h).toMatch(/aria-pressed="false" data-place="all"/);
    expect(h).toContain("&lt;b&gt;&amp;NAS");
    expect(h).toContain(`${t("cw_home_vol_usb")} (/mnt/usb0)`);
  });
});

describe("Library view memory (#1003)", () => {
  const store = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => void store.set(k, v),
  });
  afterEach(() => store.clear());

  it("remembers the place and the platform, and reads anything else as the default", () => {
    const def = { place: ALL_PLACES, platform: "all", show: "all", backportUpdates: false };
    expect(loadLibView()).toEqual(def);
    saveLibView({ place: "aaaa1111", platform: "ps4", show: "updates", backportUpdates: true });
    expect(loadLibView()).toEqual({ place: "aaaa1111", platform: "ps4", show: "updates", backportUpdates: true });
    localStorage.setItem("ps5upload.library.view", '{"place":7,"platform":"ps3","backportUpdates":"yes"}');
    expect(loadLibView()).toEqual(def);
    localStorage.setItem("ps5upload.library.view", "not json");
    expect(loadLibView()).toEqual(def);
  });
});
