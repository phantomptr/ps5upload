// Play Together (#641), the host's side: what the engine says about the friends playing along
// (GET /api/join?addr=<console>) and the calls that change it. Kept apart from the panel so the
// rules (who counts, when to advise a lower quality) are tested without React.

import { useEffect, useState } from "react";

import type { MeshJoin } from "../../api/mesh";
import type { GuestState } from "../../lib/joinProtocol";
import { getEngineUrl } from "../../state/engine";
import { readTier, slowEnough, tierOfMs, type Tier } from "../../join/routeTier";
import { engineBody, readRoom, readRoomAsk, readRoomPlayer, readSavedRoom, roomApi, DEFAULT_ROOM, type RoomAsk, type RoomBody, type RoomInfo, type RoomPlayer, type SavedRoom } from "../../lib/room/room";
import { readReason, type NetReason } from "../../lib/room/netWhy";
import { useRoomDraft } from "../../state/roomDraft";
import { isOfficialHubHost } from "../../lib/officialHub";

export interface JoinGuest {
  id: number;
  name: string;
  player: number;
  status: GuestState;
  /** Seconds left of a dropped friend's 60 s window. */
  reconnectingLeftS: number | null;
  rttMs: number | null;
  connected: boolean;
  /** Pictures were skipped in the last few seconds: their connection can't keep up. */
  behind: boolean;
  /** On this stream's own controller (Player 1): plays as the host's PS5 user. */
  streamSeat: boolean;
  /** The host passed them the controller and keeps watching (an older engine says nothing). */
  passed?: boolean;
  /** How they reached this computer: the home network, or an internet invite (WebRTC). */
  via: "lan" | "internet";
  /** An internet guest's connection: "direct", "connecting", "failed", "closed" (null on the LAN). */
  path: string | null;
  /** How they are connected, from the engine's `link.path`: "lan" (the home network),
   *  "tailscale", "internet" (direct through both routers); null when the engine doesn't say
   *  (an older one, or ICE has no pair yet). */
  netPath: "lan" | "tailscale" | "internet" | null;
  /** The connection goes over IPv6 (`link.ipv6`): how a home behind its provider's shared IPv4
   *  (CGNAT) is reached directly. False when the engine doesn't say. */
  ipv6: boolean;
  /** Seated in the PS5 user the host gave them: its name. */
  playsAs: string | null;
  /** That user's id (null: not seated). */
  playsAsId: number | null;
  /** A profile was chosen for their player but couldn't be used, so the TV asks who they are:
   *  why ("signed_out", "owner", "starting", "unavailable", "failed", "old_helper", "unknown"). */
  seatNote: string | null;
  /** A player waits, with no controller, for the host to give them a PS5 user (`POST
   *  /api/join/assign`; nobody picks on the TV). False from an older engine. */
  waitProfile: boolean;
  /** Why they wait (engine `wait_why`): "none" (no user given yet), "not_seated" (given, not
   *  seated yet: the helper may still be starting), "owner" (an older engine); null when not
   *  waiting. */
  waitWhy: WaitWhy;
  /** The user they play as is signed out on the PS5 now: their input is stopped. */
  userGone: boolean;
  /** The user they played as last time here (a friend, or the same device): offered first, never
   *  given without the host's confirm. */
  lastUser: { id: number; name: string } | null;
  /** Where they are with their controller (engine `pick`); null from an engine before Quick Play
   *  rooms. */
  pick: PlayerPick;
  /** "playing": the user they picked on the PS5's picker (`name` null: a Quick Play guest). */
  pickedUser: { id: number | null; name: string | null } | null;
  /** "queued": their place in line (1: next). */
  queuePos: number | null;
  /** "user": a Quick Play guest an earlier player left signed in, given to them. */
  leftover: boolean;
  /** Times they picked the host's profile in the last 10 minutes. */
  hostPicks: number;
  /** The PS5 keeps refusing their controller (#1079): nothing they press reaches the TV. */
  padRefused: boolean;
  /** How the picture looks on their side, from their page's own report: "smooth", "stutters",
   *  "poor", or null (no report yet, or an older engine or page). */
  quality: "smooth" | "stutters" | "poor" | null;
  /** An internet guest's picture on its video track whose bandwidth estimate stays under the
   *  stream's bitrate (kbit/s both): the host should lower the stream's quality, since the console
   *  can't change it mid-stream. Null otherwise (the data channel, an older engine). */
  carries: { kbps: number; streamKbps: number } | null;
  /** The connection check of a guest on the video track (engine join_net TrackSt): the estimate
   *  (str0m's TWCC, probing over the rate at the start), the stream's rate, what it carries with
   *  20% to spare, how long it has stayed under the rate, the loss and RTCP round trip; null off
   *  the track (the data channel, the plain socket, an older engine). */
  link: GuestLink | null;
  /** How good their connection is (apps/play/docs/ROUTES.md): what their app or page measured,
   *  else the engine's own reading from the round trip; null when neither knows yet. */
  tier: Tier | null;
  /** Plays on a PS5 (PS5Upload Play), from the app's hello (`client_kind: "ps5"`). */
  onPs5: boolean;
  /** Plays on a PS4 (PS5Upload Play's PS4 build, `client_kind: "ps4"`): H.264 only. */
  onPs4: boolean;
  /** Their app said it can't show this stream's picture: "hevc" (no HEVC) or "main10" (no HDR);
   *  null when it can, or it didn't say. */
  codecWarning: CodecWarning;
  /** The room's facts about them (Play Rooms, 13.0.0): where they came from, tag, mutes. */
  room: RoomPlayer;
  /** The host may move them to watching: the engine's `can_watch` (their app or page knows
   *  viewers and they are no PS5's extra controller); from `caps` for an engine without it. */
  canWatch: boolean;
  /** The engine gave them a free PS5 user by itself (no picker); the user is `playsAs`. */
  autoGiven?: boolean;
}

/** Someone who watches and hears the game with no seat and no controller (the engine's
 *  `viewers`). Named by `id` everywhere: they have no player number. */
export interface JoinViewer {
  id: number;
  name: string;
  status: "watching" | "paused" | "reconnecting" | "left";
  /** Why their picture is paused: "players" (the engine, to keep the game smooth: it comes back
   *  by itself) or "host" (until the host resumes it); null while it plays. */
  pause: "players" | "host" | null;
  /** The host lets them talk in the room's voice (a viewer only listens otherwise). */
  talk: boolean;
  /** Their app or page can take a seat without reconnecting. */
  canPlay: boolean;
  /** They asked the host for a seat (the engine's `asks_seat`, shown for 120 s; any move ends
   *  it). The answer is the seat move, or "Not now". */
  asksSeat: boolean;
  /** Seconds since that ask; null while there is none. */
  asksSeatS: number | null;
  /** Seconds left of a dropped viewer's window to come back. */
  reconnectingLeftS: number | null;
  onPs5: boolean;
  onPs4: boolean;
  room: RoomPlayer;
}

/** A picture a guest's app said it can't show (engine join.rs `codec_warning`). */
export type CodecWarning = "hevc" | "main10" | null;

/** Where a player is with their controller (engine `pick`): choosing on the PS5's picker, waiting
 *  their turn to, playing as who they picked, in a user the host gave, waiting for that user, back
 *  to the picker after picking the host's profile or a user in use, stopped (the host's profile 3
 *  times), taken back by the host, timed out (no pick in 45 s), or on the host's own controller. */
export type PlayerPick =
  | "picking"
  | "queued"
  | "playing"
  | "user"
  | "waiting_user"
  | "host_pick"
  | "taken_user"
  | "stopped"
  | "taken_back"
  | "timed_out"
  | "stream_seat"
  | null;

