/**
 * Who uses what on this PS5 (the helper's lease table, POST /api/leases), for the page's "In use
 * by ..." badges. Read once when something first shows a badge, again when the feed says a lease
 * came or went (or asks for a resync), and every LEASES_POLL_MS while the feed is not live. A
 * helper without the route (404) has no leases: nothing is asked again until the page reloads.
 */
import { useEffect, useState } from "react";
import { CONSOLE_DEVICE, leaseDeviceName, leaseInside, parseLeases, type Lease, type LeaseTr } from "../../lib/consoleLeases";
import { ApiError, call } from "../api";
import { t } from "../strings";
import { consoleFeed, type ConsoleFeed, type FeedNotice } from "./feed";

/** Without the feed, the leases are read this often while someone shows them. */
export const LEASES_POLL_MS = 10_000;

/** Whether a feed notice means the lease list may have changed. */
export function leasesMoved(n: FeedNotice): boolean {
  if ("resync" in n) return true;
  if ("mode" in n) return n.mode === "live";
  return n.events.some((e) => e.kind.startsWith("lease.") || e.kind === "helper.stopping");
}

export interface LeaseSource {
  subscribe(fn: (l: Lease[]) => void): () => void;
  current(): Lease[];
}

export function createLeaseSource(opts: {
  feed: ConsoleFeed;
  read?: () => Promise<unknown>;
}): LeaseSource {
  const read = opts.read ?? (() => call("/api/leases", {}));
  const listeners = new Set<(l: Lease[]) => void>();
  let leases: Lease[] = [];
  let missing = false;
  let inFlight = false;
  let again = false;
  let unfeed: (() => void) | null = null;
  let timer: ReturnType<typeof setInterval> | undefined;

  const refresh = async (): Promise<void> => {
    if (missing || !listeners.size) return;
    if (inFlight) {
      again = true;
      return;
    }
    inFlight = true;
    try {
      const r = (await read()) as { leases?: unknown } | null;
      leases = parseLeases(r?.leases);
      for (const fn of Array.from(listeners)) fn(leases);
    } catch (e) {
      if (e instanceof ApiError && (e.status === 404 || e.status === 401)) missing = true;
    } finally {
      inFlight = false;
    }
    if (again) {
      again = false;
      void refresh();
    }
  };

  return {
    subscribe(fn) {
      listeners.add(fn);
      if (listeners.size === 1) {
        unfeed = opts.feed.subscribe((n) => {
          if (leasesMoved(n)) void refresh();
        });
        timer = setInterval(() => {
          const hidden = typeof document !== "undefined" && document.hidden;
          if (!hidden && opts.feed.mode() !== "live") void refresh();
        }, LEASES_POLL_MS);
        void refresh();
      } else fn(leases);
      return () => {
        listeners.delete(fn);
        if (!listeners.size) {
          unfeed?.();
          unfeed = null;
          if (timer !== undefined) clearInterval(timer);
          timer = undefined;
        }
      };
    },
    current: () => leases,
  };
}

let shared: LeaseSource | null = null;

/** The leases on this PS5, kept current while the caller is mounted. */
export function useLeases(): Lease[] {
  const [l, setL] = useState<Lease[]>(() => shared?.current() ?? []);
  useEffect(() => {
    if (!shared) shared = createLeaseSource({ feed: consoleFeed() });
    return shared.subscribe(setL);
  }, []);
  return l;
}

/** The lease words through the page's own strings. */
export const leaseWords: LeaseTr = (key, vars) => t(key, vars);

/** "In use by {device}" for a lease another device holds. */
export function inUseText(l: Lease): string {
  return t("cw_lease_in_use_by", { device: leaseDeviceName(l, leaseWords) });
}

/** Another device's lease (Minion's and the helper's own work is "console"). */
const othersOnly = (l: Lease) => l.device !== CONSOLE_DEVICE;

/** Job id (lower case) -> the name of the device whose job it is, for jobs another device runs. */
export function holdersByJob(leases: readonly Lease[]): Map<string, string> {
  const out = new Map<string, string>();
  for (const l of leases) {
    const id = l.job.toLowerCase();
    if (othersOnly(l) && id && !out.has(id)) out.set(id, leaseDeviceName(l, leaseWords));
  }
  return out;
}

/** The entries of folder `dir` that another device's lease covers (the entry, or something in
 *  it): entry name -> "In use by {device}". */
export function inUseNames(dir: string | null, names: readonly string[], leases: readonly Lease[]): Map<string, string> {
  const out = new Map<string, string>();
  if (dir == null) return out;
  const theirs = leases.filter(othersOnly);
  if (!theirs.length) return out;
  for (const name of names) {
    const p = dir === "/" ? `/${name}` : `${dir.replace(/\/+$/, "")}/${name}`;
    const l = theirs.find((x) => leaseInside(x.key, p));
    if (l) out.set(name, inUseText(l));
  }
  return out;
}
