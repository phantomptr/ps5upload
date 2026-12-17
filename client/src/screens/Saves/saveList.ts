// Finding a save in a long list: the search box, the sort order, and the sync list's groups.
import type { SaveEntry } from "../../api/ps5";
import type { AutoState, SyncRow, SyncStatus } from "../../api/saveSync";

export type SaveSort = "recent" | "name" | "size";

export const SAVE_SORTS: readonly SaveSort[] = ["recent", "name", "size"];

/** Text as the search compares it: lower case, accents and ™/®/© gone, punctuation as spaces. */
export function foldText(s: string): string {
  return s
    .normalize("NFKD")
    .replace(/\p{M}/gu, "")
    .replace(/[™®©]/g, "")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
}

/** Whether every word of the query is in one of the fields ("tomb raid" finds "Shadow of the
 *  Tomb Raider", "ppsa013" finds PPSA01342). An empty query matches everything. */
export function matchesQuery(fields: readonly (string | null | undefined)[], query: string): boolean {
  const words = foldText(query).split(" ").filter(Boolean);
  if (words.length === 0) return true;
  const hay = fields.map((f) => foldText(f ?? "")).join(" ");
  return words.every((w) => hay.includes(w));
}

/** The saves that match the query, by game name, title ID or whose save it is. */
export function searchSaves<T extends SaveEntry>(
  saves: readonly T[],
  query: string,
  nameOf: (folder: string) => string | null | undefined,
  whoOf: (e: T) => string,
): T[] {
  if (!foldText(query)) return [...saves];
  return saves.filter((e) => matchesQuery([nameOf(e.title_id), e.title_id, whoOf(e)], query));
}

const byName = (nameOf: (folder: string) => string | null | undefined) => (x: SaveEntry, y: SaveEntry) => {
  const nx = nameOf(x.title_id);
  const ny = nameOf(y.title_id);
  // Named games first, then the folders nothing names (sce_backup, an unknown ID).
  if (!!nx !== !!ny) return nx ? -1 : 1;
  return (nx ?? x.title_id).localeCompare(ny ?? y.title_id, undefined, { sensitivity: "base", numeric: true });
};

/** The saves in the chosen order. Recent: last changed first (the game you just played is on
 *  top). Size: largest first. Ties go by name, then by path, so the order never jumps. */
export function sortSaves<T extends SaveEntry>(
  saves: readonly T[],
  sort: SaveSort,
  nameOf: (folder: string) => string | null | undefined,
): T[] {
  const name = byName(nameOf);
  const tie = (x: T, y: T) => name(x, y) || x.path.localeCompare(y.path);
  return [...saves].sort((x, y) => {
    if (sort === "recent") return y.mtime - x.mtime || tie(x, y);
    if (sort === "size") return y.size - x.size || tie(x, y);
    return tie(x, y);
  });
}

/** Where a game stands in Save sync, for the list's three groups. */
export type SyncGroup = "needs_you" | "not_synced" | "settled";

export function syncGroup(status: SyncStatus): SyncGroup {
  switch (status) {
    case "both_changed":
    case "a_newer":
    case "b_newer":
      return "needs_you";
    case "first_time":
    case "only_on_a":
    case "only_on_b":
      return "not_synced";
    default:
      return "settled";
  }
}

/** Where a sync row belongs. `kept` is its keeping-in-step state, null when it isn't kept in
 *  step. A conflict there needs the user whatever the row's own status says (a running game is
 *  "unavailable" and still in conflict). A game kept in step whose save is newer on one side
 *  waits for the engine, not for the user: it counts as settled. Changed on both still needs a
 *  pick, kept in step or not. */
export function syncGroupOf(status: SyncStatus, kept: AutoState | null): SyncGroup {
  if (kept === "conflict") return "needs_you";
  const g = syncGroup(status);
  if (g === "needs_you" && status !== "both_changed" && kept !== null) return "settled";
  return g;
}

/** The rows split into the three groups, each keeping its order ({@link syncGroupOf}). */
export function groupSyncRows<R extends { status: SyncStatus }>(
  rows: readonly R[],
  keptState: (r: R) => AutoState | null = () => null,
): Record<SyncGroup, R[]> {
  const out: Record<SyncGroup, R[]> = { needs_you: [], not_synced: [], settled: [] };
  for (const r of rows) out[syncGroupOf(r.status, keptState(r))].push(r);
  return out;
}

/** A save's row in a console pair's sync check, with the pair's state. */
export interface SyncLink<P> {
  sync: P;
  row: SyncRow;
}

/**
 * Each console pair's sync rows tied to the saves listed here, by the save's path on this
 * console's side; the rows with no save here (only on the other console) apart. A save in more
 * than one pair keeps the first.
 */
export function linkSyncRows<P extends { here: "a" | "b"; rows: readonly SyncRow[] | null }>(
  syncs: Iterable<P>,
): { byPath: Map<string, SyncLink<P>>; elsewhere: SyncLink<P>[] } {
  const byPath = new Map<string, SyncLink<P>>();
  const elsewhere: SyncLink<P>[] = [];
  for (const sync of syncs) {
    for (const row of sync.rows ?? []) {
      const side = sync.here === "a" ? row.a : row.b;
      if (side) {
        if (!byPath.has(side.path)) byPath.set(side.path, { sync, row });
      } else if (row.status !== "excluded") {
        elsewhere.push({ sync, row });
      }
    }
  }
  return { byPath, elsewhere };
}

/** The list's sync filter: every save, or only those of one sync group, or those kept in step. */
export type SyncFilter = "all" | SyncGroup | "kept";
