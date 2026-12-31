import { beforeEach, describe, expect, it, vi } from "vitest";
import { installWindowStub } from "../test-utils/storage";

installWindowStub();
import { clearPartsRun, runParts, stopPartsRun, usePartsRun, type PartJob, type PartsRunDeps } from "./partsRun";

const GONE = { stillPresent: false, unverified: false, shadowMount: false, image: null };
const job = (kind: PartJob["kind"], action: PartJob["action"], titleId = "PPSA00001"): PartJob => ({
  id: `${titleId}:${kind}`,
  titleId,
  name: titleId,
  kind,
  bytes: 1,
  action,
});
const game = (titleId?: string, deleteSource?: string) => job("game", { do: "uninstall", deleteSource }, titleId);
const update = job("update", { do: "update", scanId: 7, items: [{ id: 3, path: "/user/patch/PPSA00001" }] });
const shots = job("screenshots", { do: "captures", paths: ["/s/a.jxr", "/s/b.jxr"] });

let calls: string[] = [];
const deps = (over: Partial<PartsRunDeps> = {}): PartsRunDeps => ({
  busy: async () => false,
  running: async () => new Set(),
  volumes: async () => [],
  removeUpdates: async (scan, ids) => (calls.push(`update ${scan} ${ids}`), { done: ids, stayed: [] }),
  removeAddon: async (id, label) => (calls.push(`addon ${id} ${label}`), { ok: true, reason: "", rc: "" }),
  uninstall: async (id, _n, src) => (calls.push(`uninstall ${id} ${src ?? "-"}`), { ...GONE, sourceDeleted: !!src }),
  deleteFile: async (p) => void calls.push(`delete ${p}`),
  ...over,
});
const result = (j: PartJob) => usePartsRun.getState().results[j.id];

beforeEach(() => {
  calls = [];
  clearPartsRun();
});

describe("removing parts of games", () => {
  it("removes each part through its own call, the update and add-ons before the game, and reads the drives again", async () => {
    const volumes = vi.fn(async () => []);
    const addons = job("addons", { do: "addons", addons: [{ label: "PACK", name: "Pack" }] });
    await runParts("h", [game(), update, addons, shots], deps({ volumes }));
    expect(calls).toEqual(["update 7 3", "addon PPSA00001 PACK", "uninstall PPSA00001 -", "delete /s/a.jxr", "delete /s/b.jxr"]);
    for (const j of [game(), update, shots]) expect(result(j)).toEqual({ state: "done" });
    expect(volumes).toHaveBeenCalledTimes(2);
    expect(usePartsRun.getState().running).toBe(false);
  });

  it("one part that stays says why and doesn't stop the next; Try again does only what is left", async () => {
    const other = game("PPSA00002");
    let broken = true;
    const d = deps({
      deleteFile: async (p) => {
        calls.push(`delete ${p}`);
        if (broken && p === "/s/b.jxr") throw new Error("fs_delete_failed");
      },
    });
    await runParts("h", [shots, other], d);
    expect(result(shots)).toMatchObject({ state: "failed", why: { why: "some_left", left: 1, total: 2 } });
    expect(result(other)).toEqual({ state: "done" });
    calls = [];
    broken = false;
    await runParts("h", [usePartsRun.getState().jobs[0]], d, true);
    expect(calls).toEqual(["delete /s/b.jxr"]);
    expect(result(shots)).toEqual({ state: "done" });
    // The other part's result is still there.
    expect(result(other)).toEqual({ state: "done" });
  });

  it("touches nothing of a running game, or when that can't be told, or while something moves files", async () => {
    const other = game("PPSA00002");
    await runParts("h", [update, shots, other], deps({ running: async () => new Set(["PPSA00001"]) }));
    expect(calls).toEqual(["uninstall PPSA00002 -"]);
    expect(result(update)).toEqual({ state: "failed", why: { why: "game_running" } });
    expect(result(shots)).toEqual({ state: "failed", why: { why: "game_running" } });
    calls = [];
    await runParts("h", [game()], deps({ running: async () => Promise.reject(new Error("down")) }));
    expect(result(game())).toEqual({ state: "failed", why: { why: "running_unknown" } });
    await runParts("h", [game()], deps({ busy: async () => true }));
    expect(result(game())).toEqual({ state: "failed", why: { why: "busy" } });
    // An install that begins while the parts go: the ones after it wait for another try.
    calls = [];
    let asked = 0;
    await runParts("h", [game(), other], deps({ busy: async () => ++asked > 2 }));
    expect(calls).toEqual(["uninstall PPSA00001 -"]);
    expect(result(other)).toEqual({ state: "failed", why: { why: "busy" } });
    // Not known whether something moves files: nothing is removed, and nothing is thrown.
    calls = [];
    await runParts("h", [game()], deps({ busy: async () => Promise.reject(new Error("down")) }));
    expect(calls).toEqual([]);
    expect(result(game())).toEqual({ state: "failed", why: { why: "busy" } });
    expect(calls).toEqual([]);
  });

  it("never calls a game gone that the PS5 still has, or files that were kept", async () => {
    const says = async (r: object, j = game()) => {
      await runParts("h", [j], deps({ uninstall: async () => ({ ...GONE, ...r }) }));
      return result(j);
    };
    expect(await says({ stillPresent: true })).toMatchObject({ why: { why: "still_present" } });
    expect(await says({ stillPresent: true, unverified: true })).toMatchObject({ why: { why: "unverified" } });
    const folder = game("PPSA00001", "/data/homebrew/A");
    expect(await says({ sourceDeleted: false, sourceError: "x" }, folder)).toMatchObject({
      why: { why: "source_kept", path: "/data/homebrew/A" },
    });
  });

  it("keeps the add-ons the PS5 refused, and takes one that is gone already as done", async () => {
    const addons = job("addons", { do: "addons", addons: ["A", "B", "C"].map((l) => ({ label: l, name: `Pack ${l}` })) });
    const answer: Record<string, object> = {
      A: { ok: true, reason: "", rc: "" },
      B: { ok: false, reason: "refused", rc: "0x80" },
      C: { ok: false, reason: "not_installed", rc: "" },
    };
    await runParts("h", [addons], deps({ removeAddon: async (_t, l) => answer[l] as never }));
    expect(result(addons)).toEqual({ state: "failed", why: { why: "addon", name: "Pack B", reason: "refused (0x80)" } });
    expect(usePartsRun.getState().jobs[0].action).toEqual({ do: "addons", addons: [{ label: "B", name: "Pack B" }] });
  });

  it("an update the clean-up skipped says why", async () => {
    const d = deps({ removeUpdates: async () => ({ done: [], stayed: [{ id: 3, reason: "sony_refused", code: "0x1" }] }) });
    await runParts("h", [update], d);
    expect(result(update)).toEqual({ state: "failed", why: { why: "cleanup", reason: "sony_refused", code: "0x1" } });
  });

  it("Stop ends it after the part being removed", async () => {
    const second = game("PPSA00002");
    const d = deps({ uninstall: async (id) => (calls.push(id), stopPartsRun(), GONE) });
    await runParts("h", [game(), second], d);
    expect(calls).toEqual(["PPSA00001"]);
    expect(result(second)).toEqual({ state: "stopped" });
  });
});
