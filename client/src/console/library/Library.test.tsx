import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { gamesViewOf } from "../games/GamesSection";
import { SECTIONS } from "../sections";
import { t } from "../strings";
import { DrivePicker, LibraryView, groupSize, type LibraryViewProps } from "./Library";
import { baseTitleId, compareVersions, copiesOf, filterGroups, formatOf, groupEntries, nameKey, roleOf, titleFromFileName } from "./group";
import { copyDest, displayName, entriesOf, parseScan, stagePath, STAGE_DIR, type Entry, type LibItem, type LibScan } from "./model";

const SCAN_JSON = JSON.stringify({
  source: "3fa2c1d0",
  scanned: 1761200000,
  complete: true,
  stopped: null,
  entries: 40,
  items: [
    { kind: "pkg", path: "PS5/Astro.pkg", name: "Astro.pkg", title: "Astro Bot", title_id: "PPSA01650", content_id: "UP9000-PPSA01650_00-ASTRO", version: "01.000.016", category: "gd", type: "game", platform: "ps5", fw: "7.50", fake: true, size: 1024, icon: "3fa2c1d0-abc-0.png" },
    { kind: "folder", path: "PS4/CUSA07842", name: "CUSA07842", title: "Jak X", title_id: "CUSA07842", content_id: "", version: "01.02", category: "gd", type: "game", platform: "ps4", fw: "", fake: false, size: 0, icon: "" },
    { kind: "image", path: "img/PPSA09999 Venus.exfat", name: "PPSA09999 Venus.exfat", title: "", title_id: "PPSA09999", content_id: "", version: "", category: "", type: "game", platform: "ps5", fw: "", fake: false, size: 5, icon: "../../etc/x.png" },
    { kind: "nope", path: "x" },
    { kind: "pkg", path: "" },
  ],
});

describe("library model", () => {
  it("reads a cached scan field by field and drops what is not an item", () => {
    const s = parseScan(SCAN_JSON) as LibScan;
    expect(s.complete).toBe(true);
    expect(s.items.map((i) => i.kind)).toEqual(["pkg", "folder", "image"]);
    expect(s.items[0].fake).toBe(true);
    // a cover name is only ever a plain file in the icons folder
    expect(s.items[2].icon).toBe("");
    expect(parseScan("not json")).toBeNull();
    expect(parseScan("{}")).toBeNull();
  });

  it("names, joins and filters entries across sources", () => {
    const s = parseScan(SCAN_JSON) as LibScan;
    const list = entriesOf(
      [
        { id: "console", name: "This PS5" },
        { id: "3fa2c1d0", name: "NAS" },
      ],
      new Map([
        ["console", { scanned: 1, complete: true, stopped: null, items: [{ ...s.items[1], path: "/data/homebrew/Jak" }] }],
        ["3fa2c1d0", s],
      ]),
    );
    expect(list.map(displayName)).toEqual(["Astro Bot", "Jak X", "Jak X", "PPSA09999 Venus"]);
    expect(list.find((e) => e.source === "console")?.at).toBe("/data/homebrew/Jak");
    expect(list.find((e) => e.kind === "pkg")?.at).toBe("smb://3fa2c1d0/PS5/Astro.pkg");
  });

  it("copies into the drive's homebrew folder and stages packages in the helper's staging folder", () => {
    expect(copyDest("/mnt/usb0", { name: "CUSA07842", path: "PS4/CUSA07842" })).toBe("/mnt/usb0/homebrew/CUSA07842");
    expect(copyDest("/data", { name: "PPSA09999 Venus.exfat", path: "img/PPSA09999 Venus.exfat" })).toBe("/data/homebrew/PPSA09999 Venus.exfat");
    expect(stagePath(36 ** 3)).toBe(`${STAGE_DIR}/library-1000.pkg`);
    expect(STAGE_DIR).toBe("/user/data/ps5upload/pkg_temp");
  });
});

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
  size: 0,
  icon: "",
  meta: "",
  ...over,
});

