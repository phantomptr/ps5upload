// Join any room by its code (apps/play/docs/ROOM_CODES.md): the 6-character invite code a host's
// room shows finds that room on the hub from any network. The hub only ever sees the code's
// fingerprint (`ck`); the code itself goes sealed in the knock, where the host's engine checks it.
//
//   ck = base64url (no padding) of the first 16 bytes of SHA-256("ps5upload-room-code/1:" + CODE)
//   GET /rooms/find?k=<ck> → 200 {"room","listed","locked","slots","pw","proto","pk",…}
//                          | 404 {"why":"no_room"} | 429 {"why":"rate_limited","retry_s":N}
// A hub from before this answers 404 for the route: the app then does what it did before.

import { b64url } from "./knock";
import { hubAsk, readStatus, type HubOptions, type RoomStatus, type RoomsSource } from "./hubRooms";

/** The engine's invite code characters (join.rs CODE_ALPHABET): no 0/O, 1/I/L. */
export const ROOM_CODE_ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
const CODE_RE = new RegExp(`^[${ROOM_CODE_ALPHABET}]{6}$`);

/** A room code as typed ("k7p 2q9", "K7P-2Q9") → "K7P2Q9"; null when it can't be one (a link,
 *  another length, a character no code has). */
export function roomCodeOf(text: string): string | null {
  const c = text.replace(/[\s-]/g, "").toUpperCase();
  return CODE_RE.test(c) ? c : null;
}

/** The code's fingerprint for the hub (22 characters); null where this page has no WebCrypto
 *  (a plain-http page). */
export async function roomCodeKey(code: string, cryptoImpl: Crypto | undefined = globalThis.crypto): Promise<string | null> {
  const c = roomCodeOf(code);
  const subtle = cryptoImpl?.subtle;
  if (!c || !subtle) return null;
  try {
    const d = await subtle.digest("SHA-256", new TextEncoder().encode(`ps5upload-room-code/1:${c}`));
    return b64url(new Uint8Array(d).slice(0, 16));
  } catch {
    return null;
  }
}

/** A room the hub found by code: its lobby id and what a knock needs. */
export interface FoundRoom extends RoomStatus {
  lobby: string;
}

/** The hub's answer to a code: the room, no open room has it (`none`), a hub (or engine) from
 *  before codes (`old_hub`), too many wrong codes for now (`busy`), or no answer (`unreachable`). */
export type FindAnswer =
  | { kind: "found"; room: FoundRoom }
  | { kind: "none" }
  | { kind: "old_hub" }
  | { kind: "busy"; retryS: number }
  | { kind: "unreachable" };

const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);

/** Reads `GET /rooms/find`'s answer (its status and JSON body, null when it had none). */
export function readFind(status: number, json: unknown): FindAnswer {
  const o = json && typeof json === "object" && !Array.isArray(json) ? (json as Record<string, unknown>) : null;
  // Rooms switched off on the hub: it can't say, so the code is looked for as before codes.
  if (status === 200 && o?.off === true) return { kind: "old_hub" };
  if (status === 200 && o) {
    const id = typeof o.room === "string" ? o.room : "";
    // The same fields as the friends lookup's room (/rooms/status), plus its id.
    const room = readStatus({ rooms: { [id]: o } }).rooms[id];
    return room ? { kind: "found", room: { ...room, lobby: id } } : { kind: "unreachable" };
  }
  // Only the hub's own word means "no room": a 404 without it is a hub (or engine) that has no
  // such route.
  if (status === 404) return o?.why === "no_room" ? { kind: "none" } : { kind: "old_hub" };
  if (status === 429) return { kind: "busy", retryS: Math.max(1, Math.min(600, num(o?.retry_s) ?? 60)) };
  return { kind: "unreachable" };
}

function findPath(src: RoomsSource, ck: string): string {
  return src.viaEngine ? `${src.base}/api/join/rooms/find?k=${ck}` : `${src.base}/rooms/find?k=${ck}`;
}

/**
 * Looks a code up on the hub (through the engine's proxy in the apps, with the hub itself to fall
 * back on). One ask: a 429 is shown ("Too many wrong codes"), not waited out, and every miss
 * counts against this device on the hub.
 */
export async function findRoom(src: RoomsSource, code: string, o: HubOptions = {}): Promise<FindAnswer> {
  const ck = await roomCodeKey(code);
  if (!ck) return { kind: "old_hub" };
  const r = await hubAsk(findPath(src, ck), { ...o, tries: 1 });
  if (r.fail) {
    if (r.fail.why === "busy") return { kind: "busy", retryS: Math.max(1, Math.round((r.fail.retryMs ?? 60_000) / 1000)) };
    return src.fallback ? findRoom(src.fallback, code, o) : { kind: "unreachable" };
  }
  const a = readFind(r.status, r.json);
  // An engine from before codes (its own 404, no hub word) or one that can't reach the hub (502):
  // the hub itself may know the code.
  if (src.fallback && (a.kind === "old_hub" || (r.status === 502 && a.kind === "unreachable"))) return findRoom(src.fallback, code, o);
  return a;
}

/** What a typed room code or link leads to on the website (join/CodeBox): a link to open, the
 *  room the hub found, or why not (`none` also for text that is no code at all). */
export async function lookUpCode(
  text: string,
  src: RoomsSource,
  isLink: (t: string) => boolean,
  find: typeof findRoom = findRoom,
): Promise<{ link: string } | { room: FoundRoom; code: string } | { miss: "none" | "busy" | "unreachable" }> {
  const t = text.trim();
  if (isLink(t)) return { link: /^https?:\/\//i.test(t) ? t : `https://${t}` };
  const code = roomCodeOf(t);
  const a = code ? await find(src, code) : null;
  if (a?.kind === "found") return { room: a.room, code: code! };
  return { miss: a?.kind === "busy" ? "busy" : a?.kind === "unreachable" ? "unreachable" : "none" };
}
