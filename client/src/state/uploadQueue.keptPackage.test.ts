import { beforeEach, describe, expect, it, vi } from "vitest";

// After a confirmed Upload & install with "delete after install" off, the package copy stays on the
// PS5: the row names it, and Delete the copy removes it.
vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
vi.mock("../api/ps5", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../api/ps5")>()),
  uploadQueueLoad: vi.fn(async () => ({ items: [] })),
  uploadQueueSave: vi.fn(async () => {}),
  fsDelete: vi.fn(async () => {}),
  fsListDir: vi.fn(async () => []),
  fsMkdir: vi.fn(async () => {}),
  smpStatus: vi.fn(async () => ({ running: false })),
}));
const guard = vi.hoisted(() => ({ keeps: false }));
vi.mock("../lib/krakenGuard", () => ({ krakenGuard: async () => () => guard.keeps }));

import { fsDelete } from "../api/ps5";
import { keptPackagePath, useUploadQueueStore, type QueueItem } from "./uploadQueue";

const PATH = "/data/ps5upload/pkg_library/UP0000-PPSA01234_00-GAME.pkg";
const row = (over: Partial<QueueItem> = {}) =>
  ({
    id: "k",
    sourceKind: "pkg",
    displayName: "Game",
    resolvedDest: PATH,
    addr: "192.168.1.10",
    status: "done",
    installPhase: "done",
    deletePkgAfterInstall: false,
    ...over,
  }) as QueueItem;
const del = vi.mocked(fsDelete);
const s = () => useUploadQueueStore.getState();

beforeEach(() => {
  del.mockClear();
  guard.keeps = false;
  useUploadQueueStore.setState({ items: [], runningHosts: {}, running: false });
});

describe("keptPackagePath", () => {
  it("only after a confirmed install that was told to keep the copy", () => {
    expect(keptPackagePath(row())).toBe(PATH);
    expect(keptPackagePath(row({ sourceKind: "install", install: { via: "library", path: "/a.pkg" } }))).toBe("/a.pkg");
    expect(keptPackagePath(row({ deletePkgAfterInstall: true }))).toBeNull();
    for (const installPhase of ["unverified", "warn", "error", null] as const)
      expect(keptPackagePath(row({ installPhase }))).toBeNull();
    expect(keptPackagePath(row({ status: "failed" }))).toBeNull();
    // A stream install left nothing there.
    expect(keptPackagePath(row({ sourceKind: "install", install: { via: "stream", source: "/pc/a.pkg" } }))).toBeNull();
  });
});

describe("deleteKeptPackage", () => {
  it("deletes the copy once, and the row stops naming it", async () => {
    useUploadQueueStore.setState({ items: [row()] });
    await expect(s().deleteKeptPackage("k")).resolves.toBe(true);
    expect(del.mock.calls.map((c) => c[1])).toEqual([PATH]);
    expect(keptPackagePath(s().items[0])).toBeNull();
    await expect(s().deleteKeptPackage("k")).resolves.toBe(false);
    expect(del).toHaveBeenCalledOnce();
  });

  it("leaves a package Kraken Mount uses, or one another row is about to install", async () => {
    guard.keeps = true;
    useUploadQueueStore.setState({ items: [row()] });
    await expect(s().deleteKeptPackage("k")).resolves.toBe(false);
    guard.keeps = false;
    useUploadQueueStore.setState({
      items: [row(), row({ id: "n", status: "pending", sourceKind: "install", install: { via: "library", path: PATH } })],
    });
    await expect(s().deleteKeptPackage("k")).resolves.toBe(false);
    expect(del).not.toHaveBeenCalled();
  });
});