/** A NAS and this console holding one game five ways, plus another game named only by its file. */
const GAME_SCANS = new Map<string, LibScan>([
  [
    "nas",
    {
      scanned: 1,
      complete: true,
      stopped: null,
      items: [
        item({ path: "PS5/Astro.pkg", name: "Astro.pkg", title: "Astro Bot", title_id: "PPSA01650", content_id: "UP9000-PPSA01650_00-ASTRO", version: "01.000", fw: "7.50", size: 30e9, icon: "nas-1-0.png" }),
        item({ path: "PS5/Astro-patch.pkg", name: "Astro-patch.pkg", title: "Astro Bot", title_id: "PPSA01650", type: "patch", version: "01.020", fw: "8.00", size: 2e9 }),
        item({ path: "PS5/Astro-patch-old.pkg", name: "Astro-patch-old.pkg", title: "Astro Bot", title_id: "PPSA01650", type: "patch", version: "01.003", size: 1e9 }),
        item({ path: "PS5/Astro-dlc.pkg", name: "Astro-dlc.pkg", title: "Astro Bot Costume", title_id: "", content_id: "UP9000-PPSA01650_00-COSTUME", type: "dlc", size: 1e6, fw: "9.00" }),
        item({ kind: "folder", path: "Backports/Astro", name: "Astro", title: "Astro Bot", title_id: "PPSA01650", backport: true, sdk: "4.50" }),
        item({ kind: "image", path: "img/Venus Vacation v1.02.exfat", name: "Venus Vacation v1.02.exfat", type: "game", size: 5e9 }),
      ],
    },
  ],
  [
    "console",
    { scanned: 1, complete: true, stopped: null, items: [item({ kind: "folder", path: "/data/homebrew/PPSA01650", name: "PPSA01650", title: "Astro Bot", title_id: "PPSA01650" })] },
  ],
]);
const GAME_SOURCES = [
  { id: "console", name: "This PS5" },
  { id: "nas", name: "NAS" },
];

