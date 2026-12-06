// PS5Upload Play - the ways to one engine (route_pick.hpp).
// SPDX-License-Identifier: GPL-3.0-or-later
#include "route_pick.hpp"

#include "../core/proto.hpp"
#include "../core/settings.hpp"

#include <cstdio>
#include <cstring>

namespace play
{
namespace
{
bool same_engine(const net::Answer &a, const char *name, const char *id, bool id_only) noexcept
{
    if (id && id[0] && a.info.id[0])
        return !std::strcmp(a.info.id, id);
    if (id_only)
        return false; // a name is anyone's to say
    return name && name[0] && !std::strcmp(a.info.name, name);
}

bool listed(const route::Candidate *out, int n, const char *addr, std::uint16_t port) noexcept
{
    for (int i = 0; i < n; ++i)
        if (out[i].port == port && !std::strcmp(out[i].addr, addr))
            return true;
    return false;
}

// The bridge is in engines from 13.0.0 (/api/join/bridge).
constexpr std::uint32_t kBridgeVersion = 13000000;
} // namespace

int route_candidates(const net::Answer *found, int n_found, const char *picked_name, const char *picked_id,
                     const char *picked_addr, std::uint16_t picked_port, route::Candidate *out, int cap,
                     bool id_only) noexcept
{
    int n = 0;
    // Nothing picked but a name (no engine id, no address: a room joined from the hub with no way
    // of its own): a name is anyone's to say on the network, so no engine is taken by it.
    if ((!picked_id || !*picked_id) && (!picked_addr || !*picked_addr))
        return 0;
    for (int i = 0; i < n_found && n < cap; ++i)
    {
        if (!same_engine(found[i], picked_name, picked_id, id_only))
            continue;
        route::Candidate c;
        net::ip_text(found[i].ip_be, c.addr);
        c.port = found[i].info.port;
        if (found[i].tailnet)
        {
            c.kind = route::Kind::tailscale;
            c.way = route::Way::helper;
        }
        else
        {
            c.kind = route::kind_of_addr(c.addr);
            c.way = route::Way::direct;
        }
        if (!listed(out, n, c.addr, c.port))
            out[n++] = c;
    }
    const bool forward = picked_addr && !std::strcmp(picked_addr, "127.0.0.1") && n > 0;
    if (picked_addr && picked_addr[0] && !forward && n < cap && !listed(out, n, picked_addr, picked_port))
    {
        route::Candidate c;
        std::snprintf(c.addr, sizeof c.addr, "%s", picked_addr);
        c.port = picked_port;
        c.kind = route::kind_of_addr(picked_addr);
        out[n++] = c;
    }
    return n;
}

bool route_rtc(const char *room, const char *fp, bool lobby, route::Candidate &out) noexcept
{
    if (!kHasWebRtc || !room || std::strlen(room) != 22 || (!lobby && (!fp || !fp[0])) ||
        (fp && std::strlen(fp) >= sizeof out.fp))
        return false;
#ifdef PLAY_PS4
    // No WebRTC library for the PS4 (rtc/ is a Rust staticlib built for the PS5 only): the
    // engine's bridge is the internet way there (src/ps4/rtc_off.c stands in at link time).
    return false;
#endif
    out = route::Candidate{};
    out.kind = route::Kind::internet;
    out.way = route::Way::rtc;
    out.lobby = lobby;
    std::snprintf(out.room, sizeof out.room, "%s", room);
    std::snprintf(out.fp, sizeof out.fp, "%s", fp ? fp : "");
    return true;
}

bool route_knock(const char *room, route::Candidate &out) noexcept
{
    if (!route_rtc(room, "", true, out))
    {
        // (a build where route_rtc offers no WebRTC way: the same lobby, knocked on only)
        if (!room || std::strlen(room) != 22)
            return false;
        out = route::Candidate{};
        out.kind = route::Kind::internet;
        out.way = route::Way::rtc;
        out.lobby = true;
        std::snprintf(out.room, sizeof out.room, "%s", room);
    }
    out.knock_only = true;
    return true;
}

int knock_ways(const char *lan, const char *ts, route::Candidate *out, int cap) noexcept
{
    int n = 0;
    char a[64];
    std::uint16_t port = 0;
    bool tailnet = false;
    // the home network's: a private IPv4 address that is not Tailscale's, with its port
    if (lan && *lan && n < cap && std::strchr(lan, ':') && split_address(lan, a, sizeof a, &port, 0) && port &&
        invite::private_v4(a, &tailnet) && !tailnet)
    {
        route::Candidate &c = out[n++];
        c = route::Candidate{};
        c.kind = route::Kind::lan;
        c.way = route::Way::direct;
        std::snprintf(c.addr, sizeof c.addr, "%s", a);
        c.port = port;
    }
    // Tailscale: a 100.64/10 address or a name (MagicDNS), through the helper's forward
    if (ts && *ts && n < cap && std::strchr(ts, ':') && split_address(ts, a, sizeof a, &port, 0) && port)
    {
        // (an address that is not Tailscale's, private or public, is no Tailscale way; a name has a
        // letter in it, so a public dotted address is not taken for one)
        const bool v4 = invite::private_v4(a, &tailnet);
        bool letter = false, name = !v4;
        for (const char *p = a; name && *p; ++p)
        {
            const bool alpha = (*p >= 'a' && *p <= 'z') || (*p >= 'A' && *p <= 'Z');
            letter = letter || alpha;
            name = alpha || (*p >= '0' && *p <= '9') || *p == '-' || *p == '.';
        }
        if ((v4 && tailnet) || (name && letter && std::strchr(a, '.')))
        {
            route::Candidate &c = out[n++];
            c = route::Candidate{};
            c.kind = route::Kind::tailscale;
            c.way = route::Way::helper;
            std::snprintf(c.addr, sizeof c.addr, "%s", a);
            c.port = port;
        }
    }
    return n;
}

bool route_bridge(const char *bridge_addr, std::uint16_t bridge_port, const char *room, const char *fp,
                  route::Candidate &out) noexcept
{
    if (!bridge_addr || !bridge_addr[0] || !room || std::strlen(room) != 22 || !fp || !fp[0] ||
        std::strlen(fp) >= sizeof out.fp)
        return false;
    out = route::Candidate{};
    out.kind = route::Kind::internet;
    out.way = route::Way::bridge;
    std::snprintf(out.addr, sizeof out.addr, "%s", bridge_addr);
    out.port = bridge_port;
    std::snprintf(out.room, sizeof out.room, "%s", room);
    std::snprintf(out.fp, sizeof out.fp, "%s", fp);
    return true;
}

bool own_engine(const net::Answer *found, int n_found, char *addr, std::size_t cap, std::uint16_t *port, char *name,
                std::size_t name_cap) noexcept
{
    int best = -1;
    std::uint32_t best_v = 0;
    for (int i = 0; i < n_found; ++i)
    {
        if (found[i].tailnet || !found[i].info.port)
            continue;
        char ip[16];
        net::ip_text(found[i].ip_be, ip);
#ifndef PLAY_TEST_LOOPBACK // play-cli's end-to-end test: the stand-in engine is on this computer
        if (!std::strncmp(ip, "127.", 4))
            continue; // the helper's forward is a way to someone else's engine
#endif
        const std::uint32_t v = proto::version_number(found[i].info.version);
        if (best < 0 || (v >= kBridgeVersion && best_v < kBridgeVersion))
            best = i, best_v = v;
    }
    if (best < 0)
        return false;
    char ip[16];
    net::ip_text(found[best].ip_be, ip);
    std::snprintf(addr, cap, "%s", ip);
    *port = found[best].info.port;
    if (name && name_cap)
        std::snprintf(name, name_cap, "%s", found[best].info.name[0] ? found[best].info.name : ip);
    return true;
}

int handed_ways(const char *addr, std::uint16_t port, bool tailnet, const char *path, const char *room,
                const char *fp, const char *own_addr, std::uint16_t own_port, route::Candidate *out, int n,
                int cap) noexcept
{
    if (addr && addr[0] && n < cap && !listed(out, n, addr, port))
    {
        route::Candidate c;
        std::snprintf(c.addr, sizeof c.addr, "%s", addr);
        c.port = port;
        c.kind = tailnet ? route::Kind::tailscale : route::kind_of_addr(addr);
        c.way = tailnet ? route::Way::helper : route::Way::direct;
        std::snprintf(c.path, sizeof c.path, "%s", path ? path : "");
        out[n++] = c;
    }
    route::Candidate b;
    if (n < cap && room && room[0] && route_rtc(room, fp, false, b))
        out[n++] = b;
    if (n < cap && room && room[0] && route_bridge(own_addr, own_port, room, fp, b))
        out[n++] = b;
    return n;
}

int invite_ways(const invite::Invite &inv, const char *own_addr, std::uint16_t own_port, route::Candidate *out,
                int cap) noexcept
{
    int n = 0;
    if (inv.n_routes)
    {
        const invite::Route &r = inv.routes[0];
        n = handed_ways(r.addr, r.port, r.tailnet, r.path, nullptr, nullptr, nullptr, 0, out, n, cap);
    }
    return handed_ways(nullptr, 0, false, nullptr, inv.room, inv.fp, own_addr, own_port, out, n, cap);
}

int again_ways(const Friend &f, bool direct, const char *own_addr, std::uint16_t own_port, route::Candidate *out,
               int cap) noexcept
{
    const int n = direct ? handed_ways(f.addr, f.port, f.tailnet, f.path, nullptr, nullptr, nullptr, 0, out, 0, cap) : 0;
    return f.key[0] ? handed_ways(nullptr, 0, false, nullptr, f.room, f.fp, own_addr, own_port, out, n, cap) : n;
}
} // namespace play
