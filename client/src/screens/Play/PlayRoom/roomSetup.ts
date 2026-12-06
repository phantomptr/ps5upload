// "Create a Play Room" as stages (Stop first, The room, Get your PS5 ready, Who will join?, Check
// and open): the logic, kept apart from the screens so it is tested on its own.
//
// Facts it rests on: a PS5 seats 4 players at most, the host is Player 1, so a room has up to 3
// guest players (2-4). A guest plays in a profile the host prepared (GET /api/join/profiles: the
// signed-in profiles and the host's choices per player). The PS5 refuses Switch user / Add user
// while Remote Play is connected, so profiles are made at the PS5 with a controller before the
// stream starts. A real PlayStation account (an activated "np" slot of GET /api/profile/info) is
// never given to a guest without the host's yes, and the host's own profile is never offered.

import type { ProfileInfo } from "../../../api/ps5";
import { safeGetItem, safeSetItem } from "../../../lib/safeStorage";
import type { RoomDraft } from "../../../state/roomDraft";
import { shownVisibility, type SavedRoom } from "../../../lib/room/room";
import type { CodecPref } from "../../../lib/rpHdr";
import { userSlots } from "../../Accounts/userSlots";
import type { ProfilesState, SeatProfile } from "../playTogetherState";

/** The most profiles a PS5 keeps, and the most signed in at once. */
export const MAX_PROFILES = 16;
export const MAX_SIGNED_IN = 4;

/** One profile on the PS5, as the checklist sees it. */
export interface ConsoleUserFacts {
  id: number;
  name: string;
  signedIn: boolean;
  /** In front on the PS5: the host's own. */
  foreground: boolean;
  /** A real PlayStation account (its saves and trophies); null: not known. */
  real: boolean | null;
}

/** The profiles on the PS5: the signed-in ones (join profiles) and the ones on its storage
 *  (profile info, whose names may be empty), each once. */
export function consoleUsers(join: ProfilesState | null, info: ProfileInfo | null): ConsoleUserFacts[] {
  const slots = info ? userSlots(info.users, info.slots) : null;
  const realOf = (id: number): boolean | null => {
    if (!slots) return null;
    const s = slots.get(id);
    // A user with no slot of its own (a Play quickly guest) has no account.
    if (!s) return false;
    return s.activated && !s.offline_activated && s.type === "np";
  };
  const out: ConsoleUserFacts[] = (join?.users ?? []).map((u) => ({
    id: u.id,
    name: u.name,
    signedIn: true,
    foreground: u.foreground,
    real: realOf(u.id),
  }));
  for (const u of info?.users ?? []) {
    if (out.some((o) => o.id === u.uid)) continue;
    out.push({ id: u.uid, name: u.username.trim(), signedIn: false, foreground: false, real: realOf(u.uid) });
  }
  return out;
}

/** What one guest player's line says. */
export type SeatState =
  /** The chosen profile is signed in: ready. */
  | { kind: "ready"; user: number; name: string }
  /** The chosen profile is on the PS5 but signed out: sign it in on the PS5. */
  | { kind: "signed_out"; user: number; name: string }
  /** None chosen; a guest profile on the PS5 is signed out (signed in, it is picked here). */
  | { kind: "waiting"; name: string }
  /** The host chose "Let the TV ask". */
  | { kind: "tv" }
  /** None chosen and none to choose: add one at the PS5. */
  | { kind: "none" };

export interface SeatLine {
  player: number;
  state: SeatState;
}

/** The guest players of a room of `size` (2-4): 2 up to `size`. */
export function guestPlayers(size: number): number[] {
  const n = Math.max(2, Math.min(4, Math.round(size)));
  return Array.from({ length: n - 1 }, (_, i) => i + 2);
}

/** A profile a guest may be given without asking: signed in, not the host's own, known to be no
 *  real account. */
function autoOk(u: ConsoleUserFacts): boolean {
  return u.signedIn && !u.foreground && u.real === false;
}

/** One line per guest player of the room. */
export function seatLines(size: number, users: ConsoleUserFacts[], seats: SeatProfile[], tv: ReadonlySet<number>): SeatLine[] {
  const players = guestPlayers(size);
  const used = new Set(seats.filter((s) => players.includes(s.player)).map((s) => s.user));
  const spare = users.filter((u) => !u.signedIn && !u.foreground && u.real !== true && u.name && !used.has(u.id));
  let nextSpare = 0;
  return players.map((player) => {
    const seat = seats.find((s) => s.player === player);
    if (seat) {
      const u = users.find((x) => x.id === seat.user);
      const name = u?.name || seat.name;
      return { player, state: u?.signedIn ? { kind: "ready", user: seat.user, name } : { kind: "signed_out", user: seat.user, name } };
    }
    if (tv.has(player)) return { player, state: { kind: "tv" } };
    const s = spare[nextSpare];
    if (s) {
      nextSpare++;
      return { player, state: { kind: "waiting", name: s.name } };
    }
    return { player, state: { kind: "none" } };
  });
}

/** The seats with new signed-in guest profiles put on empty players (lowest first), or null when
 *  nothing changes. Never the host's own profile, never a real account (those need the host's
 *  yes), never a player the host set to "Let the TV ask", and nothing while the PS5 doesn't say
 *  which profile is in front (any one could be the host's). A profile on a player outside the
 *  room's size counts as free (it moves). */
