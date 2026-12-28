import { create } from "zustand";

import { appDump, dumpGoesOn, type AppDumpRequest, type AppDumpResult } from "../api/appDump";
import { fsOpCancel, fsOpStatus } from "../api/ps5";
import { transferAddr } from "../lib/addr";
import { savingHere, savingHereText, type SavingHere } from "../lib/savingHere";
import { beginTask } from "./trackTask";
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

/** One dump per console at a time (the helper runs one); the next waits its turn. */
async function runNext(host: string): Promise<void> {
  const { jobs } = useAppDumpStore.getState();
  if (jobs.some((j) => j.host === host && j.state === "running")) return;
  const job = jobs.find((j) => j.host === host && j.state === "waiting");
  if (!job) return;
  patch(job.id, { state: "running" });
  const addr = transferAddr(host);
  const task = beginTask({ kind: "app-dump", origin: "games", label: trStatic("task_dump", "Dump {name}", { name: job.name }), consoleId: host });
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
      await new Promise((r) => setTimeout(r, 1000));
    }
  })();
  try {
    const result = await appDump(addr, job.req, job.id);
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