const PICKS: ReadonlySet<string> = new Set([
  "picking",
  "queued",
  "playing",
  "user",
  "waiting_user",
  "host_pick",
  "taken_user",
  "stopped",
  "taken_back",
  "timed_out",
  "stream_seat",
]);

/** The engine's `pick`; anything else is null. */
export function readPick(v: unknown): PlayerPick {
  return typeof v === "string" && PICKS.has(v) ? (v as PlayerPick) : null;
}

/** Why a player waits for a user (engine `wait_why`). */
export type WaitWhy = "none" | "owner" | "not_seated" | null;

/** The engine's `wait_why`; anything else is null. */
export function readWaitWhy(v: unknown): WaitWhy {
  return v === "none" || v === "owner" || v === "not_seated" ? v : null;
}

/** A friend asking to join. */
export interface JoinAsk {
  id: number;
  name: string;
  onPs5?: boolean;
  onPs4?: boolean;
  codecWarning?: CodecWarning;
  /** Where the ask came from, the password check, tag, a ping hint (Play Rooms). */
  room?: RoomAsk;
}

/** The engine's `codec_warning`; anything else is null. */
export function readCodecWarning(v: unknown): CodecWarning {
  return v === "hevc" || v === "main10" ? v : null;
}

export interface GuestLink {
  measuring: boolean;
  kbps: number | null;
  streamKbps: number | null;
  fitKbps: number | null;
  underS: number;
  /** 0-1. */
  loss: number | null;
  rttMs: number | null;
}

/** A PS5 user signed in on the console (GET /api/join/profiles). */
export interface ConsoleProfile {
  id: number;
  name: string;
  /** The one in front on the TV (not always the host's: someone may have switched). */
  foreground: boolean;
}

/** The user one player plays as, by their player number now. */
export interface SeatProfile {
  /** 2-4. */
  player: number;
  user: number;
  name: string;
  /** The user was in front when it was given (the helper needs to know). */
  owner: boolean;
}

/** The PS5's signed-in users, the users the players have, and the host's own. */
export interface ProfilesState {
  users: ConsoleProfile[];
  seats: SeatProfile[];
  /** The helper's companion that seats players: "running", "starting", "no_bind", "unavailable",
   *  "off", "old_helper", "unreachable"; null when not asked yet (Play Together closed). */
  companion: string | null;
  /** The host's own user as the host chose it before opening (POST /api/join/host_user); null:
   *  not chosen (or an older engine). */
  hostUser?: { id: number; name: string } | null;
}

/** An internet guest's connection the engine knows of, in the game or not (yet). */
export interface NetPeer {
  gid: string;
  /** "connecting", "direct", "failed" or "closed". */
  path: string;
  rttMs: number | null;
  /** A connection that could not be made: why, when the engine could tell (lib/room/netWhy). */
  reason: NetReason | null;
}

/** The internet half of an invite (POST /api/join/invite with `internet`). */
export interface NetInvite {
  /** The link to share (null until the engine has its certificate). */
  url: string | null;
  /** The engine's link to the signalling hub: "connecting", "hosted", "reconnecting", "error",
   *  "closed". */
  hubState: string | null;
  /** Why the hub can't be reached, in the engine's words. */
  hubError: string | null;
  /** The engine can't reach the hub (hub.rs Room::offline): the invite is the Wi-Fi's for now. */
  offline: boolean;
  /** What the router did for internet friends (#822), null from an engine before it. */
  router: NetRouter | null;
}

/** The router's answer (`invite.internet.router`): "open" (a port open to the internet), "shared"
 *  (open, but another router or the provider's shared address is in front), "none" (no port:
 *  UPnP off or absent on the router), "off" (asking is off in Settings), "asking". */
export interface NetRouter {
  state: "open" | "shared" | "none" | "off" | "asking";
  /** The UDP port to forward to this computer by hand. */
  localPort: number | null;
  /** The engine runs in Docker Desktop's virtual machine, which can't reach the home router. */
  dockerDesktop: boolean;
}

const ROUTER_STATES = ["open", "shared", "none", "off", "asking"] as const;

function readRouter(v: unknown): NetRouter | null {
  if (!v || typeof v !== "object") return null;
  const o = v as Record<string, unknown>;
  const state = ROUTER_STATES.find((x) => x === o.state);
  if (!state) return null;
  const p = o.local_port;
  return { state, localPort: typeof p === "number" && p > 0 ? p : null, dockerDesktop: o.docker_desktop === true };
}

/** The one link to share (POST /api/join/invite `share`): where it works, and why it is the
 *  Wi-Fi's ("setting": Invites work says Only on my Wi-Fi; "offline": no internet here, or the
 *  invite service is down; "local": none was asked for). */
export interface ShareLink {
  url: string | null;
  works: "anywhere" | "wifi";
  why: string | null;
}

/** Where a setting's value comes from: set in Settings ("custom"), by the engine's environment on
 *  a self-hosted server ("environment", PS5UPLOAD_HUB_URL and the like), or the default. */
export type NetSource = "custom" | "environment" | "default";
export interface NetSources {
  hubUrl: NetSource;
  pageBase: NetSource;
  stun: NetSource;
}

/** The host's Play Together choices for internet invites (every console). */
export interface NetSettings {
  /** Internet invites allowed; null: an engine from before internet invites (none offered). */
  internetInvites: boolean | null;
  /** Settings › App › Play Together › Invites work: "anywhere" (the one link: the internet
   *  invite, which works on the Wi-Fi too) or "wifi"; null like internetInvites. An engine from
   *  before the word says it with internet_invites. */
  invites: "anywhere" | "wifi" | null;
  hubUrl: string;
  /** Where the guest pages are (`https://…/`, the pages being `join/`, `pad/` and `share/` below
   *  it); null: an engine from before it (always the website's). */
  pageBase: string | null;
  stun: string[];
  /** Where hubUrl, pageBase and stun come from; null: an engine from before it. */
  sources: NetSources | null;
  /** The engine runs its own hub (a server, PS5UPLOAD_HUB_LISTEN): shown, never changed here.
   *  Null when it does not (or an engine from before it). */
  builtInHub: BuiltInHub | null;
  upnp: boolean;
  /** The UDP port internet friends connect to (0: not chosen yet; null: an engine before it). */
  port: number | null;
  /** Internet friends' picture as a video track (the data channel when off, or for a page or
   *  engine without it). */
  videoTrack: boolean;
  /** PS5Upload Play can find this computer on the home network (UDP 19261). */
  playDiscovery: boolean;
}

export interface JoinHostState {
  open: boolean;
  invite: {
    url: string;
    code: string;
    expiresMs: number | null;
    urls: string[];
    /** This computer's Tailscale address (one of `urls`), while Tailscale is connected. */
    tailscale: string | null;
    /** The internet invite, when the host made one. */
    internet: NetInvite | null;
    /** The one link (null: an engine from before it, see `shareOf`). */
    share: ShareLink | null;
  } | null;
  /** The players (never the viewers). */
  guests: JoinGuest[];
  /** Who watches; empty from an engine before viewers. */
  viewers: JoinViewer[];
  /** A player's connection shows trouble now: the engine pauses viewers, newest first. */
  playersTrouble: boolean;
  asks: JoinAsk[];
  settings: { blockSystemButtons: boolean; maxPlayers: number; streamSeat: boolean } & NetSettings;
  /** Internet guests' connections, those not in the game yet (connecting, failed) too. */
  netPeers: NetPeer[];
  /** The next friend allowed in gets this stream's controller (Player 1, as the host's PS5 user). */
  seatNext: boolean;
  /** The next friend allowed in plays as this profile (the host's choice for their player). */
  nextProfile: { player: number; name: string } | null;
  helperOk: boolean;
  reason: string | null;
  /** The guest socket friends connect to (`ws`, else made from the invite's address). */
  ws: string | null;
  /** The Play Room this party is (13.0.0): Private with the defaults from an older engine. */
  room: RoomInfo;
  /** What the next room opens with (kept by the engine); null from an engine before 13.0.2. */
  roomSaved: SavedRoom | null;
  /** The host's own controller may have lost its user (engine `host_fix`): the user to pick again
   *  (null: not known); null when all is well. */
  hostFix: { user: string | null } | null;
  /** 4 users are signed in on the PS5 and no guest is free (engine `users_full`). */
  usersFull: boolean;
  /** The host's stream ended while a room was open (engine `stream_end`, 13.1.13); kept after the
   *  room closes by itself, until a stream starts again or the host closes the room. */
  streamEnd?: StreamEnd | null;
  /** "Play as me": the host's private link for their own device (engine `owner_link`); null:
   *  none made (or an engine from before it). */
  ownerLink?: OwnerLink | null;
}

