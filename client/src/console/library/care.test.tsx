import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { ApiError } from "../api";
import { t } from "../strings";
import {
  careErrorText,
  checkVerdict,
  daysLeft,
  driveOf,
  duplicatesOf,
  inUseOf,
  keepChoice,
  loadBound,
  mountOf,
  overlaps,
  parseCheck,
  parseTrash,
  removalPlan,
  trashable,
  type Bound,
} from "./care";
import { careActions, holdStep, KeepPicker, mountName, organizeRoots, RemovalDialog, removalBytes, runRemoval, followCheck, organizePlan } from "./CareViews";
import { groupEntries } from "./group";
import { entriesOf, type Entry, type LibItem, type LibScan } from "./model";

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
const SOURCES = [
  { id: "console", name: "This PS5" },
  { id: "aaaa1111", name: "NAS" },
];

function game(console: LibItem[], share: LibItem[] = []) {
  const entries = entriesOf(SOURCES, new Map([["console", scan(console)], ["aaaa1111", scan(share)]]));
  const groups = groupEntries(entries);
  expect(groups.length).toBe(1);
  return { g: groups[0], entries };
}

const GAME = "Astro Bot";
const sizeOf = (e: Entry) => (e.size > 0 ? e.size : null);

describe("duplicates: the app's rule (one set per release, never an update or DLC)", () => {
  it("lists the full copies of a release and never an update or DLC", () => {
    const { g } = game(
      [
        item({ path: "/data/homebrew/big.pkg", name: "big.pkg", size: 900 }),
        item({ path: "/mnt/usb0/games/small.pkg", name: "small.pkg", size: 300 }),
        item({ path: "/data/homebrew/patch.pkg", name: "patch.pkg", type: "patch", size: 5000 }),
        item({ path: "/data/homebrew/dlc.pkg", name: "dlc.pkg", type: "dlc", content_id: "UP9000-PPSA01650_00-DLC0000000000001", size: 50 }),
      ],
      [item({ path: "games/share.pkg", name: "share.pkg", size: 100 })],
    );
    const d = duplicatesOf(g, sizeOf);
    expect(d.keep.map((e) => e.name)).toEqual(["big.pkg"]);
    expect(d.extra.map((e) => e.name).sort()).toEqual(["share.pkg", "small.pkg"]);
    expect(d.bytes).toBe(400);
    expect(d.sizing).toBe(false);
    expect(d.sets.map((s) => s.map((p) => p.entry.name))).toEqual([["big.pkg", "small.pkg", "share.pkg"]]);
    // copies of other sizes, no hash known: the user picks (#1096)
    expect(d.identical).toBe(false);
  });

  it("an installed game's own app.pkg on the M.2 drive is not a second copy (#1096)", () => {
    // what an older helper's scan listed: the installed game on /mnt/ext1, and the package on a share
    const { g } = game(
      [item({ path: "/mnt/ext1/user/app/PPSA01650/app.pkg", name: "app.pkg", size: 900 })],
      [item({ path: "games/astro.pkg", name: "astro.pkg", size: 900 })],
    );
    expect(g.parts.map((p) => p.entry.name)).toEqual(["astro.pkg"]);
    const d = duplicatesOf(g, sizeOf);
    expect(d.extra).toEqual([]);
    expect(d.sets).toEqual([]);
    // a copy kept elsewhere on the M.2 drive still counts, and a share's "user" folder is the user's own
    const other = game([item({ path: "/mnt/ext1/homebrew/astro.pkg", name: "astro.pkg", size: 900 })], [item({ path: "/mnt/ext1/user/app/x.pkg", name: "x.pkg", size: 900 })]);
    expect(duplicatesOf(other.g, sizeOf).sets.length).toBe(1);
  });

  it("keeps one by itself only when every copy is the same bytes (#1096)", () => {
    const { g } = game([
      item({ path: "/data/homebrew/a.pkg", name: "a.pkg", size: 500 }),
      item({ path: "/mnt/usb0/games/b.pkg", name: "b.pkg", size: 500 }),
    ]);
    expect(duplicatesOf(g, sizeOf).identical).toBe(false);
    expect(duplicatesOf(g, sizeOf, () => "abc").identical).toBe(true);
    expect(duplicatesOf(g, sizeOf, (e) => e.name).identical).toBe(false);
  });

  it("a package beside a bigger game image always asks, and the user's pick stays", () => {
    const { g } = game([
      item({ kind: "image", path: "/data/homebrew/Astro.exfat", name: "Astro.exfat", size: 900 }),
      item({ path: "/data/homebrew/astro.pkg", name: "astro.pkg", size: 300 }),
    ]);
    const d = duplicatesOf(g, sizeOf, () => "same");
    expect(d.identical).toBe(false);
    const pkg = d.sets[0].find((p) => p.entry.name === "astro.pkg")!.entry;
    const plan = keepChoice(d.sets, [pkg]);
    expect(plan.keep.map((e) => e.name)).toEqual(["astro.pkg"]);
    expect(plan.extra.map((e) => e.name)).toEqual(["Astro.exfat"]);
  });

  it("the picker starts with nothing picked and names each copy's place", () => {
    const { g } = game([
      item({ kind: "image", path: "/data/homebrew/Astro.exfat", name: "Astro.exfat", size: 900 }),
      item({ path: "/mnt/usb0/astro.pkg", name: "astro.pkg", size: 300 }),
    ]);
    const d = duplicatesOf(g, sizeOf);
    const h = renderToStaticMarkup(<KeepPicker title={GAME} sets={d.sets} sizeOf={sizeOf} onClose={() => {}} onPicked={() => {}} />);
    expect(h).toContain(t("cw_care_pick_note"));
    expect(h).not.toContain('aria-checked="true"');
    expect(h).toContain("/mnt/usb0");
    expect(h).toMatch(/data-action="care-pick-next"[^>]*disabled/);
  });

  it("two releases (other content ids) each keep their largest", () => {
    const { g } = game([
      item({ path: "/data/a.pkg", name: "a.pkg", size: 10, content_id: "EP9000-PPSA01650_00-ASTROBOT00000000" }),
      item({ path: "/data/b.pkg", name: "b.pkg", size: 20 }),
    ]);
    expect(duplicatesOf(g, sizeOf).extra).toEqual([]);
  });

  it("waits for a folder's size before it says which is largest", () => {
    const { g } = game([
      item({ kind: "folder", path: "/data/homebrew/PPSA01650", name: "PPSA01650", size: 0 }),
      item({ path: "/data/b.pkg", name: "b.pkg", size: 20 }),
    ]);
    expect(duplicatesOf(g, sizeOf).sizing).toBe(true);
  });

  it("an archive is never a duplicate to delete", () => {
    const { g } = game([
      item({ path: "/data/b.pkg", name: "b.pkg", size: 20 }),
      item({ kind: "archive", path: "/data/Astro Bot PPSA01650.7z", name: "Astro Bot PPSA01650.7z", title: "", title_id: "", content_id: "", size: 10 }),
    ]);
    expect(duplicatesOf(g, sizeOf).extra).toEqual([]);
  });
});

