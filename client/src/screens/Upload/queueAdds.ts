// Adding to the upload queue from a tab that doesn't run it.
//
// One tab of a browser runs the queue (lib/queueLeader); in every other tab the store's `add` adds
// nothing and answers undefined. A caller that went on as if the row existed cleared the form or
// the batch list and showed nothing, so the click looked dead.

import type { AddQueueItem } from "../../state/uploadQueue";
import { DRAG_ROW_ATTR } from "./useRowDrag";

/** Adds every item. The ids of the rows added, or null when the queue took none of them (another
 *  tab runs it): the caller then keeps what the person picked and says so. */
export function addAllToQueue(
  add: (item: AddQueueItem) => string | undefined,
  items: readonly AddQueueItem[],
): string[] | null {
  const ids: string[] = [];
  for (const item of items) {
    const id = add(item);
    if (!id) return ids.length ? ids : null;
    ids.push(id);
  }
  return ids;
}

/** Brings a row just added into view: the queue sits below the form that was filled in. */
export function showQueueRow(id: string): void {
  window.requestAnimationFrame(() =>
    document
      .querySelector(`[${DRAG_ROW_ATTR}="${CSS.escape(id)}"]`)
      ?.scrollIntoView?.({ block: "center", behavior: "smooth" }),
  );
}
