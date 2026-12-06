// "Create a Play Room" as stages (Stop first, The room, Get your PS5 ready, Who will join?, Check
// and open): the logic, kept apart from the screens so it is tested on its own.
//
// Facts it rests on: a PS5 seats 4 players at most, the host is Player 1, so a room has up to 3
// more players (2-4). Each extra player plays as a PS5 user the host made once and keeps (GET
// /api/join/profiles: the signed-in users and the host's choices per player): N players need N-1
// extra users. The PS5 refuses Switch user / Add user while Remote Play is connected, so users are
// made and signed in at the PS5 with a controller before the stream starts; after a PS5 restart
// they are signed out again. A real PlayStation account (an activated "np" slot of GET
// /api/profile/info) is never given to a player without the host's yes, and the host's own user
// is never offered.
//
// The host ("you", Player 1) is the user the stream plays as: the paired Remote Play user's
// account id (base64, kept with the pairing) matched against each user's account slot id, then its
// name. Only when neither matches (an older pairing, the PS5's storage not read) is the user in
// front taken for the host, and then someone else in front can't be told apart from the host.

import type { ProfileInfo } from "../../../api/ps5";
import { safeGetItem, safeSetItem } from "../../../lib/safeStorage";
import type { RoomDraft } from "../../../state/roomDraft";
import { shownVisibility, type SavedRoom } from "../../../lib/room/room";
import type { CodecPref } from "../../../lib/rpHdr";
import { accountIdToB64 } from "../../Accounts/accountId";
import { userSlots } from "../../Accounts/userSlots";
import type { ProfilesState, SeatProfile } from "../playTogetherState";

/** One user on the PS5, as the checklist sees it. */
export interface ConsoleUserFacts {
  id: number;
  name: string;
  signedIn: boolean;
  /** In front on the PS5 (not always the host: someone may have switched users). */
  foreground: boolean;
  /** A real PlayStation account (its saves and trophies); null: not known. */
  real: boolean | null;
  /** Its slot's account id as Remote Play writes it (base64); "" when it has none. */
  account: string;
  /** The host's own user, the one the stream plays as (see `findHost`). Never a player's. */
  host: boolean;
}

/** The PS5 user this computer's Remote Play pairing plays as, as the pairing keeps it (either may
 *  be empty: a pairing from before they were kept). */
export interface StreamUserFacts {
  account: string;
  name: string;
}

/** How the host's user was found: by the Remote Play pairing, or only as the user in front (the
 *  pairing doesn't say, or matches no user on the PS5); null: not known at all. */
export type HostSource = "remote_play" | "foreground" | null;

/** The host's user: the Remote Play account (by its id, then its name). Only when the pairing
 *  can't tell, the user in front: a fallback, in which someone else in front is taken for the
 *  host. */
export function findHost(
  users: Pick<ConsoleUserFacts, "id" | "name" | "account" | "foreground">[],
  stream: StreamUserFacts | null | undefined,
): { id: number | null; source: HostSource } {
  const acct = stream?.account.trim() ?? "";
  if (acct) {
    const u = users.find((x) => x.account !== "" && x.account === acct);
    if (u) return { id: u.id, source: "remote_play" };
  }
  const name = stream?.name.trim() ?? "";
  if (name) {
    const u = users.find((x) => x.name !== "" && x.name === name);
    if (u) return { id: u.id, source: "remote_play" };
  }
  const fg = users.find((x) => x.foreground);
  return fg ? { id: fg.id, source: "foreground" } : { id: null, source: null };
}

/** The users on the PS5: the signed-in ones (join profiles) and the ones on its storage (profile
 *  info, whose names may be empty), each once, the host's marked. */
export function consoleUsers(join: ProfilesState | null, info: ProfileInfo | null, stream?: StreamUserFacts | null): ConsoleUserFacts[] {
  const slots = info ? userSlots(info.users, info.slots) : null;
  const realOf = (id: number): boolean | null => {
    if (!slots) return null;
    const s = slots.get(id);
    // A user with no slot of its own (a Play quickly guest) has no account.
    if (!s) return false;
    return s.activated && !s.offline_activated && s.type === "np";
  };
  const accountOf = (id: number): string => accountIdToB64(slots?.get(id)?.id);
  const out: ConsoleUserFacts[] = (join?.users ?? []).map((u) => ({
    id: u.id,
    name: u.name,
    signedIn: true,
    foreground: u.foreground,
    real: realOf(u.id),
    account: accountOf(u.id),
    host: false,
  }));
  for (const u of info?.users ?? []) {
    if (out.some((o) => o.id === u.uid)) continue;
    out.push({ id: u.uid, name: u.username.trim(), signedIn: false, foreground: false, real: realOf(u.uid), account: accountOf(u.uid), host: false });
  }
  const h = findHost(out, stream);
  return out.map((u) => (u.id === h.id ? { ...u, host: true } : u));
}

/** What one extra player's line says. */
export type SeatState =
  /** The chosen profile is signed in: ready. */
  | { kind: "ready"; user: number; name: string }
  /** The chosen profile is on the PS5 but signed out: sign it in on the PS5. */
  | { kind: "signed_out"; user: number; name: string }
  /** None chosen; an extra user on the PS5 is signed out (signed in, it is picked here). */
  | { kind: "waiting"; name: string }
  /** The host chose "Let the TV ask". */
  | { kind: "tv" }
  /** None chosen and none to choose: add one at the PS5. */
  | { kind: "none" };

export interface SeatLine {
  player: number;
  state: SeatState;
}

