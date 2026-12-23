// A queue row that failed for lack of room: what to free, and where. A plain Retry fails the same
// way, so the row offers Make room (Clean up's planner, filled in) and, for an upload, another drive.

import type { QueueItem } from "../state/uploadQueue";
import { offersConflictActions } from "./destinationConflict";

export interface RoomNeeded {
  /** 0 = not known; the planner then asks. */
  neededBytes: number;
  /** A volume path, or "internal" (as `spacePlanLink` takes it). */
  drive: string;
}

/** Not `preflight_insufficient_space_image`: inside a game image, freeing the drive changes nothing. */
const UPLOAD_NO_SPACE = new Set([
  "ava1_no_space",
  "preflight_insufficient_space",
  "fs_write_failed_no_space",
  "fs_write_failed_errno_28",
]);

type Row = Pick<
  QueueItem,
  "status" | "sourceKind" | "errorReason" | "resolvedDest" | "bytesSent" | "totalBytes" | "estimatedBytes" | "noSpace"
>;

/** What Make room should free for this row, or null when lack of room is not why it failed. Pure. */
export function roomNeededFor(it: Row): RoomNeeded | null {
  if (it.status !== "failed") return null;
  if (it.noSpace) return it.noSpace;
  if (it.sourceKind === "install" || !UPLOAD_NO_SPACE.has(it.errorReason ?? "")) return null;
  // What was sent is on the drive already.
  const total = it.totalBytes || it.estimatedBytes || 0;
  return {
    neededBytes: Math.max(0, total - it.bytesSent),
    drive: /^\/mnt\/[^/]+/.exec(it.resolvedDest)?.[0] ?? "internal",
  };
}

/** Whether a failed row can go to another folder instead: its destination is taken, or its drive is
 *  full. Not an install, nor a copy from another console. Pure. */
export function mayGoElsewhere(it: Row): boolean {
  if (offersConflictActions(it)) return true;
  return it.sourceKind !== "ps5" && it.sourceKind !== "install" && !it.noSpace && roomNeededFor(it) !== null;
}
