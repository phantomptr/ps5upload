// The seam between the console queue (uploadQueue) and the install code
// (pkgLibrary). uploadQueue already imports pkgLibrary, so pkgLibrary must not
// import uploadQueue: each side registers its half here instead. Types only —
// this module imports no store.
import type { PkgRename } from "../api/pkgName";
import type { ExternalPkg } from "../api/ps5";
import { hostOf } from "../lib/addr";
import type { RoomNeeded } from "../lib/rowSpace";
import type { LinkInstallMode } from "./linkInstallPrefs";
import type { AddQueueItem } from "./uploadQueue";

/** What to install and where it comes from. */
export type InstallRequest =
  /** A package already staged in the library on the PS5. */
  | { via: "library"; path: string; forceStream?: boolean }
  /** Any package path on the PS5 (File System). */
  | { via: "console-path"; path: string; rename?: PkgRename; /** The first part of a set (#1317). */ parts?: true }
  /** A package found on an external drive (External Packages). */
  | { via: "external"; pkg: ExternalPkg; rename?: PkgRename }
  /** A file on this computer or on a saved server, streamed to the PS5. */
  | { via: "stream"; source: string }
  /** A download link. Never persisted: it can carry a signed token. */
  | { via: "link"; url: string; mode: LinkInstallMode; insecureTls: boolean };

export interface InstallResult {
  ok: boolean;
  /** The PS5 took the request but the install could not be confirmed. `ok` stays true (it is
   *  not a failure), but nothing may be deleted or recorded as installed on it: callers act
   *  on `ok && !unverified`. `message` says what to check. */
  unverified?: true;
  message?: string;
  mayNotLaunch?: boolean;
  /** A stream install the PS5 never fetched from: uploading it may work. */
  stagedFallbackRecommended?: boolean;
  /** The PS5 could not reach this computer to fetch the package: the row offers the firewall fix. */
  streamUnreachable?: boolean;
  /** There was too little room for it: how much, on which drive (lib/rowSpace). */
  noSpace?: RoomNeeded;
  /** Not run because it would have replaced a game the console has, and nobody said to. */
  alreadyInstalled?: boolean;
}

/** The numbers behind an install's percentage, so the queue row can show
 *  what is moving and how fast instead of a bare figure. */
export interface InstallProgress {
  /** `stage` = copying the package onto the console's internal storage
   *  first (USB installs); `transfer` = bytes still travelling to the PS5 (a
   *  stream or link install); `install` = the PS5 writing the package. */
  phase: "stage" | "transfer" | "install";
  current: number;
  total: number;
  /** Smoothed rate of `current`; 0 when not yet known. */
  bytesPerSec: number;
  /** Link installs: the download leg (origin → this computer). */
  originBytesPerSec?: number;
}

/** What the person said yes to when they pressed Install, for that one package on that one
 *  console (state/pkgChecks): the install then doesn't stop to ask it again. Anything else it
 *  finds is still asked about. */
export interface InstallConsent {
  /** Replace the installed game, or apply an update the game already has. */
  replaces?: "game" | "update";
  /** Go on although it looks too big for the drives. */
  space?: true;
}

export interface InstallHooks {
  consent?: InstallConsent | null;
  onProgress: (pct: number, progress?: InstallProgress) => void;
  /** A sentence about what the install is doing that the numbers can't say
   *  (waiting for the console, verifying, retrying). "" clears it. */
  onStatus: (msg: string) => void;
}

export type InstallExecutor = (
  req: InstallRequest,
  host: string,
  hooks: InstallHooks,
) => Promise<InstallResult>;

export interface EnqueueInstallInput {
  host: string;
  request: InstallRequest;
  displayName: string;
  contentId?: string | null;
  /** PARAM.SFO category (gd / gp / ac): orders base → update → DLC. */
  category?: string | null;
  /** The package's size in bytes when the caller knows it (library entry, file listing, link
   *  probe). Becomes the row's `estimatedBytes`; unknown (0/null) stays unknown. */
  sizeBytes?: number | null;
  /** False: only add the row; it waits for Start queue like any other row added with
   *  "Add to queue". Default (true): the console's queue starts as `startAdded` says. */
  start?: boolean;
  consent?: InstallConsent | null;
}

