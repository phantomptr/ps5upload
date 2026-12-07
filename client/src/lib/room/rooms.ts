// Play Rooms: the Rooms browser (design 7.0). Public cards come from the hub's cached list
// (GET /rooms, through the engine's GET /api/join/rooms in the apps; straight from the hub on the
// website). The hub sorts and filters; this file reads its answer, refines the order on the client
// (measured pings beat estimates, friends first), and decides what each card's button says.

import { classify, type Tier } from "../../join/routeTier";
import { tierFromLetter, type NetTier } from "./netWhy";
import { nearRegion, readRegion, regionEstMs, type Region } from "./regions";
import { VIEWERS_MOST } from "./room";

/** This build's room protocol (design 10.5): 1 = 12.6 Play Together, 2 = rooms. */
export const ROOM_PROTO = 2;
/** What this build understands (design 10.5 capability flags). */
export const ROOM_CAPS = ["rooms", "knock", "sealed", "preview", "chat", "voice", "ready", "seat_move", "watch", "viewers"] as const;

export type RoomSort = "best" | "latency" | "game" | "players" | "space" | "newest";
export const ROOM_SORTS: readonly RoomSort[] = ["best", "latency", "game", "players", "space", "newest"];

/** One public room card (the hub's list entry). Never an address. */
export interface RoomCard {
  /** The hub's lobby room id (22 base64url characters). */
  room: string;
  name: string;
  host: string;
  tag: string;
  game: { title: string; id: string | null } | null;
  proto: number;
  ver: string;
  caps: string[];
  /** Players in, room size. */
  inRoom: number;
  size: number;
  pw: boolean;
  lang: string | null;
  region: Region | null;
  /** The hub's estimate of this viewer's round trip, ms. */
  estMs: number | null;
  ageS: number;
  /** The room's public key, for sealed knocks. */
  pk: string | null;
  /** The id of the game's cover blur (lib/room/roomArt.ts), when the host shows one. */
  art: string | null;
  /** Viewers in, and how many the room takes: people who watch with no seat. 0 of 0 when the
   *  room takes none or the host's PS5Upload is from before viewers (nothing is then shown). */
  viewersIn: number;
  viewersMax: number;
  /** How reachable the host's network is, as its own connection check found it (the list's
   *  one-letter `net`); "unknown" from an older host or hub, or before the host has checked. */
  net: NetTier;
}

/** A Private room, or a Friends room seen by someone who is not a friend: a locked card (the
 *  hub's list with `locked=1`). Only what its host's engine chose to show: the game, the players
 *  and how long it has been open. No name, no host, no room id and no way in: `lid` is the hub's
 *  listing id, good for nothing but telling cards apart. */
export interface LockedRoom {
  lid: string;
  game: { title: string; id: string | null } | null;
  inRoom: number;
  size: number;
  /** Seconds the room has been open (the hub rounds it to minutes). */
  ageS: number;
}

export interface RoomList {
  rooms: RoomCard[];
  /** Locked cards (Private rooms; Friends rooms for everyone but the host's friends). */
  locked: LockedRoom[];
  next: number | null;
  /** How many locked summaries there are in all, and their players (asked with `only=locked`;
   *  null from a hub before it, or for the public list). */
  private: { rooms: number; players: number } | null;
  /** The viewer's region as the hub sees it. */
  you: { country: string | null; region: Region | null };
  proto: { min: number; latest: number };
  appLatest: string | null;
  /** The hub has rooms turned off (`off`), or none (an old self-hosted hub: 404). */
  off: boolean;
}

const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);
const str = (v: unknown): string | null => (typeof v === "string" && v ? v : null);