describe("library grouping (#526)", () => {
  const entries: Entry[] = entriesOf(GAME_SOURCES, GAME_SCANS);
  const groups = groupEntries(entries);

  it("shows one game once, however many copies, updates, DLC and backports sit next to it", () => {
    expect(groups.map((g) => g.title)).toEqual(["Astro Bot", "Venus Vacation v1.02"]);
    expect(titleFromFileName("007 First Light - PPSA11386 - v1.18.0 - US.exfat", "PPSA11386")).toBe("007 First Light");
    expect(titleFromFileName("PPSA09999 Venus.exfat", "PPSA09999")).toBe("Venus");
    expect(titleFromFileName("[CUSA12345] Game.ffpkg", "CUSA12345")).toBe("Game");
    expect(titleFromFileName("PPSA09999.exfat", "PPSA09999")).toBe("PPSA09999.exfat");
    const astro = groups[0];
    expect(astro.parts.length).toBe(6);
    expect(astro.titleId).toBe("PPSA01650");
    expect(astro.updates).toBe(2);
    expect(astro.dlc).toBe(1);
    expect(astro.backports).toBe(1);
    expect(astro.cover?.icon).toBe("nas-1-0.png");
    expect(astro.places).toEqual(["This PS5", "NAS"]);
  });

  it("keeps a game's packages with its extracted folder when both are on one share (#1096)", () => {
    // The items a scan of the reporter's PS4 share lists: app/<id> extracted (game and patch
    // folders) and the same game as packages in its own folder (game, backport update, add-on).
    const item = (kind: LibItem["kind"], path: string, type: LibItem["type"], version: string, content_id = ""): LibItem => ({
      kind, path, name: path.split("/").pop() ?? path, title: "Beat Saber", title_id: "CUSA12878", content_id, version,
      type, platform: "ps4", fw: "", sdk: "", backport: false, fake: false, size: kind === "pkg" ? 1000 : 0, icon: "", meta: "",
    });
    const cid = "EP4207-CUSA12878_00-BEATSABERGAME000";
    const scan: LibScan = {
      scanned: 1, complete: true, stopped: null,
      items: [
        item("folder", "app/CUSA12878", "game", "01.00"),
        item("folder", "app/CUSA12878-patch", "patch", "01.79"),
        item("pkg", "Beat Saber/Beat Saber CUSA12878 v1 00 [5 50] OPOISSO893/game.pkg", "game", "01.00", cid),
        item("pkg", "Beat Saber/B_12878_v2.04_BACKPORT_[5.05-6.72-7.xx-9.00-11.00-12.00]_OPOISSO893/update.pkg", "patch", "02.04", cid),
        item("pkg", "Beat Saber/B_18278_DCLPACK.v14_[246]_OPOISSO893-[DLPSGAME.COM]/dlc.pkg", "dlc", "01.00", "EP4207-CUSA12878_00-BEATSABERDLCPACK"),
      ],
    };
    const gs = groupEntries(entriesOf([{ id: "e731c846", name: "PS4 NFS" }], new Map([["e731c846", scan]])));
    expect(gs.length).toBe(1);
    expect(gs[0].titleId).toBe("CUSA12878");
    expect(gs[0].parts.map((p) => `${p.role}:${p.format}:${p.entry.version}`).sort()).toEqual(
      ["base:folder:01.00", "base:pkg:01.00", "dlc:pkg:01.00", "update:folder:01.79", "update:pkg:02.04"].sort(),
    );
    // An extracted folder whose param file named nothing: the helper takes its id from the folder's
    // name, so it joins the packages of the same game, which name the title.
    const bare: LibItem = { ...item("folder", "app/CUSA16746", "game", ""), title: "", title_id: "CUSA16746" };
    const pkg: LibItem = { ...item("pkg", "It Takes Two/EP0006-CUSA16746_00-ITTAKESTWO000000.pkg", "game", "01.00"), title: "It Takes Two", title_id: "CUSA16746" };
    const two = groupEntries(entriesOf([{ id: "e731c846", name: "PS4 NFS" }], new Map([["e731c846", { ...scan, items: [bare, pkg] }]])));
    expect(two.map((g) => [g.title, g.titleId, g.parts.length])).toEqual([["It Takes Two", "CUSA16746", 2]]);
  });

  it("counts no small archive beside the game as a copy of it (#1093)", () => {
    const at = (kind: LibItem["kind"], path: string, size: number, type: LibItem["type"] = "game"): Entry => ({
      ...entries[0],
      kind,
      path,
      name: path.split("/").pop() ?? path,
      key: `nas:${path}`,
      type,
      title_id: "PPSA38500",
      content_id: kind === "archive" ? "" : "EP1004-PPSA38500_00-GRANDTHEFTAUTO00",
      platform: "ps5",
      backport: false,
      size,
    });
    const pkg = at("pkg", "GTA/GTA [PPSA38500].pkg", 205_000);
    const dlcZip = at("archive", "GTA/GTA[PPSA38500]_ALL DLC_(v.01.002).zip", 5);
    const [g] = groupEntries([pkg, dlcZip]);
    expect(g.parts.length).toBe(2);
    expect(copiesOf(g.parts)).toBe(1);
    // a packed copy of the whole game is one; an update is never one
    const packed = at("archive", "GTA/GTA [PPSA38500].7z", 180_000);
    const update = at("pkg", "GTA/GTA-5xx.pkg", 900, "patch");
    expect(copiesOf(groupEntries([pkg, dlcZip, packed, update])[0].parts)).toBe(2);
  });

  it("orders the parts: base copies (this console's first), updates newest first, backports, DLC", () => {
    const roles = groups[0].parts.map((p) => `${p.role}:${p.entry.version || p.entry.source}`);
    expect(roles).toEqual(["base:console", "base:01.000", "update:01.020", "update:01.003", "backport:nas", "dlc:nas"]);
  });

  it("sizes a game by its largest base copy, and takes the highest firmware a non-DLC part needs", () => {
    const astro = groups[0];
    expect(astro.size).toBe(30e9);
    expect(astro.sizeUnknown).toBe(false);
    expect(astro.fw).toBe("8.00");
    expect(astro.sdk).toBe("4.50");
    const counted = new Map(astro.parts.filter((p) => p.entry.kind === "folder").map((p) => [p.entry.key, { bytes: 40e9, done: true }]));
    expect(groupSize(astro, counted)).toEqual({ bytes: 40e9, partial: false });
    // only folders: unknown until counted
    const onlyFolders = groupEntries(entries.filter((e) => e.kind === "folder"))[0];
    expect(onlyFolders.sizeUnknown).toBe(true);
    expect(groupSize(onlyFolders, counted)).toEqual({ bytes: 40e9, partial: false });
    // no base: the parts added up
    const dlcOnly = groupEntries(entries.filter((e) => e.type === "dlc" || e.type === "patch"))[0];
    expect(dlcOnly.size).toBe(3e9 + 1e6);
  });

  it("reads each part's role and format, and a base title id from a content id", () => {
    expect(roleOf({ type: "game", name: "Game BACKPORT", path: "", backport: false })).toBe("backport");
    expect(roleOf({ type: "patch", name: "x", path: "", backport: false })).toBe("update");
    expect(roleOf({ type: "patch", name: "x.pkg", path: "Game/backport/x.pkg", backport: false })).toBe("update");
    expect(roleOf({ type: "dlc", name: "dlc backport.pkg", path: "", backport: false })).toBe("dlc");
    expect(roleOf({ type: "game", name: "x", path: "", backport: true })).toBe("backport");
    expect(formatOf({ kind: "pkg", name: "a.pkg", fake: true })).toBe("fpkg");
    expect(formatOf({ kind: "image", name: "a.FFPKG", fake: false })).toBe("ffpkg");
    expect(formatOf({ kind: "image", name: "a.ffpfsc", fake: false })).toBe("ffpfs");
    expect(baseTitleId({ title_id: "", content_id: "EP0001-CUSA07842_00-JAKX" })).toBe("CUSA07842");
    expect(nameKey("Venus Vacation v1.02.exfat")).toBe(nameKey("venus-vacation.ffpkg"));
    expect(compareVersions("01.020", "01.003")).toBeGreaterThan(0);
    expect(compareVersions("13.60", "13.60")).toBe(0);
  });

  it("names an image by what the console read inside it, and says when it could not (#963)", () => {
    const scan = parseScan(
      JSON.stringify({
        complete: true,
        items: [
          { kind: "image", path: "PPSA23012.exfat", name: "PPSA23012.exfat", title: "Call of Duty: Modern Warfare II", title_id: "PPSA23012", meta: "read", mtime: 5 },
          { kind: "image", path: "b/Modern Warfare.exfat", name: "Modern Warfare.exfat", title: "Call of Duty: Modern Warfare II", title_id: "PPSA23012", meta: "read" },
          { kind: "image", path: "PPSA11111.ffpfsc", name: "PPSA11111.ffpfsc", title: "", title_id: "PPSA11111", meta: "img_compressed" },
          { kind: "image", path: "PPSA22222.exfat", name: "PPSA22222.exfat", title: "", title_id: "PPSA22222", meta: "img_damaged" },
          { kind: "image", path: "old/PPSA33333.exfat", name: "PPSA33333.exfat", title: "", title_id: "PPSA33333", meta: "../x" },
        ],
      }),
    ) as LibScan;
    expect(scan.items.map((i) => i.meta)).toEqual(["read", "read", "img_compressed", "img_damaged", ""]);
    const g = groupEntries(entriesOf([{ id: "nas", name: "NAS" }], new Map([["nas", scan]])));
    // two copies of one game under different file names: one card, its real title
    expect(g.map((x) => [x.title, x.titleUnread, x.parts.length])).toEqual([
      ["Call of Duty: Modern Warfare II", "", 2],
      ["PPSA11111", "img_compressed", 1],
      ["PPSA22222", "img_damaged", 1],
      // an older helper never said: no "not read" claim, the id all the same
      ["PPSA33333", "", 1],
    ]);
  });

  it("#1001: a game, its update and its add-on share a title id and are each listed, as what they are", () => {
    const dir = "Games/Consoles/Sony/PS5/PKGs/PPSA36543-Game";
    const same = { title: "Nested Game", title_id: "PPSA36543", content_id: "UP8103-PPSA36543_00-NESTEDGAME000000", fake: true };
    const scan: LibScan = {
      scanned: 1,
      complete: true,
      stopped: null,
      items: [
        item({ ...same, path: `${dir}/base.pkg`, name: "base.pkg", version: "01.000.000", size: 9e9 }),
        item({ ...same, path: `${dir}/update.pkg`, name: "update.pkg", type: "patch", version: "01.007.000", size: 1e9 }),
        // an update kept in the game's "backport" folder is still an update, not a second copy of the game
        item({ ...same, path: `${dir}/backport (5.xx to 10.xx)/update.pkg`, name: "update.pkg", type: "patch", version: "02.000.000", size: 2e9 }),
        item({ ...same, path: `${dir}/dlc/addon.pkg`, name: "addon.pkg", title: "Nested Game Add-On", type: "dlc", size: 5e6 }),
        // a whole game named as a backport is a backported copy, as before
        item({ ...same, path: `${dir}/Nested Game backport.pkg`, name: "Nested Game backport.pkg", version: "01.000.000", size: 8e9 }),
      ],
    };
    const sources = [{ id: "nas", name: "NAS" }];
    const g = groupEntries(entriesOf(sources, new Map([["nas", scan]])));
    expect(g.length).toBe(1);
    expect(g[0].parts.map((p) => `${p.role}:${p.entry.version}:${p.backport}`)).toEqual([
      "base:01.000.000:false",
      "update:02.000.000:true",
      "update:01.007.000:false",
      "backport:01.000.000:true",
      "dlc::false",
    ]);
    expect([g[0].updates, g[0].dlc, g[0].backports, g[0].hasBase]).toEqual([2, 1, 2, true]);
    // the game's size is its own, not an update's that happens to sit in a backport folder
    expect(g[0].size).toBe(9e9);
    const h = renderToStaticMarkup(<LibraryView {...base({ sources, scans: new Map([["nas", scan]]), open: "ps5:PPSA36543" })} />);
    expect(h).toContain(t("cw_lib_parts", { n: 5 }).replace("'", "&#x27;"));
    expect(h.match(/data-role="update"/g)?.length).toBe(2);
    expect(h).toContain(`data-role="update">${t("cw_pkg_kind_patch")}</span><span class="cw-tag">${t("cw_lib_role_backport")}</span>`);
    expect(h).toContain(`data-role="base">${t("cw_pkg_kind_game")}<`);
    expect(h).toContain(`data-role="dlc">${t("cw_pkg_kind_dlc")}<`);
    expect(h).toContain("v02.000.000");
    expect(h).toContain("backport (5.xx to 10.xx)/update.pkg");
    // every one of them can be installed from where it is
    expect(h.split(t("cw_lib_install") + "</span>").length - 1).toBe(5);
    // and each is found by its file's folder
    expect(filterGroups(g, "5.xx to 10").length).toBe(1);
    // only that folder: a folder higher up ("Games/Consoles/Sony") would match every game on the share
    expect(filterGroups(g, "sony").length).toBe(0);
  });

  it("finds a game by title, title id or a part's file name", () => {
    expect(filterGroups(groups, "ppsa01650").length).toBe(1);
    expect(filterGroups(groups, "patch-old").length).toBe(1);
    expect(filterGroups(groups, "venus").map((g) => g.title)).toEqual(["Venus Vacation v1.02"]);
  });
});

