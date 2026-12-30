/**
 * After Move up/down re-ordered the Pinned group `list`: keyboard focus stays with the moved row,
 * on the same arrow if it can still move that way, else on the other one.
 */
export function focusMovedRow(list: Element | null, to: string, delta: -1 | 1): void {
  window.setTimeout(() => {
    const row = list?.querySelector(`[data-pin-row="${CSS.escape(to)}"]`);
    const arrow = (d: number) => row?.querySelector<HTMLButtonElement>(`[data-move="${d}"]:not(:disabled)`);
    (arrow(delta) ?? arrow(-delta))?.focus();
  }, 0);
}
