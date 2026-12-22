// PS5Upload Play - this app's own way across the internet (docs/ROUTES.md "Internet, from this
// PS5"): it joins the host's room on the hub itself, knocks when the room is a lobby (Rooms,
// Friends), makes the WebRTC offer, checks the host engine's certificate in the answer against the
// invite's (or the one the host's "ok" names, as the engine's bridge does), trickles what STUN
// finds, and leaves the hub the moment the channel opens. The channel (net/rtc.hpp) is then the
// guest socket. The hub carries the introduction only: no relay, no media.
// SPDX-License-Identifier: GPL-3.0-or-later
#include "../core/json.hpp"
#include "../net/hub.hpp"
#include "../net/rtc.hpp"
#include "../net/seal.hpp"
#include "guest.hpp"
#include "log.hpp"

#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <new>

namespace play
{
namespace
{
// The hub's part and ICE together, from the hub's connect to the open channel (the engine's
// bridge and the guest page give ICE 15 s too).
constexpr std::uint64_t kTryUs = 15000000;
// The host deciding on a knock: up to the ask's 90 s (the bridge's KNOCK_WAIT).
constexpr std::uint64_t kKnockUs = 95000000;
// The hub's connect (TLS included).
constexpr unsigned kHubOpenMs = 6000;
// This side's candidates trickled through the hub at most (each is a signal the hub counts).
constexpr int kTrickleMax = 10;
// The host's candidates held until its answer, at most.
constexpr int kEarlyMax = 16;
// The open's ping: its answer waited for this long at most.
constexpr std::uint64_t kRttWaitUs = 1000000;

struct HubSend
{
    net::HubLink *hub;
};

bool hub_signal(void *arg, const char *data_json) noexcept
{
    auto *h = static_cast<HubSend *>(arg);
    const std::size_t n = std::strlen(data_json) + 64;
    char *m = static_cast<char *>(std::malloc(n));
    if (!m)
        return false;
    std::snprintf(m, n, "{\"v\":1,\"t\":\"signal\",\"to\":\"host\",\"data\":%s}", data_json);
    const bool ok = h->hub->send_json(m);
    std::free(m);
    return ok;
}

// {"type":"candidate","candidate":"<line>","sdpMid":"<mid>","sdpMLineIndex":0}
bool signal_candidate(HubSend &h, const char *line, const char *mid) noexcept
{
    char d[400];
    json::Writer w(d, sizeof d);
    w.raw("{\"type\":\"candidate\",\"candidate\":").str(line).raw(",\"sdpMid\":").str(mid).raw(",\"sdpMLineIndex\":0}");
    return w.ok() && hub_signal(&h, d);
}
} // namespace

HubError hub_error(const char *why, bool knocking) noexcept
{
    if (!why)
        return HubError::fatal;
    if (!std::strcmp(why, "rate_limited"))
        return knocking ? HubError::retry : HubError::fatal;
    if (!std::strcmp(why, "knock_pending") || !std::strcmp(why, "not_approved"))
        return HubError::ignore;
    if (!std::strcmp(why, "knocks_off") || !std::strcmp(why, "no_lobby"))
        return HubError::not_listed;
    return HubError::fatal;
}

const char *hub_fail_why(const char *why) noexcept
{
    if (why && !std::strcmp(why, "no_room"))
        return "no_room";
    if (why && !std::strcmp(why, "room_full"))
        return "room_full";
    // 13.1.10: this network already holds its share of the room's places
    if (why && !std::strcmp(why, "too_many_seats"))
        return "too_many_seats";
    return "hub";
}

void read_knock_no(const json::Doc &d, int obj, char *why, std::size_t why_cap, int *tries_left, char *suggest,
                   std::size_t suggest_cap) noexcept
{
    why[0] = 0;
    d.str(d.get(obj, "why"), why, why_cap);
    // the engine's `tries_left` (a wrong password); `left` from older answers
    int left = d.get(obj, "tries_left");
    if (left < 0 || d.is_null(left))
        left = d.get(obj, "left");
    *tries_left = left >= 0 && !d.is_null(left) ? static_cast<int>(d.integer(left)) : -1;
    // the name is taken: the name the engine offers instead, for the name-taken screen
    if (!std::strcmp(why, "name_taken"))
        d.str(d.get(obj, "suggest"), suggest, suggest_cap);
}

void knock_object(json::Writer &w, const JoinExtras &x, const char *name, const char *version,
                  const char *resume) noexcept
{
    // A room found by its code knocks as its own kind of entry, `code` (the engine checks the
    // code, then the password and the host's say as for any knock; docs/ROOM_CODES.md).
    const bool by_code = x.room_code[0] != 0;
    w.raw("{\"via\":").str(by_code ? "code" : x.via[0] ? x.via : "rooms");
    w.raw(",\"name\":").str(name).raw(",\"device\":").str(x.device);
    // what this app can do (the host may move someone between a seat and watching only when
    // their app lists "viewers"), and the ask to watch
    w.raw(",\"proto\":2,\"caps\":[").raw(proto::kRoomFeatures).raw("]");
    if (x.viewer)
        w.raw(",\"role\":\"viewer\"");
    // Said, never the code itself: the hub forwards this part as it is. The host's engine then
    // always challenges, and the code goes only sealed, with the password (knock_answer).
    if (by_code)
        w.raw(",\"code\":true");
    // Back after a drop: the seat's token, so the host is not asked again (an engine before 13.1.10
    // does not know it and takes this as any knock).
    if (resume && resume[0])
        w.raw(",\"resume\":").str(resume);
    w.raw(",\"client\":\"ps5\",\"ver\":").str(version).raw("}");
}

void Guest::knock_json(json::Writer &w) noexcept
{
    knock_object(w, extras_, name_, version_, token_);
}

int Guest::knock_answer(const json::Doc &d, int obj, const char *gid, KnockSend send, void *arg, char *why,
                        std::size_t why_cap, bool *extend) noexcept
{
    *extend = false;
    const int k = d.get(obj, "knock");
    if (d.str_is(k, "challenge"))
    {
        // The room's password, sealed to its key with this knock's own id (seal.hpp): it never
        // reaches the hub (or a bridge) in the clear.
        d.str(d.get(obj, "c"), challenge_, sizeof challenge_);
        char pk[100] = {};
        if (d.str(d.get(obj, "pk"), pk, sizeof pk) && pk[0])
            std::snprintf(room_pk_, sizeof room_pk_, "%s", pk);
        // A room found by its code: the code sealed too, with the password when there is one
        // ("" when the room has none: the engine asks for the code alone).
        char blob[1024];
        const bool code = extras_.room_code[0] != 0;
        if ((!extras_.password[0] && !code) ||
            !seal::seal(room_pk_, challenge_, gid, extras_.password, blob, sizeof blob, extras_.room_code))
        {
            std::snprintf(why, why_cap, "%s", extras_.password[0] || code ? "seal" : "password");
            return -1;
        }
        char sm[1100];
        json::Writer sw(sm, sizeof sm);
        sw.raw("{\"knock\":\"sealed\",\"blob\":").str(blob).raw("}");
        send(arg, sm);
        return 0;
    }
    if (d.str_is(k, "wait"))
    {
        // the host is being asked: up to the ask's 90 s
        set_phase(GuestView::asking, "");
        *extend = true;
        return 0;
    }
    if (d.str_is(k, "ok"))
    {
        // Let in: seated (or watching) on the host's engine, which waits for this guest's hello
        // with the token (join.rs "knocked"). A hello without it is nobody's there.
        // Always the newest: one kept from before a drop would be refused as expired.
        char tok[80] = {};
        if (d.str(d.get(obj, "token"), tok, sizeof tok) && tok[0])
            std::snprintf(token_, sizeof token_, "%s", tok);
        return 1;
    }
    if (d.str_is(k, "no"))
    {
        char w[24] = {};
        pthread_mutex_lock(&lock_);
        read_knock_no(d, obj, w, sizeof w, &view_.tries_left, view_.suggest, sizeof view_.suggest);
        pthread_mutex_unlock(&lock_);
        // The seat is gone (the drop was too long): the next try knocks as anyone does.
        if (!std::strcmp(w, "expired"))
            token_[0] = 0;
        std::snprintf(why, why_cap, "knock_%s", w[0] ? w : "no");
        return -1;
    }
    return 0;
}

bool Guest::route_is_rtc(int way) noexcept
{
    pthread_mutex_lock(&route_lock_);
    const int i = way >= 0 ? way : sel_.active();
    const bool r = n_routes_ > 0 && i >= 0 && i < n_routes_ && sel_.at(i).way == route::Way::rtc;
    pthread_mutex_unlock(&route_lock_);
    return r;
}

int Guest::route_rtc_fallback() noexcept
{
    // The bridge meets the same room, host and password: only a way that failed on this
    // network's side (strict NAT, UDP blocked, the hub out of reach from here, an error of ours)
    // is worth the bridge.
    // (`internet_only`: a knock-only way was let in but reaches no named way: this home's
    // PS5Upload can still carry it across the internet)
    static const char *const kNetwork[] = {"no_direct", "hub",   "udp",    "offer",
                                           "peer",      "lost",  "ended",  "closed", "internet_only"};
    bool network = false;
    for (const char *w : kNetwork)
        network = network || !std::strcmp(rtc_why_, w);
    if (!network)
        return -1;
    pthread_mutex_lock(&route_lock_);
    int to = -1;
    for (int i = 0; i < n_routes_ && to < 0; ++i)
        if (sel_.at(i).way == route::Way::bridge)
            to = i;
    if (to >= 0)
        sel_.use(to, net::now_us(), "rtc_failed");
    pthread_mutex_unlock(&route_lock_);
    return to;
}

bool Guest::route_open_rtc(net::WsClient &ws, const route::Candidate &c, int way) noexcept
{
    rtc_why_[0] = 0;
    const auto fail = [&](const char *why) {
        std::snprintf(rtc_why_, sizeof rtc_why_, "%s", why);
        return false;
    };
    if (!extras_.hub[0])
        return fail("hub");
    char fp[100] = {};
    if (c.fp[0] && !net::sdp::fingerprint_norm(c.fp, fp, sizeof fp))
        return fail("mismatch"); // a link whose certificate is unreadable: nothing to check against
    if (!c.lobby && !fp[0])
        return fail("mismatch");
    char stun_names[3][80];
    const int n_stun = net::stun_servers(extras_.hub, stun_names, 3);
    const char *stun[3] = {stun_names[0], stun_names[1], stun_names[2]};
    // A knock only (Candidate::knock_only): no channel of its own; the host's "ok" must name a way
    // this console reaches directly.
    const bool peer = !c.knock_only;
    auto *ch = peer ? new (std::nothrow) net::RtcChannel(msg_cap_) : nullptr;
    auto *hub = new (std::nothrow) net::HubLink();
    constexpr std::size_t kSdp = 8192;
    char *offer = static_cast<char *>(std::malloc(kSdp));
    char *answer = static_cast<char *>(std::malloc(16 * 1024));
    char *dbuf = static_cast<char *>(std::malloc(kSdp + 256));
    const std::uint64_t t0 = net::now_us();
    bool ok = false;
    bool answered = false, offer_sent = false, knocking = c.lobby;
    bool direct = false; // let in, and the guest socket opened on a way the "ok" named
    std::uint64_t knock_again = 0; // the hub's knock limit: the knock goes again at this time
    int trickled = 0, n_early = 0;
    char early[kEarlyMax][160];
    char own_early[kTrickleMax][160];
    int n_own_early = 0;
    char mid[32] = "0";
    char gid[40] = {};
    HubSend hs{hub};
    std::uint64_t deadline = t0 + kTryUs;
    if ((peer && !ch) || !hub || !offer || !answer || !dbuf)
    {
        fail("memory");
        goto done;
    }
    if (!peer && !knocking)
    {
        fail("internet_only"); // nothing to knock on, and no channel to offer
        goto done;
    }
    if (peer)
    {
        // Each step said as it ends: when the app stops in one, the log shows which.
        log("route: the internet from this PS5: making the peer (its key and certificate)");
        if (!ch->start(stun, n_stun))
        {
            log("route: the internet from this PS5: no UDP socket (%s)", ch->error());
            fail("udp");
            goto done;
        }
        log("route: the internet from this PS5: peer ready in %llu ms",
            static_cast<unsigned long long>((net::now_us() - t0) / 1000));
        if (!ch->offer(offer, kSdp))
        {
            fail("offer");
            goto done;
        }
        net::sdp::first_mid(offer, mid, sizeof mid);
        log("route: the internet from this PS5: offer made (%zu bytes); to the hub",
            std::strlen(offer));
    }
    if (!peer)
        log("route: a knock through the hub (no peer to peer way on this console)");
    if (!hub->open(extras_.hub, kHubOpenMs))
    {
        log("route: the internet from this PS5: the hub: %s", hub->error());
        fail("hub");
        goto done;
    }
    log("route: the internet from this PS5: the hub is open after %llu ms",
        static_cast<unsigned long long>((net::now_us() - t0) / 1000));
    {
        char j[96];
        json::Writer w(j, sizeof j);
        w.raw("{\"v\":1,\"t\":\"join\",\"room\":").str(c.room).raw("}");
        hub->send_json(j);
    }
    for (;;)
    {
        if (stop_.load())
        {
            fail("stopped");
            break;
        }
        const auto st = peer ? ch->state() : net::RtcChannel::State::connecting;
        if (st == net::RtcChannel::State::open)
        {
            ok = true;
            break;
        }
        if (st != net::RtcChannel::State::connecting)
        {
            fail("no_direct");
            break;
        }
        const std::uint64_t now = net::now_us();
        if (now >= deadline)
        {
            fail(answered ? "no_direct" : "hub");
            break;
        }
        if (knock_again && now >= knock_again && knocking && hub->is_open())
        {
            knock_again = 0;
            char k[760];
            json::Writer w(k, sizeof k);
            w.raw("{\"knock\":");
            knock_json(w);
            w.raw("}");
            if (w.ok())
                hub_signal(&hs, k);
        }
        // what STUN found: trickled (held until the offer went)
        char line[160];
        while (peer && ch->next_local(line, sizeof line))
        {
            if (trickled + n_own_early >= kTrickleMax)
                continue;
            if (offer_sent)
                trickled += signal_candidate(hs, line, mid);
            else
                std::snprintf(own_early[n_own_early++], sizeof own_early[0], "%s", line);
        }
        if (!hub->is_open())
        {
            // With the host's answer in, ICE may still connect without the hub.
            if (!answered)
            {
                fail("hub");
                break;
            }
            net::sleep_ms(20);
            continue;
        }
        const auto got = hub->next(30);
        if (got == net::HubLink::Got::closed)
            continue;
        if (got != net::HubLink::Got::message)
            continue;
        json::Token tok[48];
        json::Doc d(tok, 48);
        if (!d.parse(hub->text(), hub->size()))
            continue;
        const int t = d.get(0, "t");
        const auto send_offer = [&]() {
            json::Writer w(dbuf, kSdp + 256);
            w.raw("{\"type\":\"offer\",\"sdp\":").str(offer).raw("}");
            offer_sent = w.ok() && hub_signal(&hs, dbuf);
            for (int i = 0; i < n_own_early; ++i)
                trickled += signal_candidate(hs, own_early[i], mid);
            n_own_early = 0;
        };
        const auto send_knock = [&]() {
            char k[760];
            json::Writer w(k, sizeof k);
            w.raw("{\"knock\":");
            knock_json(w);
            w.raw("}");
            if (w.ok())
                hub_signal(&hs, k);
        };
        if (d.str_is(t, "joined") && !offer_sent)
        {
            d.str(d.get(0, "gid"), gid, sizeof gid);
            if (knocking)
                send_knock();
            else
                send_offer();
            continue;
        }
        if (d.str_is(t, "closed"))
        {
            // a room from Rooms (or found by its code) that closed while knocking: the room isn't
            // open now, not an invite to ask again for
            fail(c.lobby ? "knock_closed" : "no_room");
            break;
        }
        if (d.str_is(t, "error"))
        {
            // Hub errors that leave the socket open are not the end (PROTOCOL.md Rooms › Knocks;
            // the join page's rtcTransport does the same).
            const int why = d.get(0, "why");
            const auto e = hub_error(d.str_is(why, "rate_limited") ? "rate_limited"
                                     : d.str_is(why, "knock_pending") ? "knock_pending"
                                     : d.str_is(why, "not_approved")  ? "not_approved"
                                     : d.str_is(why, "knocks_off")    ? "knocks_off"
                                     : d.str_is(why, "no_lobby")      ? "no_lobby"
                                     : d.str_is(why, "no_room")       ? "no_room"
                                     : d.str_is(why, "room_full")     ? "room_full"
                                                                      : "",
                                     knocking);
            if (e == HubError::retry)
            {
                // past the hub's knock limit: wait what it says, quietly, then knock again
                const int r = d.get(0, "retry_s");
                long s = r >= 0 && !d.is_null(r) ? static_cast<long>(d.integer(r)) : 5;
                s = s < 1 ? 1 : s > 300 ? 300 : s;
                knock_again = net::now_us() + static_cast<std::uint64_t>(s) * 1000000;
                deadline = knock_again + kKnockUs;
                log("route: the hub asks to wait %ld s before knocking again", s);
                continue;
            }
            if (e == HubError::ignore)
                continue;
            char hw[24] = {};
            d.str(why, hw, sizeof hw);
            fail(e == HubError::not_listed ? "knock_not_listed" : hub_fail_why(hw));
            break;
        }
        if (!d.str_is(t, "signal") || !d.str_is(d.get(0, "from"), "host"))
            continue;
        const int data = d.get(0, "data");
        if (knocking && d.get(data, "knock") >= 0)
        {
            bool extend = false;
            char why[24] = {};
            const int r = knock_answer(d, data, gid, hub_signal, &hs, why, sizeof why, &extend);
            if (extend)
                deadline = net::now_us() + kKnockUs + kTryUs;
            if (r < 0)
            {
                fail(why);
                break;
            }
            if (r > 0)
            {
                // Let in. The ways the host's "ok" names, best first (docs/ROOM_CODES.md): its
                // home network's address, then Tailscale; the guest socket opens there with the
                // token, and the hub is left.
                char lan[64] = {}, ts[96] = {};
                d.str(d.get(data, "lan"), lan, sizeof lan);
                d.str(d.get(data, "ts"), ts, sizeof ts);
                if ((lan[0] || ts[0]) && knock_direct(ws, lan, ts))
                {
                    direct = ok = true;
                    break;
                }
                if (!peer)
                {
                    // nothing this console reaches directly, and no way across the internet here
                    fail("internet_only");
                    break;
                }
                // let in: the certificate the host's engine names (the link has none for a lobby)
                char named[100] = {};
                if (!fp[0] && d.str(d.get(data, "fp"), named, sizeof named))
                    net::sdp::fingerprint_norm(named, fp, sizeof fp);
                knocking = false;
                deadline = net::now_us() + kTryUs;
                send_offer();
            }
            continue;
        }
        const int type = d.get(data, "type");
        if (d.str_is(type, "answer") && !answered)
        {
            // Only the host's own engine: its certificate is the one the invite (or its "ok")
            // carries. str0m then holds DTLS to that certificate.
            char got_fp[100];
            if (!d.str(d.get(data, "sdp"), answer, 16 * 1024) || !fp[0] ||
                !net::sdp::fingerprint(answer, got_fp, sizeof got_fp) || std::strcmp(got_fp, fp) != 0)
            {
                fail("mismatch");
                break;
            }
            if (!ch->accept_answer(answer))
            {
                fail("offer");
                break;
            }
            answered = true;
            log("route: the internet from this PS5: the host answered after %llu ms",
                static_cast<unsigned long long>((net::now_us() - t0) / 1000));
            for (int i = 0; i < n_early; ++i)
                ch->add_remote(early[i]);
            n_early = 0;
            continue;
        }
        if (d.str_is(type, "candidate"))
        {
            char cl[160];
            if (!d.str(d.get(data, "candidate"), cl, sizeof cl) || !net::sdp::candidate_ok(cl))
                continue;
            if (answered)
                ch->add_remote(cl);
            else if (n_early < kEarlyMax)
                std::snprintf(early[n_early++], sizeof early[0], "%s", cl);
            continue;
        }
        if (d.str_is(type, "bye"))
        {
            fail(d.str_is(d.get(data, "why"), "full") ? "room_full" : "offer");
            break;
        }
    }
done:
    // The hub is left whatever happened: nothing goes through it after this.
    if (hub && hub->is_open())
    {
        hub->send_json("{\"v\":1,\"t\":\"leave\"}");
        log("route: the internet from this PS5: the hub: %u messages (%llu bytes) out, %u (%llu bytes) in, %llu ms",
            hub->msgs_out, static_cast<unsigned long long>(hub->bytes_out), hub->msgs_in,
            static_cast<unsigned long long>(hub->bytes_in),
            static_cast<unsigned long long>((net::now_us() - t0) / 1000));
        hub->close();
    }
    delete hub;
    std::free(offer);
    std::free(answer);
    std::free(dbuf);
    if (direct)
    {
        // the guest socket is the direct one (knock_direct): no channel here
        if (ch)
            ch->close();
        delete ch;
        return true;
    }
    if (!ok)
    {
        log("route: the internet from this PS5: failed (%s) after %llu ms", rtc_why_,
            static_cast<unsigned long long>((net::now_us() - t0) / 1000));
        if (ch)
            ch->close();
        delete ch;
        return false;
    }
    // the open's ping (answered by the host's engine at once): the way's first round trip
    const std::uint64_t until = net::now_us() + kRttWaitUs;
    while (ch->rtt_ms() < 0 && net::now_us() < until && ch->state() == net::RtcChannel::State::open)
        net::sleep_ms(5);
    const int rtt = ch->rtt_ms();
    if (rtt >= 0)
    {
        pthread_mutex_lock(&route_lock_);
        sel_.meter(way).rtt(static_cast<std::uint64_t>(rtt) * 1000, net::now_us());
        pthread_mutex_unlock(&route_lock_);
    }
    log("route: the internet from this PS5: open via %s in %llu ms, round trip %d ms", ch->path(),
        static_cast<unsigned long long>((net::now_us() - t0) / 1000), rtt);
    ws.attach(ch);
    return true;
}
} // namespace play
