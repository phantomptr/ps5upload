// Play Rooms: the hub's HTTP side (ps5upload-hub PROTOCOL.md "Rooms" › HTTP): the public list,
// the friends lookup and the preview. The apps call the hub through their engine
// (GET /api/join/rooms, one place for the custom hub address); the website calls the hub straight
// (CORS for our origins only). A 429 is never shown to a person: the client waits Retry-After
// (with a little jitter) and asks again, silently, a few times.

import { readPreview, type RoomPreview } from "./preview";
import { readRoomList, readViewers, queryString, type RoomList, type RoomQuery } from "./rooms";

/** One room in the friends lookup (`GET /rooms/status`). */
export interface RoomStatus {
  listed: boolean;
  locked: boolean;
  inRoom: number;
  size: number;
  pw: boolean;
  proto: number;
  game: { title: string; id: string | null } | null;
  pk: string | null;
  /** Viewers in, and how many the room takes (the hub has it only from a host that takes any). */
  viewersIn: number;
  viewersMax: number;
  /** The listing id of this room's locked card (a Friends room that shows one): a friend sees
   *  the room in full here, so the list leaves that locked card out. */
  lid: string | null;
}

export interface StatusAnswer {
  /** How often to ask again (60 s, 300 in cut-back mode). */
  everyS: number;
  rooms: Record<string, RoomStatus>;
}

const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);
const str = (v: unknown): string | null => (typeof v === "string" && v ? v : null);

export function readStatus(v: unknown): StatusAnswer {
  const o = (v ?? {}) as Record<string, unknown>;
  const rooms: Record<string, RoomStatus> = {};
  const r = o.rooms;
  if (r && typeof r === "object" && !Array.isArray(r)) {
    for (const [id, x] of Object.entries(r as Record<string, unknown>).slice(0, 16)) {
      if (!x || typeof x !== "object" || !/^[A-Za-z0-9_-]{16,32}$/.test(id)) continue;
      const s = x as Record<string, unknown>;
      const slots = Array.isArray(s.slots) ? s.slots : [];
      const g = s.game as Record<string, unknown> | null | undefined;
      // Only an engine that admits viewers sends the count (PROTOCOL.md): it is its own proof.
      const [viewersIn, viewersMax] = readViewers(s.viewers, ["viewers"]);
      rooms[id] = {
        listed: s.listed === true,
        locked: s.locked === true,
        inRoom: num(slots[0]) ?? 0,
        size: num(slots[1]) ?? 4,
        pw: s.pw === true,
        proto: num(s.proto) ?? 2,
        game: g && typeof g.title === "string" ? { title: g.title, id: str(g.id) } : null,
        pk: str(s.pk),
        viewersIn,
        viewersMax,
        lid: typeof s.lid === "string" && /^[A-Za-z0-9_-]{16}$/.test(s.lid) ? s.lid : null,
      };
    }
  }
  return { everyS: Math.max(30, Math.min(3600, num(o.every_s) ?? 60)), rooms };
}

/** The listing ids of the locked cards a friends lookup answered for: this device sees those
 *  rooms in full, so their locked cards are left out of the list. */
export function friendLids(st: StatusAnswer | null): Set<string> {
  return new Set(Object.values(st?.rooms ?? {}).flatMap((r) => (r.lid ? [r.lid] : [])));
}

/** Why a call gave nothing: the hub has no rooms (an old self-hosted one), it's off, previews
 *  need a direct connection, the host didn't answer, or the hub can't be reached. */
export type HubMiss = "old_hub" | "off" | "no_room" | "needs_direct" | "no_answer" | "unreachable";

/** What stood behind an "unreachable": this device is offline, no answer in time, the ask failed
 *  before any answer (no route, a blocked or closed connection: a browser tells no more than
 *  that), the hub said no (403), it is limiting us (429 after the quiet tries), it failed (5xx),
 *  or it answered with something that is not a list. */
export type HubFailWhy = "offline" | "timeout" | "network" | "refused" | "busy" | "server" | "bad_answer";

