import type { PayloadLocalEntry } from "../api/ps5";
import { safeGetItem, safeSetItem } from "./safeStorage";

/** The file the wizard sends for one payload of the chain: the one the user picked, else the copy
 *  already in the app's payload library (downloaded in Payloads › Library), else none. */
export interface ChainFile {
  path: string;
  /** Picked by the user, or the library's copy (with its version). */
  from: "picked" | "library";
  version?: string;
}

export function chainFileFor(
  picked: string | null | undefined,
  inventory: readonly PayloadLocalEntry[],
  id: string,
): ChainFile | null {
  const p = picked?.trim();
  if (p) return { path: p, from: "picked" };
  const entry = inventory.find((e) => e.payload_id === id);
  return entry ? { path: entry.path, from: "library", version: entry.version } : null;
}

export interface RunRow {
  state: "idle" | "busy" | "ok" | "fail";
}

/** A chain that ended without finishing leaves no spinner: `to` for rows still busy. */
export function settleBusyRows<R extends RunRow>(rows: readonly R[], to: RunRow["state"]): R[] {
  return rows.map((r) => (r.state === "busy" ? { ...r, state: to } : r));
}

/** A chain ended because its page was left: no row spins, or still says it is sending. */
export function stopBusyRows<R extends RunRow & { note?: string }>(rows: readonly R[]): R[] {
  return rows.map((r) => (r.state === "busy" ? { ...r, state: "idle", note: undefined } : r));
}

/** One run of a chain at a time. Cancel and a new run both end the one before, whose next check
 *  then says stop: one shared "cancelled" flag was reset by the new run, and the old one carried
 *  on beside it (kstuff sent twice, the stacking the wizard warns about). */
export function createRunTokens(): { start: () => () => boolean; cancel: () => void } {
  let current = 0;
  return {
    start: () => {
      const mine = ++current;
      return () => mine === current;
    },
    cancel: () => {
      current += 1;
    },
  };
}

/** The files picked in the wizard, by console (which one it was, not its address) and payload: a
 *  look at another screen used to lose them. */
const FILES_KEY = "ps5upload.first_run_files.v1";

function allFiles(): Record<string, Record<string, string>> {
  try {
    const v: unknown = JSON.parse(safeGetItem(FILES_KEY) ?? "{}");
    return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, Record<string, string>>) : {};
  } catch {
    return {};
  }
}

export function pickedFilesFor(consoleKey: string): Record<string, string> {
  const own = allFiles()[consoleKey];
  if (!own || typeof own !== "object") return {};
  return Object.fromEntries(Object.entries(own).filter((e): e is [string, string] => typeof e[1] === "string" && !!e[1]));
}

/** Keeps the picked file of one payload; null forgets it (the app's own copy is used again). */
export function rememberPickedFile(consoleKey: string, payloadId: string, path: string | null): Record<string, string> {
  const own = { ...pickedFilesFor(consoleKey) };
  if (path) own[payloadId] = path;
  else delete own[payloadId];
  if (consoleKey) safeSetItem(FILES_KEY, JSON.stringify({ ...allFiles(), [consoleKey]: own }));
  return own;
}
