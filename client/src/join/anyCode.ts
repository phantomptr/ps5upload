// Any code box takes either kind of code, or a pasted link: a room code (6 characters), a code
// from "Another device" at home (10), or an invite. What was typed decides where it goes, never
// the box it was typed in.

import { parseJoinLink } from "../lib/joinProtocol";
import { roomCodeOf } from "../lib/room/roomCode";
import { normalizeSelfCode } from "./selfCode";

export type AnyCode =
  | { kind: "room"; code: string }
  /** The host's own device's code (join/selfCode.ts). */
  | { kind: "self"; code: string }
  | { kind: "link"; href: string }
  | { kind: "none" };

export function readAnyCode(text: string): AnyCode {
  const t = text.trim();
  if (parseJoinLink(t)) {
    try {
      const u = new URL(/^https?:\/\//i.test(t) ? t : `https://${t}`);
      // Only an http(s) link the parser accepted is ever followed.
      if (u.protocol === "https:" || u.protocol === "http:") return { kind: "link", href: u.href };
    } catch {
      // Not an address after all.
    }
  }
  const room = roomCodeOf(t);
  if (room) return { kind: "room", code: room };
  const self = normalizeSelfCode(t);
  if (self) return { kind: "self", code: self };
  return { kind: "none" };
}

/** What a code looks like while it is typed into a field that takes either: upper case, grouped
 *  as a room code (3-3) until it is longer than one, then as a device's (5-5). A link, or anything
 *  longer, stays as typed. */
export function typedAnyCode(text: string): string {
  if (/[:/#.?]/.test(text)) return text;
  const c = text.toUpperCase().replace(/[^A-Z0-9]/g, "");
  if (c.length > 10) return text;
  if (c.length > 6) return `${c.slice(0, 5)}-${c.slice(5)}`;
  return c.length > 3 ? `${c.slice(0, 3)}-${c.slice(3)}` : c;
}

/** A code handed from one page to another without its address: kept in this tab for a moment and
 *  taken out once (never in a URL, which a server or a history would keep). */
const HAND_KEY = "ps5upload.code.hand";
export function handCode(code: string): void {
  try {
    sessionStorage.setItem(HAND_KEY, JSON.stringify({ code, at: Date.now() }));
  } catch {
    // Typed again there.
  }
}
export function takeHandedCode(now: number = Date.now()): string | null {
  try {
    const v = JSON.parse(sessionStorage.getItem(HAND_KEY) ?? "null") as { code?: unknown; at?: unknown } | null;
    sessionStorage.removeItem(HAND_KEY);
    return v && typeof v.code === "string" && typeof v.at === "number" && now - v.at >= 0 && now - v.at < 60_000 ? v.code : null;
  } catch {
    return null;
  }
}