/** "Play as me" (engine `owner_link`): a private link whose device plays as the host (Player 1,
 *  their own account), and who is on it now. */
export interface OwnerLink {
  /** The link to open on the host's own device. */
  url: string;
  /** `anywhere`: the internet link; `wifi`: the home network's only. */
  works: "anywhere" | "wifi";
  /** A device has opened it: it works on that device only now. */
  opened: boolean;
  /** Who plays on it now (null: nobody). */
  guest: { id: number; name: string; connected: boolean; sinceS: number } | null;
}

export function readOwnerLink(v: unknown): OwnerLink | null {
  if (!v || typeof v !== "object") return null;
  const o = v as Record<string, unknown>;
  if (typeof o.url !== "string" || !o.url) return null;
  const g = o.guest && typeof o.guest === "object" ? (o.guest as Record<string, unknown>) : null;
  return {
    url: o.url,
    works: o.works === "anywhere" ? "anywhere" : "wifi",
    opened: o.opened === true,
    guest:
      g && typeof g.id === "number"
        ? { id: g.id, name: typeof g.name === "string" ? g.name : "", connected: g.connected !== false, sinceS: num(g.since_s) ?? 0 }
        : null,
  };
}

/** Why and when the host's stream ended with a room open: `host_pick`, a player picked the host's
 *  profile on the PS5 (which ends Remote Play); `ended`, anything else. */
export interface StreamEnd {
  reason: "host_pick" | "ended";
  player: number | null;
  name: string | null;
  /** Seconds since it ended. */
  s: number;
  code: string | null;
  roomOpen: boolean;
}

export function readStreamEnd(v: unknown): StreamEnd | null {
  if (!v || typeof v !== "object") return null;
  const o = v as Record<string, unknown>;
  const n = (x: unknown) => (typeof x === "number" && Number.isFinite(x) ? x : null);
  const t = (x: unknown) => (typeof x === "string" && x ? x : null);
  return {
    reason: o.reason === "host_pick" ? "host_pick" : "ended",
    player: n(o.player),
    name: t(o.name),
    s: n(o.s) ?? 0,
    code: t(o.code),
    roomOpen: o.room_open === true,
  };
}

export const EMPTY_JOIN: JoinHostState = {
  open: false,
  invite: null,
  guests: [],
  viewers: [],
  playersTrouble: false,
  asks: [],
  settings: { blockSystemButtons: true, maxPlayers: 3, streamSeat: false, internetInvites: null, invites: null, hubUrl: "", pageBase: null, stun: [], sources: null, builtInHub: null, upnp: true, port: null, videoTrack: true, playDiscovery: true },
  netPeers: [],
  seatNext: false,
  nextProfile: null,
  helperOk: true,
  reason: null,
  ws: null,
  room: DEFAULT_ROOM,
  roomSaved: null,
  hostFix: null,
  usersFull: false,
  streamEnd: null,
};

const STATES: ReadonlySet<string> = new Set(["asking", "picking_user", "playing", "reconnecting", "left"]);
const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);
/** A guest's state; an unknown one counts as in the game (never hides a friend). */
const stateOf = (v: unknown): GuestState => (typeof v === "string" && STATES.has(v) ? v : "playing") as GuestState;
const str = (v: unknown): string | null => (typeof v === "string" && v ? v : null);

/** An invite's internet half (`invite.internet`), or null. */
export function readNetInvite(v: unknown): NetInvite | null {
  if (!v || typeof v !== "object") return null;
  const o = v as Record<string, unknown>;
  return { url: str(o.url), hubState: str(o.state), hubError: str(o.error), offline: o.offline === true, router: readRouter(o.router) };
}

/** The invite's one link (`invite.share`), or null. */
export function readShare(v: unknown): ShareLink | null {
  if (!v || typeof v !== "object") return null;
  const o = v as Record<string, unknown>;
  return { url: str(o.url), works: o.works === "anywhere" ? "anywhere" : "wifi", why: str(o.why) };
}

/** How a guest is connected (`link.path`), or null. */
function readNetPath(link: unknown): JoinGuest["netPath"] {
  const p = (link as { path?: unknown } | null | undefined)?.path;
  return p === "lan" || p === "tailscale" || p === "internet" ? p : null;
}

/** The link to show: the engine's one link, else (an engine from before it) the internet link
 *  when there is one, else the home network's. */
export function shareOf(invite: NonNullable<JoinHostState["invite"]>): ShareLink {
  if (invite.share) return invite.share;
  if (invite.internet?.url) return { url: invite.internet.url, works: "anywhere", why: null };
  return { url: invite.url, works: "wifi", why: "local" };
}

/** The engine's internet peers (`internet.peers`, or the invite's own list). */
export function readPeers(v: unknown): NetPeer[] {
  return (Array.isArray(v) ? v : [])
    .filter((p): p is Record<string, unknown> => !!p && typeof p === "object" && typeof p.gid === "string")
    .map((p) => ({ gid: p.gid as string, path: str(p.path) ?? "connecting", rttMs: num(p.rtt_ms), reason: readReason(p.reason) }));
}

/** A guest's picture in a word, as the engine says it (anything else: unknown). */
function readQuality(v: unknown): JoinGuest["quality"] {
  return v === "smooth" || v === "stutters" || v === "poor" ? v : null;
}

/** What an internet guest's video track carries when it can't carry the stream (`link.track`
 *  with `slow`), or null. */
export function readCarries(link: unknown): JoinGuest["carries"] {
  const t = (link as { track?: Record<string, unknown> | null } | null | undefined)?.track;
  const kbps = num(t?.bwe_kbps);
  const streamKbps = num(t?.stream_kbps);
  return t?.slow === true && kbps != null && streamKbps != null ? { kbps, streamKbps } : null;
}

/** The connection check off `link.track`, or null when the guest has no track. */
export function readLink(link: unknown): GuestLink | null {
  const t = (link as { track?: Record<string, unknown> | null } | null | undefined)?.track;
  if (!t || typeof t !== "object") return null;
  return {
    measuring: t.measuring === true,
    kbps: num(t.bwe_kbps),
    streamKbps: num(t.stream_kbps),
    fitKbps: num(t.fit_kbps),
    underS: num(t.under_s) ?? 0,
    loss: num(t.loss),
    rttMs: num(t.rtcp_rtt_ms),
  };
}

export type LinkGrade = "measuring" | "good" | "ok" | "slow";

/** A guest's connection in a word for the host's panel, with about how many Mbit/s it carries:
 *  "slow" under the stream's rate (or losing 5%, or a 150 ms round trip), "ok" without 20% to
 *  spare (or 2% loss, or 80 ms), else "good"; "measuring" while the check runs. Null with no
 *  check (off the track). */
