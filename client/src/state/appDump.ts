import { create } from "zustand";

import {
  appDump,
  dumpGoesOn,
  DumpNoAnswer,
  dumpRuns,
  DUMPS_WAIT_MS,
  type AppDumpRequest,
  type AppDumpResult,
  type DumpRun,
} from "../api/appDump";
import { fsOpCancel, fsOpStatus } from "../api/ps5";
import { hostOf, transferAddr } from "../lib/addr";
import { savingHere, savingHereText, type SavingHere } from "../lib/savingHere";
import { interruptedAtLoad, useTaskStore } from "./tasks";
import { beginTask, type TaskHandle } from "./trackTask";
import { trStatic } from "../lib/trStatic";

export type DumpState = "waiting" | "running" | "done" | "failed" | "cancelled";

export interface DumpJob {
  id: number;
  host: string;
  name: string;
  req: AppDumpRequest;
  state: DumpState;
  done: number;
  total: number;
  /** Set once copying has started (before that the game is being started). */
  copying: boolean;
  /** How long nothing has come from the PS5, in milliseconds (0 when it is not worth a word). */
  silentMs?: number;
  /** What was copied has arrived, and this computer still makes the files permanent. */
  saving?: SavingHere;
  result?: AppDumpResult;
  error?: string;
  /** The folder on the PS5 of a dump that was cut off or stopped, when the next try goes on there. */
  keptOn?: string;
  stopping?: boolean;
}

interface DumpStore {
  jobs: DumpJob[];
  add: (host: string, name: string, req: AppDumpRequest) => void;
  cancel: (id: number) => void;
  /** Drop one finished job from the list (a running or waiting one stays). */
  dismiss: (id: number) => void;
}

const patch = (id: number, p: Partial<DumpJob>) =>
  useAppDumpStore.setState((s) => ({ jobs: s.jobs.map((j) => (j.id === id ? { ...j, ...p } : j)) }));

/** A shorter silence is normal: a slow drive, a break in the Wi-Fi. */
const SILENT_AFTER_MS = 10_000;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** How often the engine is asked how a dump ended that this page has no open request for. */
const END_LOOK_MS = 3_000;
/** An engine that doesn't answer for this long is given up on. Counted try by try, each with its
 *  own wait at most: the clock alone runs on while a phone or laptop sleeps (#1456). */
const ENGINE_GONE_MS = 10 * 60_000;

/** Waits until the engine says how dump `id` ended (#1456). `lost`: why this page's own request
 *  for it got no answer. */
async function endOf(id: number, lost?: Error): Promise<AppDumpResult> {
  let silent = 0;
  for (;;) {
    const asked = Date.now();
    let runs: DumpRun[] | null | undefined;
    try {
      runs = await dumpRuns();
      silent = 0;
    } catch (e) {
      silent += END_LOOK_MS + Math.min(Date.now() - asked, DUMPS_WAIT_MS);
      if (silent >= ENGINE_GONE_MS) throw lost ?? e;
    }
    if (runs !== undefined) {
      const run = runs?.find((r) => r.opId === id);
      // An older engine keeps no list; one that started again has forgotten its dumps.
      if (!run) throw lost ?? new Error("the engine restarted while the dump ran");
      if (run.state === "cancelled") throw new Error("cancelled");
      if (run.state === "failed") throw new Error(run.error || "the dump ended without a reason");
      if (run.state === "done" && run.result) return run.result;
    }
    await sleep(END_LOOK_MS);
  }
}

const taskLabel = (name: string) => trStatic("task_dump", "Dump {name}", { name });

/** One dump per console at a time (the helper runs one); the next waits its turn. */
async function runNext(host: string): Promise<void> {
  const { jobs } = useAppDumpStore.getState();
  if (jobs.some((j) => j.host === host && j.state === "running")) return;
  const job = jobs.find((j) => j.host === host && j.state === "waiting");
  if (!job) return;
  patch(job.id, { state: "running" });
  const task = beginTask({
    kind: "app-dump",
    origin: "games",
    label: taskLabel(job.name),
    consoleId: host,
    payload: { dumpId: job.id },
  });
  await follow(job, task, () =>
    appDump(transferAddr(host), job.req, job.id, job.name).catch((e: unknown) => {
      if (e instanceof DumpNoAnswer) return endOf(job.id, e);
      throw e;
    }),
  );
}

