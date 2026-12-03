/**
 * Who uses what on each console (cross-surface sync): the helper's lease table as the engine keeps
 * it, for the queue, Games and Files badges, and the check before this app's own delete, move or
 * rename on a console path.
 *
 * There is no poller here: AppShell's status tick calls `readConsoleSync` for a console whose
 * helper just answered (no ticks while the window is hidden). The read is the engine's cached
 * snapshot: the engine follows the console itself, with one long-poll for every client. A console
 * never read is not started on during a transfer to it (that would add the engine's follow to the
 * transfer); once followed, the snapshot is read during transfers too, which costs the console
 * nothing more. A helper or engine without leases is asked again much later, and everything here
 * then stays empty: the app works as it did before.
 */
import { useMemo } from "react";
import { create } from "zustand";

import { checkConsoleLeases, fetchConsoleSync, SyncRouteMissing } from "../api/consoleSync";
import { hostOf } from "../lib/addr";
import {
  leaseDeviceName,
  leaseHitText,
  leaseKeysOverlap,
  pathLeaseKey,
  titleHolders,
  type Lease,
  type LeaseSelf,
  type LeaseTr,
} from "../lib/consoleLeases";
import { transferScreenBusy } from "../lib/ps5Transfers";
import { useTr } from "./lang";
import { meshClientId, meshFor, useMeshStore } from "./mesh";

/** A helper (or engine) without leases is asked again this much later: it may have been updated. */
export const SYNC_UNSUPPORTED_RETRY_MS = 5 * 60_000;

export interface ConsoleSyncState {
  supported: boolean;
  leases: Lease[];
  rev: number;
  titlesRev: number;
  at: number;
}

interface SyncStore {
  byHost: Record<string, ConsoleSyncState>;
  put: (host: string, s: ConsoleSyncState) => void;
}

const NO_LEASES: Lease[] = [];

export const useConsoleSyncStore = create<SyncStore>((set) => ({
  byHost: {},
  put: (host, s) => set((st) => ({ byHost: { ...st.byHost, [hostOf(host)]: s } })),
}));

const leaseSignature = (l: readonly Lease[]) => l.map((x) => `${x.id}|${x.key}|${x.device}|${x.label}`).join("\n");

/** The leases on `host` (empty for a helper without them). */
export function useConsoleLeases(host: string | null | undefined): Lease[] {
  return useConsoleSyncStore((s) => (host ? s.byHost[hostOf(host)]?.leases : undefined) ?? NO_LEASES);
}

/** This app's device on `host`, as a hook (the badges re-render when the mesh answers). */
export function useLeaseSelf(host: string | null | undefined): LeaseSelf {
  const you = useMeshStore((s) => (host ? meshFor(s, host).state?.you : undefined) || null);
  return { device: you, client: meshClientId() };
}

/** Title id (upper case) -> who is installing or changing that game on `host` now, by name
 *  ("This PS5" for the console's own work). Empty for a helper without leases. */
export function useInstallingTitles(host: string | null | undefined): Map<string, string> {
  const leases = useConsoleLeases(host);
  const you = useLeaseSelf(host).device;
  const tr = useTr();
  return useMemo(() => {
    const out = new Map<string, string>();
    if (!leases.length) return out;
    const words = (k: string, v: Record<string, string | number>) => tr(k, v);
    for (const [tid, l] of titleHolders(leases, { device: you, client: meshClientId() })) {
      out.set(tid, leaseDeviceName(l, words));
    }
    return out;
  }, [leases, you, tr]);
}

const inFlight = new Set<string>();
const unsupportedUntil = new Map<string, number>();
const followed = new Set<string>();

/** One read for AppShell's status tick. Quiet about a failure: the next tick reads again. */
export async function readConsoleSync(host: string, now: () => number = Date.now): Promise<void> {
  const key = hostOf(host);
  if (!key || inFlight.has(key)) return;
  if (!followed.has(key) && transferScreenBusy(host)) return;
  if ((unsupportedUntil.get(key) ?? 0) > now()) return;
  inFlight.add(key);
  try {
    const snap = await fetchConsoleSync(host);
    followed.add(key);
    if (snap.known && !snap.supported) {
      unsupportedUntil.set(key, now() + SYNC_UNSUPPORTED_RETRY_MS);
      followed.delete(key);
    }
    const had = useConsoleSyncStore.getState().byHost[key];
    // The same table as last time: keep the old list, so nothing re-renders. (Implicit leases come
    // and go with the work they follow without moving `rev`, so the list itself is compared.)
    if (
      had &&
      had.supported === snap.supported &&
      had.titlesRev === snap.titlesRev &&
      leaseSignature(had.leases) === leaseSignature(snap.supported ? snap.leases : [])
    ) {
      return;
    }
    useConsoleSyncStore.getState().put(key, {
      supported: snap.supported,
      leases: snap.supported ? snap.leases : [],
      rev: snap.rev,
      titlesRev: snap.titlesRev,
      at: now(),
    });
  } catch (e) {
    if (e instanceof SyncRouteMissing) unsupportedUntil.set(key, now() + SYNC_UNSUPPORTED_RETRY_MS);
  } finally {
    inFlight.delete(key);
  }
}

/** At most this many keys per check (the engine's limit). */
const CHECK_KEYS_MAX = 16;

/**
 * Before this app deletes, moves or renames `paths` on `host`: the words that say who is in the
 * way, or null to go ahead. An engine or helper without leases, or a check that fails, says
 * nothing: the action goes on as it did before (the helper still refuses by itself if it can).
 */
export async function consoleChangeRefusal(host: string, paths: readonly string[], tr: LeaseTr): Promise<string | null> {
  const key = hostOf(host);
  if (!key || (unsupportedUntil.get(key) ?? 0) > Date.now()) return null;
  const wanted = paths.filter(Boolean);
  for (let i = 0; i < wanted.length; i += CHECK_KEYS_MAX) {
    const chunk = wanted.slice(i, i + CHECK_KEYS_MAX);
    let r;
    try {
      r = await checkConsoleLeases(
        key,
        chunk.map((p) => ({ key: pathLeaseKey(p), mode: "change" })),
        meshClientId(),
      );
    } catch {
      return null;
    }
    if (!r.supported) return null;
    if (!r.free) {
      const c = r.conflict;
      const hitPath = chunk.length === 1 ? chunk[0] : chunk.find((p) => !!c.key && leaseKeysOverlap(c.key, pathLeaseKey(p)));
      const name = hitPath ? hitPath.replace(/\/+$/, "").split("/").pop() : undefined;
      return leaseHitText(c, tr, name);
    }
  }
  return null;
}

/** Tests only. */
export function resetConsoleSyncState(): void {
  inFlight.clear();
  unsupportedUntil.clear();
  followed.clear();
  useConsoleSyncStore.setState({ byHost: {} });
}