export interface HubFailure {
  why: HubFailWhy;
  /** A few plain characters for a screenshot: "timeout", "network", "http 403", "not json". */
  code: string;
  /** The hub's Retry-After on its last answer, when it gave one: nobody asks sooner. */
  retryMs?: number;
}

export interface HubOptions {
  fetchImpl?: typeof fetch;
  wait?: (ms: number) => Promise<void>;
  random?: () => number;
  /** Asks at most, whatever the reason for asking again (default 3). A 429 is waited out
   *  (Retry-After) and asked again up to this many asks; after them it is "unreachable". */
  tries?: number;
  /** Of those, how many may follow an ask that failed some other way (no answer, cut short, 5xx);
   *  default: all of them. 0: such a failure is final at once (a source with a fallback). */
  retries?: number;
  /** Gives up on one ask after this long (default 8 s): a silent address never leaves "loading". */
  timeoutMs?: number;
  /** Is this device online? (default: `navigator.onLine`; only its "no" is believed.) */
  online?: () => boolean;
}

/** How long to wait after a 429: Retry-After (or retry_s), at least 1 s, plus up to 30 % jitter. */
export function retryDelayMs(retryAfter: string | null, body: unknown, random: () => number = Math.random): number {
  const fromHeader = retryAfter != null && /^\d+$/.test(retryAfter.trim()) ? Number(retryAfter) : null;
  const fromBody = num((body as { retry_s?: unknown } | null)?.retry_s);
  const s = Math.max(1, Math.min(120, fromHeader ?? fromBody ?? 2));
  return Math.round(s * 1000 * (1 + 0.3 * random()));
}

/** Before asking again after an ask that failed (not a 429): 0.5 s, then 1 s, with jitter. */
export function backoffMs(failed: number, random: () => number = Math.random): number {
  return Math.round(500 * 2 ** Math.min(Math.max(failed, 1) - 1, 4) * (1 + 0.3 * random()));
}

function isOnline(): boolean {
  return typeof navigator === "undefined" || navigator.onLine !== false;
}

export type HubAnswer = { status: number; json: unknown; fail?: undefined } | { fail: HubFailure };

/** What a status that is no answer means; null for 200 (and for the ones a caller reads itself). */
export function statusFailure(status: number): HubFailure | null {
  const code = `http ${status}`;
  if (status === 200) return null;
  if (status === 429) return { why: "busy", code };
  if (status === 403 || status === 401) return { why: "refused", code };
  if (status >= 500) return { why: "server", code };
  return { why: "bad_answer", code };
}

/**
 * GET with the quiet handling of a 429 and of an ask that failed: waited (Retry-After, or a short
 * backoff) and asked again, `tries` asks at most in all. The answer, or why there is none.
 */