/** One card, checked; null for anything that isn't one. */
export function readCard(v: unknown): RoomCard | null {
  if (!v || typeof v !== "object") return null;
  const o = v as Record<string, unknown>;
  // A locked row is never a room to join, whatever else it carries.
  if (o.locked === true || "lid" in o) return null;
  const room = str(o.room);
  const name = str(o.name);
  if (!room || !/^[A-Za-z0-9_-]{16,32}$/.test(room) || !name) return null;
  const slots = Array.isArray(o.slots) ? o.slots : [];
  const g = o.game as Record<string, unknown> | null | undefined;
  const size = Math.max(1, Math.min(8, num(slots[1]) ?? 4));
  const caps = Array.isArray(o.caps) ? o.caps.filter((c): c is string => typeof c === "string").slice(0, 32) : [];
  const [viewersIn, viewersMax] = readViewers(o.viewers, caps);
  return {
    room,
    name: name.slice(0, 40),
    host: (str(o.host) ?? "").slice(0, 32),
    tag: (str(o.tag) ?? "").slice(0, 8),
    game: g && typeof g === "object" && typeof g.title === "string" ? { title: g.title.slice(0, 80), id: str(g.id) } : null,
    proto: num(o.proto) ?? 1,
    ver: str(o.ver) ?? "",
    caps,
    inRoom: Math.max(0, Math.min(size, num(slots[0]) ?? 0)),
    size,
    pw: o.pw === true,
    lang: str(o.lang),
    region: readRegion(o.region),
    estMs: num(o.est_ms),
    ageS: num(o.age_s) ?? 0,
    pk: str(o.pk),
    art: typeof o.art === "string" && /^[A-Za-z0-9_-]{10}$/.test(o.art) ? o.art : null,
    viewersIn,
    viewersMax,
    net: tierFromLetter(o.net),
  };
}

/** One locked row of the list, checked; null for anything that isn't one. Only the listing id,
 *  the game, the players and the age are read: anything else on the row is ignored. */
export function readLocked(v: unknown): LockedRoom | null {
  if (!v || typeof v !== "object") return null;
  const o = v as Record<string, unknown>;
  const lid = str(o.lid);
  if (o.locked !== true || !lid || !/^[A-Za-z0-9_-]{16}$/.test(lid)) return null;
  const slots = Array.isArray(o.slots) ? o.slots : [];
  const size = Math.max(1, Math.min(8, Math.floor(num(slots[1]) ?? 1)));
  const g = o.game as Record<string, unknown> | null | undefined;
  return {
    lid,
    game: g && typeof g === "object" && typeof g.title === "string" && g.title ? { title: g.title.slice(0, 80), id: str(g.id) } : null,
    inRoom: Math.max(0, Math.min(size, Math.floor(num(slots[0]) ?? 0))),
    size,
    ageS: Math.max(0, Math.floor(num(o.age_s) ?? 0)),
  };
}

/** The locked cards the Private tab shows: never one a friend's lookup already shows in full
 *  (`friendLids`: the lids of friends' rooms). */
export function visibleLocked(locked: readonly LockedRoom[], friendLids: ReadonlySet<string> = new Set()): LockedRoom[] {
  return locked.filter((l) => !friendLids.has(l.lid));
}

/** The Private tab's line, "N private games running now · M players": the hub's count of every
 *  locked summary (`private`, 13.0.20), or, from a hub before it, what the rows read so far say. */
export function privateSummary(list: Pick<RoomList, "private"> | null, locked: readonly LockedRoom[]): { rooms: number; players: number } {
  if (list?.private) return list.private;
  return { rooms: locked.length, players: locked.reduce((n, l) => n + l.inRoom, 0) };
}

/** The two tabs of the Rooms list: the rooms one can ask to join, and the private games running. */
export type RoomsTabId = "public" | "private";

/** The Private tab's query: the locked summaries only, and their count (`only=locked`). A hub
 *  before it ignores `only` and sends the public rows too: the tab reads only the locked ones. */
export function privateQueryString(page: number): string {
  return page > 0 ? `locked=1&only=locked&page=${page}` : "locked=1&only=locked";
}

