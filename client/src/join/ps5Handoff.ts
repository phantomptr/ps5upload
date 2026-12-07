// "Play on my PS5 / PS4" (apps/play/docs/EASY_JOIN.md, way 4): the phone hands an invite link to
// PS5Upload Play on the friend's own PS5. The app's TV shows a QR code (`#ps5=<room>&t=<nonce>&hub=…`,
// a room it hosts on the hub); this page joins that room for a moment, signals the link and
// leaves. Either order works: the page keeps the last invite opened on this phone for 30 minutes
// and a scanned PS5 for 10. A room code typed on this page goes the same way (`{"code": …}`).

import { parseJoinLink, parsePs5Fragment, type JoinLink, type Ps5Target } from "../lib/joinProtocol";
import { safeGetItem, safeSetItem } from "../lib/safeStorage";
import { hubSocketUrl } from "./rtcTransport";
import { parseRoomFragment } from "./roomFragment";
import { roomCodeOf } from "../lib/room/roomCode";

/** The hub the app's QR code names unless it was set up with another one. */
export const DEFAULT_HUB = "hub.phantomptr.com";
/** The website: its storage holds the scanned PS5 (the QR code opens this page there). */
export const SITE = "https://ps5upload.phantomptr.com";
export const TARGET_KEY = "ps5upload.join.ps5";
export const INVITE_KEY = "ps5upload.join.last";
/** A scanned PS5 is used this long. */
export const TARGET_FRESH_MS = 10 * 60_000;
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

/** The PS5 scanned in the last 10 minutes, or null. */
export function freshTarget(now = Date.now()): Ps5Target | null {
  const v = load(TARGET_KEY);
  if (!fresh(v, TARGET_FRESH_MS, now)) return null;
  return parsePs5Fragment(new URLSearchParams({ ps5: String(v!.room), t: String(v!.t), hub: String(v!.hub) }).toString());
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

/** The invite opened on this phone in the last 30 minutes, or null. */
export function freshInvite(now = Date.now()): SavedInvite | null {
  const v = load(INVITE_KEY);
  if (!fresh(v, INVITE_FRESH_MS, now) || typeof v!.link !== "string" || !handoffLink(v!.link)) return null;
  return { link: v!.link, name: typeof v!.name === "string" && v!.name ? v!.name : null };
}

/** Only the default hub, or the link's own (an invite's, a room's): a made-up QR code must not
 *  get links sent to any server it names. */
export function hubAllowed(target: Ps5Target, link: string): boolean {
  const hub = target.hub.toLowerCase();
  const j = parseJoinLink(link);
  return hub === DEFAULT_HUB || hub === j?.net?.hub.toLowerCase() || hub === j?.room?.hub.toLowerCase();
}

/** `hint`: no PS5 to send to (or a hub it may not use): scan the TV's code. `update`: the app on
 *  the console is too old for what was sent (a room code before 13.1.13). */
export type HandoffResult = "ok" | "expired" | "refused" | "unreachable" | "hint" | "update";

/** Sends an invite to the PS5's room on the hub: join, one signal, the app's answer, leave. With
 *  `role: "viewer"` the app joins to watch (PS5Upload Play 13.0.10 on; an older app plays). */
export function sendToPs5(
  target: Ps5Target | null,
  invite: SavedInvite,
  o: { WebSocketImpl?: typeof WebSocket; answerMs?: number; role?: "viewer" } = {},
): Promise<HandoffResult> {
  if (!target || !hubAllowed(target, invite.link)) return Promise.resolve("hint");
  // `role: "viewer"` only for "Watch on my PS5": no role is a player (what every app version reads).
  const data = {
    invite: { link: invite.link, ...(invite.name ? { name: invite.name } : {}), t: target.t, ...(o.role ? { role: o.role } : {}) },
  };
  return handoff(target, data, o, false);
}

/** Sends a room code (6 characters, no dash) and the room's password when one was typed; the app
 *  on the console finds the room on the hub itself. Only to the default hub: no link vouches for
 *  another one. */
export function sendCodeToPs5(
  target: Ps5Target | null,
  code: string,
  password: string,
  o: { WebSocketImpl?: typeof WebSocket; answerMs?: number } = {},
): Promise<HandoffResult> {
  const c = roomCodeOf(code);
  if (!target || !c || target.hub.toLowerCase() !== DEFAULT_HUB) return Promise.resolve("hint");
  // An app from before codes can't read one: it answers `why: "link"`.
  return handoff(target, { code: { code: c, ...(password ? { password } : {}), t: target.t } }, o, true);
}

/** Join the PS5's room, one signal to the app, its answer, leave. */
function handoff(
  target: Ps5Target,
  data: unknown,
  o: { WebSocketImpl?: typeof WebSocket; answerMs?: number },
  oldAppSaysLink: boolean,
): Promise<HandoffResult> {
  const WS = o.WebSocketImpl ?? (typeof WebSocket === "undefined" ? undefined : WebSocket);
  if (!WS) return Promise.resolve("unreachable");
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
        s.send(JSON.stringify({ v: 1, t: "signal", to: "host", data }));
        wait();
      } else if (m.t === "error") end(m.why === "no_room" ? "expired" : "unreachable");
      else if (m.t === "closed") end("unreachable");
      else if (m.t === "signal" && m.from === "host" && typeof m.data?.invite_ok === "boolean") end(m.data.invite_ok ? "ok" : oldAppSaysLink && m.data.why === "link" ? "update" : "refused");
    };
    s.onclose = () => end("unreachable");
  });
}
