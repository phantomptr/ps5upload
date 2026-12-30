import { beforeEach, describe, expect, it, vi } from "vitest";

const box = vi.hoisted(() => new Map<string, string>());
vi.mock("../lib/safeStorage", () => ({
  safeGetItem: (k: string) => box.get(k) ?? null,
  safeSetItem: (k: string, v: string) => void box.set(k, v),
}));

import type { ArchiveLinkList } from "../api/archiveLinks";
import { applyArchiveLists, archiveListFolders } from "./archiveLinks";
import { leftoverInUse } from "./archiveInstall";
import { useTaskStore } from "./tasks";

const DEST = "/user/data/ps5upload/pkg_library/rar_G_1";
const list = (over: Partial<ArchiveLinkList> = {}): ArchiveLinkList => ({
  id: "l1",
  console: "10.0.0.5",
  added_at_ms: Date.now(),
  install: true,
  state: "running",
  active: true,
  code: null,
  first_archive: null,
  links: [
    { id: "a", name: "G.part1.rar", path: "/dl/G.part1.rar", status: "done", written: 9, total: 9, error: null },
    { id: "b", name: "G.part2.rar", path: "/dl/G.part2.rar", status: "running", written: 3, total: 9, error: null },
  ],
  units: [],
  ...over,
});
const tasks = () => useTaskStore.getState().tasks;

describe("the engine's lists of links, in Activity", () => {
  beforeEach(() => useTaskStore.setState({ tasks: [] }));

  it("shows a list this window did not start, as one row with its progress", () => {
    applyArchiveLists([list()]);
    applyArchiveLists([list()]);
    expect(tasks()).toHaveLength(1);
    expect(tasks()[0]).toMatchObject({
      label: "Packages from G.part1.rar",
      detail: "Downloading file 2 of 2 to this computer…",
      progress: { current: 3, total: 9, unit: "bytes" },
      control: { owner: "archive-download", listId: "l1" },
    });
  });

  it("says that it waits for the PS5", () => {
    applyArchiveLists([list({ state: "waiting_console" })]);
    expect(tasks()[0].status).toBe("running");
    expect(tasks()[0].detail).toContain("Waiting for the PS5");
  });

  it("ends the row as the list ended, and makes none for a list that was over before", () => {
    applyArchiveLists([list({ active: false, state: "done" })]);
    expect(tasks()).toHaveLength(0);
    applyArchiveLists([list()]);
    applyArchiveLists([list({ active: false, state: "needs_password" })]);
    expect(tasks()[0]).toMatchObject({ status: "failed", detail: "This archive needs a password." });
  });

  it("does not call a list done whose package the PS5 never confirmed", () => {
    const unit = (status: "done" | "unverified", message: string | null) => ({
      id: "u1",
      name: "G.part1.rar",
      status: "done" as const,
      stage: "" as const,
      dest: null,
      done_bytes: 0,
      total_bytes: 0,
      packages: [
        { name: "game.pkg", status: "done" as const, message: null },
        { name: "update.pkg", status, message },
      ],
      error: null,
      code: null,
    });
    applyArchiveLists([list()]);
    applyArchiveLists([list({ active: false, state: "done", units: [unit("unverified", "Check on the PS5.")] })]);
    expect(tasks()[0]).toMatchObject({ status: "unverified", detail: "update.pkg: Check on the PS5." });
    // Every package confirmed: done.
    useTaskStore.setState({ tasks: [] });
    applyArchiveLists([list()]);
    applyArchiveLists([list({ active: false, state: "done", units: [unit("done", null)] })]);
    expect(tasks()[0]).toMatchObject({ status: "done", detail: "" });
  });

  it("does not take a row of its own over a reload as interrupted", async () => {
    vi.stubGlobal("window", {});
    const row = { id: "t", kind: "download", status: "running", control: { owner: "archive-download", listId: "l1" } };
    vi.resetModules();
    for (const key of ["ps5upload.tasks.v1", ...box.keys()]) box.set(key, JSON.stringify({ tasks: [row] }));
    const { useTaskStore: reloaded } = await import("./tasks");
    vi.unstubAllGlobals();
    expect(reloaded.getState().tasks).toEqual([]);
  });

  it("keeps a folder the engine still unpacks to out of the leftovers", () => {
    const unit = {
      id: "u", name: "G.part1.rar", status: "running" as const, stage: "unpack" as const, dest: DEST,
      done_bytes: 0, total_bytes: 0, packages: [], error: null, code: null,
    };
    applyArchiveLists([list({ units: [unit] })]);
    expect(archiveListFolders("10.0.0.5:9113")).toEqual([DEST]);
    expect(leftoverInUse(DEST, "10.0.0.5", [])).toBe(true);
    applyArchiveLists([list({ units: [{ ...unit, status: "failed" }] })]);
    expect(leftoverInUse(DEST, "10.0.0.5", [])).toBe(false);
  });
});