/** `viewers: [in, max]` of a card, a status entry or a preview, counted only when the host's
 *  engine lists `"viewers"` (13.0 engines list `"watch"` and admit nobody: not that). */
export function readViewers(v: unknown, caps: readonly string[]): [number, number] {
  if (!Array.isArray(v) || !caps.includes("viewers")) return [0, 0];
  const max = Math.max(0, Math.min(VIEWERS_MOST, Math.floor(num(v[1]) ?? 0)));
  return [Math.max(0, Math.min(max, Math.floor(num(v[0]) ?? 0))), max];
}

/** What watching a room is, for its card: nothing to offer (the room takes no viewers, or this
 *  build and the host's can't join each other), a free place, or all places taken. */
export type WatchAction = "watch" | "watch_full" | null;

export function watchAction(card: Pick<RoomCard, "viewersIn" | "viewersMax">, action: CardAction): WatchAction {
  if (card.viewersMax <= 0 || action === "update" || action === "host_old") return null;
  return card.viewersIn < card.viewersMax ? "watch" : "watch_full";
}

/** The hub's (or the engine proxy's) list answer. */
export function readRoomList(v: unknown): RoomList {
  const o = (v ?? {}) as Record<string, unknown>;
  const you = (o.you ?? {}) as Record<string, unknown>;
  const p = (o.proto ?? {}) as Record<string, unknown>;
  const app = (o.app ?? {}) as Record<string, unknown>;
  const rows = Array.isArray(o.rooms) ? o.rooms : [];
  const rooms = rows.map(readCard).filter((c): c is RoomCard => !!c);
  const locked = rows.map(readLocked).filter((l): l is LockedRoom => !!l);
  const pv = o.private && typeof o.private === "object" ? (o.private as Record<string, unknown>) : {};
  const [pRooms, pPlayers] = [num(pv.rooms), num(pv.players)];
  return {
    rooms,
    locked,
    next: num(o.next),
    private: pRooms != null && pPlayers != null ? { rooms: Math.max(0, Math.floor(pRooms)), players: Math.max(0, Math.floor(pPlayers)) } : null,
    you: { country: str(you.country), region: readRegion(you.region) },
    proto: { min: num(p.min) ?? 1, latest: num(p.latest) ?? ROOM_PROTO },
    appLatest: str(app.latest),
    off: o.off === true,
  };
}

/** What a card shows: all of it but its age, which every read of the list moves on and nothing
 *  on the page reads. */
function sameCard(a: RoomCard, b: RoomCard): boolean {
  return JSON.stringify({ ...a, ageS: 0 }) === JSON.stringify({ ...b, ageS: 0 });
}

/** The list read again (a refresh): a card that did not change stays the object it was, so the
 *  list draws again only the cards that did (RoomsBrowserCore's rows are memoised). */
export function keepUnchanged(old: readonly RoomCard[], fresh: RoomCard[]): RoomCard[] {
  if (!old.length) return fresh;
  const by = new Map(old.map((c) => [c.room, c]));
  let same = old.length === fresh.length;
  const out = fresh.map((c, i) => {
    const o = by.get(c.room);
    const keep = o && sameCard(o, c) ? o : c;
    if (keep !== old[i]) same = false;
    return keep;
  });
  // Nothing changed at all: the very same list, and nothing on the page draws again.
  return same ? (old as RoomCard[]) : out;
}

/** The list's query (design 9.1), only what differs from the plain first page. */
export interface RoomQuery {
  sort: RoomSort;
  game: string;
  free: boolean;
  nopw: boolean;
  /** "Works with my version": the viewer's protocol is sent; incompatible rooms are dropped. */
  compatible: boolean;
  lang: string | null;
  /** "Close to you (about 70 ms or less)": the host's region is the viewer's or a neighbour's
   *  (estimated from the regions, not measured; `near=1` on the hub, same meaning as before). */
  near: boolean;
  /** "Can watch": only rooms with a free viewer's place. Applied on this device to the rooms
   *  the list has (the hub has no such filter). */
  watch: boolean;
  page: number;
  /** This device's own region (time zone), to refine the hub's guess. */
  me: Region | null;
  /** "Works with my connection": only rooms whose host has an open port (for a viewer behind a
   *  strict router). */
  open: boolean;
}

