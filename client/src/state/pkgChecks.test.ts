import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
vi.mock("../api/ps5", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../api/ps5")>()),
  pkgInstallPreflight: vi.fn(),
}));

import { pkgInstallPreflight, type Volume } from "../api/ps5";
import { installedFromPreflight } from "../lib/packageChecks";
import { answerInstallAsk, registerInstallAskHost, useInstallAskStore } from "./installAsk";
import {
  askAboutPackages,
  factToShow,
  gamesComing,
  packageQuestion,
  reasonToAsk,
  resetPkgFacts,
  type PkgToCheck,
} from "./pkgChecks";
import type { QueueItem } from "./uploadQueue";

const GB = 1e9;
const HOST = "192.168.1.10";
const pkg = (over: Partial<PkgToCheck> = {}): PkgToCheck => ({
  path: "/pc/game.pkg",
  label: "Game",
  contentId: "UP0000-PPSA01234_00-GAME000000000000",
  category: "gd",
  platform: "ps5",
  appVer: "01.00",
  bytes: 50 * GB,
  ...over,
});
const update = (over: Partial<PkgToCheck> = {}) =>
  pkg({ path: "/pc/update.pkg", label: "Update", category: "gp", appVer: "01.04", bytes: GB, ...over });
const facts = (state: string, installedVersion: string | null, p: PkgToCheck) =>
  installedFromPreflight(p.appVer ?? "", { state, installedVersion }, p.platform ?? undefined);
const drive = (free: number): Volume[] =>
  [{ path: "/data", fs_type: "bfs", total_bytes: 2000 * GB, free_bytes: free, allocatable_bytes: free, writable: true }] as unknown as Volume[];
const none: ReadonlySet<string> = new Set();
const ask = (pkgs: PkgToCheck[], states: [string, string | null][], volumes = drive(900 * GB), coming = none) =>
  packageQuestion(pkgs, new Map(pkgs.map((p, i) => [p.path, facts(states[i][0], states[i][1], p)])), coming, volumes);

describe("reasonToAsk", () => {
  it("asks about a game that is there, and an update that is not newer", () => {
    expect(reasonToAsk(pkg(), facts("installed", "01.00", pkg()), none)).toBe("game");
    expect(reasonToAsk(pkg(), facts("different_version_installed", "01.02", pkg()), none)).toBe("game");
    expect(reasonToAsk(pkg(), facts("not_installed", null, pkg()), none)).toBeNull();
    expect(reasonToAsk(update(), facts("installed", "01.04", update()), none)).toBe("update");
    expect(reasonToAsk(update(), facts("different_version_installed", "01.02", update()), none)).toBeNull();
    // Not known is never a reason.
    expect(reasonToAsk(pkg(), null, none)).toBeNull();
  });

  it("a missing game: asked for a PS4 update, only said for a PS5 one, nothing when it comes too", () => {
    const ps4 = update({ platform: "ps4", contentId: "UP0000-CUSA01234_00-GAME000000000000" });
    expect(reasonToAsk(ps4, facts("base_missing", null, ps4), none)).toBe("no-game");
    expect(reasonToAsk(ps4, facts("base_missing", null, ps4), new Set(["CUSA01234"]))).toBeNull();
    const ps5 = facts("base_missing", null, update())!;
    expect(reasonToAsk(update(), ps5, none)).toBeNull();
    expect(factToShow(update(), ps5, none)).toBe(ps5);
    expect(factToShow(update(), ps5, new Set(["PPSA01234"]))).toBeNull();
  });
});

describe("gamesComing", () => {
  it("counts games in the list and on this console's queue, not failed ones or another console's", () => {
    const q = (over: Partial<QueueItem>) =>
      ({ sourceKind: "install", category: "gd", contentId: "UP0000-CUSA07777_00-X", addr: HOST, status: "pending", ...over }) as QueueItem;
    expect([...gamesComing([pkg(), update()], [], HOST)]).toEqual(["PPSA01234"]);
    expect([...gamesComing([], [q({})], HOST)]).toEqual(["CUSA07777"]);
    expect([...gamesComing([], [q({ status: "failed" }), q({ addr: "10.0.0.9" })], HOST)]).toEqual([]);
  });
});