/** Shows a running dump's progress until `ended` settles, then how it went. */
async function follow(job: DumpJob, task: TaskHandle, ended: () => Promise<AppDumpResult>): Promise<void> {
  const { host } = job;
  const addr = transferAddr(host);
  let finished = false;
  const poller = (async () => {
    while (!finished) {
      try {
        const snap = await fsOpStatus(addr, job.id);
        const silent = snap.silent_ms ?? 0;
        patch(job.id, { silentMs: silent >= SILENT_AFTER_MS ? silent : 0 });
        if (snap.total_bytes > 0) {
          const saving = savingHere(snap);
          patch(job.id, { copying: true, done: snap.bytes_copied, total: snap.total_bytes, saving });
          // No bytes come meanwhile, which is not a dump that has stalled.
          if (saving) task.report({ stage: savingHereText(saving) });
          else {
            const progress = { current: snap.bytes_copied, total: snap.total_bytes, unit: "bytes" as const };
            task.report({ stage: undefined, progress });
          }
        }
      } catch {
        // Not registered yet (the game is starting) or already finished.
      }
      await sleep(1000);
    }
  })();
  try {
    const result = await ended();
    patch(job.id, { state: "done", result, done: result.bytes, total: result.bytes, copying: true });
    task.done();
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    const cancelled = msg === "cancelled";
    patch(job.id, { state: cancelled ? "cancelled" : "failed", error: cancelled ? undefined : msg });
    if (cancelled) task.done();
    else task.fail(e);
    // Refused: that folder holds a finished dump, or one another device is making right now.
    const refused = /dump_exists|dump_busy|BUSY/.test(msg);
    const folder = job.req.toComputer || refused ? "" : dumpFolder(job.req);
    // Not waited for: a PS5 that is off takes a while not to answer.
    if (folder) void dumpGoesOn(addr, folder).then((on) => on && patch(job.id, { keptOn: folder }));
  } finally {
    finished = true;
    await poller;
    void runNext(host);
  }
}

export const useAppDumpStore = create<DumpStore>(() => ({
  jobs: [],
  add(host, name, req) {
    const id = Math.floor(Math.random() * Number.MAX_SAFE_INTEGER);
    useAppDumpStore.setState((s) => ({
      jobs: [...s.jobs, { id, host, name, req, state: "waiting", done: 0, total: 0, copying: false }],
    }));
    void runNext(host);
  },
  cancel(id) {
    const job = useAppDumpStore.getState().jobs.find((j) => j.id === id);
    if (!job) return;
    if (job.state === "waiting") {
      patch(id, { state: "cancelled" });
      return;
    }
    if (job.state === "running") {
      patch(id, { stopping: true });
      void fsOpCancel(transferAddr(job.host), id).catch(() => {});
    }
  },
  dismiss(id) {
    useAppDumpStore.setState((s) => ({
      jobs: s.jobs.filter((j) => j.id !== id || j.state === "waiting" || j.state === "running"),
    }));
  },
}));

/** Takes in what the engine runs and this page doesn't know: a dump started before the page was
 *  closed, in another browser or on another device (#1456). One that ended meanwhile only settles
 *  the task this browser kept of it. */
export function adoptDumps(runs: readonly DumpRun[]): void {
  for (const run of runs) {
    if (!run.opId || useAppDumpStore.getState().jobs.some((j) => j.id === run.opId)) continue;
    const kept = useTaskStore
      .getState()
      .tasks.find((t) => t.kind === "app-dump" && t.status === "interrupted" && t.payload.dumpId === run.opId);
    if (run.state !== "running" && !(kept && interruptedAtLoad.has(kept.id))) continue;
    const host = hostOf(run.addr);
    const job: DumpJob = {
      id: run.opId, host, name: run.name, req: run.req, state: "running", done: 0, total: 0, copying: false,
    };
    useAppDumpStore.setState((s) => ({ jobs: [...s.jobs, job] }));
    const task = beginTask({
      kind: "app-dump",
      origin: "games",
      label: taskLabel(run.name),
      consoleId: host,
      payload: { dumpId: run.opId },
      startedAgoMs: run.agoMs,
      reopen: kept?.id,
    });
    void follow(job, task, () => endOf(run.opId));
  }
}

