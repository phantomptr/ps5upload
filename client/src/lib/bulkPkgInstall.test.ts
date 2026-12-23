import { describe, expect, it, vi } from "vitest";
import {
  addAllInOrder,
  defaultInstallOrder,
  hasInstallable,
  installAllInOrder,
  kindOfCategory,
  moveItem,
  planBulkInstall,
  summarizeOutcomes,
  totalBytes,
  type PkgKind,
} from "./bulkPkgInstall";

const file = (name: string, size = 10) => ({ name, kind: "file", size });
const dir = (name: string) => ({ name, kind: "dir", size: 0 });

describe("planBulkInstall", () => {
  it("keeps packages and says why the rest are skipped", () => {
    const entries = [file("Game.pkg", 100), file("notes.txt"), dir("Saves"), file("Dlc.PKG", 5), file("x.fpkg", 7)];
    const plan = planBulkInstall(["notes.txt", "Game.pkg", "Saves", "Dlc.PKG", "x.fpkg"], entries);
    expect(plan.pkgs).toEqual([
      { name: "Game.pkg", size: 100 },
      { name: "Dlc.PKG", size: 5 },
      { name: "x.fpkg", size: 7 },
    ]);
    expect(plan.skipped).toEqual([
      { name: "notes.txt", reason: "not_pkg" },
      { name: "Saves", reason: "folder" },
    ]);
  });

  it("counts split parts into their first part and skips the later parts", () => {
    const entries = [
      file("Big.pkg", 100),
      file("Big.pkg.0", 50),
      file("Big.pkg.1", 25),
      file("Set_0.pkg", 10),
      file("Set_1.pkg", 20),
      file("Lone_1.pkg", 3),
    ];
    const plan = planBulkInstall(entries.map((e) => e.name), entries);
    expect(plan.pkgs).toEqual([
      { name: "Big.pkg", size: 175, parts: true },
      { name: "Set_0.pkg", size: 30, parts: true },
      // No Lone_0.pkg here: it is a package of its own.
      { name: "Lone_1.pkg", size: 3 },
    ]);
    expect(plan.skipped).toEqual([
      { name: "Big.pkg.0", reason: "split_part" },
      { name: "Big.pkg.1", reason: "split_part" },
      { name: "Set_1.pkg", reason: "split_part" },
    ]);
  });

  it("knows a set numbered with leading zeros", () => {
    const entries = [file("Set_00.pkg", 10), file("Set_01.pkg", 20)];
    const plan = planBulkInstall(entries.map((e) => e.name), entries);
    expect(plan.pkgs).toEqual([{ name: "Set_00.pkg", size: 30, parts: true }]);
    expect(plan.skipped).toEqual([{ name: "Set_01.pkg", reason: "split_part" }]);
  });

  it("uses the caller's idea of a package (the Minion page installs .pkg only)", () => {
    const entries = [file("a.pkg"), file("b.fpkg")];
    const plan = planBulkInstall(["a.pkg", "b.fpkg"], entries, (n) => /\.pkg$/i.test(n));
    expect(plan.pkgs.map((p) => p.name)).toEqual(["a.pkg"]);
    expect(plan.skipped).toEqual([{ name: "b.fpkg", reason: "not_pkg" }]);
  });

  it("ignores names no longer listed", () => {
    expect(planBulkInstall(["gone.pkg"], [file("a.pkg")])).toEqual({ pkgs: [], skipped: [] });
  });

  it("hasInstallable is true only with a package selected", () => {
    const entries = [file("a.pkg"), file("b.txt"), dir("c")];
    expect(hasInstallable(["b.txt", "c"], entries)).toBe(false);
    expect(hasInstallable(["b.txt", "a.pkg"], entries)).toBe(true);
  });
});

