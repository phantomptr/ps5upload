import { create } from "zustand";

import { consoleUninstallAddon } from "../api/addonUninstall";
import { engineMovesFiles } from "../api/atWork";
import { cleanupApply, cleanupApplyStatus, CleanupError } from "../api/cleanup";
import { appUnregister, fetchVolumes, fsDelete, type UnregisterResult, type Volume } from "../api/ps5";
import { consoleAddr, hostOf, mgmtAddr, transferAddr } from "../lib/addr";
import { humanizePs5Error, humanizeUninstallError } from "../lib/humanizeError";
import { readWithRetries } from "../lib/pollRead";
import { fetchRunningGames } from "../lib/runningGames";
import { consoleBusy } from "../lib/usePoll";
import type { PartKind } from "../screens/Cleanup/gameParts";
import { deleteCaptures } from "../screens/Captures/deleteCaptures";
import { audit } from "./auditLog";
import { withConsolePrefix } from "./roster";

/**
 * Removes the parts of games picked in Clean up's list, one after another, each through the call
 * its own screen uses: an update through Clean up's apply, an add-on and a game through Sony's
 * uninstall, a game's folder or image through the uninstall that deletes its source, captures as
 * the Screenshots screen deletes them. Kept outside the screen so leaving it doesn't lose what
 * happened to each part.
 */

export type PartAction =
  | { do: "update"; scanId: number; items: { id: number; path: string }[] }
  | { do: "addons"; addons: { label: string; name: string }[] }
  | { do: "uninstall"; deleteSource?: string }
  | { do: "captures"; paths: string[] };

export interface PartJob {
  /** `<title id>:<part>` */
  id: string;
  titleId: string;
  name: string;
  kind: PartKind;
  /** What it takes, as shown when it was confirmed. */
  bytes: number;
  action: PartAction;
}

/** Why a part stayed: a token the screen puts into words, with what it needs for that. */
export type Why =
  | { why: "busy" | "game_running" | "running_unknown" | "still_present" | "unverified" | "open_page" | "listed" }
  | { why: "cleanup"; reason: string; code?: string }
  | { why: "addon"; name: string; reason: string }
  | { why: "source_kept"; path: string; reason: string }
  | { why: "some_left"; left: number; total: number; reason: string }
  | { why: "error"; text: string };

export type PartResult =
  | { state: "waiting" | "running" | "done" | "stopped" }
  | { state: "failed"; why: Why };

export interface PartsRunDeps {
  /** An upload, install, copy or backup is under way. */
  busy: () => Promise<boolean>;
  running: () => Promise<ReadonlySet<string>>;
  volumes: () => Promise<Volume[]>;
  removeUpdates: (
    scanId: number,
    ids: number[],
  ) => Promise<{ done: number[]; stayed: { id: number; reason: string; code?: string }[] }>;
  removeAddon: (titleId: string, label: string) => Promise<{ ok: boolean; reason: string; rc: string }>;
  uninstall: (titleId: string, name: string, deleteSource?: string) => Promise<UnregisterResult>;
  deleteFile: (path: string) => Promise<void>;
  onDeleted?: (path: string) => void;
}

export interface PartsRunState {
  host: string | null;
  running: boolean;
  stopRequested: boolean;
  jobs: PartJob[];
  results: Record<string, PartResult>;
  /** The drives before the run and read again after it. */
  before: Volume[] | null;
  after: Volume[] | null;
}

const IDLE: PartsRunState = {
  host: null,
  running: false,
  stopRequested: false,
  jobs: [],
  results: {},
  before: null,
  after: null,
};

export const usePartsRun = create<PartsRunState>(() => ({ ...IDLE }));

/** The result was seen (or the console changed): forget it, unless it is still going on. */
export function clearPartsRun(): void {
  if (!usePartsRun.getState().running) usePartsRun.setState({ ...IDLE });
}

/** Stop once the part being removed is through. */
export function stopPartsRun(): void {
  if (usePartsRun.getState().running) usePartsRun.setState({ stopRequested: true });
}

const text = (e: unknown) => (e instanceof Error ? e.message : String(e));

/**
 * Runs `jobs` against `host`. With `again`, only these are run and the results of the others stay
 * ("Try again"). Never rejects; one part that stays never stops the next one.
 */
