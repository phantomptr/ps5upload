// How much the upload queue still has to write to the console, for the size chip in the queue
// header. Sizes come from the inspection the Upload screen already ran when the item was added.
//
// The upload chip is deliberately NOT a free-space check: the engine's up-front check (the AVA1 `fs.freespace`
// reservation, resume-aware and job-wide) is the authority, and a second estimate here would
// disagree with it, e.g. by counting a resumed item in full.

import type { QueueItem } from "../state/uploadQueue";
import type { InstallDrive } from "./installSpace";

/** Best-known size of a queue item in bytes. Prefers the size captured at
 *  queue-add time (pkg header, folder walk or archive central directory);
 *  falls back to the engine's pre-stat, which only lands once the item
 *  starts running. Plain files, multi-part archive sets and installs
 *  nobody could size have no size until then — they count as 0, which makes the
 *  check conservative (it can only ever UNDER-report). */
export function queueItemBytes(it: QueueItem): number {
  if (it.sourceKind === "install") {
    // The package's size from the caller (library entry, listing, link probe) or from reading
    // the source; else the install's own total once it runs.
    return it.estimatedBytes || it.installProgress?.total || 0;
  }
  return it.estimatedBytes || it.totalBytes || 0;
}

/** Bytes this item still needs on the console: everything for a waiting
 *  item, the un-transferred remainder for the one running. Done and
 *  failed rows need nothing. */
export function queueItemRemainingBytes(it: QueueItem): number {
  if (it.status === "done" || it.status === "failed") return 0;
  const total = queueItemBytes(it);
  if (it.status === "running") return Math.max(0, total - (it.bytesSent || 0));
  return total;
}

/** Total bytes the queue still has to write. */
export function queueRemainingBytes(items: readonly QueueItem[]): number {
  return items.reduce((n, it) => n + queueItemRemainingBytes(it), 0);
}

/** What the waiting and running installs still need on the console. Informational: the
 *  per-install checks stay the authority, and nothing here blocks or adds a reserve. */
export interface InstallNeeds {
  /** Installs waiting or running. */
  count: number;
  /** Bytes the sized ones still need. */
  bytes: number;
  /** How many have no size, so `bytes` is a floor, not the whole. */
  unknown: number;
}

export function queueInstallNeeds(items: readonly QueueItem[]): InstallNeeds {
  let count = 0;
  let bytes = 0;
  let unknown = 0;
  for (const it of items) {
    if (it.sourceKind !== "install") continue;
    if (it.status !== "pending" && it.status !== "running") continue;
    count++;
    const total = queueItemBytes(it);
    if (total <= 0) {
      unknown++;
      continue;
    }
    // A running install has written some of it already (the PS5 writes a stream or link
    // install as it arrives): the drive's free space counts that. A USB stage copy does not land
    // on the install drive's tally the same way, so it is not subtracted.
    const phase = it.installProgress?.phase;
    const written =
      it.status === "running" && (phase === "install" || phase === "transfer")
        ? Math.min(total, it.installProgress?.current ?? 0)
        : 0;
    bytes += Math.max(0, total - written);
  }
  return { count, bytes, unknown };
}

/** The header line: what the installs need against the free space of each drive a game can install
 *  to. The PS5 installs to the drive set in its own Settings › Storage › Installation location,
 *  which the helper can't read (#1042: the line used to show internal storage, or the drive
 *  chosen for staged packages, while the PS5 installed to its M.2 drive). So every install drive
 *  is listed by name, the same drives the per-install check (`installSpaceWarningText`) looks at.
 *  `short` and `shortBy` are set only when every install has a size; an unknown size or unknown
 *  free space never produces a claim. */
export interface InstallSpaceLine {
  need: number;
  unknown: number;
  /** Each drive a game can install to, as `installDrives` reads them; empty when unknown. */
  drives: InstallDrive[];
  /** The drives with less free space than the installs need. */
  short: InstallDrive[];
  /** When every install drive is short (so it can't fit wherever the PS5 is set to install):
   *  how much more the roomiest one needs. */
  shortBy: number | null;
}

export function installSpaceLine(
  needs: InstallNeeds,
  drives: readonly InstallDrive[] | null,
): InstallSpaceLine | null {
  if (needs.count === 0) return null;
  const known = drives ?? [];
  const short =
    needs.unknown === 0 && needs.bytes > 0 ? known.filter((d) => needs.bytes > d.freeBytes) : [];
  const roomiest = Math.max(0, ...known.map((d) => d.freeBytes));
  const shortBy =
    known.length > 0 && short.length === known.length ? needs.bytes - roomiest : null;
  return { need: needs.bytes, unknown: needs.unknown, drives: [...known], short, shortBy };
}