describe("ordering", () => {
  it("reads the category as a kind", () => {
    expect(kindOfCategory("gd")).toBe("base");
    expect(kindOfCategory("GP")).toBe("update");
    expect(kindOfCategory("ac")).toBe("dlc");
    expect(kindOfCategory("")).toBe("unknown");
    expect(kindOfCategory(null)).toBe("unknown");
    expect(kindOfCategory("xx")).toBe("unknown");
  });

  it("puts base games, then updates, then DLC, each by name; unread ones last", () => {
    const kinds: Record<string, PkgKind> = {
      "dlc-b.pkg": "dlc",
      "dlc-a.pkg": "dlc",
      "update-10.pkg": "update",
      "update-9.pkg": "update",
      "zzz-base.pkg": "base",
      "aaa-unread.pkg": "unknown",
      "base.pkg": "base",
    };
    const items = Object.keys(kinds).map((name) => ({ name }));
    expect(defaultInstallOrder(items, (i) => kinds[i.name]).map((i) => i.name)).toEqual([
      "base.pkg",
      "zzz-base.pkg",
      "update-9.pkg",
      "update-10.pkg",
      "dlc-a.pkg",
      "dlc-b.pkg",
      "aaa-unread.pkg",
    ]);
  });

  it("moves an item up or down and stays put at the ends", () => {
    expect(moveItem(["a", "b", "c"], 2, -1)).toEqual(["a", "c", "b"]);
    expect(moveItem(["a", "b", "c"], 0, 1)).toEqual(["b", "a", "c"]);
    expect(moveItem(["a", "b", "c"], 0, -1)).toEqual(["a", "b", "c"]);
    expect(moveItem(["a", "b", "c"], 2, 1)).toEqual(["a", "b", "c"]);
  });

  it("adds up the sizes", () => {
    expect(totalBytes([{ size: 5 }, { size: 7 }, { size: -1 }])).toBe(12);
  });
});

describe("installAllInOrder", () => {
  it("queues N installs in order at once, and one failing does not stop the rest", async () => {
    const started: string[] = [];
    const resolvers = new Map<string, (r: { ok: boolean; message?: string; unverified?: boolean }) => void>();
    const start = (it: { name: string }) => {
      started.push(it.name);
      return new Promise<{ ok: boolean; message?: string; unverified?: boolean }>((res) => resolvers.set(it.name, res));
    };
    const items = [{ name: "base.pkg" }, { name: "update.pkg" }, { name: "dlc1.pkg" }, { name: "dlc2.pkg" }];
    const run = installAllInOrder(items, start);
    // Every one is in the queue before any finished, in the order given.
    expect(started).toEqual(["base.pkg", "update.pkg", "dlc1.pkg", "dlc2.pkg"]);
    resolvers.get("dlc2.pkg")!({ ok: true });
    resolvers.get("update.pkg")!({ ok: false, message: "The PS5 refused the package" });
    resolvers.get("base.pkg")!({ ok: true });
    resolvers.get("dlc1.pkg")!({ ok: true, unverified: true, message: "Check the PS5" });
    const out = await run;
    expect(out).toEqual([
      { name: "base.pkg", ok: true },
      { name: "update.pkg", ok: false, message: "The PS5 refused the package" },
      { name: "dlc1.pkg", ok: true, unverified: true, message: "Check the PS5" },
      { name: "dlc2.pkg", ok: true },
    ]);
    const sum = summarizeOutcomes(out);
    expect(sum.total).toBe(4);
    expect(sum.installed).toBe(2);
    expect(sum.failed.map((f) => f.name)).toEqual(["update.pkg"]);
    expect(sum.unverified.map((f) => f.name)).toEqual(["dlc1.pkg"]);
  });

  it("a start that throws fails that package only", async () => {
    const start = vi.fn((it: { name: string }) => {
      if (it.name === "b.pkg") throw new Error("The install queue is not ready yet.");
      return Promise.resolve({ ok: true });
    });
    const out = await installAllInOrder([{ name: "a.pkg" }, { name: "b.pkg" }, { name: "c.pkg" }], start);
    expect(start).toHaveBeenCalledTimes(3);
    expect(out).toEqual([
      { name: "a.pkg", ok: true },
      { name: "b.pkg", ok: false, message: "The install queue is not ready yet." },
      { name: "c.pkg", ok: true },
    ]);
  });
});

describe("addAllInOrder", () => {
  it("adds one after another in order and carries on past a failed add", async () => {
    const order: string[] = [];
    let inFlight = 0;
    const add = async (it: { name: string }) => {
      inFlight++;
      expect(inFlight).toBe(1);
      order.push(it.name);
      await Promise.resolve();
      inFlight--;
      if (it.name === "b.pkg") throw new Error("busy");
    };
    const r = await addAllInOrder([{ name: "a.pkg" }, { name: "b.pkg" }, { name: "c.pkg" }], add);
    expect(order).toEqual(["a.pkg", "b.pkg", "c.pkg"]);
    expect(r).toEqual({ added: ["a.pkg", "c.pkg"], failed: [{ name: "b.pkg", message: "busy" }] });
  });
});
