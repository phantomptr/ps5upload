/**
 * The console's queue (#982): game copies and installs added on the page, run one after another
 * by the helper (payload/src/webui_queue.c), so they finish with the page closed. The page only
 * adds, reads and changes it.
 *
 * One store for the page, read from POST /api/queue: every second while something waits or runs,
 * every ten seconds otherwise, and not at all while the page is hidden or nobody shows it.
 */
import { useEffect, useState } from "react";
import { ApiError, call } from "../api";
import { latestOnly } from "../ui/latest";
import { pollWhileSignedIn } from "../ui/tokenPoll";
import { consoleFeed, type FeedNotice } from "../sync/feed";

export type QueueKind = "copy" | "install" | "extract";
export type QueueState = "pending" | "running" | "done" | "failed" | "cancelled";

/** One item as the helper lists it (payload/include/console_queue.h). */
export interface QueueItem {
  id: number;
  kind: QueueKind;
  state: QueueState;
  /** An install from a share: 0 while its package is copied in, 1 while the console installs it,
   *  2 while the console installs it straight from the share (#1073). */
  step: number;
  /** How an install from a share reaches the console: "stream" (read from the share as it
   *  installs), "copy" (copied in first), "" (not decided yet, or not from a share). */
  via: "stream" | "copy" | "";
  /** An install that replaces the installed copy of its game (removed first, #1073). */
  replace: boolean;
  src: string;
  dest: string;
  name: string;
  /** What it came from on the page (a library entry's key). */
  key: string;
  /** The job running it ("smb:<id>" or 32 hex), "" between steps. */
  job: string;
  /** How it failed (a cause token). */
  error: string;
  /** Why it waits (another install on the console), "" when it does not. */
  wait: string;
  elapsed_s: number;
  bytes_done: number;
  bytes_total: number;
  /** Stop was asked while it ran. */
  cancel: boolean;
  /** Name on the PS5 for an install from a share (#1140): the name it installs with, "" none. */
  rename?: string;
  /** Why that name could not be used (it installed with its own), "" none. */
  note?: string;
}

export interface Queue {
  paused: boolean;
  /** Why it paused: "" (the user), "interrupted_install" (the helper restarted mid-install). */
  reason: string;
  /** The helper can cancel an install the console has taken (#1017): Stop is offered for one,
   *  after a confirm (the console deletes what it installed so far). False on a console where it
   *  cannot, and from an older helper. */
  consoleStop?: boolean;
  /** In run order: finished, then the running one, then the pending ones. */
  items: QueueItem[];
  /** This state's number: sent back, the helper answers with the running item only while nothing but
   *  its progress changed (512 items are some 300 KB). Absent from an older helper. */
  rev?: number;
}

const EMPTY: Queue = { paused: false, reason: "", items: [] };

const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : 0);
const str = (v: unknown) => (typeof v === "string" ? v : "");

/** The helper's answer, however odd: entries that are not items are left out. `had`: the queue its
 *  `rev` was sent for; an answer that says it is still that one brings the running item only. */
export function parseQueue(raw: unknown, had: Queue = EMPTY): Queue {
  if (!raw || typeof raw !== "object") return EMPTY;
  const r = raw as Record<string, unknown>;
  const items: QueueItem[] = [];
  for (const x of Array.isArray(r.items) ? r.items : []) {
    if (!x || typeof x !== "object") continue;
    const o = x as Record<string, unknown>;
    const kind = o.kind === "copy" || o.kind === "install" || o.kind === "extract" ? o.kind : null;
    const state = ["pending", "running", "done", "failed", "cancelled"].includes(str(o.state)) ? (o.state as QueueState) : null;
    if (!kind || !state || !num(o.id) || !str(o.src)) continue;
    items.push({
      id: num(o.id),
      kind,
      state,
      step: num(o.step),
      via: o.via === "stream" || o.via === "copy" ? o.via : "",
      replace: o.replace === true,
      src: str(o.src),
      dest: str(o.dest),
      name: str(o.name),
      key: str(o.key),
      job: str(o.job),
      error: str(o.error),
      wait: str(o.wait),
      elapsed_s: num(o.elapsed_s),
      bytes_done: num(o.bytes_done),
      bytes_total: num(o.bytes_total),
      cancel: o.cancel === true,
      rename: str(o.rename),
      note: str(o.note),
    });
  }
  const rev = num(r.rev);
  const same = r.same === true && rev > 0 && rev === had.rev;
  return {
    paused: r.paused === true,
    reason: str(r.reason),
    consoleStop: r.console_stop === true,
    items: same ? had.items.map((i) => items.find((n) => n.id === i.id) ?? i) : items,
    ...(rev > 0 ? { rev } : {}),
  };
}

