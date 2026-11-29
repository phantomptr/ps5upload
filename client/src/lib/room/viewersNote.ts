// The one-time note for a host who starts taking viewers: a viewer sees everything on the PS5's
// screen. Shown once on this device, then remembered here.

import { safeGetItem, safeSetItem } from "../safeStorage";

const KEY = "ps5upload.rooms.viewersNote";

/** The note was shown on this device before. */
export function viewersNoteSeen(): boolean {
  return safeGetItem(KEY) === "1";
}

export function markViewersNoteSeen(): void {
  safeSetItem(KEY, "1");
}

/** Whether a room's settings let someone other than the host's own invitees watch: viewers on,
 *  and a room others can find (Friends or Public). Pure, for tests. */
export function viewersNeedNote(viewers: number | null | undefined, visibility: "private" | "friends" | "public"): boolean {
  return (viewers ?? 0) > 0 && visibility !== "private";
}
