// "Create a Play Room" as stages (Stop first, The room, Get your PS5 ready, Who will join?, Check
// and open), and who plays as which PS5 user: the logic, kept apart from the screens so it is
// tested on its own.
//
// Facts it rests on: a PS5 seats 4 players at most, the host is Player 1, so a room has up to 3
// more players (2-4). Nobody picks a user on the TV (it offers the host's own first, and picking
// it ends the host's stream): the host gives each player one of the PS5's users as they join
// (POST /api/join/assign). So N players need N-1 more users on the PS5, made once and kept, all
// signed in. The PS5 refuses Switch user / Add user while Remote Play is connected, so users are
// made and signed in at the PS5 with its controller before the stream starts; after a PS5 restart
// they are signed out again.
//
// The host ("you", Player 1) is the user the host chose and confirmed (POST /api/join/host_user,
// before the room opens); before that, the user the Remote Play pairing plays as (its account id,
// base64, against each user's account slot id, then its name). Only when neither is known (an
// older pairing, the PS5's storage not read) is the user in front taken for the host, and then
// someone else in front can't be told apart from the host.

import type { ProfileInfo } from "../../../api/ps5";
import type { RoomDraft } from "../../../state/roomDraft";
import { shownVisibility, type SavedRoom } from "../../../lib/room/room";
import type { CodecPref } from "../../../lib/rpHdr";
import { accountIdToB64 } from "../../Accounts/accountId";
import { userSlots } from "../../Accounts/userSlots";
import type { JoinGuest, ProfilesState } from "../playTogetherState";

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
  /** The host's own user (see `findHost`). Never a player's. */
  host: boolean;
}

/** The PS5 user this computer's Remote Play pairing plays as, as the pairing keeps it (either may
 *  be empty: a pairing from before they were kept). */
export interface StreamUserFacts {
  account: string;
  name: string;
}

/** How the host's user was found: chosen by the host, by the Remote Play pairing, or only as the
 *  user in front (nothing else says); null: not known at all. */
export type HostSource = "chosen" | "remote_play" | "foreground" | null;

/** The host's user: the one the host chose; else the Remote Play account (by its id, then its
 *  name); only when neither says, the user in front (a fallback, in which someone else in front is
 *  taken for the host). */
export function findHost(
  users: Pick<ConsoleUserFacts, "id" | "name" | "account" | "foreground">[],
  stream: StreamUserFacts | null | undefined,
  chosen?: number | null,
): { id: number | null; source: HostSource } {
  if (chosen != null && users.some((x) => x.id === chosen)) return { id: chosen, source: "chosen" };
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
 *  info, whose names may be empty), each once, the host's marked (the one the host chose, as the
 *  engine keeps it, comes first). */