export interface EnqueuedInstall {
  id: string;
  /** Resolves when the item finishes, or is removed from the queue. */
  done: Promise<InstallResult>;
}

/** The engine job behind the install a console is running, reported when it starts, so the
 *  queue can find the job again after the page reloads. One install runs per console, so the
 *  console is the key. */
const jobWatchers = new Map<string, (job: string) => void>();

export function watchInstallJob(
  host: string,
  cb: (job: string) => void,
): () => void {
  const key = hostOf(host);
  jobWatchers.set(key, cb);
  return () => {
    if (jobWatchers.get(key) === cb) jobWatchers.delete(key);
  };
}

export function reportInstallJob(host: string, job: string): void {
  jobWatchers.get(hostOf(host))?.(job);
}

/** The queue item whose install each console is running now. The install code names it on the
 *  task it registers, so the task list and Activity can stop that install through the queue
 *  (#992: a stream install's row had no Cancel anywhere, on a phone the only place to look). */
const runningInstallItems = new Map<string, string>();

export function setRunningInstallItem(host: string, itemId: string | null): void {
  const key = hostOf(host);
  if (itemId) runningInstallItems.set(key, itemId);
  else runningInstallItems.delete(key);
}

export function runningInstallItem(host: string): string | undefined {
  return runningInstallItems.get(hostOf(host));
}

/** What an engine install job is doing now: still installing, finished, or gone (the engine
 *  restarted and forgot it, so whether the console finished is unknown), or not known yet. */
export type InstallJobState =
  | { state: "running"; pct: number }
  | { state: "finished"; result: InstallResult }
  | { state: "gone" }
  /** The status read failed: the engine may be fine and just out of reach for now. */
  | { state: "unanswered" };

let jobResolver: ((job: string) => Promise<InstallJobState>) | null = null;

export function registerInstallJobResolver(
  fn: (job: string) => Promise<InstallJobState>,
): void {
  jobResolver = fn;
}

export function resolveInstallJob(job: string): Promise<InstallJobState> {
  return jobResolver ? jobResolver(job) : Promise.resolve({ state: "gone" });
}

let executor: InstallExecutor | null = null;
let enqueuer: ((input: EnqueueInstallInput) => EnqueuedInstall) | null = null;

export function registerInstallExecutor(fn: InstallExecutor): void {
  executor = fn;
}

export function getInstallExecutor(): InstallExecutor | null {
  return executor;
}

export function registerInstallEnqueuer(
  fn: (input: EnqueueInstallInput) => EnqueuedInstall,
): void {
  enqueuer = fn;
}

export function enqueueInstall(input: EnqueueInstallInput): EnqueuedInstall {
  if (!enqueuer) throw new Error("The install queue is not ready yet.");
  return enqueuer(input);
}

/** A queue item's progress, as the library row mirrors it. */
export interface QueueItemProgress {
  status: "pending" | "running" | "done" | "failed";
  bytesSent: number;
  totalBytes: number;
  bytesPerSec: number;
  error: string | null;
  /** Parked until its console wakes from rest mode (it goes on by itself). */
  waitingForWake?: boolean;
}

/** Package uploads through the console queue (Install Package's uploader). */
export interface PkgQueueApi {
  /** Add a `pkg` item, start its console, and return the item's id ("" when this tab cannot
   *  queue: it is not the queue's runner). */
  add: (item: AddQueueItem) => string;
  /** Call `cb` now and on every change of item `id`; null once it is gone.
   *  Returns an unsubscribe. */
  watch: (id: string, cb: (p: QueueItemProgress | null) => void) => () => void;
  /** Drop item `id` (a no-op once it is gone). */
  remove: (id: string) => void;
  /** Console files that waiting or running installs on `host` read. */
  queuedInstallPaths: (host: string) => string[];
}

let pkgQueueApi: PkgQueueApi | null = null;

export function registerPkgQueueApi(api: PkgQueueApi): void {
  pkgQueueApi = api;
}

export function pkgQueue(): PkgQueueApi {
  if (!pkgQueueApi) throw new Error("The install queue is not ready yet.");
  return pkgQueueApi;
}
