import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type { Queue, QueueItem } from "../queue/queue";
import { failText, itemLine, waitText } from "../queue/QueueList";
import { t } from "../strings";
import { alreadyInstalledText, badgeText, installConfirmText, LibraryView, nameEntry, oneAtATime, replaceConfirmText, withInstalledVersion, type LibraryViewProps } from "./Library";
import { LibraryRowView, rowGames } from "./LibraryRow";
import { groupEntries } from "./group";
import { entriesOf, type LibItem, type LibScan } from "./model";
import {
  AUTO_SCAN_AGE_S,
  autoScanSources,
  badgeOf,
  cardVersion,
  filterShow,
  filterStorePlatform,
  installPlan,
  lockedBy,
  mergeStore,
  onConsole,
  addonLabel,
  PAGE_SIZE,
  partOffer,
  searchStore,
  setBackportUpdates,
  upgradeOf,
  type InstalledTitle,
} from "./store";

const item = (over: Partial<LibItem>): LibItem => ({
  kind: "pkg",
  path: "x.pkg",
  name: "x.pkg",
  title: "",
  title_id: "",
  content_id: "",
  version: "",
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
const scan = (items: LibItem[], scanned = 1): LibScan => ({ scanned, complete: true, stopped: null, items });
const SOURCES = [
  { id: "console", name: "This PS5" },
  { id: "nas00001", name: "NAS" },
];
const SCANS = new Map<string, LibScan | null>([
  [
    "nas00001",
    scan([
      item({ path: "PS5/Astro.pkg", name: "Astro.pkg", title: "Astro Bot", title_id: "PPSA01650", content_id: "UP9000-PPSA01650_00-ASTROBOT0000000", version: "01.000.000", size: 1000 }),
      item({ path: "PS5/Astro-patch.pkg", name: "Astro-patch.pkg", title: "Astro Bot", title_id: "PPSA01650", version: "01.020.000", type: "patch", size: 200 }),
      item({ path: "PS5/Venus.pkg", name: "Venus.pkg", title: "Venus", title_id: "PPSA09999", version: "01.00", size: 50 }),
      item({ path: "PS4/Jak.pkg", name: "Jak.pkg", title: "Jak X", title_id: "CUSA07842", version: "01.02", platform: "ps4", size: 10 }),
    ]),
  ],
]);
const GROUPS = groupEntries(entriesOf(SOURCES, SCANS));
const EMPTY_Q: Queue = { paused: false, reason: "", items: [] };

const qItem = (over: Partial<QueueItem>): QueueItem => ({
  id: 1,
  kind: "install",
  state: "running",
  step: 2,
  via: "stream",
  replace: false,
  src: "smb://nas00001/PS5/Astro.pkg",
  dest: "",
  name: "Astro Bot",
  key: "nas00001:PS5/Astro.pkg",
  job: "",
  error: "",
  wait: "",
  elapsed_s: 0,
  bytes_done: 420,
  bytes_total: 1000,
  cancel: false,
  ...over,
});

describe("an installed game's version, read when its page opens", () => {
  it("keeps the name the console gave it, so its card and search still use it", () => {
    const before = new Map([["PPSA01234", { version: null, name: "Demo Game" }]]);
    const after = withInstalledVersion(before, "PPSA01234", "01.020");
    expect(after.get("PPSA01234")).toEqual({ version: "01.020", name: "Demo Game" });
    expect(mergeStore([], after)[0].title).toBe("Demo Game");
    expect(before.get("PPSA01234")?.version).toBeNull();
  });
});

describe("a care action pressed twice", () => {
  it("is sent once while the first is on its way, and again after it ended", async () => {
    const inFlight = new Set<string>();
    let finish: () => void = () => {};
    const run = vi.fn(() => new Promise<void>((r) => (finish = r)));
    oneAtATime(inFlight, "/mnt/ps5upload/img/a", run);
    oneAtATime(inFlight, "/mnt/ps5upload/img/a", run);
    expect(run).toHaveBeenCalledTimes(1);
    finish();
    await new Promise((r) => setTimeout(r, 0));
    oneAtATime(inFlight, "/mnt/ps5upload/img/a", run);
    expect(run).toHaveBeenCalledTimes(2);
  });
});

describe("Games grid model (#1073)", () => {
  it("joins installed titles to their games and lists the rest as cards of their own", () => {
    const installed = new Map<string, InstalledTitle>([
      ["PPSA01650", { version: "01.000.000", name: "ASTRO BOT" }],
      ["PPSA00002", { version: "01.00", name: "Only Installed" }],
    ]);
    const list = mergeStore(GROUPS, installed);
    expect(list.map((s) => s.title)).toEqual(["Astro Bot", "Jak X", "Only Installed", "Venus"]);
    expect(list.find((s) => s.titleId === "PPSA01650")?.installed?.version).toBe("01.000.000");
    const only = list.find((s) => s.titleId === "PPSA00002")!;
    expect(only.group).toBeNull();
    expect(only.platform).toBe("ps5");
    // a place other than all: an installed title is not on a share
    expect(mergeStore(GROUPS, installed, "nas00001").some((s) => s.titleId === "PPSA00002")).toBe(false);
    // not read yet: nothing joined, nothing added
    expect(mergeStore(GROUPS, null).every((s) => s.installed === null)).toBe(true);
  });

  it("an installed homebrew app whose id names no platform stays under PS4 and PS5 (#1096)", () => {
    const installed = new Map<string, InstalledTitle>([
      ["ALEM00001", { version: null, name: "Alembic" }],
      ["PPSA00002", { version: "01.00", name: "Only Installed" }],
    ]);
    const list = mergeStore(GROUPS, installed);
    const titles = (p: "all" | "ps4" | "ps5") => filterStorePlatform(list, p).map((s) => s.title);
    expect(titles("ps5")).toEqual(["Alembic", "Astro Bot", "Only Installed", "Venus"]);
    expect(titles("ps4")).toEqual(["Alembic", "Jak X"]);
    expect(titles("all")).toEqual(["Alembic", "Astro Bot", "Jak X", "Only Installed", "Venus"]);
  });

  it("badges Installed, Update available, Not installed, Installing and Queued", () => {
    const installed = new Map<string, InstalledTitle>([
      ["PPSA01650", { version: "01.000.000" }],
      ["PPSA09999", { version: "01.00" }],
    ]);
    const list = mergeStore(GROUPS, installed);
    const by = (id: string) => list.find((s) => s.titleId === id)!;
    expect(badgeOf(by("PPSA01650"), EMPTY_Q, true)).toEqual({ kind: "update", from: "01.000.000", to: "01.020.000" });
    expect(badgeOf(by("PPSA09999"), EMPTY_Q, true)).toEqual({ kind: "installed", version: "01.00" });
    expect(badgeOf(by("CUSA07842"), EMPTY_Q, true)).toEqual({ kind: "not_installed" });
    expect(badgeOf(by("CUSA07842"), EMPTY_Q, false)).toEqual({ kind: "unknown" });
    const q: Queue = { ...EMPTY_Q, items: [qItem({})] };
    expect(badgeOf(by("PPSA01650"), q, true)).toEqual({ kind: "installing", pct: 42 });
    expect(badgeOf(by("PPSA01650"), { ...EMPTY_Q, items: [qItem({ state: "pending" })] }, true)).toEqual({ kind: "queued" });
    // a finished install of it is no badge of its own
    expect(badgeOf(by("PPSA01650"), { ...EMPTY_Q, items: [qItem({ state: "done" })] }, true).kind).toBe("update");
    // another device's install of it (the console's install lock)
    expect(badgeOf(by("CUSA07842"), EMPTY_Q, true, "Installing Jak X")).toEqual({ kind: "installing", pct: null });
    expect(badgeOf(by("CUSA07842"), EMPTY_Q, true, "Installing CUSA07842 (Base)")).toEqual({ kind: "installing", pct: null });
    expect(lockedBy({ title: "Venus", titleId: "PPSA09999" }, "Installing Astro Bot")).toBe(false);
    expect(badgeText({ kind: "update", from: "1.0", to: "1.2" })).toBe(t("cw_lib_badge_update_available", { from: "1.0", to: "1.2" }));
    expect(badgeText({ kind: "installing", pct: 42 })).toBe(t("cw_lib_badge_installing_pct", { n: 42 }));
    expect(badgeText({ kind: "unknown" })).toBe("");
  });

  it("shows the installed version on a card, else the library's newest", () => {
    const list = mergeStore(GROUPS, new Map([["PPSA09999", { version: "01.05" }]]));
    expect(cardVersion(list.find((s) => s.titleId === "PPSA09999")!)).toBe("01.05");
    expect(cardVersion(list.find((s) => s.titleId === "PPSA01650")!)).toBe("01.020.000");
    expect(cardVersion(list.find((s) => s.titleId === "CUSA07842")!)).toBe("01.02");
  });

  it("filters Installed, Not installed and Updates, and searches names, ids, content ids and paths", () => {
    const installed = new Map<string, InstalledTitle>([["PPSA01650", { version: "01.000.000" }]]);
    const list = mergeStore(GROUPS, installed);
    expect(filterShow(list, "installed", EMPTY_Q, true).map((s) => s.titleId)).toEqual(["PPSA01650"]);
    expect(filterShow(list, "not_installed", EMPTY_Q, true).map((s) => s.titleId)).toEqual(["CUSA07842", "PPSA09999"]);
    expect(filterShow(list, "updates", EMPTY_Q, true).map((s) => s.titleId)).toEqual(["PPSA01650"]);
    expect(filterShow(list, "all", EMPTY_Q, true).length).toBe(3);
    expect(searchStore(list, "venus").map((s) => s.titleId)).toEqual(["PPSA09999"]);
    expect(searchStore(list, "cusa07842").map((s) => s.title)).toEqual(["Jak X"]);
    expect(searchStore(list, "ASTROBOT0000000").map((s) => s.titleId)).toEqual(["PPSA01650"]);
    expect(searchStore(list, "PS4/").map((s) => s.titleId)).toEqual(["CUSA07842"]);
    expect(searchStore(list, "  ").length).toBe(3);
  });

  it("plans Install game + update in order, Install update for an older installed version, nothing when current", () => {
    const astro = (inst: InstalledTitle | null) => mergeStore(GROUPS, inst ? new Map([["PPSA01650", inst]]) : new Map()).find((s) => s.titleId === "PPSA01650")!;
    expect(installPlan(astro(null)).map((p) => p.entry.name)).toEqual(["Astro.pkg", "Astro-patch.pkg"]);
    expect(installPlan(astro({ version: "01.000.000" })).map((p) => p.entry.name)).toEqual(["Astro-patch.pkg"]);
    expect(installPlan(astro({ version: "01.020.000" }))).toEqual([]);
    const venus = mergeStore(GROUPS, new Map()).find((s) => s.titleId === "PPSA09999")!;
    expect(installPlan(venus).map((p) => p.entry.name)).toEqual(["Venus.pkg"]);
  });

  it("says what an install confirm installs, in order, and how much room it needs", () => {
    const parts = installPlan(mergeStore(GROUPS, new Map()).find((s) => s.titleId === "PPSA01650")!).map((p) => p.entry);
    const text = installConfirmText(parts);
    expect(text).toContain("Astro Bot");
    expect(text).toContain("01.000.000");
    expect(text).toContain("01.020.000");
    // the package size once (no staging copy on the way)
    expect(text).toContain(t("cw_lib_confirm_where", { size: "1.2 KB" }).slice(0, 10));
  });

  it("asks about add-ons by name, never as a game and its update (#1388)", () => {
    const [game] = installPlan(mergeStore(GROUPS, new Map()).find((s) => s.titleId === "PPSA01650")!).map((p) => p.entry);
    const addons = (n: number) => Array.from({ length: n }, (_, i) => ({ ...game, key: `d${i}`, at: `/d${i}.pkg`, type: "dlc" as const, fake: true, title: `Add-on ${i}` }));
    const two = installConfirmText(addons(2));
    expect(two).toMatch(/^Add-on 0, Add-on 1\. /);
    const many = installConfirmText(addons(246));
    expect(many).toMatch(/^Add-on 0, Add-on 1, Add-on 2, .*243.*\. /);
    for (const text of [two, many]) expect(text).not.toContain("update");
    // One name can't be for all of them; a single add-on keeps the offer.
    expect(nameEntry(addons(2))).toBeNull();
    expect(nameEntry(addons(246))).toBeNull();
    expect(nameEntry(addons(1))?.key).toBe("d0");
  });

  it("scans by itself what is a day old or never scanned, never a share an install reads from", () => {
    const now = 2_000_000_000;
    const sources = [{ id: "console" }, { id: "nas00001" }, { id: "nas00002" }, { id: "nas00003" }];
    const scans = new Map<string, { scanned: number } | null>([
      ["console", { scanned: now - 60 }],
      ["nas00001", { scanned: now - AUTO_SCAN_AGE_S - 1 }],
      ["nas00002", null],
      ["nas00003", { scanned: now - 3600 }],
    ]);
    expect(autoScanSources(sources, scans, now, null).map((s) => s.id)).toEqual(["nas00001", "nas00002"]);
    const busy: Queue = { ...EMPTY_Q, items: [qItem({ src: "smb://nas00001/PS5/Astro.pkg" })] };
    expect(autoScanSources(sources, scans, now, busy).map((s) => s.id)).toEqual(["nas00002"]);
    // this console only, never scanned: no scan by itself (Home offers to add a share instead)
    expect(autoScanSources([{ id: "console" }], new Map(), now, null)).toEqual([]);
    // a share set up and nothing scanned yet: both
    expect(autoScanSources([{ id: "console" }, { id: "nas00001" }], new Map(), now, null).map((s) => s.id)).toEqual(["console", "nas00001"]);
  });
});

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
  installed: new Map([["PPSA01650", { version: "01.000.000" }]]),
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
  queue: EMPTY_Q,
  onCancelQueued: vi.fn(),
  onOpenInstalled: vi.fn(),
  ...over,
});
const html = (over: Partial<LibraryViewProps> = {}) => renderToStaticMarkup(<LibraryView {...base(over)} />);