export function linkGrade(l: GuestLink | null): { grade: LinkGrade; mbps: number | null } | null {
  if (!l) return null;
  const mbps = l.kbps == null ? null : l.kbps >= 10_000 ? Math.round(l.kbps / 1000) : Math.round(l.kbps / 100) / 10;
  if (l.measuring || l.kbps == null) return { grade: "measuring", mbps: null };
  const loss = l.loss ?? 0;
  const rtt = l.rttMs ?? 0;
  const need = l.streamKbps ?? 0;
  if (l.underS > 0 || (need > 0 && l.kbps < need * 0.9) || loss >= 0.05 || rtt >= 150) return { grade: "slow", mbps };
  if ((need > 0 && l.kbps < need * 1.2) || loss >= 0.02 || rtt >= 80) return { grade: "ok", mbps };
  return { grade: "good", mbps };
}

/** How long a guest's estimate stays under the stream's rate before a lower quality is offered. */
export const SUGGEST_AFTER_S = 10;

/** A lower bitrate that fits every guest: offered when a playing guest's estimate has stayed under
 *  the stream's rate for SUGGEST_AFTER_S, the highest of `rates` (Settings › Picture's, kbit/s)
 *  under the slowest such guest's estimate with 20% to spare and under the rate now; the lowest
 *  one when nothing fits. Null when nobody needs it (or nothing lower exists). Only offered,
 *  never applied: every guest shares the PS5's one stream, and a new rate restarts it. */
export function lowerForAll(
  guests: readonly JoinGuest[],
  rates: readonly number[],
): { guest: JoinGuest; gotKbps: number; toKbps: number } | null {
  const slow = guests
    .filter((g) => g.status === "playing" && g.link && g.link.underS >= SUGGEST_AFTER_S && g.link.fitKbps != null)
    .sort((a, b) => (a.link!.fitKbps ?? 0) - (b.link!.fitKbps ?? 0));
  const g = slow[0];
  if (!g?.link) return null;
  const now = g.link.streamKbps ?? Infinity;
  const lower = rates.filter((r) => r > 0 && r < now).sort((a, b) => b - a);
  if (!lower.length) return null;
  const to = lower.find((r) => r <= g.link!.fitKbps!) ?? lower[lower.length - 1];
  return { guest: g, gotKbps: g.link.kbps ?? g.link.fitKbps!, toKbps: to };
}

/** The engine's own hub (builtin_hub.rs view): its port and public address. */
export interface BuiltInHub {
  port: number;
  publicUrl: string | null;
}

/** `settings.built_in_hub`, or null when the engine runs none. */
export function readBuiltInHub(v: unknown): BuiltInHub | null {
  if (!v || typeof v !== "object") return null;
  const o = v as Record<string, unknown>;
  if (typeof o.port !== "number") return null;
  return { port: o.port, publicUrl: typeof o.public_url === "string" && o.public_url ? o.public_url : null };
}

/** `settings.sources` (join.rs settings_view), or null from an engine before it. */
export function readSources(v: unknown): NetSources | null {
  if (!v || typeof v !== "object") return null;
  const o = v as Record<string, unknown>;
  const one = (x: unknown): NetSource => (x === "custom" || x === "environment" ? x : "default");
  return { hubUrl: one(o.hub_url), pageBase: one(o.page_base), stun: one(o.stun) };
}

/** The engine's answer, checked field by field (an older or odd one never breaks the page). */
export function readJoinState(v: unknown): JoinHostState {
  const o = (v ?? {}) as Record<string, unknown>;
  const inv = o.invite as Record<string, unknown> | null | undefined;
  const invite =
    inv && typeof inv === "object" && typeof inv.url === "string"
      ? {
          url: inv.url,
          code: typeof inv.code === "string" ? inv.code : "",
          // The engine says seconds left (`expires_in_s`).
          expiresMs: num(inv.expires_in_s) != null ? num(inv.expires_in_s)! * 1000 : num(inv.expires_ms),
          // Every address of this computer a friend may reach, best first (multi-network).
          urls: Array.isArray(inv.urls) ? inv.urls.filter((u): u is string => typeof u === "string") : [],
          tailscale: typeof inv.tailscale === "string" ? inv.tailscale : null,
          internet: readNetInvite(inv.internet),
          share: readShare(inv.share),
        }
      : null;
  const guests = (Array.isArray(o.guests) ? o.guests : [])
    .filter((g): g is Record<string, unknown> => !!g && typeof g === "object")
    .filter((g) => typeof g.id === "number" || typeof g.id === "string")
    // A viewer has no seat: never among the players, even if an engine listed one there.
    .filter((g) => g.role !== "viewer")
    // "Play as me" is the host on their own device: shown with its link (PlayAsMe), not as a friend.
    .filter((g) => g.owner !== true && g.role !== "owner")
    .map((g) => ({
      id: Number(g.id),
      // Empty: they gave no name, the panel says "Friend" in this app's language.
      name: typeof g.name === "string" ? g.name : "",
      player: num(g.player) ?? 0,
      // The engine's field is `state` (`status` kept for an older one).
      status: stateOf(g.state ?? g.status),
      reconnectingLeftS: num(g.reconnect_left_s) ?? num(g.reconnecting_left_s),
      // An internet guest's own round trip, else ICE's.
      rttMs: num(g.rtt_ms) ?? num(g.ice_rtt_ms),
      connected: g.connected !== false,
      behind: g.behind === true,
      // An older engine says nothing: Player 1 was the stream's controller there.
      streamSeat: typeof g.stream_seat === "boolean" ? g.stream_seat : num(g.player) === 1,
      passed: g.passed === true,
      // An older engine says nothing: the home network.
      via: g.via === "internet" ? ("internet" as const) : ("lan" as const),
      path: str(g.path),
      // The pair ICE chose, else the way their app or page says it plays over.
      netPath: readNetPath(g.link) ?? readNetPath({ path: g.route }),
      ipv6: (g.link as { ipv6?: unknown } | null | undefined)?.ipv6 === true,
      // An older engine says nothing: the TV asks every guest.
      playsAs: str((g.plays_as as Record<string, unknown> | null | undefined)?.name),
      playsAsId: num((g.plays_as as Record<string, unknown> | null | undefined)?.id),
      seatNote: str(g.seat_note),
      waitProfile: g.wait_profile === true,
      waitWhy: g.wait_profile === true ? readWaitWhy(g.wait_why) : null,
      userGone: g.user_gone === true,
      lastUser: readUserRef(g.last_user),
      pick: readPick(g.pick),
      pickedUser: readPickedUser(g.picked_user),
      queuePos: num(g.queue_pos),
      leftover: g.leftover === true,
      hostPicks: num(g.host_picks) ?? 0,
      padRefused: g.pad_refused === true,
      quality: readQuality(g.quality),
      carries: readCarries(g.link),
      link: readLink(g.link),
      tier: readTier(g.tier),
      onPs5: g.client_kind === "ps5",
      onPs4: g.client_kind === "ps4",
      codecWarning: readCodecWarning(g.codec_warning),
      room: readRoomPlayer(g),
      canWatch: typeof g.can_watch === "boolean" ? g.can_watch : Array.isArray(g.caps) && g.caps.includes("viewers"),
      autoGiven: g.auto_given === true,
    }))
    .sort((a, b) => a.player - b.player);
  // Friends asking to join: the engine's `pending` (`asks` kept for an older one).
  const asks = (Array.isArray(o.pending) ? o.pending : Array.isArray(o.asks) ? o.asks : [])
    .filter((a): a is Record<string, unknown> & { id: number } => !!a && typeof a.id === "number")
    .map((a) => ({
      id: a.id,
      name: typeof a.name === "string" ? a.name : "",
      onPs5: a.client_kind === "ps5",
      onPs4: a.client_kind === "ps4",
      codecWarning: readCodecWarning(a.codec_warning),
      room: readRoomAsk(a),
    }));
  const s = (o.settings ?? {}) as Record<string, unknown>;
  return {
    open: o.open === true,
    invite,
    guests,
    viewers: readViewers(o.viewers),
    playersTrouble: o.players_trouble === true,
    asks,
    settings: {
      blockSystemButtons: s.block_system_buttons === true,
      maxPlayers: num(s.max_players) ?? 3,
      streamSeat: s.stream_seat === true,
      internetInvites: typeof s.internet_invites === "boolean" ? s.internet_invites : null,
      invites:
        s.invites === "anywhere" || s.invites === "wifi"
          ? s.invites
          : typeof s.internet_invites === "boolean"
            ? s.internet_invites
              ? "anywhere"
              : "wifi"
            : null,
      hubUrl: typeof s.hub_url === "string" ? s.hub_url : "",
      pageBase: typeof s.page_base === "string" ? s.page_base : null,
      stun: Array.isArray(s.stun) ? s.stun.filter((x): x is string => typeof x === "string") : [],
      sources: readSources(s.sources),
      builtInHub: readBuiltInHub(s.built_in_hub),
      upnp: s.upnp !== false,
      port: typeof s.port === "number" ? s.port : null,
      videoTrack: s.video_track !== false,
      playDiscovery: s.play_discovery !== false,
    },
    netPeers: readPeers((o.internet as Record<string, unknown> | null | undefined)?.peers ?? (inv?.internet as Record<string, unknown> | null | undefined)?.peers),
    seatNext: o.seat_next === true,
    nextProfile: readNextProfile(o.next_profile),
    helperOk: o.helper_ok !== false,
    reason: typeof o.reason === "string" && o.reason ? o.reason : null,
    ws: typeof o.ws === "string" && /^wss?:\/\//.test(o.ws) ? o.ws : invite ? socketOf(invite.url) : null,
    room: readRoom(o.room),
    roomSaved: readSavedRoom(o.room_saved),
    hostFix: o.host_fix && typeof o.host_fix === "object" ? { user: str((o.host_fix as Record<string, unknown>).user) } : null,
    usersFull: o.users_full === true,
    streamEnd: readStreamEnd(o.stream_end),
    ownerLink: readOwnerLink(o.owner_link),
  };
}