export const DEFAULT_QUERY: RoomQuery = {
  sort: "best",
  game: "",
  free: true,
  nopw: false,
  compatible: true,
  lang: null,
  near: false,
  watch: false,
  page: 0,
  me: null,
  open: false,
};

export function queryString(q: RoomQuery): string {
  const p = new URLSearchParams();
  if (q.sort !== "best") p.set("sort", q.sort);
  const game = q.game.trim();
  if (game) p.set("game", game.slice(0, 32));
  // "Can watch" is about the viewers' places: a room full of players may still be watched.
  if (q.free && !q.watch) p.set("free", "1");
  if (q.nopw) p.set("nopw", "1");
  if (q.compatible) p.set("proto", String(ROOM_PROTO));
  if (q.lang) p.set("lang", q.lang);
  if (q.near) p.set("near", "1");
  if (q.me) p.set("me", q.me);
  if (q.page > 0) p.set("page", String(q.page));
  if (q.open) p.set("net", "o");
  // Never `locked=1`: the public list is the rooms one can ask to join. The Private tab asks for
  // the locked summaries on its own (privateQueryString).
  return p.toString();
}

/** How many filters hide something ("Filters on (2)"); 0: none, and "Clear filters" hides. */
export function filterCount(q: RoomQuery): number {
  return [!!q.game.trim(), q.nopw, q.lang != null, q.near, !q.free, q.watch, q.open].filter(Boolean).length;
}

/** The cards a query's own-connection filter keeps: all of them, or (with `open`) only hosts
 *  known to have an open port. A hub from before the filter sends every room; this drops the
 *  rest here. */
export function keepForConnection<T extends Pick<RoomCard, "net">>(cards: T[], q: Pick<RoomQuery, "open">): T[] {
  return q.open ? cards.filter((c) => c.net === "open") : cards;
}

/** What a viewer knows of a host from before (by tag): the last 3 games' round trips. */
export interface HostHistory {
  tag: string;
  rtts: number[];
  /** A real measurement in the last 10 min (Details' ping check). */
  measured?: { ms: number; at: number } | null;
}

/** The expected round trip on a card, best source first (design 6.3): a fresh measurement,
 *  your history with that host ("last time"), the hub's estimate, the region pair; null: unknown. */
export interface Expected {
  ms: number;
  kind: "measured" | "last_time" | "about";
  tier: Tier;
}

const MEASURE_FRESH_MS = 10 * 60_000;

export function expectedFor(card: Pick<RoomCard, "estMs" | "region">, me: Region | null, hist: HostHistory | null, now: number): Expected | null {
  const tierOf = (ms: number): Tier => classify({ rttMs: ms }) ?? "poor";
  if (hist?.measured && now - hist.measured.at < MEASURE_FRESH_MS) {
    return { ms: hist.measured.ms, kind: "measured", tier: tierOf(hist.measured.ms) };
  }
  if (hist && hist.rtts.length) {
    const last3 = [...hist.rtts.slice(-3)].sort((a, b) => a - b);
    const med = last3[Math.floor(last3.length / 2)];
    return { ms: med, kind: "last_time", tier: tierOf(med) };
  }
  const est = card.estMs ?? regionEstMs(me, card.region);
  return est == null ? null : { ms: est, kind: "about", tier: tierOf(est) };
}

/** What a card's button is (design 7.0): Join (they'd be let in without asking), Ask to join,
 *  Full (greyed), Update to join (this build is too old for the room), or Host needs to update. */
export type CardAction = "join" | "ask" | "full" | "update" | "host_old";

