/**
 * The save backups the engine runs (to the backup folder, a network share, a drive in the PS5),
 * as rows in this app's Activity (#1412): whoever started one, another window, a phone or the
 * schedule, it shows with its progress here, and in Save Data's Backup progress when clicked.
 *
 * One small question to the engine (never to a PS5) covers both kinds: every 15 s while the
 * window is shown, every 3 s while a backup runs. A hidden window asks only while it has a row
 * to finish, so nothing that waits for the row (Shut down when done, an update) waits for good.
 *
 * The run belongs to the engine: a row does not outlive a reload as "interrupted" (state/tasks),
 * the next look finds the run again if it still runs.
 */
import {
  saveBackupRunsApi,
  type BackupPlace,
  type BackupRunsNow,
  type BackupRunSummary,
  type BackupWhich,
} from "../api/saveBackup";
import { placeLabel, PLACES, runFailure, SpeedMeter } from "../lib/backupProgress";
import { staticTranslator, trStatic } from "../lib/trStatic";
import { isTerminal, useTaskStore, type Task, type TaskProgress } from "./tasks";

export const IDLE_MS = 15_000;
export const RUN_MS = 3_000;
/** An engine without the route is asked again this much later: it may have been updated. */
export const UNSUPPORTED_RETRY_MS = 5 * 60_000;
/** A run asked for here has begun by then. */
const STARTED_MS = 700;

const KINDS: readonly BackupWhich[] = ["share", "local"];

function rowsOf(which: BackupWhich): Task[] {
  return useTaskStore
    .getState()
    .tasks.filter((t) => t.control?.owner === "save-backup-run" && t.control.which === which);
}

function labelOf(which: BackupWhich): string {
  return which === "share"
    ? trStatic("task_save_backup_share", "Save backup to the network share")
    : trStatic("task_save_backup_local", "Automatic save backup");
}

/** "31 of 113 saves · This computer, PS5 drive". */
function detailOf(which: BackupWhich, s: BackupRunSummary): string {
  const places = PLACES[which].filter((p: BackupPlace) => s.places[p]).map((p) => placeLabel(p, staticTranslator));
  return [
    trStatic("backup_progress_saves", "{done} of {total} saves", { done: s.verified, total: s.total }),
    places.join(", "),
  ]
    .filter(Boolean)
    .join(" · ");
}

function progressOf(s: BackupRunSummary): TaskProgress {
  // The saves' sizes are not always known (a chosen folder's): then saves are counted.
  return s.bytes_total > 0
    ? { current: s.bytes_done, total: s.bytes_total, unit: "bytes" }
    : { current: s.verified + s.failed + s.skipped, total: s.total, unit: "items" };
}

const meters: Record<BackupWhich, SpeedMeter> = { share: new SpeedMeter(), local: new SpeedMeter() };

function applyOne(which: BackupWhich, s: BackupRunSummary | null, now: number): void {
  const store = useTaskStore.getState();
  const rows = rowsOf(which);
  let live = rows.find((t) => !isTerminal(t.status));
  if (live && live.payload.runId !== s?.id) {
    // Another run already, or another engine: that one is over, and how is not known here.
    store.finishTask(live.id, "unverified");
    live = undefined;
  }
  if (!s) return;
  if (s.state === "running") {
    // Still looking for what changed. Most scheduled rounds find nothing and are gone again.
    if (s.total === 0) return;
    // An earlier run's row makes room: "Earlier runs" in Backup progress keeps them, and a
    // backup every few minutes would push everything else out of the finished list.
    for (const old of rows) if (old !== live) store.removeTask(old.id);
    const progress = progressOf(s);
    const id =
      live?.id ??
      store.registerTask({
        kind: "save-backup",
        origin: "saves",
        label: labelOf(which),
        consoleId: "",
        payload: { runId: s.id },
        control: { owner: "save-backup-run", which },
        progress,
        startedAgoMs: Math.max(0, now - s.started_at),
      });
    // The same speed and time left as Backup progress. Always sent: a big save being read off the
    // PS5 moves no bytes for a while, and must not read as stalled.
    const speed = meters[which].sample(s.id, s.bytes_done, now);
    const left = s.bytes_total - s.bytes_done;
    store.updateTask(id, {
      label: labelOf(which),
      detail: detailOf(which, s),
      progress,
      rate: { bytesPerSec: speed ?? 0 },
      eta: speed && left > 0 ? left / speed : undefined,
    });
    return;
  }
  if (!live) return;
  const failure = runFailure(s, staticTranslator);
  store.finishTask(live.id, s.state === "cancelled" ? "cancelled" : failure ? "failed" : "done", {
    detail: detailOf(which, s),
    progress: progressOf(s),
    ...(failure ? { lastError: { code: "SAVE_BACKUP", message: failure, recoverable: false } } : {}),
  });
}

/** Brings the rows in line with what the engine says. */
export function applySaveBackupRuns(v: BackupRunsNow): void {
  for (const which of KINDS) applyOne(which, v[which], v.now);
}

/** A run is going (it may still be looking for what changed, and have no row yet). */
let going = false;
let unsupportedUntil = 0;
let looking: Promise<void> | null = null;

/** One look at the engine, shared by everyone who asks meanwhile. Quiet about a failure: the
 *  rows stay as they are, and the next look asks again. */
export function lookAtSaveBackups(): Promise<void> {
  if (looking) return looking;
  if (Date.now() < unsupportedUntil) return Promise.resolve();
  looking = (async () => {
    try {
      const v = await saveBackupRunsApi.now();
      going = KINDS.some((w) => v[w]?.state === "running");
      applySaveBackupRuns(v);
    } catch (e) {
      if (/HTTP 404|not found/i.test(e instanceof Error ? e.message : String(e))) {
        unsupportedUntil = Date.now() + UNSUPPORTED_RETRY_MS;
        going = false;
        applySaveBackupRuns({ share: null, local: null, now: Date.now() });
      }
    } finally {
      looking = null;
    }
  })();
  return looking;
}

let wake: (() => void) | null = null;

/** A backup was started or cancelled here: look soon, not at the next turn. */
export function saveBackupChanged(): void {
  if (wake) setTimeout(() => wake?.(), STARTED_MS);
}

/** Starts the watch. Returns the stop. */
export function startSaveBackupWatch(): () => void {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let stopped = false;
  const hidden = () => document.visibilityState === "hidden";
  const tick = async () => {
    const hasRow = KINDS.some((w) => rowsOf(w).some((t) => !isTerminal(t.status)));
    if (!hidden() || hasRow) await lookAtSaveBackups();
    if (stopped) return;
    clearTimeout(timer);
    timer = setTimeout(() => void tick(), going && !hidden() ? RUN_MS : IDLE_MS);
  };
  const now = () => void tick();
  const onVisible = () => {
    if (!hidden()) now();
  };
  wake = now;
  now();
  document.addEventListener("visibilitychange", onVisible);
  return () => {
    stopped = true;
    clearTimeout(timer);
    document.removeEventListener("visibilitychange", onVisible);
    if (wake === now) wake = null;
  };
}

/** Tests only. */
export function resetSaveBackupWatch(): void {
  going = false;
  unsupportedUntil = 0;
  looking = null;
  for (const w of KINDS) meters[w] = new SpeedMeter();
}