export async function hubAsk(url: string, o: HubOptions = {}): Promise<HubAnswer> {
  const f = o.fetchImpl ?? fetch;
  const wait = o.wait ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const online = o.online ?? isOnline;
  const tries = Math.max(1, o.tries ?? 3);
  let retries = Math.max(0, o.retries ?? tries - 1);
  let last: HubFailure = { why: "network", code: "network" };
  for (let i = 0; i < tries; i++) {
    // AbortSignal.timeout is iOS 16+; the apps run on iOS 14 and later.
    const ac = typeof AbortController === "function" ? new AbortController() : null;
    let late = false;
    // Kept through the body: an answer whose body never comes is a timeout too.
    const t = setTimeout(() => {
      late = true;
      ac?.abort();
    }, o.timeoutMs ?? 8000);
    let status = 0;
    let json: unknown = null;
    let retryAfter: string | null = null;
    try {
      const r = await f(url, { credentials: "omit", ...(ac ? { signal: ac.signal } : {}) });
      status = r.status;
      retryAfter = r.headers.get("retry-after");
      try {
        json = await r.json();
      } catch {
        json = null;
      }
    } catch {
      // No answer at all: `status` stays 0.
    }
    clearTimeout(t);
    let pause: number;
    if (status === 429) {
      pause = retryDelayMs(retryAfter, json, o.random);
      last = { why: "busy", code: "http 429", retryMs: pause };
    } else {
      const cut = late && json === null;
      if (status === 0 || cut) {
        // A browser says nothing of why (no route, a refused or reset connection and a refusal
        // without CORS headers all look the same); that it is offline is the one thing it tells.
        last = late ? { why: "timeout", code: "timeout" } : online() ? { why: "network", code: "network" } : { why: "offline", code: "offline" };
        if (last.why === "offline") return { fail: last };
      } else if (status >= 500) {
        last = { why: "server", code: `http ${status}` };
        // The last one goes to the caller as it came (the engine's 502 "can't reach the hub",
        // a preview's 503 and 504 have their own meaning).
        if (retries <= 0 || i + 1 >= tries) return { status, json };
      } else {
        return { status, json };
      }
      if (retries <= 0) return { fail: last };
      // A timeout already took its 8 s: one more ask after it, never two.
      retries -= late ? 2 : 1;
      pause = retryAfter != null && /^\d+$/.test(retryAfter.trim()) ? retryDelayMs(retryAfter, null, o.random) : backoffMs(i + 1, o.random);
    }
    if (i + 1 < tries) await wait(pause);
  }
  return { fail: last };
}

/** GET with the quiet 429 handling: the answer, or null when there is none (see `hubAsk`). */
export async function hubGet(url: string, o: HubOptions = {}): Promise<{ status: number; json: unknown } | null> {
  const r = await hubAsk(url, o);
  return r.fail ? null : { status: r.status, json: r.json };
}

/** The base the calls go to: the hub's own https origin (the website), or the engine's proxy
 *  (`<engine>/api/join/rooms`, which takes the same paths after it). */
export interface RoomsSource {
  /** `https://hub…` (wss:// hub addresses are turned into https://). */
  base: string;
  /** The engine proxy: paths go as `?path=`-free suffixes: /api/join/rooms, /api/join/rooms/status… */
  viaEngine: boolean;
  /** Asked when this source can't be reached (the engine down, or the engine can't reach the hub
   *  while this device can): the hub itself. */
  fallback?: RoomsSource;
}

/** The hub's HTTP origin from its WebSocket address (`wss://hub.example/ws` → https://hub.example). */
export function hubHttpBase(hubUrl: string): string | null {
  try {
    const u = new URL(hubUrl);
    const proto = u.protocol === "wss:" || u.protocol === "https:" ? "https:" : u.protocol === "ws:" || u.protocol === "http:" ? "http:" : null;
    return proto ? `${proto}//${u.host}` : null;
  } catch {
    return null;
  }
}

function path(src: RoomsSource, p: "" | "/status" | "/art" | `/${string}/preview`): string {
  return src.viaEngine ? `${src.base}/api/join/rooms${p}` : `${src.base}/rooms${p}`;
}

/** No answer, or the engine's "can't reach the hub" (502 `hub`): worth asking the fallback. */
function unreached(r: HubAnswer): boolean {
  return !!r.fail || (r.status === 502 && (r.json as { error?: unknown } | null)?.error === "hub");
}

/** A source with a fallback is asked once: the fallback is the second ask. */
function once(src: RoomsSource, o: HubOptions): HubOptions {
  return src.fallback ? { ...o, retries: 0 } : o;
}

/** The public list or why there is none, and for "unreachable" what stood behind it. */
export interface RoomsResult {
  list: RoomList | HubMiss;
  fail: HubFailure | null;
}