export const unfinished = (i: QueueItem) => i.state === "pending" || i.state === "running";

/**
 * An install the console's installer has taken (#1017): it installs (step 1, or 2 straight from a
 * share) with a job of its own, so a plain Stop does nothing (the helper refuses it: cq_unstoppable,
 * "install_unstoppable"). While its package is copied in it can be stopped, as Files' installs can
 * until Sony has the package (files/pkg.ts installStoppable).
 */
export const installTaken = (i: QueueItem) => i.kind === "install" && i.state === "running" && i.step >= 1 && i.job !== "";

/** A taken install that Stop can cancel on the console (the helper says it can: consoleStop). */
export const stopsOnConsole = (q: Queue, i: QueueItem) => q.consoleStop === true && installTaken(i) && !i.cancel;

/** What an item's speed is kept under: its job, as in Tasks, so both show the same one (#1017). */
export const rateId = (i: QueueItem) => i.job || `q:${i.id}`;

/** Where a pending item stands in line (1: next), or 0. */
export function linePosition(q: Queue, id: number): number {
  const line = q.items.filter((i) => i.state === "pending");
  return line.findIndex((i) => i.id === id) + 1;
}

/** The newest item for `key` (a library entry), unfinished ones first; null when there is none. */
export function itemFor(q: Queue, key: string): QueueItem | null {
  let found: QueueItem | null = null;
  for (const i of q.items) {
    if (i.key !== key) continue;
    if (unfinished(i)) return i;
    found = i;
  }
  return found;
}

/* ---- calls ---- */

export async function fetchQueue(had: Queue = EMPTY): Promise<Queue> {
  return parseQueue(had.rev ? await call<unknown>("/api/queue", { rev: had.rev }) : await call<unknown>("/api/queue"), had);
}

/** Add an item; its id. A copy needs `dest` (the console path it becomes). `replace`: an install
 *  over the installed game (Sony removes the installed copy first). `rename` (an install from a
 *  share, #1140): the name it installs with, changed in what the console reads. */
export async function addToQueue(item: {
  kind: QueueKind;
  src: string;
  dest?: string;
  name?: string;
  key?: string;
  replace?: boolean;
  rename?: string;
  rename_all?: boolean;
  /** Another one follows at once: the helper writes its file with the last. */
  more?: boolean;
}): Promise<number> {
  const r = await call<{ id?: unknown }>("/api/queue/add", item);
  if (!r || typeof r.id !== "number") throw new ApiError(500, "bad_reply");
  if (!item.more) queueChanged();
  return r.id;
}

export async function cancelQueued(id: number): Promise<void> {
  await call("/api/queue/cancel", { id });
  queueChanged();
}

/** Stop for an install the console has taken, after the user confirmed (#1017): the console
 *  cancels it and deletes what it installed so far. "console_cancel_failed" when it did not. */
export async function cancelOnConsole(id: number): Promise<void> {
  await call("/api/queue/cancel", { id, console: true });
  queueChanged();
}

export async function moveToTop(id: number): Promise<void> {
  await call("/api/queue/top", { id });
  queueChanged();
}

/** Remove one ended item (#1096: an old failure dismissed where it shows). */
export async function dismissQueued(id: number): Promise<void> {
  await call("/api/queue/dismiss", { id });
  queueChanged();
}

export async function clearFinished(): Promise<void> {
  await call("/api/queue/clear", {});
  queueChanged();
}

export async function setPaused(paused: boolean): Promise<void> {
  await call("/api/queue/pause", { paused });
  queueChanged();
}

/* ---- the page's one store ---- */

export const QUEUE_FAST_MS = 1000;
export const QUEUE_SLOW_MS = 10_000;

let current: Queue = EMPTY;
let loaded = false;
const listeners = new Set<() => void>();
let stopPoll: (() => void) | null = null;
let pollMs = 0;

function emit(): void {
  listeners.forEach((fn) => fn());
}

// A poll's read can still be on its way when Cancel, Clear or Pause makes the page read again; its
// answer (the queue before the change) must not land on top of the newer one.
const order = latestOnly();