describe("Games grid view (#1073)", () => {
  it("draws each card's badge and version, and the show filters", () => {
    const h = html();
    expect(h).toContain('data-badge="update"');
    expect(h).toContain(t("cw_lib_badge_update_available", { from: "01.000.000", to: "01.020.000" }));
    expect(h).toContain('data-badge="not_installed"');
    expect(h).toContain("v01.02");
    for (const f of ["all", "installed", "not_installed", "updates"]) expect(h).toContain(`data-action="lib-show-${f}"`);
    expect(html({ show: "updates" }).match(/data-lib-key=/g)?.length).toBe(1);
  });

  it("draws a page of cards at a time with Show more", () => {
    const many = scan(Array.from({ length: PAGE_SIZE + 5 }, (_, i) => item({ path: `g${i}.pkg`, name: `g${i}.pkg`, title: `Game ${String(i).padStart(3, "0")}`, title_id: `PPSA${String(10000 + i)}` })));
    const h = html({ scans: new Map([["nas00001", many]]), installed: new Map() });
    expect(h.match(/data-lib-key=/g)?.length).toBe(PAGE_SIZE);
    expect(h).toContain('data-action="lib-more"');
    expect(h).toContain(t("cw_lib_show_more", { n: 5 }));
  });

  it("offers Install update, Install game + update, and the installed game's own page", () => {
    const astroKey = GROUPS.find((g) => g.titleId === "PPSA01650")!.key;
    const upd = html({ open: astroKey });
    expect(upd).toContain('data-action="lib-install-update"');
    expect(upd).toContain('data-action="lib-open-installed"');
    const both = html({ open: astroKey, installed: new Map() });
    expect(both).toContain('data-action="lib-install-game-update"');
    expect(both).toContain(t("cw_lib_install_game_update"));
    expect(both).not.toContain('data-action="lib-open-installed"');
  });

  it("offers Install all DLC when a game has two add-ons or more, one copy each (#1096)", () => {
    const dlcScans = new Map<string, LibScan | null>([
      [
        "nas00001",
        scan([
          item({ path: "BS/base.pkg", name: "base.pkg", title: "Beat", title_id: "PPSA07777", version: "01.000.000" }),
          item({ path: "BS/d1.pkg", name: "d1.pkg", title: "Beat", title_id: "PPSA07777", content_id: "UP0001-PPSA07777_00-PACK000000000001", type: "dlc" }),
          item({ path: "BS/d1b.pkg", name: "d1b.pkg", title: "Beat", title_id: "PPSA07777", content_id: "UP0001-PPSA07777_00-PACK000000000001", type: "dlc" }),
          item({ path: "BS/d2.pkg", name: "d2.pkg", title: "Beat", title_id: "PPSA07777", content_id: "UP0001-PPSA07777_00-PACK000000000002", type: "dlc" }),
          item({ path: "OS/base.pkg", name: "base.pkg", title: "One", title_id: "PPSA06666", version: "01.000.000" }),
          item({ path: "OS/d.pkg", name: "d.pkg", title: "One", title_id: "PPSA06666", content_id: "UP0001-PPSA06666_00-PACK000000000001", type: "dlc" }),
        ]),
      ],
    ]);
    const groups = groupEntries(entriesOf(SOURCES, dlcScans));
    const open = (id: string) =>
      renderToStaticMarkup(
        <LibraryView {...base({ scans: dlcScans, open: groups.find((g) => g.titleId === id)!.key })} />,
      );
    const two = open("PPSA07777");
    expect(two).toContain('data-action="lib-install-all-dlc"');
    expect(two).toContain(t("cw_lib_install_all_dlc", { n: 2 }));
    expect(open("PPSA06666")).not.toContain('data-action="lib-install-all-dlc"');
  });

  it("Install all DLC takes the missing ones of 246, not what is installed or queued (#1388)", () => {
    const id = "CUSA12878";
    const label = (n: number) => `SONG${String(n).padStart(12, "0")}`;
    const songs = Array.from({ length: 246 }, (_, n) =>
      item({ path: `BS/${n}/s.pkg`, name: "s.pkg", title: "Beat", title_id: id, content_id: `UP0001-${id}_00-${label(n)}`, type: "dlc" }));
    const scans = new Map<string, LibScan | null>([
      ["nas00001", scan([item({ path: "BS/base.pkg", name: "base.pkg", title: "Beat", title_id: id, version: "02.04" }), ...songs])],
    ]);
    const g = groupEntries(entriesOf(SOURCES, scans)).find((x) => x.titleId === id)!;
    const queued = (n: number, state: "pending" | "failed") => {
      const e = g.parts.find((x) => x.entry.path === `BS/${n}/s.pkg`)!.entry;
      return qItem({ id: n + 1, kind: "install", state, src: e.at, key: e.key });
    };
    const shown = (labels: string[] | null, items: QueueItem[] = []) =>
      renderToStaticMarkup(
        <LibraryView {...base({ scans, open: g.key, queue: { ...EMPTY_Q, items }, addons: labels && { titleId: id, labels: new Set(labels) } })} />,
      );
    const all = (n: number) => t("cw_lib_install_all_dlc", { n });
    expect(shown(null)).toContain(all(246));
    const forty = Array.from({ length: 40 }, (_, n) => label(n));
    expect(shown(forty)).toContain(all(206));
    expect(shown(forty, [queued(100, "pending")])).toContain(all(205));
    // Its folder is there, but the install failed: offered again.
    expect(shown(forty, [queued(3, "failed")])).toContain(all(207));
  });
});