/** The extra players of a room of `size` (2-4): 2 up to `size`. */
export function extraPlayers(size: number): number[] {
  const n = Math.max(2, Math.min(4, Math.round(size)));
  return Array.from({ length: n - 1 }, (_, i) => i + 2);
}

/** A user a player may be given without asking: signed in, not the host's own, known to be no
 *  real account. */
function autoOk(u: ConsoleUserFacts): boolean {
  return u.signedIn && !u.host && u.real === false;
}

/** The `owner` flag a player's user is sent with. The engine wants the host's yes for the user in
 *  front, and for any user while nobody is in front. A user known not to be the host's (the host
 *  found, and it isn't this one) goes with that yes: there is nothing to ask. */
export function ownerFlag(u: ConsoleUserFacts, users: ConsoleUserFacts[]): boolean {
  if (u.host) return false;
  const anyFront = users.some((x) => x.foreground);
  return u.foreground || (!anyFront && users.some((x) => x.host));
}

/** One line per extra player of the room. */
export function seatLines(size: number, users: ConsoleUserFacts[], seats: SeatProfile[], tv: ReadonlySet<number>): SeatLine[] {
  const players = extraPlayers(size);
  const used = new Set(seats.filter((s) => players.includes(s.player)).map((s) => s.user));
  const spare = users.filter((u) => !u.signedIn && !u.host && u.real !== true && u.name && !used.has(u.id));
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

/** The seats with new signed-in extra users put on empty players (lowest first), or null when
 *  nothing changes. Never the host's own user, never a real account (those need the host's yes),
 *  never a player the host set to "Let the TV ask", and nothing while the host's user is not known
 *  (any one could be the host's). A user on a player outside the room's size counts as free (it
 *  moves). */
export function autoAssign(size: number, users: ConsoleUserFacts[], seats: SeatProfile[], tv: ReadonlySet<number>): SeatProfile[] | null {
  if (!users.some((u) => u.host)) return null;
  const players = extraPlayers(size);
  const used = new Set(seats.filter((s) => players.includes(s.player)).map((s) => s.user));
  const free = users.filter((u) => autoOk(u) && !used.has(u.id));
  const empty = players.filter((p) => !tv.has(p) && !seats.some((s) => s.player === p));
  if (!free.length || !empty.length) return null;
  let next = [...seats];
  empty.forEach((player, i) => {
    const u = free[i];
    if (!u) return;
    next = next.filter((s) => s.user !== u.id);
    next.push({ player, user: u.id, name: u.name, owner: ownerFlag(u, users) });
  });
  return next.sort((a, b) => a.player - b.player);
}

/** The users an extra player can be given here: signed in, never the host's own (in front or
 *  not). */
export function choosable(users: ConsoleUserFacts[]): ConsoleUserFacts[] {
  return users.filter((u) => u.signedIn && !u.host);
}

/** The checks of "Get your PS5 ready" for a room of `size` players:
 *  - remotePlay: this computer is paired with the PS5;
 *  - users: extra users on the PS5 (any but the host's), of `need` = size - 1;
 *  - signedIn: those signed in now (shown up to `need`);
 *  - front: the host's user is in front ("ok"), someone else is or nobody ("switch", `other` the
 *    one in front), or the host's user is not known ("unknown"). */
export interface ReadyChecks {
  remotePlay: boolean;
  need: number;
  users: number;
  usersOk: boolean;
  signedIn: number;
  signedOk: boolean;
  front: { kind: "ok"; name: string } | { kind: "switch"; name: string; other: string | null } | { kind: "unknown" };
}

export function readyChecks(size: number, users: ConsoleUserFacts[], remotePlay: boolean): ReadyChecks {
  const need = extraPlayers(size).length;
  const extra = users.filter((u) => !u.host);
  const signed = extra.filter((u) => u.signedIn).length;
  const host = users.find((u) => u.host);
  const fg = users.find((u) => u.foreground);
  const front: ReadyChecks["front"] = !host
    ? { kind: "unknown" }
    : host.foreground
      ? { kind: "ok", name: host.name }
      : { kind: "switch", name: host.name, other: fg?.name || null };
  return {
    remotePlay,
    need,
    users: extra.length,
    usersOk: extra.length >= need,
    signedIn: Math.min(signed, need),
    signedOk: signed >= need,
    front,
  };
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

/** Whether the step list may go to `to` from `at`: back to an earlier stage, never ahead (Next
 *  moves forward, and Stop first is left only by Stop or Continue anyway). */
export function canGoTo(stages: SetupStage[], at: SetupStage, to: SetupStage): boolean {
  const i = stages.indexOf(at);
  const j = stages.indexOf(to);
  return j >= 0 && i >= 0 && j < i;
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
  | { kind: "streaming" }
  /** Someone other than the host is in front (or nobody): switch back before opening. */
  | { kind: "front"; name: string };

/** Companion states in which the helper can't seat a guest in a profile. */
export const CANT_SEAT = new Set(["no_bind", "unavailable", "off", "old_helper"]);

export function setupNotes(s: {
  lines: SeatLine[];
  /** The profiles could not be read. */
  unread: boolean;
  companion: string | null;
  /** Remote Play runs and the host went on with it. */
  streaming: boolean;
  /** Who is in front (readyChecks' `front`); left out: not known. */
  front?: ReadyChecks["front"];
}): SetupNote[] {
  const out: SetupNote[] = [];
  if (s.streaming) out.push({ kind: "streaming" });
  if (s.unread) {
    out.push({ kind: "unread" });
    return out;
  }
  // While streaming the stream already runs as the host: whoever is in front doesn't matter now.
  if (!s.streaming && s.front?.kind === "switch") out.push({ kind: "front", name: s.front.name });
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