const base = (over: Partial<LibraryViewProps> = {}): LibraryViewProps => ({
  sources: [
    { id: "console", name: "This PS5" },
    { id: "3fa2c1d0", name: "NAS" },
  ],
  scans: new Map([["3fa2c1d0", parseScan(SCAN_JSON)]]),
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
describe("Library section", () => {
  it("is a view of Games, which opens on it to scan or when asked", () => {
    const ids = SECTIONS.map((s) => s.id);
    expect(ids).not.toContain("library");
    expect(SECTIONS.find((s) => s.id === "games")?.acceptsParams).toBe(true);
    expect(gamesViewOf({ scan: "1" })).toBe("library");
    expect(gamesViewOf({ view: "library" })).toBe("library");
    // #1073: Games opens on the one grid; Installed when asked
    expect(gamesViewOf(null)).toBe("library");
    expect(gamesViewOf({ view: "installed" })).toBe("installed");
  });

  it("offers Network shares, to add, edit or remove one in Files (#994)", () => {
    const h = html({ onShares: vi.fn() });
    expect(h).toContain('data-action="lib-shares"');
    expect(h).toContain(t("cw_files_smb_title"));
    // Without Files (an older page layout) there is nowhere to send it.
    expect(html({ onShares: null })).not.toContain('data-action="lib-shares"');
  });

  it("shows one card per game with its platform and format", () => {
    const h = html();
    expect(h).toContain("Astro Bot");
    expect(h).toContain(">Venus<");
    expect(h).toContain(t("cw_lib_kind_folder"));
    expect(h.match(/data-lib-key=/g)?.length).toBe(3);
  });

  it("collapses the same game found twice into one card", () => {
    const h = html({ sources: GAME_SOURCES, scans: GAME_SCANS });
    expect(h.match(/data-lib-key=/g)?.length).toBe(2);
    expect(h).toContain(t("cw_lib_badge_dlc", { n: 1 }));
    expect(h).toContain(t("cw_lib_role_backport"));
  });

  it("tags a game whose image title was not read, and says why in its detail", () => {
    const scans = new Map([
      ["nas", { scanned: 1, complete: true, stopped: null, items: [item({ kind: "image", path: "PPSA11111.ffpfsc", name: "PPSA11111.ffpfsc", title_id: "PPSA11111", meta: "img_compressed" })] }],
    ]);
    const sources = [{ id: "nas", name: "NAS" }];
    const card = html({ sources, scans });
    expect(card).toContain(">PPSA11111<");
    expect(card).toContain(t("cw_lib_title_unread"));
    expect(html({ sources, scans, open: "ps5:PPSA11111" })).toContain(t("cw_lib_unread_compressed").replace("'", "&#x27;"));
    expect(html()).not.toContain(t("cw_lib_title_unread"));
  });

  it("marks a game installed on this console", () => {
    const h = html({ sources: GAME_SOURCES, scans: GAME_SCANS, installed: new Map([["PPSA01650", { version: null }]]) });
    expect(h).toContain("cw-libcard-installed");
  });

  it("says when nothing was scanned, and when a scan stopped at its limit", () => {
    expect(html({ scans: new Map() })).toContain(t("cw_lib_never"));
    const partial = { ...(parseScan(SCAN_JSON) as LibScan), complete: false, stopped: "items" };
    expect(html({ scans: new Map([["3fa2c1d0", partial]]) })).toContain(t("cw_lib_partial", { name: "NAS" }));
    // #1001: folders too deep to look into are said too, where the scan used to call itself complete
    const deep = parseScan(JSON.stringify({ ...JSON.parse(SCAN_JSON), complete: false, stopped: "depth" })) as LibScan;
    expect(deep.stopped).toBe("depth");
    expect(html({ scans: new Map([["3fa2c1d0", deep]]) })).toContain(t("cw_lib_partial", { name: "NAS" }));
  });

  it("opens a full-screen detail with every part, its size, firmware, SDK and install state", () => {
    const h = html({
      sources: GAME_SOURCES,
      scans: GAME_SCANS,
      open: "ps5:PPSA01650",
      firmware: "7.61",
      installed: new Map([["PPSA01650", { version: "01.000" }]]),
    });
    expect(h).toContain("cw-libview");
    expect(h).toContain(t("cw_lib_parts", { n: 6 }).replace("'", "&#x27;"));
    expect(h).toContain(t("cw_lib_installed_v", { version: "01.000" }));
    expect(h).toContain(t("cw_lib_badge_update", { version: "01.020" }));
    expect(h).toContain("4.50");
    expect(h).toContain(t("cw_lib_fw_newer", { need: "8.00", have: "7.61" }));
  });

  it("offers Install for a package, Copy for a folder on a share, and Register once it is copied", () => {
    const s = parseScan(SCAN_JSON) as LibScan;
    const entries = entriesOf(base().sources, new Map([["3fa2c1d0", s]]));
    const folder = entries.find((e) => e.kind === "folder")!;
    expect(html({ open: "ps5:PPSA01650" })).toContain(t("cw_lib_install"));
    const h = html({ open: "ps4:CUSA07842" });
    expect(h).not.toContain(t("cw_lib_install"));
    expect(h).toContain(t("cw_lib_copy_here"));
    expect(h).not.toContain(t("cw_lib_register"));
    expect(html({ open: "ps4:CUSA07842", copied: { key: folder.key, path: "/mnt/usb0/homebrew/CUSA07842" } })).toContain(t("cw_lib_register"));
    expect(html({ open: "ps4:CUSA07842", onShowInFiles: vi.fn() })).toContain(t("cw_cleanup_show_in_files"));
  });

  it("#982: a game's page shows its own queued copy, never another game's, and another game can still be queued", () => {
    const entries = entriesOf(base().sources, new Map([["3fa2c1d0", parseScan(SCAN_JSON)]]));
    const folder = entries.find((e) => e.kind === "folder")!;
    const item = {
      id: 7,
      kind: "copy" as const,
      state: "running" as const,
      step: 0,
      via: "" as const,
      replace: false,
      src: folder.at,
      dest: "/mnt/usb0/homebrew/CUSA07842",
      name: "CUSA07842",
      key: folder.key,
      job: "smb:abc",
      error: "",
      wait: "",
      elapsed_s: 30,
      bytes_done: 50,
      bytes_total: 100,
      cancel: false,
    };
    const queue = { paused: false, reason: "", items: [item] };
    // The copying game: its progress and Stop, no second Copy.
    const own = html({ open: "ps4:CUSA07842", queue });
    expect(own).toContain(t("cw_queue_copying"));
    expect(own).toContain(t("cw_lib_stop"));
    expect(own).not.toContain(t("cw_lib_copy_here"));
    // Another game: nothing of that copy, and its Install is not held.
    const other = html({ open: "ps5:PPSA01650", queue });
    expect(other).not.toContain(t("cw_queue_copying"));
    expect(other).toMatch(new RegExp(`<button[^>]*class="cw-focusable cw-button is-primary"(?![^>]*disabled)[^>]*>.*?${t("cw_lib_install")}`));
    // Copied: Register the folder where the queue put it.
    const done = html({ open: "ps4:CUSA07842", queue: { ...queue, items: [{ ...item, state: "done" as const }] } });
    expect(done).toContain(t("cw_lib_register"));
  });

  it("#1017: an install the PS5 has taken offers no Stop and says why; copying its package in, it does", () => {
    const pkg = entriesOf(base().sources, new Map([["3fa2c1d0", parseScan(SCAN_JSON)]])).find((e) => e.kind === "pkg")!;
    const item = {
      id: 8,
      kind: "install" as const,
      state: "running" as const,
      step: 2,
      via: "stream" as const,
      replace: false,
      src: pkg.at,
      dest: "",
      name: "Astro Bot",
      key: pkg.key,
      job: "0123456789abcdef0123456789abcdef",
      error: "",
      wait: "",
      elapsed_s: 30,
      bytes_done: 50,
      bytes_total: 100,
      cancel: false,
    };
    const streaming = html({ open: "ps5:PPSA01650", queue: { paused: false, reason: "", items: [item] } });
    expect(streaming).not.toContain('data-action="queue-cancel"');
    expect(streaming).toContain("data-queue-unstoppable");
    expect(streaming).toContain(t("cw_queue_install_unstoppable").replace(/'/g, "&#x27;"));
    const copying = html({ open: "ps5:PPSA01650", queue: { paused: false, reason: "", items: [{ ...item, step: 0, via: "copy" as const, job: "smb:1" }] } });
    expect(copying).toContain('data-action="queue-cancel"');
    expect(copying).not.toContain("data-queue-unstoppable");
  });

  it("says when the drives for a copy could not be read, instead of reading them forever", () => {
    const e = entriesOf(base().sources, new Map([["3fa2c1d0", parseScan(SCAN_JSON)]])).find((x) => x.kind === "folder")!;
    const picker = (drives: LibraryViewProps["drives"]) => renderToStaticMarkup(<DrivePicker e={e} p={base({ drives })} onClose={vi.fn()} />);
    expect(picker(null)).toContain(t("cw_games_loading"));
    expect(picker([])).toContain(t("cw_home_err_load_storage"));
    expect(picker([])).not.toContain(t("cw_games_loading"));
  });
});