describe("the removal plan", () => {
  const { entries } = game(
    [item({ path: "/data/homebrew/big.pkg", name: "big.pkg", size: 900 }), item({ kind: "folder", path: "/data/homebrew/Astro", name: "Astro", size: 300 })],
    [item({ path: "games/share.pkg", name: "share.pkg", size: 100 })],
  );
  const folder = entries.find((e) => e.name === "Astro") as Entry;
  const share = entries.find((e) => e.name === "share.pkg") as Entry;

  it("a copy the console uses is kept and never ticked; a share's is final", () => {
    const bound: Bound = { registered: ["/data/homebrew/Astro"], mounted: [] };
    const plan = removalPlan([folder, share], sizeOf, bound);
    expect(plan[0]).toMatchObject({ inUse: "registered", selected: false, final: false });
    expect(plan[1]).toMatchObject({ inUse: null, selected: true, final: true });
    expect(removalBytes(plan)).toBe(100);
  });

  it("nothing on the console is ticked while what it uses is unknown", () => {
    const plan = removalPlan([folder, share], sizeOf, null);
    expect(plan[0].selected).toBe(false);
    expect(plan[1].selected).toBe(true);
  });

  it("the confirmation names every file with size and place, the safe choice has the focus, the removal is held", () => {
    const html = renderToStaticMarkup(
      <RemovalDialog
        title={GAME}
        keep={[entries.find((e) => e.name === "big.pkg") as Entry]}
        items={removalPlan([folder, share], sizeOf, { registered: [], mounted: [] })}
        onClose={vi.fn()}
        onRemoved={vi.fn()}
      />,
    );
    expect(html).toContain("Astro</span>");
    expect(html).toContain("share.pkg");
    expect(html).toContain("/data/homebrew");
    expect(html).toContain("NAS · games");
    expect(html).toContain(t("cw_care_to_trash"));
    expect(html).toContain(t("cw_care_share_final"));
    expect(html).toContain(t("cw_care_final_note"));
    // Cancel ("Keep all") is the default focus; the delete is a hold button
    expect(html).toMatch(/data-nav-default=""[^>]*data-action="care-remove-cancel"/);
    expect(html).toContain('data-action="care-remove-go"');
    expect(html).toContain(t("cw_care_hold_hint"));
  });
});

