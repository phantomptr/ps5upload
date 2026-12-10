// "Play on my PS5 / PS4" (apps/play/docs/EASY_JOIN.md, way 4): the phone hands an invite link to
// PS5Upload Play on the friend's own PS5. Two ways to find the console: the code PS5Upload Play
// shows on its home screen (13.1.13: the hub finds the console's waiting room by the code's
// fingerprint, `GET /consoles/find`), or the QR code beside it (`#ps5=<room>&t=<nonce>&hub=…&k=…`).
// The page joins that waiting room on the hub for a moment, signals the link and leaves. The
// hand-off goes sealed to the console's key when it has one, so the hub can't read a room's
// password. Either order works with the QR code: the page keeps the last invite opened on this
// phone for 30 minutes and a scanned PS5 for 30.

import { parseJoinLink, parsePs5Fragment, type JoinLink, type Ps5Target } from "../lib/joinProtocol";
import { safeGetItem, safeSetItem } from "../lib/safeStorage";
import { hubSocketUrl } from "./rtcTransport";
import { parseRoomFragment, type RoomFragment } from "./roomFragment";
import { roomCodeOf } from "../lib/room/roomCode";
import { b64url, fromB64url } from "../lib/room/knock";
import { hubAsk, type HubOptions, type RoomsSource } from "../lib/room/hubRooms";
import { DEFAULT_HUB_HOST, isOfficialHubHost, sameHubHost } from "../lib/officialHub";

/** The hub the app's QR code names unless it was set up with another one. */
export const DEFAULT_HUB = DEFAULT_HUB_HOST;
/** The website: its storage holds the scanned PS5 (the QR code opens this page there). */
export const SITE = "https://ps5upload.phantomptr.com";
export const TARGET_KEY = "ps5upload.join.ps5";
export const INVITE_KEY = "ps5upload.join.last";
/** A scanned PS5 is used this long: as long as PS5Upload Play keeps its waiting room open. */
export const TARGET_FRESH_MS = 30 * 60_000;
/** An invite opened on this phone is offered this long (an invite's own life). */
export const INVITE_FRESH_MS = 30 * 60_000;
/** How long the hub and then the app get to answer. */
export const ANSWER_MS = 10_000;

export interface SavedInvite {
  link: string;
  name: string | null;
}