describe("backports are not suggested as updates unless asked (#1096)", () => {
  const SCANS3 = new Map<string, LibScan | null>([
    [
      "nas00001",
      scan([
        item({ path: "PS5/Sun.pkg", name: "Sun.pkg", title: "Sun", title_id: "PPSA05555", version: "01.000.002", size: 50 }),
        // an update kept as a backport (filed in a "backport" folder): the Backport badge
        item({ path: "PS5/backport/Sun-patch.pkg", name: "Sun-patch.pkg", title: "Sun", title_id: "PPSA05555", version: "01.000.008", type: "patch", size: 5 }),
      ]),
    ],
  ]);
  const G3 = groupEntries(entriesOf(SOURCES, SCANS3));
  const sun = (version: string) => mergeStore(G3, new Map([["PPSA05555", { version }]])).find((s) => s.titleId === "PPSA05555")!;

  it("an update kept as a backport is not an update of the installed game by default", () => {
    setBackportUpdates(false);
    expect(upgradeOf(sun("01.000.002"))).toBeNull();
    expect(badgeOf(sun("01.000.002"), EMPTY_Q, true)).toEqual({ kind: "installed", version: "01.000.002" });
  });

  it("with Backports count as updates on, the newest backport is offered", () => {
    setBackportUpdates(true);
    try {
      expect(upgradeOf(sun("01.000.002"))).toMatchObject({ replace: false, to: "01.000.008" });
    } finally {
      setBackportUpdates(false);
    }
  });

  it("the backport update still shows on its own row, and installs from there", () => {
    expect(G3.find((g) => g.titleId === "PPSA05555")!.parts.some((p) => p.role === "update" && p.backport)).toBe(true);
  });
});

