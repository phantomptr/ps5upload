// Who uses what on a console (cross-surface sync, engine /api/ps5/console-sync and
// /api/ps5/leases/check). A plain fetch against the engine origin, so the desktop app, the phone
// app and the web UI take the same path.

import { consoleAddr } from "../lib/addr";
import { parseLeases, type Lease, type LeaseHit } from "../lib/consoleLeases";
import { getEngineUrl } from "../state/engine";

export interface ConsoleSyncSnapshot {
  /** False: a helper without leases (or not asked yet when `known` is false too). */
  supported: boolean;
  /** The engine has heard from the helper at least once. */
  known: boolean;
  leases: Lease[];
  rev: number;
  titlesRev: number;
}

/** The engine has no such route: an engine older than this feature. */
export class SyncRouteMissing extends Error {
  constructor() {
    super("The engine has no console sync");
    this.name = "SyncRouteMissing";
  }
}

const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : 0);

export function parseConsoleSync(body: unknown): ConsoleSyncSnapshot {
  const b = (body ?? {}) as Record<string, unknown>;
  return {
    supported: b.supported === true,
    known: b.known !== false,
    leases: parseLeases(b.leases),
    rev: num(b.rev),
    titlesRev: num(b.titles_rev),
  };
}

export async function fetchConsoleSync(host: string): Promise<ConsoleSyncSnapshot> {
  const res = await fetch(
    `${getEngineUrl()}/api/ps5/console-sync?addr=${encodeURIComponent(consoleAddr(host))}`,
    { signal: AbortSignal.timeout(8_000) },
  );
  if (res.status === 404) throw new SyncRouteMissing();
  if (!res.ok) throw new Error(`console sync failed (${res.status})`);
  return parseConsoleSync(await res.json().catch(() => ({})));
}

export type LeaseCheck =
  | { supported: false; free: true }
  | { supported: true; free: true; warn: LeaseHit[] }
  | { supported: true; free: false; conflict: LeaseHit };

export function parseLeaseCheck(body: unknown): LeaseCheck {
  const b = (body ?? {}) as Record<string, unknown>;
  if (b.supported !== true) return { supported: false, free: true };
  const c = b.conflict as LeaseHit | undefined;
  if (b.free === false && c && typeof c === "object" && typeof c.token === "string") {
    return { supported: true, free: false, conflict: c };
  }
  return { supported: true, free: true, warn: Array.isArray(b.warn) ? (b.warn as LeaseHit[]) : [] };
}

/** Asks whether `keys` are free on `host` for this window's work (`client`). */
export async function checkConsoleLeases(
  host: string,
  keys: { key: string; mode: string }[],
  client: string,
): Promise<LeaseCheck> {
  const res = await fetch(`${getEngineUrl()}/api/ps5/leases/check`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ addr: consoleAddr(host), keys, client }),
    signal: AbortSignal.timeout(10_000),
  });
  if (res.status === 404) throw new SyncRouteMissing();
  if (!res.ok) throw new Error(`lease check failed (${res.status})`);
  return parseLeaseCheck(await res.json().catch(() => ({})));
}
