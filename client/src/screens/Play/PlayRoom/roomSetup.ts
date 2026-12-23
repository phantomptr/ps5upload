// "Create a Play Room" (what it will open, who will join, what is not right yet), and who plays as
// which PS5 user: the logic, kept apart from the screens so it is tested on its own.
//
// Facts it rests on: a PS5 seats 4 players at most, the host is Player 1, so a room has up to 3
// more players (2-4). Each player picks Quick Play on the PS5's own picker; the engine puts the
// controller back when someone picks the host's profile, and the host can take a controller back.
// Giving a player one of the PS5's users (POST /api/join/assign) is optional: for a host who wants
// a friend's saves kept with one user. Nothing about users is needed before opening.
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
import { safeGetItem, safeSetItem } from "../../../lib/safeStorage";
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

/** The checks of "Get your PS5 ready":
 *  - remotePlay: this computer is paired with the PS5;
 *  - front: the host's user is in front ("ok"), someone else is or nobody ("switch", `other` the
 *    one in front), or the host's user is not known ("unknown").
 *  Players need no users of their own (they pick Quick Play). */
export interface ReadyChecks {
  remotePlay: boolean;
  front: { kind: "ok"; name: string } | { kind: "switch"; name: string; other: string | null } | { kind: "unknown" };
  /** How many of the two lines are not done yet (0: ready). */
  left: number;
}

export function readyChecks(users: ConsoleUserFacts[], remotePlay: boolean): ReadyChecks {
  const host = users.find((u) => u.host);
  const fg = users.find((u) => u.foreground);
  const front: ReadyChecks["front"] = !host
    ? { kind: "unknown" }
    : host.foreground
      ? { kind: "ok", name: host.name }
      : { kind: "switch", name: host.name, other: fg?.name || null };
  return {
    remotePlay,
    front,
    left: [remotePlay, front.kind === "ok"].filter((ok) => !ok).length,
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
  /** Their user signed out on the PS5: sign it in again (their input is stopped). */
  | { kind: "signed_out"; name: string }
  /** Given, being seated (the helper may still be starting). */
  | { kind: "seating" };

/** For an engine before Quick Play rooms, where a player waits for the host's user. */
export function assignNeed(guest: JoinGuest): AssignNeed {
  if (guest.status === "left" || guest.streamSeat) return { kind: "none" };
  if (guest.userGone) return { kind: "signed_out", name: guest.playsAs ?? "" };
  if (!guest.waitProfile) return { kind: "none" };
  if (guest.waitWhy === "not_seated") return { kind: "seating" };
  return { kind: "choose" };
}

/** Who will join: any device (PS4 included: H.264, up to 1080p) or PS5s, computers and phones
 *  (the best: HEVC where this device decodes it). */
export type Audience = "any" | "best";

export function audienceFrom(codec: CodecPref): Audience {
  return codec === "h264" ? "any" : "best";
}

const AUDIENCE_KEY = "ps5upload.room.audience";
/** Who joined the last room opened here (the next one starts from it); else the general setting. */
export function lastAudience(codec: CodecPref): Audience {
  const v = safeGetItem(AUDIENCE_KEY);
  return v === "any" || v === "best" ? v : audienceFrom(codec);
}
export function keepAudience(a: Audience): void {
  safeSetItem(AUDIENCE_KEY, a);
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

/** Player 1's user, as the form shows it: known (the host said so before, or the Remote Play
 *  pairing's account is signed in: `set` it when the room opens), or asked, only when several
 *  users are signed in and nothing says which one is the host's. */
export function hostChoice(
  users: ConsoleUserFacts[],
  stream: StreamUserFacts | null | undefined,
  chosen: number | null,
): { known: ConsoleUserFacts | null; set: number | null; ask: boolean } {
  const h = findHost(users, stream, chosen);
  const signed = users.filter((u) => u.signedIn && u.name);
  const me = signed.find((u) => u.id === h.id) ?? null;
  if (me && h.source === "chosen") return { known: me, set: null, ask: false };
  if (me && (h.source === "remote_play" || signed.length === 1)) return { known: me, set: me.id, ask: false };
  return { known: null, set: null, ask: signed.length > 1 };
}

/** Why the room is not fully ready (the yellow notes above Open room). Never a reason not to
 *  open. */
export type SetupNote =
  | { kind: "unread" }
  | { kind: "streaming" }
  | { kind: "rp" }
  /** Someone other than the host is in front (or nobody): switch back before opening. */
  | { kind: "front"; name: string };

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
  // While streaming the stream already runs as the host: whoever is in front doesn't matter now.
  if (!s.streaming && c.front.kind === "switch") out.push({ kind: "front", name: c.front.name });
  return out;
}