export function consoleUsers(join: ProfilesState | null, info: ProfileInfo | null, stream?: StreamUserFacts | null): ConsoleUserFacts[] {
  const slots = info ? userSlots(info.users, info.slots) : null;
  const realOf = (id: number): boolean | null => {
    if (!slots) return null;
    const s = slots.get(id);
    // A user with no slot of its own (a Play quickly user) has no account.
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
  const h = findHost(out, stream, join?.hostUser?.id ?? null);
  return out.map((u) => (u.id === h.id ? { ...u, host: true } : u));
}

/** The extra players of a room of `size` (2-4): 2 up to `size`. */
export function extraPlayers(size: number): number[] {
  const n = Math.max(2, Math.min(4, Math.round(size)));
  return Array.from({ length: n - 1 }, (_, i) => i + 2);
}

/** The checks of "Get your PS5 ready" for a room of `size` players:
 *  - remotePlay: this computer is paired with the PS5;
 *  - users: extra users on the PS5 (any but the host's), of `need` = size - 1;
 *  - signedIn: those signed in now (shown up to `need`); `signedOut`: the names of extra users
 *    on the PS5 that are signed out (the ones to sign in);
 *  - front: the host's user is in front ("ok"), someone else is or nobody ("switch", `other` the
 *    one in front), or the host's user is not known ("unknown"). */
export interface ReadyChecks {
  remotePlay: boolean;
  need: number;
  users: number;
  usersOk: boolean;
  signedIn: number;
  signedOk: boolean;
  signedOut: string[];
  front: { kind: "ok"; name: string } | { kind: "switch"; name: string; other: string | null } | { kind: "unknown" };
  /** How many of the four lines are not done yet (0: ready). */
  left: number;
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
  const usersOk = extra.length >= need;
  const signedOk = signed >= need;
  return {
    remotePlay,
    need,
    users: extra.length,
    usersOk,
    signedIn: Math.min(signed, need),
    signedOk,
    signedOut: extra.filter((u) => !u.signedIn && u.name).map((u) => u.name),
    front,
    left: [remotePlay, usersOk, signedOk, front.kind === "ok"].filter((ok) => !ok).length,
  };
}

/** One choice of a player card's "Plays as" list: a signed-in user, or one that can't be chosen
 *  now and why ("playing": another player has it, `by` their name; "signed_out": sign it in on
 *  the PS5 first). The host's own user is never in it. */
export interface AssignOption {
  id: number;
  name: string;
  why: null | { kind: "playing"; by: string } | { kind: "signed_out" };
}

/** The "Plays as" list for `guest`: signed-in users first (free ones choosable, ones in use shown
 *  with who has them), then signed-out ones greyed. Never the host's own user. */
export function assignOptions(users: ConsoleUserFacts[], guests: JoinGuest[], guest: JoinGuest): AssignOption[] {
  const holder = (id: number) => guests.find((g) => g.id !== guest.id && g.status !== "left" && g.playsAsId === id);
  const out: AssignOption[] = [];
  for (const u of users) {
    if (u.host || !u.name) continue;
    if (!u.signedIn) {
      out.push({ id: u.id, name: u.name, why: { kind: "signed_out" } });
      continue;
    }
    const h = holder(u.id);
    out.push({ id: u.id, name: u.name, why: h ? { kind: "playing", by: h.name } : null });
  }
  const rank = (o: AssignOption) => (o.why == null ? 0 : o.why.kind === "playing" ? 1 : 2);
  return out.sort((a, b) => rank(a) - rank(b));
}

/** The user offered first for `guest`: the one they played as last time here (a friend), when
 *  it is free now; else none (the host chooses). Never given without the host's confirm. */
export function preselect(options: AssignOption[], guest: JoinGuest): number | null {
  const last = guest.lastUser;
  if (!last) return null;
  return options.some((o) => o.id === last.id && o.why == null) ? last.id : null;
}

/** What a player card asks of the host about the player's user. */
export type AssignNeed =
  /** Seated in their user: nothing to do. */
  | { kind: "none" }
  /** Choose one of the free users. */
  | { kind: "choose" }
  /** No free signed-in user: sign one in on the PS5, or let them watch. */
  | { kind: "no_free" }
  /** Their user signed out on the PS5: sign it in again (their input is stopped). */
  | { kind: "signed_out"; name: string }
  /** Given, being seated (the helper may still be starting). */
  | { kind: "seating" };

/** `options` null: the PS5's users are not read yet (nothing is said to be missing then). */
export function assignNeed(guest: JoinGuest, options: AssignOption[] | null): AssignNeed {
  if (guest.status === "left" || guest.streamSeat) return { kind: "none" };
  if (guest.userGone) return { kind: "signed_out", name: guest.playsAs ?? "" };
  if (!guest.waitProfile) return { kind: "none" };
  if (guest.waitWhy === "not_seated") return { kind: "seating" };
  return !options || options.some((o) => o.why == null) ? { kind: "choose" } : { kind: "no_free" };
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
  | { kind: "unread" }
  | { kind: "streaming" }
  | { kind: "rp" }
  | { kind: "users"; missing: number }
  | { kind: "signed"; names: string[]; missing: number }
  /** Someone other than the host is in front (or nobody): switch back before opening. */
  | { kind: "front"; name: string };

/** Companion states in which the helper can't seat a player in a user. */
export const CANT_SEAT = new Set(["no_bind", "unavailable", "off", "old_helper"]);

export function setupNotes(s: {
  /** The users could not be read. */
  unread: boolean;
  /** Remote Play runs and the host went on with it. */
  streaming: boolean;
  /** The checks; left out: not read yet. */
  checks?: ReadyChecks;
}): SetupNote[] {
  const out: SetupNote[] = [];
  if (s.streaming) out.push({ kind: "streaming" });
  if (s.unread) {
    out.push({ kind: "unread" });
    return out;
  }
  const c = s.checks;
  if (!c) return out;
  if (!c.remotePlay) out.push({ kind: "rp" });
  if (!c.usersOk) out.push({ kind: "users", missing: c.need - c.users });
  if (!c.signedOk) out.push({ kind: "signed", names: c.signedOut, missing: c.need - c.signedIn });
  // While streaming the stream already runs as the host: whoever is in front doesn't matter now.
  if (!s.streaming && c.front.kind === "switch") out.push({ kind: "front", name: c.front.name });
  return out;
}