/** `picked_user`: {id, name|null} (name null: a Quick Play guest). */
export function readPickedUser(v: unknown): { id: number | null; name: string | null } | null {
  if (!v || typeof v !== "object") return null;
  const o = v as Record<string, unknown>;
  return { id: num(o.id), name: str(o.name) };
}

/** The engine's `viewers` rows, oldest first as it sends them. */
export function readViewers(v: unknown): JoinViewer[] {
  return (Array.isArray(v) ? v : [])
    .filter((g): g is Record<string, unknown> => !!g && typeof g === "object" && typeof (g as { id?: unknown }).id === "number")
    .map((g) => {
      const state = g.state;
      const pause = g.pause === "players" || g.pause === "host" ? g.pause : null;
      return {
        id: g.id as number,
        name: typeof g.name === "string" ? g.name : "",
        // An unknown word counts as watching (never hides someone who sees the screen).
        status:
          state === "left" || state === "reconnecting"
            ? state
            : state === "paused" || g.paused === true || pause
              ? ("paused" as const)
              : ("watching" as const),
        pause,
        talk: g.talk === true,
        canPlay: g.can_play === true,
        asksSeat: g.asks_seat === true,
        asksSeatS: g.asks_seat === true ? num(g.asks_seat_s) : null,
        reconnectingLeftS: num(g.reconnect_left_s),
        onPs5: g.client_kind === "ps5",
        onPs4: g.client_kind === "ps4",
        room: readRoomPlayer(g),
      };
    });
}

/** A viewer's ask for a seat the host can answer now: they asked, their app takes a seat, and
 *  they are still in. */
export function asksSeatNow(v: Pick<JoinViewer, "asksSeat" | "canPlay" | "status">): boolean {
  return v.asksSeat && v.canPlay && v.status !== "left";
}

/** Viewers asking the host for a seat now, oldest ask first: only those the host can give one
 *  (their app takes a seat without reconnecting). */
export function seatAsks(s: Pick<JoinHostState, "viewers">): JoinViewer[] {
  return s.viewers
    .filter(asksSeatNow)
    .sort((a, b) => (b.asksSeatS ?? 0) - (a.asksSeatS ?? 0));
}

/** Viewers who are in (watching, paused, or keeping their place while they reconnect). */
export function viewersIn(s: Pick<JoinHostState, "viewers">): JoinViewer[] {
  return s.viewers.filter((v) => v.status !== "left");
}

/** The seats a viewer can be given: free ones from Player 2 up to the room's size (never
 *  Player 1, the stream's own controller). */
export function freeSeats(size: number, taken: readonly number[]): number[] {
  const out: number[] = [];
  for (let p = 2; p <= Math.max(2, Math.min(4, size)); p++) if (!taken.includes(p)) out.push(p);
  return out;
}

/** The profile the next friend plays as (`next_profile`), or null. */
function readNextProfile(v: unknown): { player: number; name: string } | null {
  if (!v || typeof v !== "object") return null;
  const o = v as Record<string, unknown>;
  const name = str(o.name);
  const player = num(o.player);
  return name && player ? { player, name } : null;
}

/** The ids the engine writes (unsigned 32-bit); anything else is no profile. */
const userId = (v: unknown): number | null => {
  const n = num(v);
  return n != null && Number.isInteger(n) && n > 0 && n < 0xffffffff ? n : null;
};

/** GET /api/join/profiles, checked field by field. */
export function readProfiles(v: unknown): ProfilesState {
  const o = (v ?? {}) as Record<string, unknown>;
  const users = (Array.isArray(o.users) ? o.users : [])
    .filter((u): u is Record<string, unknown> => !!u && typeof u === "object" && userId(u.id) != null)
    .map((u) => ({ id: userId(u.id)!, name: typeof u.name === "string" ? u.name : "", foreground: u.foreground === true }));
  const seats = (Array.isArray(o.seats) ? o.seats : [])
    .filter((s): s is Record<string, unknown> => !!s && typeof s === "object" && userId(s.user) != null)
    .map((s) => ({
      player: num(s.player) ?? 0,
      user: userId(s.user)!,
      name: typeof s.name === "string" ? s.name : "",
      owner: s.owner === true,
    }))
    .filter((s) => s.player >= 2 && s.player <= 4);
  return { users, seats, companion: str(o.companion), hostUser: readUserRef(o.host_user) };
}

/** `{id, name}` of a user as the engine names one, or null. */
export function readUserRef(v: unknown): { id: number; name: string } | null {
  if (!v || typeof v !== "object") return null;
  const o = v as Record<string, unknown>;
  const id = typeof o.id === "number" && Number.isFinite(o.id) ? o.id : null;
  if (id == null) return null;
  return { id, name: typeof o.name === "string" ? o.name : "" };
}

/** The guest socket of an invite link's computer. */
function socketOf(url: string): string | null {
  try {
    const u = new URL(url);
    const prefix = u.pathname.replace(/\/join\/?$/, "");
    return `${u.protocol === "https:" ? "wss:" : "ws:"}//${u.host}${prefix}/api/join/ws`;
  } catch {
    return null;
  }
}

/** What this app tells the other apps on the network while Play Together is open (mesh
 *  presence, useMeshSync), or null when it is closed. */
