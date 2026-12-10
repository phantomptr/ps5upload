import type { PayloadInfo, ProcessInfo } from "../../../api/ps5";
import { entryFromCatalog, normProcName } from "./registry";

/** Catalogue payloads that must not run at the same time: sending one while the other runs
 *  makes it refuse to start, or worse (OnionHEN checks for etaHEN and stops; two homebrew
 *  enablers both hook the system; etaHEN and nexHEN both take port 9028). Only pairs that are
 *  known, both ways. */
export const CLASHES: Readonly<Record<string, readonly string[]>> = {
  etahen: ["onionhen", "nexhen"],
  onionhen: ["etahen"],
  nexhen: ["etahen"],
};

/** The display names of the payloads running now that clash with `id`. Empty when none does,
 *  or when nothing is known about `id`. */
export function runningClashes(
  id: string,
  catalog: readonly PayloadInfo[],
  processes: readonly Pick<ProcessInfo, "name" | "comm">[],
): string[] {
  const others = CLASHES[id] ?? [];
  if (others.length === 0) return [];
  const running = new Set<string>();
  for (const p of processes) {
    if (p.comm) running.add(normProcName(p.comm));
    if (p.name) running.add(normProcName(p.name));
  }
  const out: string[] = [];
  for (const other of others) {
    const entry = catalog.find((p) => p.id === other);
    if (!entry) continue;
    const names = entryFromCatalog(entry).processNames.map(normProcName);
    if (names.some((n) => running.has(n))) out.push(entry.display_name);
  }
  return out;
}

/** Catalogue payloads that change the running game's code the way PS5Upload's Cheats does: with
 *  the Cheats engine on, the two can patch the same game and crash it. */
export const CHEATS_CLASH: ReadonlySet<string> = new Set(["ps5-mvfg"]);