export function cardAction(
  card: Pick<RoomCard, "inRoom" | "size" | "proto" | "pw">,
  o: { minProto?: number; autoIn?: boolean } = {},
): CardAction {
  if (card.proto > ROOM_PROTO + 2 || (o.minProto != null && ROOM_PROTO < o.minProto)) return "update";
  if (card.proto < ROOM_PROTO - 2) return "host_old";
  if (card.inRoom >= card.size) return "full";
  return o.autoIn ? "join" : "ask";
}

/** Re-sorts the hub's page on the client: only measured/last-time values can move a card, and
 *  never while one is focused (design 7.0: the list doesn't jump under the pointer). */
export function refineOrder(cards: RoomCard[], sort: RoomSort, exp: (c: RoomCard) => Expected | null, frozen: boolean): RoomCard[] {
  if (frozen || (sort !== "best" && sort !== "latency")) return cards;
  const key = (c: RoomCard) => exp(c)?.ms ?? Number.MAX_SAFE_INTEGER;
  const space = (c: RoomCard) => (c.inRoom < c.size ? 0 : 1);
  const idx = new Map(cards.map((c, i) => [c.room, i]));
  return [...cards].sort((a, b) => {
    if (sort === "best" && space(a) !== space(b)) return space(a) - space(b);
    const d = key(a) - key(b);
    if (d !== 0) return d;
    // Measured beats estimated at equal values.
    const m = (c: RoomCard) => (exp(c)?.kind === "measured" ? 0 : 1);
    if (m(a) !== m(b)) return m(a) - m(b);
    return idx.get(a.room)! - idx.get(b.room)!;
  });
}

/** Client-side filters the hub doesn't apply to friends' and nearby rooms (the same chips). */
export function matchesFilters(
  card: Pick<RoomCard, "game" | "inRoom" | "size" | "pw" | "lang" | "region" | "proto"> & Partial<Pick<RoomCard, "viewersIn" | "viewersMax">>,
  q: RoomQuery,
  me: Region | null,
): boolean {
  if (q.watch) return canWatchNow(card) && matchesFilters(card, { ...q, watch: false, free: false }, me);
  const g = q.game.trim().toLowerCase();
  if (g && !(card.game && (card.game.title.toLowerCase().includes(g) || (card.game.id ?? "").toLowerCase() === g))) return false;
  if (q.free && card.inRoom >= card.size) return false;
  if (q.nopw && card.pw) return false;
  if (q.lang && card.lang && card.lang !== q.lang) return false;
  if (q.near && !nearRegion(me, card.region)) return false;
  if (q.compatible && cardAction(card) === "update") return false;
  return true;
}

/** A viewer's place is free in this room. */
export function canWatchNow(card: Partial<Pick<RoomCard, "viewersIn" | "viewersMax">>): boolean {
  return (card.viewersIn ?? 0) < (card.viewersMax ?? 0);
}

/** Rooms hidden on this device ("Hide this room/host", by tag or room id). */
export function hiddenBy(card: Pick<RoomCard, "room" | "tag">, hidden: ReadonlySet<string>): boolean {
  return hidden.has(card.room) || (!!card.tag && hidden.has(`tag:${card.tag}`));
}

/** The four groups of the browser, top to bottom (design 7.0). */
export type RoomGroup = "friends" | "shared" | "nearby" | "public";

/** "Needs PS5Upload 13.0.0 or newer": the version a card's protocol needs (2 → 13.0.0). */
export function versionForProto(p: number): string {
  return p <= 1 ? "12.6.0" : `${11 + p}.0.0`;
}

/** a < b for dotted versions ("12.6.45" < "13.0.0"). */
export function olderVersion(a: string, b: string): boolean {
  const pa = a.split(/[.-]/).map((x) => parseInt(x, 10) || 0);
  const pb = b.split(/[.-]/).map((x) => parseInt(x, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (d !== 0) return d < 0;
  }
  return false;
}
