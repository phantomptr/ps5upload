/** A console whose address changed (a new DHCP lease): when the saved address stops answering,
 *  scan the network and find the same paired console somewhere else. The engine proves it is
 *  the same one by its key, or by the id it gives in discovery (`sameConsole`), so the app never
 *  offers a different PS5. A console with no helper on it (it restarted) has only the id, and
 *  only a search the person asked for reads that (`discoverPs5`'s `askConsoles`). */

import type { DiscoveredHost } from "../api/ps5";
import { hostOf } from "./addr";

/** A down console is looked for at most this often. */
export const LOOK_EVERY_MS = 5 * 60_000;

/** At most this many addresses are asked about per look. */
const MAX_CHECKS = 4;

/** Time to look again? Only while the console is down and not known to be asleep (its address is
 *  fine then, and the scan is a sweep of the network), and not more often than `LOOK_EVERY_MS`. */
export function shouldLook(
  status: "up" | "down" | "unknown",
  lastLookAt: number | undefined,
  now: number,
  power?: string,
): boolean {
  if (status !== "down" || power === "rest") return false;
  return lastLookAt === undefined || now - lastLookAt >= LOOK_EVERY_MS;
}

/** The scan results worth asking about: a PS5 that can prove who it is (our helper runs there, or
 *  it said its id), at an address that is neither the old one nor another console in the roster. */
export function movedCandidates(
  oldHost: string,
  found: DiscoveredHost[],
  rosterHosts: string[],
): DiscoveredHost[] {
  const skip = new Set([hostOf(oldHost), ...rosterHosts.map(hostOf)]);
  const out: DiscoveredHost[] = [];
  for (const h of found) {
    if (!(h.payload_port_open || h.host_id) || skip.has(h.ip) || out.some((o) => o.ip === h.ip)) continue;
    out.push(h);
    if (out.length >= MAX_CHECKS) break;
  }
  return out;
}

export type SameVerdict = "same" | "different" | "unknown";

/** For each found PS5 at an address no saved console has: whether it is each of `saved` (the ones
 *  that do not answer now), as far as the engine can prove. By found address, then saved id. */
export async function compareWithSaved(
  found: readonly DiscoveredHost[],
  saved: readonly { id: string; host: string }[],
  rosterHosts: readonly string[],
  sameConsole: MovedConsoleDeps["sameConsole"],
): Promise<Record<string, Record<string, SameVerdict>>> {
  const known = new Set(rosterHosts.map(hostOf));
  const out: Record<string, Record<string, SameVerdict>> = {};
  const rows = found
    .filter((h) => !known.has(h.ip) && !(h.all_ips ?? []).some((ip) => known.has(ip)) && (h.payload_port_open || h.host_id))
    .slice(0, MAX_CHECKS);
  await Promise.all(
    rows.flatMap((h) =>
      saved.slice(0, MAX_CHECKS).map(async (s) => {
        const v = await sameConsole(s.host, h.ip, h.host_id).catch(() => "unknown" as const);
        (out[h.ip] ??= {})[s.id] = v;
      }),
    ),
  );
  return out;
}

export interface MovedConsoleDeps {
  discover: () => Promise<DiscoveredHost[]>;
  sameConsole: (oldHost: string, newHost: string, hostId?: string | null) => Promise<"same" | "different" | "unknown">;
}

/** The new address of the console that was at `oldHost`, or null. */
export async function findMovedConsole(
  oldHost: string,
  rosterHosts: string[],
  deps: MovedConsoleDeps,
): Promise<string | null> {
  let found: DiscoveredHost[];
  try {
    found = await deps.discover();
  } catch {
    return null;
  }
  for (const h of movedCandidates(oldHost, found, rosterHosts)) {
    if ((await deps.sameConsole(oldHost, h.ip, h.host_id)) === "same") return h.ip;
  }
  return null;
}