describe("a newer full copy over the installed game (#1073)", () => {
  // Venus on the share: full copies 01.000.002 and 01.000.010; Moon: a full copy and an older update.
  const SCANS2 = new Map<string, LibScan | null>([
    [
      "nas00001",
      scan([
        item({ path: "PS5/Venus-2.pkg", name: "Venus-2.pkg", title: "Venus", title_id: "PPSA09999", version: "01.000.002", size: 50 }),
        item({ path: "PS5/Venus-10.pkg", name: "Venus-10.pkg", title: "Venus", title_id: "PPSA09999", version: "01.000.010", size: 60 }),
        item({ path: "PS5/Moon.pkg", name: "Moon.pkg", title: "Moon", title_id: "PPSA08888", version: "01.000.005", size: 50 }),
        item({ path: "PS5/Moon-patch.pkg", name: "Moon-patch.pkg", title: "Moon", title_id: "PPSA08888", version: "01.000.003", type: "patch", size: 5 }),
      ]),
    ],
  ]);
  const G2 = groupEntries(entriesOf(SOURCES, SCANS2));
  const game = (id: string, version: string | null) => mergeStore(G2, new Map([[id, { version }]])).find((s) => s.titleId === id)!;

  it("badges Update available for a full copy with a higher version, compared by numbers", () => {
    // 01.000.010 is newer than 1.0.9 (by numbers; as text "0" sorts before "1")
    expect(badgeOf(game("PPSA09999", "1.0.9"), EMPTY_Q, true)).toEqual({ kind: "update", from: "1.0.9", to: "01.000.010" });
    expect(upgradeOf(game("PPSA09999", "1.0.9"))).toMatchObject({ replace: true, from: "1.0.9", to: "01.000.010" });
    expect(installPlan(game("PPSA09999", "01.000.001")).map((p) => p.entry.name)).toEqual(["Venus-10.pkg"]);
    // the same version (written either way) or a lower one: no badge, nothing offered
    expect(badgeOf(game("PPSA09999", "1.0.10"), EMPTY_Q, true)).toEqual({ kind: "installed", version: "1.0.10" });
    expect(badgeOf(game("PPSA09999", "01.000.011"), EMPTY_Q, true).kind).toBe("installed");
    expect(installPlan(game("PPSA09999", "01.000.010"))).toEqual([]);
    // the installed version unknown: nothing to compare, no badge
    expect(upgradeOf(game("PPSA09999", null))).toBeNull();
    const list = mergeStore(G2, new Map([["PPSA09999", { version: "01.000.002" }]]));
    expect(filterShow(list, "updates", EMPTY_Q, true).map((s) => s.titleId)).toEqual(["PPSA09999"]);
  });

  it("prefers an update package over a full copy unless the full copy is newer", () => {
    // Moon: the full copy 01.000.005 is newer than its update 01.000.003: the full copy replaces
    expect(upgradeOf(game("PPSA08888", "01.000.001"))).toMatchObject({ replace: true, to: "01.000.005" });
    expect(badgeOf(game("PPSA08888", "01.000.001"), EMPTY_Q, true)).toEqual({ kind: "update", from: "01.000.001", to: "01.000.005" });
    // Astro: only an update is newer
    const astro = mergeStore(GROUPS, new Map([["PPSA01650", { version: "01.000.000" }]])).find((s) => s.titleId === "PPSA01650")!;
    expect(upgradeOf(astro)).toMatchObject({ replace: false, to: "01.020.000" });
    // the same version as a full copy and as an update: the update (nothing is removed)
    const tieScan = scan([
      item({ path: "T.pkg", name: "T.pkg", title: "T", title_id: "PPSA07777", version: "01.000.004" }),
      item({ path: "T-p.pkg", name: "T-p.pkg", title: "T", title_id: "PPSA07777", version: "1.0.4", type: "patch" }),
    ]);
    const tie = groupEntries(entriesOf(SOURCES, new Map([["nas00001", tieScan]])));
    const t1 = mergeStore(tie, new Map([["PPSA07777", { version: "01.000.000" }]]))[0];
    expect(upgradeOf(t1)).toMatchObject({ replace: false });
    expect(badgeOf(t1, EMPTY_Q, true)).toEqual({ kind: "update", from: "01.000.000", to: "1.0.4" });
  });

  it("a part's Install: replaces with a newer full copy, refuses one that is not newer", () => {
    const venus = G2.find((g) => g.titleId === "PPSA09999")!;
    const v2 = venus.parts.find((p) => p.entry.name === "Venus-2.pkg")!;
    const v10 = venus.parts.find((p) => p.entry.name === "Venus-10.pkg")!;
    expect(partOffer(v10, { version: "01.000.002" })).toEqual({ kind: "replace", from: "01.000.002", to: "01.000.010" });
    // the installed version itself: Reinstall (#1096), through the same replace as a newer one
    expect(partOffer(v2, { version: "01.000.002" })).toEqual({ kind: "same", version: "01.000.002" });
    expect(partOffer(v2, { version: "01.000.003" })).toEqual({ kind: "installed", version: "01.000.003" });
    expect(partOffer(v2, { version: "1.0.9" })).toEqual({ kind: "installed", version: "1.0.9" });
    expect(partOffer(v2, { version: null })).toEqual({ kind: "installed", version: null });
    expect(partOffer(v2, null)).toEqual({ kind: "install" });
    const patch = G2.find((g) => g.titleId === "PPSA08888")!.parts.find((p) => p.role === "update")!;
    expect(partOffer(patch, { version: "01.000.001" })).toEqual({ kind: "install" });
    expect(alreadyInstalledText("01.000.002")).toBe(t("cw_lib_err_installed_v", { version: "01.000.002" }));
    expect(alreadyInstalledText("01.000.002")).toContain("01.000.002");
    expect(alreadyInstalledText(null)).toBe(t("cw_pkg_err_installed"));
  });

  it("the replace confirm says the installed game is removed first, saves are kept, and a failure leaves none", () => {
    const v10 = G2.find((g) => g.titleId === "PPSA09999")!.parts.find((p) => p.entry.name === "Venus-10.pkg")!.entry;
    const text = replaceConfirmText(v10, "01.000.002");
    expect(text).toContain("01.000.010");
    expect(text).toContain(t("cw_lib_replace_note", { version: "01.000.002" }));
    expect(text).toContain("removes the installed copy first");
    expect(text).toContain("Saves are kept");
    expect(text).toContain("no copy is left");
    // in the words the Files page's own Reinstall uses
    expect(t("cw_pkg_installed_note")).toContain("Reinstalling removes the installed copy first, and if the install fails, no copy is left");
    expect(text).toContain("Reinstalling removes the installed copy first, and if the install fails, no copy is left");
  });

  it("the game page offers Reinstall with version b and its badge, and a part's own Reinstall", () => {
    const venusKey = G2.find((g) => g.titleId === "PPSA09999")!.key;
    const h = html({ scans: SCANS2, open: venusKey, installed: new Map([["PPSA09999", { version: "01.000.002" }]]) });
    expect(h).toContain('data-action="lib-reinstall-version"');
    expect(h).toContain(t("cw_lib_reinstall_version", { version: "01.000.010" }));
    expect(h).toContain(t("cw_lib_badge_update_available", { from: "01.000.002", to: "01.000.010" }));
    expect(h).toContain('data-action="lib-reinstall-part"');
    // the installed version's own copy says Reinstall (#1096)
    expect(h).toContain(`<span>${t("cw_pkg_reinstall")}</span>`);
    expect(h).not.toContain('data-action="lib-install-part"');
    const current = html({ scans: SCANS2, open: venusKey, installed: new Map([["PPSA09999", { version: "01.000.010" }]]) });
    expect(current).not.toContain('data-action="lib-reinstall-version"');
    // #1096: the installed version's own copy says Reinstall, the older one keeps Install
    expect(current.match(/data-action="lib-reinstall-part"/g)?.length).toBe(1);
    expect(current).toContain(t("cw_pkg_reinstall"));
    expect(current).not.toContain('data-upgrade=');
  });
});

