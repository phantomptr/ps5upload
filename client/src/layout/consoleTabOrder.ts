// Where a console tab goes when it is dragged or moved from its menu (#1011). Pure, so the
// rules are tested without a layout engine; the order itself lives in the roster store
// (`reorder`), which also saves it.

/** How far the pointer travels with the button held before a press becomes a drag. Below it a
 *  shaky click still switches console. */
export const DRAG_START_PX = 10;

/** Whether a press that moved from `startX` to `x` is a drag yet. */
export function isDrag(startX: number, x: number): boolean {
  return Math.abs(x - startX) >= DRAG_START_PX;
}

/**
 * The position a dragged tab is dropped at: the tab whose middle is nearest the pointer.
 *
 * `centers` are the tabs' middles on screen (x), in roster order. Going by what is on screen
 * makes it right in a right-to-left layout too, where the first tab is the rightmost. Returns
 * -1 when there are no tabs.
 */
export function dropTarget(centers: readonly number[], x: number): number {
  let best = -1;
  let bestDist = Infinity;
  centers.forEach((c, i) => {
    const d = Math.abs(c - x);
    if (d < bestDist) {
      bestDist = d;
      best = i;
    }
  });
  return best;
}

/**
 * The position "Move left" / "Move right" sends the tab at `index` to, or null at the edge
 * (the menu item is disabled then). Left and right are as seen: in a right-to-left layout the
 * tab to the left is the next one in the list.
 */
export function moveTarget(
  index: number,
  count: number,
  side: "left" | "right",
  rtl: boolean,
): number | null {
  if (index < 0 || index >= count) return null;
  const towardsStart = (side === "left") !== rtl;
  const to = towardsStart ? index - 1 : index + 1;
  return to < 0 || to >= count ? null : to;
}
