// How Install sends a package to a PS5: streamed straight from this computer, or copied to the PS5
// first when the PS5 can't connect here (a firewall, two networks). The person used to choose
// between the two before knowing which one works; the engine can ask the PS5 in a few seconds
// (GET /api/pkg/install/reach, the check an install makes anyway), so it is asked when a package is
// picked.
//
// Only a definite no changes the way. Not known (an older engine or helper, a PS5 that is off)
// keeps streaming, and the install then finds out for itself.

import { useEffect, useState } from "react";

import type { NetDiag } from "../api/ps5";
import { consoleAddr, hostOf } from "../lib/addr";
import { engineFetch } from "../lib/engineFetch";
import type { ReachFail } from "../lib/streamReach";
import { getEngineUrl } from "./engine";

export type InstallWay = "stream" | "upload";

export interface StreamReach {
  /** The PS5 definitely can't fetch from this computer. */
  blocked: boolean;
  reach: ReachFail | null;
  netDiag: NetDiag | null;
}

/** The engine's check can take about ten seconds when connections are dropped on the way. */
const CHECK_TIMEOUT_MS = 20_000;
/** A yes is good for a while; a no is asked again soon, since fixing it is what people do next. */
const FRESH_MS = 60_000;
const FRESH_BLOCKED_MS = 15_000;

interface Entry {
  at: number;
  answer: Promise<StreamReach | null>;
  fresh: number;
}
const cache = new Map<string, Entry>();

async function askEngine(host: string): Promise<StreamReach | null> {
  try {
    const res = await engineFetch(
      `${getEngineUrl()}/api/pkg/install/reach?addr=${encodeURIComponent(consoleAddr(host))}`,
      { timeoutMs: CHECK_TIMEOUT_MS },
    );
    if (!res.ok) return null;
    const r = (await res.json()) as { blocked?: unknown; reach?: ReachFail | null; net_diag?: NetDiag | null };
    if (typeof r?.blocked !== "boolean") return null;
    return { blocked: r.blocked, reach: r.reach ?? null, netDiag: r.net_diag ?? null };
  } catch {
    return null;
  }
}

/** Whether `host` can fetch from this computer, or null when that is not known. */
export function readStreamReach(host: string, again = false): Promise<StreamReach | null> {
  const key = hostOf(host);
  const hit = cache.get(key);
  if (hit && !again && Date.now() - hit.at < hit.fresh) return hit.answer;
  const entry: Entry = { at: Date.now(), answer: askEngine(host), fresh: FRESH_MS };
  void entry.answer.then((a) => {
    entry.at = Date.now();
    if (a?.blocked) entry.fresh = FRESH_BLOCKED_MS;
  });
  cache.set(key, entry);
  return entry.answer;
}

/** For tests. */
export function resetStreamReach(): void {
  cache.clear();
}

/** The way that works. A package in several parts can only be streamed (#1295). Pure. */
export function installWay(reach: StreamReach | null, split = false): InstallWay {
  return reach?.blocked && !split ? "upload" : "stream";
}

/** The answer for a press: waits for a check still on its way, but not for long. */
export function reachForPress(host: string, waitMs = 6_000): Promise<StreamReach | null> {
  return Promise.race([
    readStreamReach(host),
    new Promise<null>((r) => setTimeout(() => r(null), waitMs)),
  ]);
}

export interface ReachState {
  reach: StreamReach | null;
  checking: boolean;
  checkAgain: () => void;
}

/** `host`'s answer while `wanted` (a package is picked and the helper is up). */
export function useStreamReach(host: string | null, wanted: boolean): ReachState {
  const key = wanted && host ? hostOf(host) : "";
  /** Bumped by Check again: the next read skips the kept answer. */
  const [asked, setAsked] = useState(0);
  const [state, setState] = useState<{ key: string; asked: number; reach: StreamReach | null } | null>(null);
  useEffect(() => {
    if (!key) return;
    let live = true;
    void readStreamReach(key, asked > 0).then((reach) => {
      if (live) setState({ key, asked, reach });
    });
    return () => {
      live = false;
    };
  }, [key, asked]);
  return {
    // The last answer stays while it is asked again.
    reach: state?.key === key ? state.reach : null,
    checking: !!key && (state?.key !== key || state.asked !== asked),
    checkAgain: () => setAsked((n) => n + 1),
  };
}