export function presenceJoin(s: JoinHostState, hostName: string, consoleName: string, game: string | null = null): MeshJoin | null {
  if (!s.open || !s.ws || !s.helperOk) return null;
  return {
    code: s.invite?.code ?? "",
    players: 1 + friendsIn(s).length,
    max: 1 + Math.max(1, Math.min(3, s.settings.maxPlayers)),
    host_name: hostName,
    console_name: consoleName,
    ...(game ? { game_title: game } : {}),
    ws: s.ws,
  };
}

/** The socket this app publishes (its own engine): never listed as "playing nearby". */
let ownWs: string | null = null;
export const ownJoinWs = () => ownWs;
export const setOwnJoinWs = (ws: string | null) => {
  ownWs = ws;
};

/** Friends who are in the game (or keeping their place): what stopping Play would end. */
export function friendsIn(s: JoinHostState): JoinGuest[] {
  return s.guests.filter((g) => g.status !== "left" && g.status !== "asking");
}

/** A guest's tier: what their app or page measured, else the engine's round trip alone. */
export function guestTier(g: Pick<JoinGuest, "tier" | "rttMs">): Tier | null {
  return g.tier ?? tierOfMs(g.rttMs);
}

/** The friend whose connection most needs the host's attention, or null: Poor, or Playable and
 *  falling behind (the one tier table, design 6.1). */
export function slowFriend(s: JoinHostState): JoinGuest | null {
  let worst: JoinGuest | null = null;
  for (const g of s.guests) {
    if (g.status !== "playing" && g.status !== "picking_user") continue;
    if (g.rttMs == null || !slowEnough(guestTier(g), g.behind)) continue;
    if (!worst || g.rttMs > (worst.rttMs ?? 0)) worst = g;
  }
  return worst;
}

/** The friend on the stream's own controller (Player 1, with the picture off here), or null. */
export function streamSeatFriend(s: JoinHostState): JoinGuest | null {
  return s.guests.find((g) => g.player === 1 && g.status !== "left") ?? null;
}

/** The places, with the friend in each (or null: free): P2–P4, and P1 first while a friend is on
 *  the stream's own controller. Never more than the friends allowed. */
export function playerSlots(s: JoinHostState): Array<{ player: number; guest: JoinGuest | null }> {
  const n = Math.max(1, Math.min(3, s.settings.maxPlayers));
  const onStream = streamSeatFriend(s);
  const first = onStream ? 1 : 2;
  return Array.from({ length: n }, (_, i) => {
    const player = first + i;
    const here = s.guests.filter((g) => g.player === player);
    // A friend who left shows until another takes the place.
    return { player, guest: here.find((g) => g.status !== "left") ?? here[0] ?? null };
  });
}

/** The address an invite link goes to with another of this computer's addresses. */
export function inviteOn(url: string, address: string): string {
  try {
    const u = new URL(url);
    const a = new URL(address.includes("://") ? address : `http://${address}`);
    u.hostname = a.hostname;
    if (a.port) u.port = a.port;
    return u.toString();
  } catch {
    return url;
  }
}

/** A call's answer: the state, or the engine's reason it said no (`old_helper`, `not_playing`…).
 *  `found`: what the engine found instead, for a bug report (`not_playing`: the console asked for
 *  and the one it is streaming). */
export type JoinReply =
  | { state: JoinHostState; error?: undefined }
  | { state?: undefined; error: string; found?: string };

/** What a `not_playing` refusal found (join.rs not_playing_json), as one line for the panel's
 *  failure text and a bug report; undefined from an engine that doesn't say. Not translated: it is
 *  read by whoever looks into the report. */
export function foundOf(json: unknown): string | undefined {
  const j = json as { asked?: unknown; streaming?: unknown; stopping?: unknown } | null;
  if (typeof j?.asked !== "string") return undefined;
  const streaming = typeof j.streaming === "string" && j.streaming ? j.streaming : "none";
  return `asked ${j.asked}, streaming ${streaming}${j.stopping === true ? " (stopping)" : ""}`;
}

