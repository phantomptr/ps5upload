// Why a PS5 doesn't answer, as one cause and what to do about it. The Check button gathers what
// can be known (does the system block the app, is the PS5 elsewhere on the network, does a VPN
// carry the connection, is its address on another network at all); this picks the one that
// explains it. Only what was found out is said: with nothing found, that is the answer.

import type { LookOutcome } from "../state/movedConsole";

/** This computer's way to an address (`GET /api/net/way`). */
export interface WayFacts {
  /** The VPN or tunnel the connection would go through. */
  vpn: string | null;
  /** Whether the address is on one of this computer's own networks; null when that says nothing
   *  (a name, a Tailscale or internet address, an engine in a container). */
  same_network: boolean | null;
  /** This computer's own address on the way there. */
  own: string | null;
}

export type WhyUnreachable =
  | { cause: "blocked" }
  | { cause: "moved" }
  | { cause: "asleep" }
  | { cause: "no_loader" }
  | { cause: "vpn"; name: string }
  | { cause: "other_network"; own: string }
  | { cause: "not_found" };

export function whyUnreachable(f: {
  /** The system is known (or very likely) to keep the app off the local network. */
  blocked: boolean;
  /** What looking for the PS5 on the network found; null when it couldn't look. */
  look: LookOutcome | null;
  way: WayFacts | null;
}): WhyUnreachable {
  // The PS5 itself answered the search: nothing about the network is in the way.
  if (f.look === "found") return { cause: "moved" };
  if (f.look === "asleep") return { cause: "asleep" };
  if (f.look === "on") return { cause: "no_loader" };
  if (f.blocked) return { cause: "blocked" };
  if (f.way?.vpn) return { cause: "vpn", name: f.way.vpn };
  if (f.way?.same_network === false && f.way.own) return { cause: "other_network", own: f.way.own };
  return { cause: "not_found" };
}