describe("removing the extra copies", () => {
  const { entries } = game(
    [item({ path: "/data/homebrew/a.pkg", name: "a.pkg", size: 900 }), item({ path: "/data/homebrew/b.pkg", name: "b.pkg", size: 300 })],
    [],
  );
  it("goes on past a failure and says which copy stayed and why", async () => {
    const plan = removalPlan(entries, sizeOf, { registered: [], mounted: [] });
    const remove = vi.fn(async (i: { entry: Entry }) => {
      if (i.entry.name === "b.pkg") throw new ApiError(409, "path_reading");
    });
    const r = await runRemoval(plan, GAME, remove);
    expect(remove).toHaveBeenCalledTimes(2);
    expect(r.gone.map((e) => e.name)).toEqual(["a.pkg"]);
    expect(r.failed).toHaveLength(1);
    expect(r.failed[0].startsWith("b.pkg: ")).toBe(true);
  });
});

describe("Check this copy", () => {
  const status = (state: "running" | "done") => ({ state, path: "/data/x.pkg", method: "bytes" as const, bytesDone: 1, bytesTotal: 2, filesDone: 0, filesTotal: 0, damage: null, problems: [], error: "" });
  const flush = () => new Promise((r) => setTimeout(r, 0));
  const e = { name: "x.pkg", at: "/data/x.pkg" } as Entry;

  it("closing while it runs stops the check on the PS5", async () => {
    const api = { start: vi.fn(async () => {}), read: vi.fn(async () => status("running")), cancel: vi.fn(async () => {}) };
    const seen: string[] = [];
    const stop = followCheck(e, { onStatus: (s) => seen.push(s.state), onError: () => {} }, api);
    await flush();
    await flush();
    expect(seen).toEqual(["running"]);
    stop();
    expect(api.cancel).toHaveBeenCalledTimes(1);
  });

  it("closing after it ended stops nothing", async () => {
    const api = { start: vi.fn(async () => {}), read: vi.fn(async () => status("done")), cancel: vi.fn(async () => {}) };
    const stop = followCheck(e, { onStatus: () => {}, onError: () => {} }, api);
    await flush();
    await flush();
    stop();
    expect(api.cancel).not.toHaveBeenCalled();
  });

  it("a check the helper refused to start is not stopped either", async () => {
    const api = { start: vi.fn(async () => { throw new ApiError(409, "check_running"); }), read: vi.fn(), cancel: vi.fn(async () => {}) };
    const errors: unknown[] = [];
    const stop = followCheck(e, { onStatus: () => {}, onError: (err) => errors.push(err) }, api);
    await flush();
    stop();
    expect(errors).toHaveLength(1);
    expect(api.cancel).not.toHaveBeenCalled();
  });
});