/** The public list with the reason for a miss (the Rooms list shows it; `fetchRooms` drops it). */
export async function fetchRoomsWhy(src: RoomsSource, q: RoomQuery | string, o: HubOptions = {}): Promise<RoomsResult> {
  // A query, or the query string itself (the Private tab's: rooms.ts privateQueryString).
  const qs = typeof q === "string" ? q : queryString(q);
  const r = await hubAsk(`${path(src, "")}${qs ? `?${qs}` : ""}`, once(src, o));
  if (src.fallback && unreached(r)) return fetchRoomsWhy(src.fallback, q, o);
  if (r.fail) return { list: "unreachable", fail: r.fail };
  if (r.status === 404) return { list: "old_hub", fail: null };
  const bad = statusFailure(r.status);
  if (bad) return { list: "unreachable", fail: bad };
  // 200 with something that is no list (a Wi-Fi's sign-in page, a proxy's own page): that is not
  // "no rooms right now".
  if (!r.json || typeof r.json !== "object" || Array.isArray(r.json)) return { list: "unreachable", fail: { why: "bad_answer", code: "not json" } };
  const list = readRoomList(r.json);
  return { list: list.off ? "off" : list, fail: null };
}

/** The public list, or why there is none. */
export async function fetchRooms(src: RoomsSource, q: RoomQuery, o: HubOptions = {}): Promise<RoomList | HubMiss> {
  return (await fetchRoomsWhy(src, q, o)).list;
}

/** Friends' rooms by lobby id (at most 16). */
export async function fetchStatus(src: RoomsSource, ids: string[], o: HubOptions = {}): Promise<StatusAnswer | HubMiss> {
  const list = ids.filter((id) => /^[A-Za-z0-9_-]{16,32}$/.test(id)).slice(0, 16);
  if (!list.length) return { everyS: 60, rooms: {} };
  const r = await hubAsk(`${path(src, "/status")}?r=${list.join(",")}`, once(src, o));
  if (src.fallback && unreached(r)) return fetchStatus(src.fallback, ids, o);
  if (r.fail) return "unreachable";
  if (r.status === 404) return "old_hub";
  if (r.status !== 200) return "unreachable";
  return readStatus(r.json);
}

/** A room's preview through the hub (cached there 10 s). */
export async function fetchHubPreview(src: RoomsSource, room: string, o: HubOptions = {}): Promise<RoomPreview | HubMiss> {
  if (!/^[A-Za-z0-9_-]{16,32}$/.test(room)) return "no_room";
  const r = await hubGet(path(src, `/${room}/preview`), { ...o, tries: 1 });
  if (!r) return "unreachable";
  if (r.status === 404) return "no_room";
  if (r.status === 503) return "needs_direct";
  if (r.status === 504 || r.status === 502) return "no_answer";
  if (r.status !== 200) return "unreachable";
  return readPreview(r.json) ?? "no_answer";
}

/** The hub's answer to the cover lookup: blur codes by art id (only short base64url text is kept). */
export function readArt(v: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  const a = (v as { art?: unknown } | null)?.art;
  if (a && typeof a === "object" && !Array.isArray(a)) {
    for (const [id, code] of Object.entries(a as Record<string, unknown>).slice(0, 64)) {
      if (/^[A-Za-z0-9_-]{10}$/.test(id) && typeof code === "string" && /^[A-Za-z0-9_-]{1,48}$/.test(code)) out[id] = code;
    }
  }
  return out;
}

/** The blur codes of the covers on the list's cards, by the art ids the list gave (at most 64),
 *  in one ask with no second try: a hub or engine without the lookup is "old_hub", and the
 *  cards keep their letter. */
export async function fetchArt(src: RoomsSource, ids: string[], o: HubOptions = {}): Promise<Record<string, string> | HubMiss> {
  const list = [...new Set(ids)].filter((id) => /^[A-Za-z0-9_-]{10}$/.test(id)).slice(0, 64);
  if (!list.length) return {};
  const r = await hubAsk(`${path(src, "/art")}?i=${list.join(",")}`, { ...o, tries: 1 });
  // An engine from before the lookup answers 404 itself; the hub may have it all the same.
  if (src.fallback && (unreached(r) || (src.viaEngine && !r.fail && r.status === 404))) return fetchArt(src.fallback, list, o);
  if (r.fail) return "unreachable";
  if (r.status === 404) return "old_hub";
  if (r.status !== 200) return "unreachable";
  return readArt(r.json);
}
