// PS5Upload Play - the ways to one engine, from what discovery found (docs/ROUTES.md).
// SPDX-License-Identifier: GPL-3.0-or-later
#pragma once
#include "../core/friends.hpp"
#include "../core/invite.hpp"
#include "../net/net.hpp"
#include "../net/route.hpp"

namespace play
{
// This build has the app's own WebRTC way across the internet (rtc/; the PS4 build has none: its
// internet rooms go through this home's PS5Upload, the bridge, or a way the host's "ok" names).
#ifdef PLAY_PS4
constexpr bool kHasWebRtc = false;
#else
constexpr bool kHasWebRtc = true;
#endif

// Every address discovery found for the engine the person picked (the same engine id, or the
// same name when an answer has no id: the helper's mesh says no id), each as a way: a Tailscale
// one through the helper's forward, the rest dialled directly. The picked address itself too
// (a remembered or typed one), unless it is the helper's forward on 127.0.0.1. Returns how many.
// `id_only`: for a join that carries a friend pass, an invite's key, a resume token or a
// password. A discovery answer is plain UDP that any device on the network can send with any
// name, so such a join takes an answer only when its engine id is the one kept with the secret;
// with no id known (or none in the answer) nothing found is added and the join keeps to the
// address it was handed.
int route_candidates(const net::Answer *found, int n_found, const char *picked_name, const char *picked_id,
                     const char *picked_addr, std::uint16_t picked_port, route::Candidate *out, int cap,
                     bool id_only = false) noexcept;

// An internet invite (room + the host engine's certificate), or a Play Room's lobby (`lobby`: no
// certificate, the host's "ok" names it), joined by this app itself over the hub (Way::rtc,
// app/guest_rtc.cpp). Used when no direct way answers, before the bridge.
bool route_rtc(const char *room, const char *fp, bool lobby, route::Candidate &out) noexcept;

// A Play Room's lobby knocked on through the hub with no peer to peer channel of this app's own
// (Candidate::knock_only): for a build without WebRTC (the PS4's), where the host's "ok" must name
// a way this console reaches directly. route_rtc is used where it can be.
bool route_knock(const char *room, route::Candidate &out) noexcept;

// The ways the host's sealed "ok" names (docs/ROOM_CODES.md), best first: `lan` ("a.b.c.d:port",
// the host's engine on its home network: only a private address) and then `ts` ("host:port",
// Tailscale: through the helper's forward). Either may be null or "". Tried before this app's own
// peer to peer way and the bridge. Returns how many went into out.
int knock_ways(const char *lan, const char *ts, route::Candidate *out, int cap) noexcept;

// An internet invite (room + the host engine's certificate) joined through this home's PS5Upload
// at bridge_addr:bridge_port (engine /api/join/bridge). For the easy-join flow, which knows the
// invite; appended after the direct ways (it is only used when none of them answers, and after
// this app's own way failed on this network's side).
bool route_bridge(const char *bridge_addr, std::uint16_t bridge_port, const char *room, const char *fp,
                  route::Candidate &out) noexcept;

// This home's PS5Upload, for the bridge: an engine discovery found on this console's own network
// (not one over Tailscale, and not the helper's forward), one that says 13.0.0 or later first.
// An older one is still given (it answers /api/join/bridge with 404, which the join says plainly).
// `name` (optional): what it calls itself on the network (its address when it says no name).
// False: none on this network.
bool own_engine(const net::Answer *found, int n_found, char *addr, std::size_t cap, std::uint16_t *port,
                char *name = nullptr, std::size_t name_cap = 0) noexcept;

// The ways for a join the app was handed (an invite from the phone or a host, or Play again with a
// remembered host; docs/ROUTES.md §6), appended to out[n..cap): the host's own address when there
// is one (`addr` empty: none; `tailnet`: through the helper's forward; `path`: its guest socket
// under a prefix), then, when the join has an internet invite's room and certificate, this app's
// own way across the internet and the bridge through this home's PS5Upload (own_addr, when there
// is one). Those come last: they are used only when nothing direct answers. Returns the new count.
int handed_ways(const char *addr, std::uint16_t port, bool tailnet, const char *path, const char *room,
                const char *fp, const char *own_addr, std::uint16_t own_port, route::Candidate *out, int n,
                int cap) noexcept;

// An invite handed over (the phone, a host's push): its direct route (the waiting room kept the one
// that answered), then for an internet invite this app's own way, and the bridge when own_addr is
// set. 0: it can't be played from here (no direct route and not an internet invite).
int invite_ways(const invite::Invite &inv, const char *own_addr, std::uint16_t own_port, route::Candidate *out,
                int cap) noexcept;

// Play again with a remembered host: its address (direct false: it doesn't answer, e.g. Tailscale
// is off), then its last internet invite: this app's own way, and the bridge when own_addr is set.
int again_ways(const Friend &f, bool direct, const char *own_addr, std::uint16_t own_port, route::Candidate *out,
               int cap) noexcept;
} // namespace play
