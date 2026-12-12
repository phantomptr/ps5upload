// Play Rooms over the internet: how reachable a side is, and why a connection could not be made.
//
// The engine's connection check (GET /api/join/netcheck, join_net/netcheck.rs) gives a host or an
// app guest one word for its network: open (a port is open to the internet), moderate (hole
// punching works with most people), strict (the router changes the address or port per
// destination: only someone with an open side gets through), or unknown. A room's card carries
// the host's as one letter (`net`), and so do the offer and the answer.
//
// When ICE ends without a working pair, both ends work out why from the kinds of candidates each
// side had and each side's word: the same table as the engine's `why_failed`. Only counts and
// words are kept, never an address.

import type { NetWhy } from "../joinProtocol";

export type NetTier = "open" | "moderate" | "strict" | "unknown";

/** The one letter a card, an offer and an answer carry (`o`, `m`, `s`); anything else: unknown. */
export function tierFromLetter(v: unknown): NetTier {
  return v === "o" ? "open" : v === "m" ? "moderate" : v === "s" ? "strict" : "unknown";
}

export function tierLetter(t: NetTier): "o" | "m" | "s" | null {
  return t === "open" ? "o" : t === "moderate" ? "m" : t === "strict" ? "s" : null;
}

export function readTierWord(v: unknown): NetTier {
  return v === "open" || v === "moderate" || v === "strict" ? v : "unknown";
}

/** Why no pair worked (engine: netcheck.rs `why_failed`). */
export type NetReason =
  | "guest_udp"
  | "host_udp"
  | "both_strict"
  | "host_firewall"
  | "guest_firewall"
  | "host_strict"
  | "guest_strict"
  | "unknown";

const REASONS: readonly NetReason[] = [
  "guest_udp",
  "host_udp",
  "both_strict",
  "host_firewall",
  "guest_firewall",
  "host_strict",
  "guest_strict",
  "unknown",
];

/** A reason word from the engine (a peer's `reason`, the bridge's); anything else: null. */
export function readReason(v: unknown): NetReason | null {
  return typeof v === "string" && (REASONS as readonly string[]).includes(v) ? (v as NetReason) : null;
}

/** How many candidates of each kind a side had. */
export interface CandKinds {
  /** Own addresses: on the home network, public IPv4, public IPv6, a tailnet. */
  lan: number;
  pub4: number;
  v6: number;
  tail: number;
  /** Outside addresses a STUN server saw, by family. */
  stun4: number;
  stun6: number;
  /** Hidden behind a name (a browser's `.local`), and anything else. */
  hidden: number;
  other: number;
}

export function noKinds(): CandKinds {
  return { lan: 0, pub4: 0, v6: 0, tail: 0, stun4: 0, stun6: 0, hidden: 0, other: 0 };
}