export async function runParts(host: string, jobs: PartJob[], deps: PartsRunDeps, again = false): Promise<void> {
  const s = usePartsRun.getState();
  if (s.running || jobs.length === 0) return;
  const key = hostOf(host);
  const keep = again && s.host === key;
  const ids = new Set(jobs.map((j) => j.id));
  usePartsRun.setState({
    host: key,
    running: true,
    stopRequested: false,
    jobs: keep ? s.jobs.map((j) => jobs.find((n) => n.id === j.id) ?? j) : jobs,
    results: {
      ...(keep ? s.results : {}),
      ...Object.fromEntries([...ids].map((id): [string, PartResult] => [id, { state: "waiting" }])),
    },
    before: null,
    after: null,
  });
  const put = (id: string, r: PartResult) => usePartsRun.setState((st) => ({ results: { ...st.results, [id]: r } }));
  const fail = (id: string, why: Why) => put(id, { state: "failed", why });
  /** An upload, install, copy or backup is under way, or that could not be asked. */
  const held = async (): Promise<Why | null> => {
    try {
      return (await deps.busy()) ? { why: "busy" } : null;
    } catch {
      return { why: "busy" };
    }
  };
  /** Whether the part may go now: asked again before each one, a game or an install can start in
   *  between. */
  const refused = async (titleId: string): Promise<Why | null> => {
    const busy = await held();
    if (busy) return busy;
    try {
      return (await deps.running()).has(titleId.toUpperCase()) ? { why: "game_running" } : null;
    } catch {
      return { why: "running_unknown" };
    }
  };
  try {
    if (await held()) {
      for (const j of jobs) fail(j.id, { why: "busy" });
      return;
    }
    usePartsRun.setState({ before: await deps.volumes().catch(() => null) });

    // The updates first, in one clean-up run: a game's update goes before the game.
    const updates = new Map<number, PartJob[]>();
    for (const j of jobs) {
      if (j.action.do !== "update") continue;
      const why = await refused(j.titleId);
      if (why) fail(j.id, why);
      else updates.set(j.action.scanId, [...(updates.get(j.action.scanId) ?? []), j]);
    }
    for (const [scanId, js] of updates) {
      if (usePartsRun.getState().stopRequested) {
        for (const j of js) put(j.id, { state: "stopped" });
        continue;
      }
      for (const j of js) put(j.id, { state: "running" });
      const itemsOf = (j: PartJob) => (j.action.do === "update" ? j.action.items : []);
      try {
        const r = await deps.removeUpdates(scanId, js.flatMap(itemsOf).map((i) => i.id));
        for (const j of js) {
          const left = itemsOf(j).find((i) => !r.done.includes(i.id));
          const said = r.stayed.find((x) => x.id === left?.id);
          if (!left) put(j.id, { state: "done" });
          else fail(j.id, { why: "cleanup", reason: said?.reason ?? "cancelled", code: said?.code });
        }
      } catch (e) {
        const reason = e instanceof CleanupError ? e.reason : "";
        for (const j of js) fail(j.id, reason ? { why: "cleanup", reason, code: text(e) } : { why: "error", text: text(e) });
      }
    }

    // Then add-ons, which need their game's title, and the rest in the order ticked.
    const rest = jobs.filter((j) => j.action.do !== "update");
    for (const j of [...rest.filter((r) => r.kind === "addons"), ...rest.filter((r) => r.kind !== "addons")]) {
      if (usePartsRun.getState().stopRequested) {
        put(j.id, { state: "stopped" });
        continue;
      }
      put(j.id, { state: "running" });
      const why = (await refused(j.titleId)) ?? (await removePart(j, deps));
      if (why) fail(j.id, why);
      else put(j.id, { state: "done" });
    }
    usePartsRun.setState({ after: await deps.volumes().catch(() => null) });
  } finally {
    usePartsRun.setState({ running: false, stopRequested: false });
  }
}

/** Null once it is gone, else why it stayed. What is left of it is kept in the job, so "Try again"
 *  does only that. */
async function removePart(j: PartJob, deps: PartsRunDeps): Promise<Why | null> {
  const a = j.action;
  const leave = (action: PartAction) =>
    usePartsRun.setState((s) => ({ jobs: s.jobs.map((x) => (x.id === j.id ? { ...x, action } : x)) }));
  if (a.do === "addons") {
    const left: { label: string; name: string }[] = [];
    let why: Why | null = null;
    for (const add of a.addons) {
      const r = await deps.removeAddon(j.titleId, add.label);
      if (r.ok || r.reason === "not_installed") continue;
      left.push(add);
      why ??= { why: "addon", name: add.name, reason: r.rc ? `${r.reason} (${r.rc})` : r.reason };
    }
    leave({ do: "addons", addons: left });
    return why;
  }
  if (a.do === "captures") {
    const r = await deleteCaptures(a.paths, deps.deleteFile);
    r.deleted.forEach((p) => deps.onDeleted?.(p));
    leave({ do: "captures", paths: r.failed.map((f) => f.path) });
    return r.failed.length === 0
      ? null
      : { why: "some_left", left: r.failed.length, total: a.paths.length, reason: humanizePs5Error(r.failed[0].error) };
  }
  if (a.do !== "uninstall") return { why: "open_page" };
  try {
    const r = await deps.uninstall(j.titleId, j.name, a.deleteSource);
    // (Unconfirmed also says "still present".)
    if (r.unverified) return { why: "unverified" };
    if (r.stillPresent) return { why: "still_present" };
    if (a.deleteSource && !r.sourceDeleted)
      return { why: "source_kept", path: a.deleteSource, reason: humanizePs5Error(r.sourceError ?? "") };
    return null;
  } catch (e) {
    return { why: "error", text: humanizeUninstallError(text(e)) };
  }
}

const APPLY_POLL_MS = 1000;

/** The real calls against one console. */
export function consolePartsDeps(host: string): PartsRunDeps {
  return {
    busy: async () => consoleBusy(host) || (await engineMovesFiles()),
    running: async () => new Set([...(await fetchRunningGames(mgmtAddr(host))).keys()].map((id) => id.toUpperCase())),
    volumes: () => fetchVolumes(transferAddr(host)),
    async removeUpdates(scanId, ids) {
      const { apply_id } = await cleanupApply(host, scanId, ids);
      const read = () => readWithRetries(() => cleanupApplyStatus(host, apply_id));
      let st = await read();
      while (st.state === "running") {
        await new Promise((r) => setTimeout(r, APPLY_POLL_MS));
        st = await read();
      }
      return { done: st.done, stayed: [...st.skipped, ...st.failed] };
    },
    removeAddon: (titleId, label) => consoleUninstallAddon(host, titleId, label),
    async uninstall(titleId, name, deleteSource) {
      const res = await appUnregister(transferAddr(host), titleId, deleteSource ? { deleteSource } : undefined);
      audit("app_uninstall", withConsolePrefix(host, name), { context: titleId });
      if (deleteSource && res.sourceDeleted) audit("fs_delete", withConsolePrefix(host, deleteSource), { context: titleId });
      return res;
    },
    deleteFile: (path) => fsDelete(consoleAddr(host), path),
    onDeleted: (path) => audit("fs_delete", withConsolePrefix(host, path)),
  };
}