const LOOK_MS = 15_000;
/** An engine without the list is asked again this much later: it may have been updated. */
const NO_LIST_MS = 5 * 60_000;

/** One look at the engine's dumps. Returns when to look again. */
export async function lookAtDumps(): Promise<number> {
  try {
    const runs = await dumpRuns();
    if (!runs) return NO_LIST_MS;
    adoptDumps(runs);
    return LOOK_MS;
  } catch {
    // The app may be up before its engine.
    return END_LOOK_MS;
  }
}

/** Looks for dumps now, every 15 s while the window shows, and when it shows again. Asks the
 *  engine only, never a PS5. Returns the stop. */
export function startDumpWatch(): () => void {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let stopped = false;
  const look = async () => {
    clearTimeout(timer);
    const next = document.visibilityState === "hidden" ? LOOK_MS : await lookAtDumps();
    if (stopped) return;
    clearTimeout(timer);
    timer = setTimeout(() => void look(), next);
  };
  const onVisible = () => {
    if (document.visibilityState !== "hidden") void look();
  };
  void look();
  document.addEventListener("visibilitychange", onVisible);
  return () => {
    stopped = true;
    clearTimeout(timer);
    document.removeEventListener("visibilitychange", onVisible);
  };
}

/** The folder on the PS5 a dump goes to (app_dump_out_path in payload/src/app_dump_core.c). */
export function dumpFolder(req: Pick<AppDumpRequest, "dest" | "titleId">): string {
  return `${req.dest.replace(/\/+$/, "")}/${req.titleId}${req.titleId.startsWith("CUSA") ? "" : "-app"}`;
}

/** A later dump of the same game to the same place: what an earlier one left is that one's now. */
export function dumpedAgain(jobs: readonly DumpJob[], job: DumpJob): boolean {
  const place = (j: DumpJob) => [j.host, j.req.titleId, j.req.toComputer || dumpFolder(j.req)].join("\n");
  return jobs.slice(jobs.findIndex((j) => j.id === job.id) + 1).some((j) => place(j) === place(job));
}

/** The folder on this computer that holds what a cut-off dump had copied, when it can go on. */
export function dumpKeptIn(error: string | undefined): string | null {
  return /dump_kept\[(.+?)\](?=:|$)/.exec(error ?? "")?.[1] ?? null;
}

/** A helper's cause as the person reads it. */
export function dumpErrorKey(error: string): { key: string; fallback: string } {
  // Before the others: what the app saw next is in the text after these.
  if (error.includes("job_lost"))
    return { key: "dump_err_lost", fallback: "The PS5 switched off or restarted, or the game closed, while the dump ran. What was copied is not a whole game." };
  if (error.includes("console_gone"))
    return { key: "dump_err_gone", fallback: "The PS5 stopped answering, so the dump ended. What was copied is not a whole game." };
  if (error.includes("dump_exists"))
    return { key: "dump_err_exists", fallback: "A dump of this game is already in that folder. Delete or rename it first." };
  if (error.includes("dump_no_space"))
    return { key: "dump_err_space", fallback: "Not enough free space on that drive." };
  if (error.includes("dump_game_closed"))
    return { key: "dump_err_closed", fallback: "The game closed before its files were copied. Keep it running (on its start screen) until the dump finishes." };
  if (error.includes("dump_not_running"))
    return { key: "dump_err_not_running", fallback: "The game did not start, so its files could not be read. Start it on the PS5 and try again." };
  if (error.includes("dump_helper_too_old"))
    return { key: "dump_err_helper_old", fallback: "The helper on the PS5 is older than this app. Send the helper again, then dump." };
  if (error.includes("dump_lite_ps5_only"))
    return { key: "dump_err_ps5_only", fallback: "Only PS5 games can be dumped to this computer. Dump this one to a drive on the PS5." };
  if (error.includes("dump_busy") || error.includes("BUSY"))
    return { key: "dump_err_busy", fallback: "The PS5 is already dumping a game." };
  return { key: "dump_err_other", fallback: "The dump stopped." };
}