/** Which network an address is on: "lan", "tail" or "public" (engine: rtc.rs `reach_rank`). */
function reach(addr: string): "lan" | "tail" | "public" {
  const a = addr.toLowerCase();
  if (a.includes(":")) {
    if (a.startsWith("fd7a:115c:a1e0:")) return "tail";
    const first = parseInt(a.split(":")[0] || "0", 16);
    if ((first & 0xfe00) === 0xfc00 || (first & 0xffc0) === 0xfe80 || a === "::1") return "lan";
    return "public";
  }
  const o = a.split(".").map(Number);
  if (o.length !== 4 || o.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return "public";
  if (o[0] === 10 || o[0] === 127 || (o[0] === 172 && o[1] >= 16 && o[1] < 32) || (o[0] === 192 && o[1] === 168) || (o[0] === 169 && o[1] === 254)) {
    return "lan";
  }
  if (o[0] === 100 && o[1] >= 64 && o[1] < 128) return "tail";
  return "public";
}

/** Counts one candidate line (`candidate:…` or `a=candidate:…`). TCP ones are not counted: the
 *  engine has no TCP. */
export function noteCandidate(k: CandKinds, line: string): void {
  // candidate:<foundation> <component> <transport> <priority> <address> <port> typ <type> ...
  const f = line.trim().replace(/^a=/, "").split(/\s+/);
  if (!f[0]?.startsWith("candidate:") || f.length < 8 || f[6] !== "typ") return;
  if (f[2].toLowerCase() !== "udp") return;
  const addr = f[4];
  const v6 = addr.includes(":");
  if (addr.toLowerCase().endsWith(".local")) k.hidden++;
  else if (f[7] === "host") {
    const r = reach(addr);
    if (r === "tail") k.tail++;
    else if (r === "lan") k.lan++;
    else if (v6) k.v6++;
    else k.pub4++;
  } else if (f[7] === "srflx" || f[7] === "prflx") {
    if (v6) k.stun6++;
    else k.stun4++;
  } else k.other++;
}

/** Every candidate line of an offer or an answer. */
export function kindsOfSdp(sdp: string): CandKinds {
  const k = noKinds();
  for (const l of sdp.split(/\r?\n/)) if (l.startsWith("a=candidate:")) noteCandidate(k, l);
  return k;
}

/** The side has an address someone on another network could send to. */
export function hasOutside(k: CandKinds): boolean {
  return k.pub4 + k.v6 + k.stun4 + k.stun6 > 0;
}

/** The side gave any candidate at all (one that gave none says nothing about its network). */
export function hasAny(k: CandKinds): boolean {
  return hasOutside(k) || k.lan + k.tail + k.hidden + k.other > 0;
}

/** This side of a connection that could not be made, with its word for its network. */
export function sideOf(k: CandKinds, tier: NetTier): NetSide {
  return { tier, outside: hasOutside(k), seen: hasAny(k) };
}

/** `lan:2 v6:1 stun4:1` (only what there is; `none` for nothing). No address is in it. */
export function kindWords(k: CandKinds): string {
  const parts = (["lan", "pub4", "v6", "tail", "stun4", "stun6", "hidden", "other"] as const).filter((n) => k[n] > 0).map((n) => `${n}:${k[n]}`);
  return parts.length ? parts.join(" ") : "none";
}

export interface NetSide {
  tier: NetTier;
  outside: boolean;
  /** Its candidates were seen at all. */
  seen: boolean;
}

/** Why ICE ended without a working pair. `heard`: the host saw the guest's packets arrive (only
 *  the host knows; null elsewhere). */
export function whyFailed(host: NetSide, guest: NetSide, heard: boolean | null = null): NetReason {
  if (!guest.seen || !host.seen) return "unknown";
  if (!guest.outside) return "guest_udp";
  if (!host.outside) return "host_udp";
  if (host.tier === "strict" && guest.tier === "strict") return "both_strict";
  if (host.tier === "open" && heard !== true) return "host_firewall";
  if (guest.tier === "open" && host.tier !== "open") return "guest_firewall";
  if (host.tier === "strict") return "host_strict";
  if (guest.tier === "strict") return "guest_strict";
  return "unknown";
}

/** The close a transport ends with for a reason: `no_direct` when it is not known. */
export function noDirectWhy(r: NetReason): NetWhy {
  return r === "unknown" ? "no_direct" : (`nd_${r}` as NetWhy);
}

// ── The connection check's report ───────────────────────────────────────────────────────────────

export interface NetCheck {
  tier: NetTier;
  /** How the side is open: `mapped` (the router holds a port now), `router` (it will open one
   *  when a room opens), `direct` (a public address), `forwarded` (a forwarded port answered). */
  openBy: "mapped" | "router" | "direct" | "forwarded" | null;
  /** How much the test servers could tell. */
  tell: "full" | "one_server" | "no_answer";
  router: { asked: boolean; answered: boolean; mapped: boolean; shared: boolean };
  ipv6: { address: boolean; works: boolean | null };
  firewall: { state: "allowed" | "blocked" | "no_rule" | "off" | "unknown"; program: string };
  port: { wanted: number; local: number; taken: boolean };
  /** The engine runs in Docker Desktop's virtual machine (Mac, Windows), which can't open a port
   *  on the home router; false from an engine before it. */
  dockerDesktop: boolean;
  ageS: number;
}

const obj = (v: unknown): Record<string, unknown> => (v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {});
const num = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) ? v : 0);

/** The engine's report (`GET /api/join/netcheck`); null before the first check, from an engine
 *  without one, or for anything that is not a report. */
export function readNetCheck(v: unknown): NetCheck | null {
  const o = obj(v);
  if (o.ran !== true || typeof o.tier !== "string") return null;
  const r = obj(o.router);
  const six = obj(o.ipv6);
  const fw = obj(o.firewall);
  const p = obj(o.port);
  const by = o.open_by;
  const st = fw.state;
  return {
    tier: readTierWord(o.tier),
    openBy: by === "mapped" || by === "router" || by === "direct" || by === "forwarded" ? by : null,
    tell: o.tell === "full" || o.tell === "one_server" ? o.tell : "no_answer",
    router: { asked: r.asked === true, answered: r.upnp === true || r.pmp === true, mapped: r.mapped === true, shared: r.shared === true },
    ipv6: { address: six.address === true, works: typeof six.works === "boolean" ? six.works : null },
    firewall: {
      state: st === "allowed" || st === "blocked" || st === "no_rule" || st === "off" ? st : "unknown",
      program: typeof fw.program === "string" ? fw.program.slice(0, 80) : "",
    },
    port: { wanted: num(p.wanted), local: num(p.local), taken: p.taken === true },
    dockerDesktop: o.docker_desktop === true,
    ageS: num(o.age_s),
  };
}

/** The UDP port to forward: the one in use, else the one in the settings; null when neither. */
export function forwardPort(c: NetCheck): number | null {
  return c.port.local || c.port.wanted || null;
}