describe("Organize opened before any game page", () => {
  it("reads what the console uses first, so a registered game is not in the moves", async () => {
    const { entries } = game([item({ kind: "folder", path: "/data/homebrew/Astro", name: "Astro", size: 300 })]);
    const load = vi.fn(async () => ({ registered: ["/data/homebrew/Astro"], mounted: [] }));
    const plan = await organizePlan(entries, "/data/homebrew", null, load);
    expect(load).toHaveBeenCalledTimes(1);
    expect(plan.moves).toEqual([]);
    expect(plan.skipped.map((x) => x.reason)).toContain("in_use");
    // known already: not read again
    await organizePlan(entries, "/data/homebrew", { registered: [], mounted: [] }, load);
    expect(load).toHaveBeenCalledTimes(1);
  });
});

describe("in use, drives, overlaps", () => {
  it("overlap is by whole folder names, either way, case folded", () => {
    expect(overlaps("/data/a", "/data/a/b")).toBe(true);
    expect(overlaps("/data/a/b", "/data/a")).toBe(true);
    expect(overlaps("/data/a", "/data/ab")).toBe(false);
    expect(overlaps("/mnt/usb0/Game/", "/mnt/usb0/game")).toBe(true);
  });
  it("only console copies can be in use or trashed", () => {
    const e = { at: "/mnt/ext1/x.exfat", source: "console" };
    expect(inUseOf(e, { registered: [], mounted: ["/mnt/ext1/x.exfat"] })).toBe("mounted");
    expect(inUseOf({ at: "smb://a/x", source: "a" }, { registered: ["smb://a/x"], mounted: [] })).toBe(null);
    expect(trashable(e)).toBe(true);
    expect(trashable({ at: "/mnt/ps5upload/img/x", source: "console" })).toBe(false);
    expect(driveOf("/mnt/usb10/a")).toBe("/mnt/usb10");
    expect(driveOf("/data")).toBe("");
  });
  it("reads what the console uses; unknown when either list fails", async () => {
    const ok = vi.fn(async (route: string) =>
      route === "/api/apps/registered" ? { reply: { apps: [{ src: "/data/homebrew/A" }, { src: "" }] } } : { volumes: [{ source_image: "/data/x.exfat" }, {}] },
    );
    expect(await loadBound(ok as never)).toEqual({ registered: ["/data/homebrew/A"], mounted: ["/data/x.exfat"] });
    const bad = vi.fn(async () => {
      throw new ApiError(500, "x");
    });
    expect(await loadBound(bad as never)).toBe(null);
  });
  it("mountOf finds an image's mount", () => {
    expect(mountOf("/data/x.exfat", [{ path: "/data", source_image: "" }, { path: "/mnt/ps5upload/x", source_image: "/data/X.exfat" }])).toBe("/mnt/ps5upload/x");
  });
});