function load(key: string): Record<string, unknown> | null {
  try {
    const v: unknown = JSON.parse(safeGetItem(key) ?? "null");
    return v && typeof v === "object" ? (v as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

const fresh = (v: Record<string, unknown> | null, ms: number, now: number) =>
  !!v && typeof v.at === "number" && now - v.at >= 0 && now - v.at < ms;

/** Remembers the PS5 a QR code named. */
export function saveTarget(t: Ps5Target, now = Date.now()): void {
  safeSetItem(TARGET_KEY, JSON.stringify({ ...t, at: now }));
}

/** The PS5 scanned in the last 30 minutes, or null. */
export function freshTarget(now = Date.now()): Ps5Target | null {
  const v = load(TARGET_KEY);
  if (!fresh(v, TARGET_FRESH_MS, now)) return null;
  const q: Record<string, string> = { ps5: String(v!.room), t: String(v!.t), hub: String(v!.hub) };
  if (typeof v!.k === "string") q.k = v!.k;
  return parsePs5Fragment(new URLSearchParams(q).toString());
}

/** A link PS5Upload Play takes from a phone: an invite, or a Play Room from the Rooms page (no
 *  key: the app knocks on its lobby). Null for anything else. */
export function handoffLink(link: string): JoinLink | null {
  const j = parseJoinLink(link);
  return j && (j.invite || j.room) ? j : null;
}

/** The website's page that hands `link` to the PS5 this phone scanned (its storage holds the
 *  scanned PS5): from a page on the home network, and from the PS5Upload app. */
export function playOnPs5Url(link: string): string {
  return `${SITE}/join/#play=${encodeURIComponent(link.trim())}`;
}

/** Remembers an invite link (or a room's) opened on this phone; null when it is not one. */
export function saveInvite(link: string, now = Date.now()): SavedInvite | null {
  const j = handoffLink(link);
  if (!j) return null;
  const inv = { link: link.trim(), name: j.name };
  safeSetItem(INVITE_KEY, JSON.stringify({ ...inv, at: now }));
  return inv;
}

/** "Watch on my PS5" is offered only for a Play Room whose card said it takes viewers (the link's
 *  `watch=1` or `watch=2`): an invite link says nothing about viewers, and a PS5Upload from before
 *  them would seat someone who asked to watch as a player. */
export function canWatchOnPs5(link: string): boolean {
  if (!handoffLink(link)?.room) return false;
  const hash = link.trim().split("#")[1];
  return !!hash && !!parseRoomFragment(hash)?.watch;
}

/** The Play Room a link opens (its password flag, its code), or null for an invite. */
export function linkRoom(link: string): RoomFragment | null {
  const hash = link.trim().split("#")[1];
  return hash ? parseRoomFragment(hash) : null;
}

/** The invite opened on this phone in the last 30 minutes, or null. */
export function freshInvite(now = Date.now()): SavedInvite | null {
  const v = load(INVITE_KEY);
  if (!fresh(v, INVITE_FRESH_MS, now) || typeof v!.link !== "string" || !handoffLink(v!.link)) return null;
  return { link: v!.link, name: typeof v!.name === "string" && v!.name ? v!.name : null };
}

/** Only the official hub (any of its names), or the link's own (an invite's, a room's): a made-up
 *  QR code must not get links sent to any server it names. */
export function hubAllowed(target: Ps5Target, link: string): boolean {
  const hub = target.hub;
  const j = parseJoinLink(link);
  return isOfficialHubHost(hub) || sameHubHost(hub, j?.net?.hub) || sameHubHost(hub, j?.room?.hub);
}

/** `hint`: no PS5 to send to (or a hub it may not use): scan the TV's code. `update`: the app on
 *  the console is too old for what was sent. `stale`: the console's code is not its current one
 *  (mistyped, used, or replaced). `not_open`: PS5Upload Play isn't on its home screen. `busy`:
 *  too many wrong codes for now. */
export type HandoffResult = "ok" | "expired" | "refused" | "unreachable" | "hint" | "update" | "stale" | "not_open" | "busy";

export interface HandoffOptions {
  WebSocketImpl?: typeof WebSocket;
  answerMs?: number;
  cryptoImpl?: Crypto;
}

/** Sends an invite to the PS5's room on the hub: join, one signal, the app's answer, leave. With
 *  `role: "viewer"` the app joins to watch (PS5Upload Play 13.0.10 on; an older app plays). A
 *  room's `password` goes only sealed to the console's key (13.1.13). */
export function sendToPs5(
  target: Ps5Target | null,
  invite: SavedInvite,
  o: HandoffOptions & { role?: "viewer"; password?: string } = {},
): Promise<HandoffResult> {
  if (!target || !hubAllowed(target, invite.link)) return Promise.resolve("hint");
  return handoff(target, inviteData(invite, target.t, o.role, target.k ? o.password : undefined), o, false, undefined);
}

/** The hand-off of an invite: no role is a player (what every app version reads); a password only
 *  when it goes sealed (an older app, with no key, asks for it on the TV). */
function inviteData(invite: SavedInvite, t: string, role: "viewer" | undefined, password: string | undefined): Record<string, unknown> {
  return {
    invite: {
      link: invite.link,
      ...(invite.name ? { name: invite.name } : {}),
      ...(t ? { t } : {}),
      ...(role ? { role } : {}),
      ...(password ? { password } : {}),
    },
  };
}

/** Sends a room code (6 characters, no dash) and the room's password when one was typed; the app
 *  on the console finds the room on the hub itself. Only to the default hub, or `trusted`: the hub
 *  this page or app asked for the console itself (#1166); no link vouches for another one. */
export function sendCodeToPs5(
  target: Ps5Target | null,
  code: string,
  password: string,
  o: HandoffOptions & { cc?: string; trusted?: string } = {},
): Promise<HandoffResult> {
  const c = roomCodeOf(code);
  if (!target || !c || !(isOfficialHubHost(target.hub) || sameHubHost(target.hub, o.trusted))) return Promise.resolve("hint");
  // An app from before codes can't read one: it answers `why: "link"`.
  return handoff(target, { code: { code: c, ...(password ? { password } : {}), ...(target.t ? { t: target.t } : {}) } }, o, true, o.cc);
}

const HANDOFF_INFO = new TextEncoder().encode("ps5upload play handoff v1");

/** Seals a hand-off to the console's key `pk` (base64url, uncompressed P-256) for its waiting
 *  room `room`: the knock seal's layout (0x01, the ephemeral key, the nonce, AES-128-GCM with its
 *  tag), the key from HKDF-SHA256 over the ECDH x coordinate with salt = the room id's characters
 *  and info "ps5upload play handoff v1". Null where this browser has no WebCrypto. */
export async function sealHandoff(pk: string, room: string, body: unknown, cryptoImpl: Crypto | undefined = globalThis.crypto): Promise<string | null> {
  const subtle = cryptoImpl?.subtle;
  const raw = fromB64url(pk);
  if (!subtle || !raw || raw.length !== 65 || raw[0] !== 4) return null;
  try {
    const key = await subtle.importKey("raw", raw, { name: "ECDH", namedCurve: "P-256" }, false, []);
    const eph = (await subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"])) as CryptoKeyPair;
    const shared = await subtle.deriveBits({ name: "ECDH", public: key }, eph.privateKey, 256);
    const hk = await subtle.importKey("raw", shared, "HKDF", false, ["deriveKey"]);
    const salt = new TextEncoder().encode(room);
    const aes = await subtle.deriveKey({ name: "HKDF", hash: "SHA-256", salt, info: HANDOFF_INFO }, hk, { name: "AES-GCM", length: 128 }, false, ["encrypt"]);
    const pub = new Uint8Array(await subtle.exportKey("raw", eph.publicKey));
    const nonce = cryptoImpl.getRandomValues(new Uint8Array(12));
    const ct = new Uint8Array(await subtle.encrypt({ name: "AES-GCM", iv: nonce }, aes, new TextEncoder().encode(JSON.stringify(body))));
    const out = new Uint8Array(1 + pub.length + nonce.length + ct.length);
    out[0] = 1;
    out.set(pub, 1);
    out.set(nonce, 1 + pub.length);
    out.set(ct, 1 + pub.length + nonce.length);
    return b64url(out);
  } catch {
    return null;
  }
}

/** Join the PS5's room, one signal to the app, its answer, leave. Sealed to the console's key
 *  when the target has one; `cc`: the console's code it was found by (sealed with the rest). */
async function handoff(
  target: Ps5Target,
  data: Record<string, unknown>,
  o: HandoffOptions,
  oldAppSaysLink: boolean,
  cc: string | undefined,
): Promise<HandoffResult> {
  const WS = o.WebSocketImpl ?? (typeof WebSocket === "undefined" ? undefined : WebSocket);
  if (!WS) return "unreachable";
  let wire: unknown = data;
  if (target.k) {
    const blob = await sealHandoff(target.k, target.room, cc ? { ...data, cc } : data, o.cryptoImpl);
    if (!blob) return "unreachable";
    wire = { sealed: blob };
  }
  // Found by its code: a closed waiting room means the app isn't on its home screen (the code
  // was right a moment ago). From the QR code: that code on the TV is gone.
  const viaCode = !!cc;
  return new Promise((resolve) => {
    let ws: WebSocket | null = null;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const end = (r: HandoffResult) => {
      clearTimeout(timer);
      if (ws) {
        const s = ws;
        s.onopen = s.onmessage = s.onclose = s.onerror = null;
        try {
          if (s.readyState === 1) s.send(JSON.stringify({ t: "leave" }));
          s.close(1000);
        } catch {
          // Already closing.
        }
      }
      resolve(r);
    };
    const wait = () => {
      clearTimeout(timer);
      timer = setTimeout(() => end("unreachable"), o.answerMs ?? ANSWER_MS);
    };
    try {
      ws = new WS(hubSocketUrl(target.hub));
    } catch {
      end("unreachable");
      return;
    }
    const s = ws;
    wait();
    s.onopen = () => s.send(JSON.stringify({ v: 1, t: "join", room: target.room }));
    s.onmessage = (e: MessageEvent) => {
      let m: { t?: string; why?: string; from?: string; data?: { invite_ok?: unknown; why?: unknown } };
      try {
        m = JSON.parse(typeof e.data === "string" ? e.data : "");
      } catch {
        return;
      }
      if (m.t === "joined") {
        s.send(JSON.stringify({ v: 1, t: "signal", to: "host", data: wire }));
        wait();
      } else if (m.t === "error") end(m.why === "no_room" ? (viaCode ? "not_open" : "expired") : "unreachable");
      else if (m.t === "closed") end("unreachable");
      else if (m.t === "signal" && m.from === "host" && typeof m.data?.invite_ok === "boolean")
        end(m.data.invite_ok ? "ok" : answerWhy(m.data.why, oldAppSaysLink || !!target.k));
    };
    s.onclose = () => end("unreachable");
  });
}

/** The console's "no": its code moved on, it's playing (not on its home screen), it can't read
 *  what was sent (an older app), or it can't play that invite. */
function answerWhy(why: unknown, newKind: boolean): HandoffResult {
  if (why === "code" || why === "sealed") return "stale";
  if (why === "busy") return "not_open";
  if (why === "link" && newKind) return "update";
  return "refused";
}

// ---- the console's code (13.1.13) -----------------------------------------------------------

/** The console's code as typed ("7km 29p", "7KM-29P") → "7KM29P": the room code's alphabet and
 *  length. Null when it can't be one. */
export const consoleCodeOf = roomCodeOf;

/** The code's fingerprint for the hub (22 characters): base64url of the first 16 bytes of
 *  SHA-256("ps5upload-console-code/1:" + CODE). Null without WebCrypto. */
export async function consoleCodeKey(code: string, cryptoImpl: Crypto | undefined = globalThis.crypto): Promise<string | null> {
  const c = consoleCodeOf(code);
  const subtle = cryptoImpl?.subtle;
  if (!c || !subtle) return null;
  try {
    const d = await subtle.digest("SHA-256", new TextEncoder().encode(`ps5upload-console-code/1:${c}`));
    return b64url(new Uint8Array(d).slice(0, 16));
  } catch {
    return null;
  }
}

/** The hub's answer to a console's code: its waiting room and key, no console has it, too many
 *  wrong codes, or no answer (also a hub from before console codes). */
export type ConsoleFind = { kind: "found"; target: Ps5Target } | { kind: "none" } | { kind: "busy" } | { kind: "unreachable" };

/** Reads `GET /consoles/find`'s answer. */
export function readConsoleFind(status: number, json: unknown, hub: string): ConsoleFind {
  const o = json && typeof json === "object" && !Array.isArray(json) ? (json as Record<string, unknown>) : null;
  if (
    status === 200 &&
    typeof o?.room === "string" &&
    /^[A-Za-z0-9_-]{22}$/.test(o.room) &&
    typeof o.pk === "string" &&
    /^[A-Za-z0-9_-]{40,100}$/.test(o.pk)
  )
    return { kind: "found", target: { room: o.room, t: "", hub, k: o.pk } };
  if (status === 404 && o?.why === "no_console") return { kind: "none" };
  if (status === 429) return { kind: "busy" };
  return { kind: "unreachable" };
}

/** Looks a console's code up on the hub (through the engine's proxy in the apps, the hub itself
 *  to fall back on). One ask: every miss counts against this device on the hub. */
export async function findConsole(src: RoomsSource, hub: string, code: string, o: HubOptions = {}): Promise<ConsoleFind> {
  const ck = await consoleCodeKey(code);
  if (!ck) return { kind: "unreachable" };
  const path = src.viaEngine ? `${src.base}/api/join/consoles/find?k=${ck}` : `${src.base}/consoles/find?k=${ck}`;
  const r = await hubAsk(path, { ...o, tries: 1 });
  if (r.fail) {
    if (r.fail.why === "busy") return { kind: "busy" };
    return src.fallback ? findConsole(src.fallback, hub, code, o) : { kind: "unreachable" };
  }
  const a = readConsoleFind(r.status, r.json, hub);
  // An engine from before console codes, or one that can't reach the hub: ask the hub itself.
  if (src.fallback && a.kind === "unreachable") return findConsole(src.fallback, hub, code, o);
  return a;
}

/** What goes to the console found by its code: an invite (or a room's link), or a room code. */
export type ConsoleSend = { invite: SavedInvite } | { roomCode: string };

/** "Play on my PS5 / PS4" by the console's code: find its waiting room, then hand over, sealed
 *  with the code (single use: the console shows a new one after). */
export async function sendByConsoleCode(
  src: RoomsSource,
  hub: string,
  code: string,
  what: ConsoleSend,
  password: string,
  o: HandoffOptions & { find?: typeof findConsole } = {},
): Promise<HandoffResult> {
  const cc = consoleCodeOf(code);
  if (!cc) return "stale";
  const f = await (o.find ?? findConsole)(src, hub, cc);
  if (f.kind === "none") return "stale";
  if (f.kind === "busy") return "busy";
  if (f.kind !== "found") return "unreachable";
  // The console was found on `hub`, the hub its waiting room is on: the code goes there, where the
  // console looks it up too (a self-hosted page's own hub, #1166, or the app's).
  if ("roomCode" in what) return sendCodeToPs5(f.target, what.roomCode, password, { ...o, cc, trusted: hub });
  return handoff(f.target, inviteData(what.invite, "", undefined, password), o, false, cc);
}

/** The hub the website's pages ask. */
export const SITE_HUB_SOURCE: RoomsSource = { base: `https://${DEFAULT_HUB}`, viaEngine: false };