export function autoAssign(size: number, users: ConsoleUserFacts[], seats: SeatProfile[], tv: ReadonlySet<number>): SeatProfile[] | null {
  if (!users.some((u) => u.foreground)) return null;
  const players = guestPlayers(size);
  const used = new Set(seats.filter((s) => players.includes(s.player)).map((s) => s.user));
  const free = users.filter((u) => autoOk(u) && !used.has(u.id));
  const empty = players.filter((p) => !tv.has(p) && !seats.some((s) => s.player === p));
  if (!free.length || !empty.length) return null;
  let next = [...seats];
  empty.forEach((player, i) => {
    const u = free[i];
    if (!u) return;
    next = next.filter((s) => s.user !== u.id);
    next.push({ player, user: u.id, name: u.name, owner: false });
  });
  return next.sort((a, b) => a.player - b.player);
}

/** "Profiles on this PS5: X of 16 · signed in: Y of 4": X null when the PS5's storage was not
 *  read. */
export function profileCounts(join: ProfilesState | null, info: ProfileInfo | null): { onPs5: number | null; signedIn: number } {
  return { onPs5: info ? info.users.length : null, signedIn: join?.users.length ?? 0 };
}

/** The profiles a guest player can be given here: signed in, never the host's own. */
export function choosable(users: ConsoleUserFacts[]): ConsoleUserFacts[] {
  return users.filter((u) => u.signedIn && !u.foreground);
}

/** The stages of the flow. "stop" only while Remote Play runs on this PS5 and the host has not
 *  chosen to go on with it; going on with it ("continued") skips the picture (set when a stream
 *  starts). */
export type SetupStage = "stop" | "room" | "ready" | "who" | "check";

export function setupStages(s: { streamingHere: boolean; continued: boolean }): SetupStage[] {
  if (s.streamingHere && !s.continued) return ["stop", "room", "ready", "who", "check"];
  if (s.streamingHere) return ["room", "ready", "check"];
  return ["room", "ready", "who", "check"];
}

/** Who will join: any device (PS4 included: H.264, up to 1080p) or PS5s, computers and phones
 *  (the best: HEVC where this device decodes it). */
export type Audience = "any" | "best";

export function audienceFrom(codec: CodecPref): Audience {
  return codec === "h264" ? "any" : "best";
}

/** The video format this stream starts with for the audience: H.264 for any device; otherwise
 *  the saved format, Auto where that is H.264. */
export function codecFor(a: Audience, saved: CodecPref): CodecPref {
  if (a === "any") return "h264";
  return saved === "h264" ? "auto" : saved;
}

/** What the form will open: size, who can see it, a password (as the create form shows them). */
export function draftFacts(
  d: RoomDraft,
  saved: SavedRoom | null,
  savedSize: number,
): { size: number; visibility: "private" | "public"; password: boolean } {
  const pw = d.password ?? "";
  const kept = !!saved?.password && !d.password_remove && pw.length === 0;
  return {
    size: d.size ?? saved?.size ?? savedSize,
    visibility: shownVisibility(d.visibility ?? saved?.visibility ?? "private"),
    password: pw.length >= 4 || kept,
  };
}

/** Why the room is not fully ready (the yellow notes of Check and open). Never a reason not to
 *  open. */
export type SetupNote =
  | { kind: "seat"; player: number; state: SeatState }
  | { kind: "unread" }
  | { kind: "cant_seat" }
  | { kind: "streaming" };

/** Companion states in which the helper can't seat a guest in a profile. */
export const CANT_SEAT = new Set(["no_bind", "unavailable", "off", "old_helper"]);

export function setupNotes(s: {
  lines: SeatLine[];
  /** The profiles could not be read. */
  unread: boolean;
  companion: string | null;
  /** Remote Play runs and the host went on with it. */
  streaming: boolean;
}): SetupNote[] {
  const out: SetupNote[] = [];
  if (s.streaming) out.push({ kind: "streaming" });
  if (s.unread) {
    out.push({ kind: "unread" });
    return out;
  }
  for (const l of s.lines) if (l.state.kind !== "ready" && l.state.kind !== "tv") out.push({ kind: "seat", player: l.player, state: l.state });
  if (s.companion && CANT_SEAT.has(s.companion) && s.lines.some((l) => l.state.kind === "ready")) out.push({ kind: "cant_seat" });
  return out;
}

// "Let the TV ask", kept per console on this device: a player the host set so is never filled by
// itself (the engine keeps only the profiles chosen).
const TV_KEY = "ps5upload.room_tv_asks.v1";

function readTv(): Record<string, number[]> {
  try {
    const v = JSON.parse(safeGetItem(TV_KEY) ?? "{}") as unknown;
    return v && typeof v === "object" ? (v as Record<string, number[]>) : {};
  } catch {
    return {};
  }
}

export function tvAsks(host: string): Set<number> {
  const v = readTv()[host];
  return new Set(Array.isArray(v) ? v.filter((n) => typeof n === "number") : []);
}

export function setTvAsks(host: string, player: number, on: boolean): Set<number> {
  const all = readTv();
  const s = tvAsks(host);
  if (on) s.add(player);
  else s.delete(player);
  all[host] = [...s].sort();
  try {
    safeSetItem(TV_KEY, JSON.stringify(all));
  } catch {
    // Not kept: this session still has it.
  }
  return s;
}
