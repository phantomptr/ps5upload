// "Rooms open now: N public · M private" (Home and Play): the hub's two answers the Rooms list
// already asks for, read through this engine's proxy (GET /api/join/rooms): the public list's
// first page (the Rooms tab's own default query) and the Private tab's totals (`only=locked`).
// Nothing new is asked of the hub and nothing new is sent: one pair of asks a minute at most,
// shared by every screen that shows the line.

import { useEffect, useState } from "react";

import { fetchRoomsWhy, type HubMiss, type HubOptions, type RoomsSource } from "./hubRooms";
import { DEFAULT_QUERY, privateQueryString, privateSummary, type RoomList } from "./rooms";

export interface OpenCounts {
  /** Public rooms on the list's first page (what the Rooms tab shows first). */
  public: number;
  /** The list has more pages: "12+". */
  more: boolean;
  /** Private (and Friends) rooms running, the hub's total. */
  private: number;
}

/** How long one answer is used before the hub is asked again. */
export const OPEN_COUNTS_TTL_MS = 60_000;

/** The two answers as the line's counts; null (no line) when the public list is not there (the
 *  hub not reached, rooms off, a hub without them). A hub from before the private totals counts
 *  what its rows say (none: 0). */
export function readOpenCounts(pub: RoomList | HubMiss, priv: RoomList | HubMiss): OpenCounts | null {
  if (typeof pub === "string") return null;
  return {
    public: pub.rooms.length,
    more: pub.next != null,
    private: typeof priv === "string" ? 0 : privateSummary(priv, priv.locked).rooms,
  };
}

/** Is there anything to say? Not for none at all, and not when nothing is known. */
export function showOpenCounts(c: OpenCounts | null): c is OpenCounts {
  return !!c && c.public + c.private > 0;
}

interface Entry {
  at: number;
  value: OpenCounts | null;
  pending: Promise<OpenCounts | null> | null;
}

/** By engine address: every screen of this app shares one answer a minute. */
const cache = new Map<string, Entry>();

/** The counts through the engine at `engine`, from the cache when it is under a minute old; one
 *  ask at a time (a second screen waits for the first one's answer). */
export async function openCounts(engine: string, o: HubOptions & { now?: () => number } = {}): Promise<OpenCounts | null> {
  const now = o.now ?? Date.now;
  const hit = cache.get(engine);
  if (hit?.pending) return hit.pending;
  if (hit && now() - hit.at < OPEN_COUNTS_TTL_MS) return hit.value;
  const src: RoomsSource = { base: engine, viaEngine: true };
  // One quiet try each: a line that isn't there is better than a screen waiting on the hub.
  const ask: HubOptions = { ...o, tries: 1 };
  const pending = Promise.all([fetchRoomsWhy(src, DEFAULT_QUERY, ask), fetchRoomsWhy(src, privateQueryString(0), ask)])
    .then(([pub, priv]) => readOpenCounts(pub.list, priv.list))
    .catch(() => null)
    .then((value) => {
      cache.set(engine, { at: now(), value, pending: null });
      return value;
    });
  cache.set(engine, { at: hit?.at ?? 0, value: hit?.value ?? null, pending });
  return pending;
}

/** The counts for a screen: asked when it opens and every minute while it stays (the cache keeps
 *  that to one pair of asks a minute for the whole app). */
export function useOpenRoomCounts(engine: string): OpenCounts | null {
  const [counts, setCounts] = useState<OpenCounts | null>(null);
  useEffect(() => {
    let alive = true;
    const read = () => void openCounts(engine).then((c) => alive && setCounts(c));
    read();
    const t = setInterval(read, OPEN_COUNTS_TTL_MS);
    return () => {
      alive = false;
      clearInterval(t);
    };
  }, [engine]);
  return counts;
}