describe("what the console has of a part (#1096)", () => {
  const S3 = new Map<string, LibScan | null>([
    [
      "nas00001",
      scan([
        item({ path: "A.pkg", name: "A.pkg", title: "Astro Bot", title_id: "PPSA01650", content_id: "UP9000-PPSA01650_00-ASTROBOT0000000", version: "01.019.000" }),
        item({ path: "A-p.pkg", name: "A-p.pkg", title: "Astro Bot", title_id: "PPSA01650", content_id: "UP9000-PPSA01650_00-ASTROBOT0000000", version: "01.019.001", type: "patch" }),
        item({ path: "A-d1.pkg", name: "A-d1.pkg", title: "Suit", title_id: "PPSA01650", content_id: "UP9000-PPSA01650_00-DLC0000000000001", type: "dlc" }),
        item({ path: "A-d2.pkg", name: "A-d2.pkg", title: "Hat", title_id: "PPSA01650", content_id: "UP9000-PPSA01650_00-DLC0000000000002", type: "dlc" }),
      ]),
    ],
  ]);
  const g = groupEntries(entriesOf(SOURCES, S3))[0];
  const part = (name: string) => g.parts.find((p) => p.entry.name === name)!;
  const addons = new Set(["DLC0000000000001"]);

  it("says the exact version is there, a newer one is, or nothing", () => {
    expect(addonLabel("UP9000-PPSA01650_00-dlc0000000000001")).toBe("DLC0000000000001");
    expect(addonLabel("")).toBe("");
    const inst = { version: "01.019.001" };
    expect(onConsole(part("A-p.pkg"), inst, addons)).toBe("same");
    expect(onConsole(part("A.pkg"), inst, addons)).toBe("newer");
    expect(onConsole(part("A-p.pkg"), { version: "01.019.000" }, addons)).toBeNull();
    expect(onConsole(part("A-p.pkg"), null, addons)).toBeNull();
    expect(onConsole(part("A-d1.pkg"), null, addons)).toBe("same");
    expect(onConsole(part("A-d2.pkg"), null, addons)).toBeNull();
    expect(onConsole(part("A-d1.pkg"), null, null)).toBeNull();
  });

  const view = (over: Partial<LibraryViewProps>) =>
    html({ scans: S3, open: g.key, installed: new Map([["PPSA01650", { version: "01.019.001" }]]), addons: { titleId: "PPSA01650", labels: addons }, ...over });
  const partHtml = (h: string, name: string) => {
    const at = h.indexOf(name);
    const start = h.lastIndexOf('<li class="cw-libpart"', at);
    return h.slice(start, h.indexOf("</li>", at));
  };

  it("the update and add-on on the console say Reinstall, the others Install", () => {
    const h = view({});
    expect(partHtml(h, "A-p.pkg")).toContain(t("cw_pkg_reinstall"));
    expect(partHtml(h, "A-d1.pkg")).toContain(t("cw_pkg_reinstall"));
    expect(partHtml(h, "A-d2.pkg")).toContain(`<span>${t("cw_lib_install")}</span>`);
    // another game's add-ons are never taken for this one's
    const other = view({ addons: { titleId: "PPSA00001", labels: addons } });
    expect(partHtml(other, "A-d1.pkg")).not.toContain(t("cw_pkg_reinstall"));
  });

  it("an old failed install leaves the part once the console has it, and can be dismissed", () => {
    const failed = (key: string, id: number) => qItem({ id, state: "failed", error: "pkg_install_stalled", key: `nas00001:${key}` });
    const queue: Queue = { ...EMPTY_Q, items: [failed("A-p.pkg", 7), failed("A-d2.pkg", 8)] };
    const onDismiss = vi.fn();
    const h = view({ queue, onDismissQueued: onDismiss });
    // the update installed after all (its version is the console's): no red line, no Dismiss
    expect(partHtml(h, "A-p.pkg")).not.toContain('data-queue-state="failed"');
    expect(partHtml(h, "A-p.pkg")).not.toContain('data-action="queue-dismiss"');
    // the add-on is not there: the failure stays, with Dismiss
    expect(partHtml(h, "A-d2.pkg")).toContain('data-queue-state="failed"');
    expect(partHtml(h, "A-d2.pkg")).toContain('data-action="queue-dismiss"');
    expect(partHtml(h, "A-d2.pkg")).toContain(t("cw_lib_dismiss"));
    // with an older version installed the update's failure still shows
    expect(partHtml(view({ queue, installed: new Map([["PPSA01650", { version: "01.019.000" }]]) }), "A-p.pkg")).toContain('data-queue-state="failed"');
  });
});