async function request(path: string, body?: object): Promise<{ ok: boolean; json: unknown }> {
  const r = await fetch(`${getEngineUrl()}${path}`, {
    method: body ? "POST" : "GET",
    headers: body ? { "Content-Type": "application/json" } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await r.text();
  let json: unknown;
  try {
    json = text ? JSON.parse(text) : {};
  } catch {
    json = {};
  }
  return { ok: r.ok, json };
}

const errorOf = (json: unknown): string => {
  const e = (json as { error?: unknown } | null)?.error;
  return typeof e === "string" && e ? e : "engine";
};

/** GET /api/join: the whole state. */
async function read(addr: string): Promise<JoinHostState | null> {
  try {
    const r = await request(`/api/join?addr=${encodeURIComponent(addr)}`);
    return r.ok ? readJoinState(r.json) : null;
  } catch {
    return null;
  }
}

/** open and close answer with the whole state. */
async function whole(path: string, addr: string, extra: object = {}): Promise<JoinReply> {
  try {
    const r = await request(path, { addr, ...extra });
    if (r.ok) return { state: readJoinState(r.json) };
    const found = foundOf(r.json);
    return found ? { error: errorOf(r.json), found } : { error: errorOf(r.json) };
  } catch {
    return { error: "engine" };
  }
}

/** The other calls answer with just their part (`{ok}`, the invite, the settings): the whole
 *  state is read after, so the panel never flashes an empty one. */
async function change(path: string, addr: string, body: object): Promise<JoinHostState | null> {
  try {
    const r = await request(path, { addr, ...body });
    if (!r.ok) return null;
  } catch {
    return null;
  }
  return read(addr);
}

/** The body of an invite call: `new` only for a fresh link, `internet` only for an internet one,
 *  `share` for the one link (the engine follows Invites work). */
export function inviteBody(renew: boolean, internet = false, share = false): { new?: true; internet?: true; share?: true } {
  return {
    ...(renew ? { new: true as const } : {}),
    ...(internet ? { internet: true as const } : {}),
    ...(share ? { share: true as const } : {}),
  };
}

/** Like `change`, but a refusal says why (`internet_off`, `hub_url`, `stun`…). */
async function changeOrWhy(path: string, addr: string, body: object): Promise<JoinReply> {
  try {
    const r = await request(path, { addr, ...body });
    if (!r.ok) return { error: errorOf(r.json) };
  } catch {
    return { error: "engine" };
  }
  const s = await read(addr);
  return s ? { state: s } : { error: "engine" };
}

/** The settings of internet invites, as POST /api/join/settings takes them. */
export interface NetSettingsBody {
  /** Invites work: "anywhere" or "wifi" (sent with internet_invites, which an engine from before
   *  the word reads). */
  invites?: "anywhere" | "wifi";
  internet_invites?: boolean;
  /** Empty: back to the default. */
  hub_url?: string;
  /** Where the guest pages are; empty: back to the default. */
  page_base?: string;
  stun?: string[];
  /** Back to the default. */
  reset?: Array<"hub_url" | "page_base" | "stun">;
  upnp?: boolean;
  port?: number;
  video_track?: boolean;
  play_discovery?: boolean;
}

/** Where the guest pages are by default, and the hub that only takes those pages' origin
 *  (ps5upload-hub config.rs GUEST_PAGE_ORIGIN, beside the app's own). */
export const DEFAULT_PAGE_BASE = "https://ps5upload.phantomptr.com/";
export { DEFAULT_HUB_HOST } from "../../lib/officialHub";

/** A page base the engine takes (join_net::page_base), in its one form, or null: `https://` (or
 *  `http://` to this computer), a host, an optional port and path, no user, query or fragment. */
export function pageBaseOf(raw: string): string | null {
  const t = raw.trim();
  if (!t || t.length > 200 || /[?#@\\]/.test(t) || /[^\x21-\x7e]/.test(t)) return null;
  const m = /^([a-z][a-z0-9+.-]*):\/\/([^/]+)(\/.*)?$/i.exec(t);
  if (!m) return null;
  const scheme = m[1].toLowerCase();
  let u: URL;
  try {
    u = new URL(`${scheme}://${m[2]}`);
  } catch {
    return null;
  }
  const host = u.hostname.replace(/^\[|\]$/g, "");
  const local = host === "localhost" || host === "::1" || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host);
  if (!(scheme === "https" || (scheme === "http" && local)) || !u.hostname || u.username || u.password) return null;
  const path = (m[3] ?? "").replace(/\/+$/, "");
  const segs = path.split("/").slice(1);
  if (!segs.every((s) => s !== "" && s !== "." && s !== ".." && /^[A-Za-z0-9._~-]+$/.test(s))) return null;
  return `${u.origin}${path}/`;
}

/** The pages' origin, what a friend's browser sends the hub. */
export function pageOrigin(base: string): string {
  try {
    return new URL(base).origin;
  } catch {
    return base;
  }
}

/** The pages are the host's own but the hub is the default one: that hub only takes the website's
 *  pages (and the app), so a friend opening the link in a browser could not join. */
export function ownPagesNeedOwnHub(pageBase: string, hubUrl: string): boolean {
  const base = pageBaseOf(pageBase);
  if (!base || pageOrigin(base) === pageOrigin(DEFAULT_PAGE_BASE)) return false;
  try {
    return isOfficialHubHost(new URL(hubUrl.trim()).hostname);
  } catch {
    return false;
  }
}

/** What Settings › Play Together › Advanced saves: only what changed; an emptied hub or page base
 *  goes back to the default. Null when nothing changed or a field is not valid. */
export function advancedBody(
  net: Pick<NetSettings, "hubUrl" | "pageBase" | "stun">,
  typed: { hub: string; pageBase: string; stun: string },
): NetSettingsBody | null {
  const body: NetSettingsBody = {};
  const hub = typed.hub.trim();
  if (hub !== net.hubUrl) {
    if (hub && !hubUrlOk(hub)) return null;
    body.hub_url = hub;
  }
  if (net.pageBase !== null) {
    const raw = typed.pageBase.trim();
    const base = raw ? pageBaseOf(raw) : "";
    if (base === null) return null;
    if (base !== net.pageBase) body.page_base = base;
  }
  const stun = parseStun(typed.stun);
  if (!stun) return null;
  if (stun.join("\n") !== net.stun.join("\n")) body.stun = stun;
  return Object.keys(body).length ? body : null;
}

/** A port Settings › Play Together takes: 1024-65535 (the engine also takes 0, "pick one"). */
export function portOk(p: number): boolean {
  return Number.isInteger(p) && p >= 1024 && p <= 65535;
}

/** Invites work, as POST /api/join/settings takes it: the word, and the older on/off an engine
 *  from before the word reads (Allow internet invites off is Only on my Wi-Fi). */
export function invitesBody(v: "anywhere" | "wifi"): NetSettingsBody {
  return { invites: v, internet_invites: v === "anywhere" };
}

/** A hub address the engine takes: `wss://`, or `ws://` only to this computer (join_net::hub_url_ok). */
export function hubUrlOk(url: string): boolean {
  let u: URL;
  try {
    u = new URL(url.trim());
  } catch {
    return false;
  }
  if (!u.hostname) return false;
  if (u.protocol === "wss:") return true;
  if (u.protocol !== "ws:") return false;
  const h = u.hostname.replace(/^\[|\]$/g, "");
  return h === "localhost" || h === "::1" || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(h);
}

/** At most this many STUN servers (the engine's limit). */
export const MAX_STUN = 8;

/** STUN servers typed one per line: the list, or null when one is not `host:port` or there are
 *  too many (join.rs stun_server_ok). A `stun:` prefix is dropped, empty lines skipped. */
export function parseStun(text: string): string[] | null {
  const list = text
    .split(/\r?\n/)
    .map((l) => l.trim().replace(/^stun:/, ""))
    .filter(Boolean);
  if (list.length > MAX_STUN) return null;
  const ok = (s: string) => {
    const i = s.lastIndexOf(":");
    if (i <= 0) return false;
    const host = s.slice(0, i).replace(/^\[/, "").replace(/\]$/, "");
    const port = Number(s.slice(i + 1));
    return /^\d+$/.test(s.slice(i + 1)) && port > 0 && port < 65536 && host.length <= 253 && /^[A-Za-z0-9.:-]+$/.test(host);
  };
  return list.every(ok) ? list : null;
}

/** "Create a Play Room"'s choices, for the next open of that console's room (state/roomDraft
 *  hands them over). Kept with the console they were made for: another console's room never
 *  opens with them (they hold a password, and may say Public). */
let pendingRoom: { addr: string; room: RoomBody } | null = null;
export function setPendingRoom(addr: string | null, room: RoomBody | null): void {
  pendingRoom = addr && room && Object.keys(room).length ? { addr, room } : null;
}
/** The start those choices were for failed or was left: a later one carries nothing of it. */
export function clearPendingRoom(): void {
  pendingRoom = null;
}

export const joinApi = {
  read,
  /** Opens the room; the first open after "Create a Play Room" on this console carries what the
   *  host picked (`room`; an engine before rooms ignores it). Kept for a retry until an open
   *  answers. */
  open: async (addr: string) => {
    const pending = pendingRoom?.addr === addr ? pendingRoom : null;
    const room = pending?.room ?? null;
    const r = await whole("/api/join/open", addr, room ? { room: engineBody(room) } : {});
    if (r.state && pending && pendingRoom === pending) {
      pendingRoom = null;
      // The room is open with these choices and the engine keeps them: the form starts from what
      // is kept next time (and a typed password is not held here any longer).
      useRoomDraft.getState().clear(addr);
      // Chat and voice modes have their own route (join_comms).
      if (room && (room.chat || room.voice || room.start_muted !== undefined)) {
        await roomApi.comms(addr, { chat: room.chat, voice: room.voice, start_muted: room.start_muted });
      }
    }
    return r;
  },
  close: (addr: string) => whole("/api/join/close", addr),
  /** Starts the host's stream again engine-side, exactly as the last session there (POST
   *  /api/join/restart, 13.1.13); a page attaches to it. A refusal says why: `too_many`,
   *  `running`, `no_start` / `no_keys` (the page starts it itself then), `engine` (an older engine
   *  or no answer). */
  restart: async (addr: string): Promise<{ error: string | null }> => {
    try {
      const r = await request("/api/join/restart", { addr });
      return { error: r.ok ? null : errorOf(r.json) };
    } catch {
      return { error: "engine" };
    }
  },
  /** The open invite (a new one when there is none or it expired); `renew` makes a new one
   *  even then, and the old link and code stop working (#657: without `new` the engine hands
   *  back the same invite, so "New link" changed nothing). */
  invite: (addr: string, renew = false) => change("/api/join/invite", addr, inviteBody(renew)),
  /** The invite with its internet link (`invite.internet.url`): friends anywhere join peer to
   *  peer. A refusal says why: `internet_off` (off in the settings), `hub_url` (no usable hub
   *  address), `closed`… An engine from before internet invites ignores `internet`: the state
   *  then has no `invite.internet`. */
  inviteInternet: (addr: string, renew = false) => changeOrWhy("/api/join/invite", addr, inviteBody(renew, true)),
  /** The one link (`invite.share`): the internet invite when Invites work says Anywhere and it
   *  can be made, else the home network's; never refused for that. An engine from before it
   *  answers the home network's invite (no `share`). */
  inviteShare: async (addr: string, renew = false): Promise<JoinHostState | null> => {
    const s = await change("/api/join/invite", addr, inviteBody(renew, false, true));
    // An engine from before the one link (12.0) ignores `share`: its internet link, as its Internet
    // choice made it (the home network's invite stays when that is refused).
    if (s?.invite && !s.invite.share && s.settings.internetInvites && !s.invite.internet) {
      const r = await changeOrWhy("/api/join/invite", addr, inviteBody(false, true));
      return r.state ?? s;
    }
    return s;
  },
  decide: (addr: string, id: number, allow: boolean) => change("/api/join/decide", addr, { id, allow }),
  kick: (addr: string, player: number) => change("/api/join/kick", addr, { player }),
  /** "Play as me": a new private link for the host's own device (POST /api/join/owner); the old
   *  one and whoever is on it end. A refusal says why (`closed`, `engine`: an older engine). */
  ownerLink: (addr: string) => changeOrWhy("/api/join/owner", addr, {}),
  /** Ends the "Play as me" link (POST /api/join/owner/end): the device on it is out. */
  ownerEnd: (addr: string) => changeOrWhy("/api/join/owner/end", addr, {}),
  /** Gives one player a PS5 user (POST /api/join/assign); a refusal says why (`signed_out`,
   *  `host_user`, `host_unknown`, `in_use`, `not_waiting`, `no_guest`). */
  assign: (addr: string, id: number, user: number) => changeOrWhy("/api/join/assign", addr, { id, user }),
  /** Takes one player's controller back (POST /api/join/take_back): they stay and can watch. */
  takeBack: (addr: string, id: number) => changeOrWhy("/api/join/take_back", addr, { id }),
  /** Gives it back (POST /api/join/give_back): the PS5's picker shows again, or they are seated in
   *  their user. */
  giveBack: (addr: string, id: number) => changeOrWhy("/api/join/give_back", addr, { id }),
  /** Every player's controller back (POST /api/join/take_back_all). */
  takeBackAll: (addr: string) => changeOrWhy("/api/join/take_back_all", addr, {}),
  /** Another turn on the PS5's picker for a player whose turn ran out (POST /api/join/retry_pick). */
  retryPick: (addr: string, id: number) => changeOrWhy("/api/join/retry_pick", addr, { id }),
  /** The host's own user (Player 1), before the room opens (POST /api/join/host_user); 409
   *  `open` while a room is open. */
  hostUser: async (addr: string, user: number): Promise<{ error: string | null }> => {
    try {
      const r = await request("/api/join/host_user", { addr, user });
      return { error: r.ok ? null : errorOf(r.json) };
    } catch {
      return { error: "engine" };
    }
  },
  settings: (addr: string, s: { block_system_buttons?: boolean; max_players?: number; stream_seat?: boolean }) =>
    change("/api/join/settings", addr, s),
  /** Internet invite settings; a refusal says which (`hub_url`, `stun`). */
  netSettings: (addr: string, s: NetSettingsBody) => changeOrWhy("/api/join/settings", addr, s),
  /** The PS5's signed-in users, the players' users and the host's own; null when the engine or
   *  the console didn't answer (or an engine from before it). Asking also tells the engine when a
   *  player's user signed out. */
  profiles: async (addr: string): Promise<ProfilesState | null> => {
    try {
      const r = await request(`/api/join/profiles?addr=${encodeURIComponent(addr)}`);
      return r.ok ? readProfiles(r.json) : null;
    } catch {
      return null;
    }
  },
};

/** How often, and for how long, the panel asks again while the host's stream is starting. */
export const OPEN_RETRY_MS = 2000;
export const OPEN_RETRY_FOR_MS = 90_000;

/** Opens Play Together for the panel. While the host's stream is not up yet the engine answers
 *  `not_playing`: after "Lower to" restarts the stream at a new bitrate, the panel shows again with
 *  the new session's first try, seconds before the PS5 lets go of the old one (#720: it said "Play
 *  Together could not start" and stayed so while friends could come back). So that answer is asked
 *  again every `everyMs` for up to `forMs`, while `alive()`; null when the panel went away. */
export async function openWhenPlaying(
  addr: string,
  alive: () => boolean,
  everyMs = OPEN_RETRY_MS,
  forMs = OPEN_RETRY_FOR_MS,
  wait: (ms: number) => Promise<void> = (ms) => new Promise((r) => setTimeout(r, ms)),
): Promise<JoinReply | null> {
  for (let waited = 0; ; waited += everyMs) {
    const reply = await joinApi.open(addr);
    if (!alive()) return null;
    if (reply.error !== "not_playing" || waited + everyMs > forMs) return reply;
    await wait(everyMs);
    if (!alive()) return null;
  }
}

/** `openWhenPlaying` for as long as the panel shows: `not_playing` is never the last word. The
 *  panel is only up while this device shows a stream, so once that time is over the refusal is
 *  told (`onRefused`, with what the engine found) and asking goes on: when the session does come
 *  up the panel opens by itself. It used to stay on "Play Together could not start (not_playing)"
 *  over a running picture until it was closed and opened again. Any other refusal is told and ends
 *  it. The opened state, or null (refused, or the panel went away). */
export async function openUntilPlaying(
  addr: string,
  alive: () => boolean,
  onRefused: (reply: { error: string; found?: string }) => void,
  everyMs = OPEN_RETRY_MS,
  forMs = OPEN_RETRY_FOR_MS,
  wait: (ms: number) => Promise<void> = (ms) => new Promise((r) => setTimeout(r, ms)),
): Promise<JoinHostState | null> {
  for (;;) {
    const reply = await openWhenPlaying(addr, alive, everyMs, forMs, wait);
    if (!reply) return null;
    if (reply.state) return reply.state;
    onRefused(reply);
    if (reply.error !== "not_playing") return null;
    await wait(everyMs);
    if (!alive()) return null;
  }
}

/** Opens the room (asked again while the stream comes up, `openUntilPlaying`) and makes its invite
 *  when it has none: the one link when invites work anywhere, else the home network's. What the
 *  room panel does when it shows, and "Restart with the same settings" after a stream ended (the
 *  engine keeps the room's settings and its code). The state, or null (refused, or gone). */
export async function openRoomWithInvite(
  addr: string,
  alive: () => boolean,
  onRefused: (reply: { error: string; found?: string }) => void = () => {},
): Promise<JoinHostState | null> {
  const opened = await openUntilPlaying(addr, alive, onRefused);
  if (!alive() || !opened) return null;
  const net = opened.settings.internetInvites !== null && opened.settings.invites !== "wifi";
  if (net ? !opened.invite?.internet : !opened.invite) {
    const s = net ? await joinApi.inviteShare(addr) : await joinApi.invite(addr);
    if (s) return s;
  }
  return opened;
}

/** The engine's Play Together state for a console: every second while it is open (the delays
 *  and asks are live), every 4 s otherwise. */
export function useJoinHost(on: boolean, addr: string | null): [JoinHostState, (s: JoinHostState) => void] {
  const [state, setState] = useState<JoinHostState>(EMPTY_JOIN);
  useEffect(() => {
    if (!on || !addr) {
      setState(EMPTY_JOIN);
      return;
    }
    let alive = true;
    let timer = 0;
    const read = async () => {
      const s = await joinApi.read(addr);
      if (!alive) return;
      if (s) setState(s);
      timer = window.setTimeout(() => void read(), s?.open ? 1000 : 4000);
    };
    void read();
    return () => {
      alive = false;
      window.clearTimeout(timer);
    };
  }, [on, addr]);
  return [state, setState];
}