describe("packageQuestion", () => {
  it("is null when there is nothing to say", () => {
    expect(ask([pkg()], [["not_installed", null]])).toBeNull();
  });

  it("one installed game: the install's own Reinstall question, and what a yes covers", () => {
    const q = ask([pkg()], [["installed", "01.00"]]);
    expect(q).toMatchObject({ title: "Reinstall Game?", confirmLabel: "Reinstall", destructive: true });
    expect([...q!.consents]).toEqual([["/pc/game.pkg", { replaces: "game" }]]);
  });

  it("one that is too big: the space question", () => {
    const q = ask([pkg()], [["not_installed", null]], drive(20 * GB));
    expect(q?.title).toBe("Not enough space for Game?");
    expect(q?.destructive).toBeFalsy();
    expect([...q!.consents]).toEqual([["/pc/game.pkg", { space: true }]]);
  });

  it("several: asked once, each package answered for itself", () => {
    const other = pkg({ path: "/pc/other.pkg", label: "Other", contentId: "UP0000-PPSA05555_00-OTHER00000000000" });
    const q = ask([pkg(), other, update({ contentId: "UP0000-PPSA06666_00-U" })], [
      ["installed", "01.00"],
      ["not_installed", null],
      ["installed", "01.04"],
    ]);
    expect(q?.title).toBe("Before you install");
    expect(q?.message).toContain("Game is installed already");
    expect(q?.message).toContain("Update: the game has this update");
    expect(q?.message).not.toContain("Other");
    expect([...q!.consents]).toEqual([
      ["/pc/game.pkg", { replaces: "game" }],
      ["/pc/update.pkg", { replaces: "update" }],
    ]);
  });

  it("adds the packages up for the room they need", () => {
    const many = [1, 2, 3].map((n) => pkg({ path: `/pc/${n}.pkg`, contentId: `UP0000-PPSA0000${n}_00-X` }));
    const states: [string, string | null][] = many.map(() => ["not_installed", null]);
    expect(ask(many, states, drive(250 * GB))).toBeNull();
    const q = ask(many, states, drive(100 * GB));
    expect(q?.message).toMatch(/^This needs about/);
    expect(q?.consents.size).toBe(3);
  });
});

describe("askAboutPackages", () => {
  let unregister = () => {};
  beforeEach(() => {
    resetPkgFacts();
    unregister = registerInstallAskHost();
    vi.mocked(pkgInstallPreflight).mockReset();
  });
  afterEach(() => unregister());
  const reply = (state: string) =>
    vi.mocked(pkgInstallPreflight).mockResolvedValue({ state, installedVersion: "01.00" } as never);
  const until = async (ok: () => boolean) => {
    for (let i = 0; i < 100 && !ok(); i++) await new Promise((r) => setTimeout(r, 2));
  };

  it("goes on without a word when nothing needs asking", async () => {
    reply("not_installed");
    await expect(askAboutPackages(HOST, [pkg()], [], drive(900 * GB))).resolves.toEqual(new Map());
    expect(useInstallAskStore.getState().pending).toHaveLength(0);
  });

  it("a yes comes back as consent, a no as null", async () => {
    reply("installed");
    for (const yes of [true, false]) {
      const run = askAboutPackages(HOST, [pkg()], [], drive(900 * GB));
      await until(() => useInstallAskStore.getState().pending.length > 0);
      answerInstallAsk(yes);
      expect(await run).toEqual(yes ? new Map([["/pc/game.pkg", { replaces: "game" }]]) : null);
    }
    // Read once: the pick's reading serves the press.
    expect(pkgInstallPreflight).toHaveBeenCalledOnce();
  });

  it("a check that does not come back in time asks nothing (the install's own guard still does)", async () => {
    vi.mocked(pkgInstallPreflight).mockReturnValue(new Promise(() => {}));
    await expect(askAboutPackages(HOST, [pkg()], [], drive(900 * GB), 20)).resolves.toEqual(new Map());
  });
});