describe("Home's Your library row (#1073)", () => {
  it("shows a few covers and the way to Games, or how to add games when there is nothing", () => {
    const h = renderToStaticMarkup(<LibraryRowView sources={SOURCES} scans={SCANS} loaded onOpenGames={vi.fn()} onAddShare={vi.fn()} />);
    expect(h).toContain(t("cw_home_library"));
    expect(h).toContain('data-action="home-open-library"');
    expect(rowGames(SOURCES, SCANS).length).toBe(3);
    const empty = renderToStaticMarkup(
      <LibraryRowView sources={[SOURCES[0]]} scans={new Map()} loaded onOpenGames={vi.fn()} onAddShare={vi.fn()} />,
    );
    expect(empty).toContain(t("cw_home_library_empty_title"));
    expect(empty).toContain('data-action="home-add-share"');
    expect(renderToStaticMarkup(<LibraryRowView sources={SOURCES} scans={SCANS} loaded={false} onOpenGames={null} onAddShare={null} />)).toBe("");
  });
});

describe("queue texts for installs (#1073)", () => {
  it("says an install's failure in the install's words, and a stream install as one", () => {
    expect(failText("pkg_install_busy", "install")).toBe(t("cw_pkg_err_busy"));
    expect(failText("pkg_install_stream_failed", "install")).toBe(t("cw_queue_err_stream_failed"));
    expect(failText("title_busy", "install")).toBe(t("cw_pkg_err_title_busy"));
    // the queue refuses the same game twice (the helper fails the item, it never waits on it)
    const twice = qItem({ state: "failed", error: "title_busy", bytes_done: 0 });
    expect(itemLine({ ...EMPTY_Q, items: [twice] }, twice)).toBe(t("cw_queue_failed", { why: t("cw_pkg_err_title_busy") }));
    expect(failText("pkg_install_busy_by: Desktop", "install")).toBe(t("cw_pkg_err_busy_by", { device: "Desktop" }));
    const q: Queue = { ...EMPTY_Q, items: [qItem({})] };
    expect(itemLine(q, q.items[0])).toContain(t("cw_queue_streaming"));
    expect(itemLine(q, q.items[0])).toContain(t("cw_home_percent", { n: 42 }));
    const copyStep = qItem({ step: 0, via: "copy" });
    expect(itemLine({ ...EMPTY_Q, items: [copyStep] }, copyStep)).toContain(t("cw_queue_staging"));
  });

  it("says why an item waits without raw tokens", () => {
    expect(waitText("pkg_install_busy_by: Living room PC")).toBe(t("cw_queue_wait_device", { device: "Living room PC" }));
    expect(waitText("pkg_install_daemon_busy")).toBe(t("cw_queue_wait_app"));
    expect(waitText("pkg_install_busy_by: Another device")).toBe(t("cw_queue_wait_device", { device: t("cw_lease_another_device") }));
    expect(waitText("convert_busy")).toBe(t("cw_queue_wait_convert"));
    expect(waitText("pkg_install_busy")).toBe(t("cw_queue_wait_install"));
  });
});