describe("the helper's answers", () => {
  it("trash list: sorted newest first, bad rows dropped, days left", () => {
    const items = parseTrash({
      items: [
        { id: "1-a", drive: "/data", name: "a", origin: "/data/a", when: 100, size: 1, is_dir: true },
        { id: "2-b", drive: "/data", name: "b", origin: "/data/b", when: 200 },
        { drive: "/data" },
      ],
    });
    expect(items.map((i) => i.id)).toEqual(["2-b", "1-a"]);
    expect(daysLeft({ when: 0 }, 0)).toBe(7);
    expect(daysLeft({ when: 0 }, 6 * 86400 + 1)).toBe(1);
    expect(daysLeft({ when: 0 }, 9 * 86400)).toBe(0);
  });
  it("refusals become sentences; others are left to the caller", () => {
    expect(careErrorText(new ApiError(409, "path_writing"), "A")).toBe(t("cw_care_err_writing", { name: "A" }));
    expect(careErrorText(new ApiError(409, "bound_mounted"), "A")).toBe(t("cw_care_err_mounted"));
    expect(careErrorText(new ApiError(403, "remote_off"), "A")).toBe(t("cw_care_err_remote_off"));
    expect(careErrorText(new ApiError(500, "io_error"), "A")).toBe(null);
  });
  it("check verdicts in the app's words", () => {
    const size = (n: number) => `${n} B`;
    const cut = parseCheck({ state: "done", method: "bytes", damage: { kind: "truncated", have: 10, need: 20 }, problems: [{ file: "", what: "x" }] });
    expect(checkVerdict(cut, size)).toEqual({ ok: false, text: t("cw_check_v_truncated", { have: "10 B", need: "20 B" }), fix: t("cw_check_fix_truncated") });
    const folder = parseCheck({ state: "done", method: "files", damage: null, problems: [{ file: "eboot.bin", what: "missing" }] });
    expect(checkVerdict(folder, size).text).toBe(t("cw_check_v_other", { count: 1 }));
    const fine = parseCheck({ state: "done", method: "files", problems: [] });
    expect(checkVerdict(fine, size)).toEqual({ ok: true, text: t("cw_check_ok", { how: t("cw_check_how_files") }), fix: null });
    expect(parseCheck(null).state).toBe("none");
  });
});

describe("the game page's actions and the hold", () => {
  it("offers what fits the copy and its place", () => {
    expect(careActions({ kind: "pkg", source: "console", at: "/data/a.pkg", name: "a.pkg" }, null)).toEqual(["check"]);
    expect(careActions({ kind: "image", source: "console", at: "/data/a.exfat", name: "a.exfat" }, null)).toEqual(["check", "mount"]);
    expect(careActions({ kind: "image", source: "console", at: "/data/a.exfat", name: "a.exfat" }, "/mnt/x")).toEqual(["check", "unmount"]);
    expect(careActions({ kind: "folder", source: "console", at: "/data/A", name: "A" }, null)).toEqual(["check", "compress"]);
    expect(careActions({ kind: "archive", source: "console", at: "/data/a.7z", name: "a.7z" }, null)).toEqual(["check", "extract"]);
    expect(careActions({ kind: "archive", source: "nas", at: "smb://nas/a.zip", name: "a.zip" }, null)).toEqual(["copy-extract"]);
    // a split archive on a share: unpacked where all its volumes are, not copied one volume
    expect(careActions({ kind: "archive", source: "nas", at: "smb://nas/a.part1.rar", name: "a.part1.rar" }, null)).toEqual([]);
    expect(careActions({ kind: "pkg", source: "nas", at: "smb://nas/a.pkg", name: "a.pkg" }, null)).toEqual([]);
  });
  it("acts only after about a second held; let go early cancels", () => {
    expect(holdStep(0, 500, true)).toBe(0.5);
    expect(holdStep(0, 500, false)).toBe("cancel");
    expect(holdStep(0, 1000, false)).toBe("fire");
    expect(holdStep(0, 1200, true)).toBe("fire");
  });
  it("names a mount folder after its image; offers the folders that hold games", () => {
    expect(mountName("Astro Bot.ffpkg")).toBe("Astro Bot");
    const entries = entriesOf(
      SOURCES,
      new Map([
        ["console", scan([item({ path: "/data/homebrew/a.pkg" }), item({ path: "/data/homebrew/b.pkg" }), item({ path: "/mnt/usb0/games/c.pkg" })])],
        ["aaaa1111", scan([item({ path: "PS5/d.pkg" })])],
      ]),
    );
    expect(organizeRoots(entries)).toEqual([
      { root: "/data/homebrew", label: "/data/homebrew", count: 2 },
      { root: "/mnt/usb0/games", label: "/mnt/usb0/games", count: 1 },
      { root: "smb://aaaa1111/PS5", label: "NAS · /PS5", count: 1 },
    ]);
  });
});