async function read(): Promise<void> {
  const n = order.start();
  try {
    const q = await fetchQueue(current);
    if (order.take(n)) {
      current = Date.now() - fedAt < FED_MS ? keepNewer(current, q) : q;
      loaded = true;
      emit();
    }
  } catch {
    // An older helper (404) or a passing failure: the queue reads as it was.
  }
  schedule();
}

/** With the console's feed live, the queue's changes come by themselves: it is read this often
 *  while something waits or runs (its progress), and otherwise only as a safety net. */
export const QUEUE_LIVE_BUSY_MS = 5_000;
export const QUEUE_LIVE_IDLE_MS = 30_000;

/** How often the queue is read: fast while anything waits or runs; slower with the feed live. */
export function queuePollMs(busy: boolean, live: boolean): number {
  if (live) return busy ? QUEUE_LIVE_BUSY_MS : QUEUE_LIVE_IDLE_MS;
  return busy ? QUEUE_FAST_MS : QUEUE_SLOW_MS;
}

/** Whether a feed notice means the queue may have changed. */
export function queueMoved(n: FeedNotice): boolean {
  if (!("events" in n)) return true;
  return n.events.some((e) => e.kind === "queue.changed" || e.kind === "task.started" || e.kind === "task.ended");
}

/** The progress the feed brings of the running item's job, put on the item: with the feed live the
 *  queue itself is read every five seconds only. The same queue when nothing in it moved. */
export function applyProgress(q: Queue, n: FeedNotice): Queue {
  if (!("events" in n)) return q;
  let items = q.items;
  for (const e of n.events) {
    if (e.kind !== "task.progress" || !str(e.data.id)) continue;
    const at = items.findIndex((i) => i.state === "running" && i.job.toLowerCase() === str(e.data.id).toLowerCase());
    const done = num(e.data.bytes_done);
    if (at < 0 || done <= items[at].bytes_done) continue;
    items = items.slice();
    items[at] = { ...items[at], bytes_done: done, bytes_total: num(e.data.bytes_total) || items[at].bytes_total };
  }
  return items === q.items ? q : { ...q, items };
}

/** The helper copies the job's count onto its item once a second, so a read right after the feed's
 *  news can be a moment behind it: the newer count stays, or the bar would go back a little with
 *  every read. */
export function keepNewer(shown: Queue, read: Queue): Queue {
  const items = read.items.map((i) => {
    const s = i.state === "running" && i.job ? shown.items.find((x) => x.id === i.id && x.job === i.job) : undefined;
    return s && s.bytes_done > i.bytes_done ? { ...i, bytes_done: s.bytes_done } : i;
  });
  return { ...read, items };
}

/** When the feed last moved an item. */
let fedAt = -Infinity;
const FED_MS = 3000;

let unfeed: (() => void) | null = null;

/** Poll at the pace the queue needs: fast while anything waits or runs. */
function schedule(): void {
  if (!listeners.size) return;
  const want = queuePollMs(current.items.some(unfinished), consoleFeed().mode() === "live");
  if (stopPoll && want === pollMs) return;
  stopPoll?.();
  pollMs = want;
  let first = true;
  stopPoll = pollWhileSignedIn(() => {
    // pollWhileVisible runs at once: the read that scheduled this one just happened.
    if (first) {
      first = false;
      return;
    }
    return read();
  }, want);
}

/** Something changed on this page: read again now. */
export function queueChanged(): void {
  if (listeners.size) void read();
}

/** Hear every change of the queue while something shows it (the first listener starts the reads);
 *  returns the stop. `queueNow()` is the queue as last read. */
export function watchQueue(fn: () => void): () => void {
  listeners.add(fn);
  if (listeners.size === 1) {
    unfeed = consoleFeed().subscribe((n) => {
      const moved = applyProgress(current, n);
      if (moved !== current) {
        current = moved;
        fedAt = Date.now();
        emit();
      }
      if (queueMoved(n)) void read();
    });
    void read();
  }
  return () => {
    listeners.delete(fn);
    if (!listeners.size) {
      unfeed?.();
      unfeed = null;
      stopPoll?.();
      stopPoll = null;
    }
  };
}

export function queueNow(): Queue {
  return current;
}

/** The queue as React state, kept fresh while any component shows it. */
export function useQueue(): { queue: Queue; loaded: boolean } {
  const [, setTick] = useState(0);
  useEffect(() => watchQueue(() => setTick((n) => n + 1)), []);
  return { queue: current, loaded };
}
