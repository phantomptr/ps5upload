import type { LibraryEntry } from "../api/ps5";
import { hostOf } from "./addr";

/**
 * How often an open Games screen scans a console's drives again. One scan is a request per folder
 * (241 on a PS5 with 7 games), and it used to run every minute for as long as the screen stayed
 * open. While scans keep finding the same, the next one waits longer. An install or removal still
 * shows at once: it asks for a scan itself (`ps5upload:library:invalidate`).
 */
export const SCAN_WAITS_MS = [60_000, 2 * 60_000, 5 * 60_000, 10 * 60_000] as const;

const byHost = new Map<string, { found: string; same: number }>();

const keyOf = (host: string) => (host.trim() ? hostOf(host) : "");

function foundText(entries: readonly LibraryEntry[]): string {
  return entries
    .map((e) => `${e.path}|${e.kind}|${e.size}|${e.mtime}`)
    .sort()
    .join("\n");
}

/** A scan of `host` ended with these. */
export function noteScan(host: string, entries: readonly LibraryEntry[]): void {
  const key = keyOf(host);
  if (!key) return;
  const found = foundText(entries);
  const had = byHost.get(key);
  byHost.set(key, { found, same: had && had.found === found ? had.same + 1 : 0 });
}

/** How long after the last scan of `host` the next one may run by itself. */
export function scanWaitMs(host: string): number {
  const same = byHost.get(keyOf(host))?.same ?? 0;
  return SCAN_WAITS_MS[Math.min(same, SCAN_WAITS_MS.length - 1)];
}

/** Someone is looking again: back to the shortest wait. */
export function resetScanPace(host: string): void {
  const had = byHost.get(keyOf(host));
  if (had) had.same = 0;
}
