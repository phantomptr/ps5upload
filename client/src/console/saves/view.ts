/**
 * How the Saves cards are ordered (#1396): the pinned games first, then the last backed up one first
 * or A to Z. Remembered by this browser, like the Library's view.
 */
import { TITLE_ID_RE } from "../games/model";
import type { Backup, SaveTitle } from "./model";

export type SavesSort = "backup" | "name";

export interface SavesOrder {
  sort: SavesSort;
  /** Title IDs. */
  pins: readonly string[];
}

const STORE_KEY = "ps5upload.saves.order";
const DEFAULT_ORDER: SavesOrder = { sort: "backup", pins: [] };

export function loadSavesOrder(): SavesOrder {
  try {
    const raw = JSON.parse(localStorage.getItem(STORE_KEY) ?? "null") as { sort?: unknown; pins?: unknown } | null;
    if (!raw || typeof raw !== "object") return DEFAULT_ORDER;
    return {
      sort: raw.sort === "name" ? "name" : "backup",
      pins: Array.isArray(raw.pins) ? raw.pins.filter((x): x is string => typeof x === "string" && TITLE_ID_RE.test(x)) : [],
    };
  } catch {
    return DEFAULT_ORDER;
  }
}

export function saveSavesOrder(o: SavesOrder): void {
  try {
    localStorage.setItem(STORE_KEY, JSON.stringify({ sort: o.sort, pins: o.pins }));
  } catch {
    /* private mode or blocked storage: the choice just is not remembered */
  }
}

export const togglePin = (o: SavesOrder, titleId: string): SavesOrder => ({
  ...o,
  pins: o.pins.includes(titleId) ? o.pins.filter((x) => x !== titleId) : [...o.pins, titleId],
});

/**
 * The cards in order. `backups` is null until every game's are read: the cards then stand A to Z
 * and move once, not with each answer.
 */
export function orderSaves(saves: readonly SaveTitle[], o: SavesOrder, names: ReadonlyMap<string, string>, backups: ReadonlyMap<string, Backup[]> | null): SaveTitle[] {
  const last = (s: SaveTitle) => (o.sort === "backup" && backups?.get(s.titleId)?.[0]?.when) || 0;
  return saves.slice().sort((a, b) => {
    const na = names.get(a.titleId);
    const nb = names.get(b.titleId);
    return (
      Number(o.pins.includes(b.titleId)) - Number(o.pins.includes(a.titleId)) ||
      last(b) - last(a) ||
      // named games before the bare IDs
      Number(!na) - Number(!nb) ||
      (na || a.titleId).localeCompare(nb || b.titleId) ||
      a.titleId.localeCompare(b.titleId)
    );
  });
}
