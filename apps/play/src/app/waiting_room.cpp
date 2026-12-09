// PS5Upload Play - the waiting room on the hub (docs/EASY_JOIN.md).
// SPDX-License-Identifier: GPL-3.0-or-later
#include "waiting_room.hpp"

#include "../core/json.hpp"
#include "../core/proto.hpp"
#include "../net/seal.hpp"
#include "../net/tls.hpp"
#include "helper.hpp"
#include "route_pick.hpp"
#include "log.hpp"

#include <cstdio>
#include <cstring>
#include <fcntl.h>
#include <unistd.h>

namespace play
{
namespace
{
// Reads the room's secret, or makes one (32 random bytes, base64url) and keeps it (0600).
bool load_secret(const char *path, char *out, std::size_t cap) noexcept
{
    char buf[64] = {};
    const int fd = path && *path ? ::open(path, O_RDONLY) : -1;
    if (fd >= 0)
    {
        const long n = ::read(fd, buf, sizeof buf - 1);
        ::close(fd);
        std::size_t len = n > 0 ? static_cast<std::size_t>(n) : 0;
        while (len && (buf[len - 1] == '\n' || buf[len - 1] == '\r'))
            --len;
        buf[len] = 0;
        if (len == 43 && len < cap)
        {
            std::memcpy(out, buf, len + 1);
            return true;
        }
    }
    std::uint8_t raw[32];
    log("room: making the room's secret");
    if (!net::secure_random(raw, sizeof raw))
    {
        log("room: no random bytes for the secret");
        return false;
    }
    log("room: secret made");
    invite::b64url(raw, sizeof raw, out, cap);
    if (path && *path)
    {
        const int w = ::open(path, O_WRONLY | O_CREAT | O_TRUNC, 0600);
        if (w >= 0)
        {
            (void)!::write(w, out, std::strlen(out));
            ::close(w);
        }
    }
    return true;
}

bool get_str(const json::Doc &d, int obj, const char *k, char *out, std::size_t cap) noexcept
{
    return d.str(d.get(obj, k), out, cap);
}
} // namespace

void WaitingRoom::init(const char *secret_path, const char *hub_url) noexcept
{
    if (run_.load())
        return; // once
    std::snprintf(url_, sizeof url_, "%s", hub_url && *hub_url ? hub_url : kHubUrl);
    if (!invite::hub_host(url_, hub_host_, sizeof hub_host_) || !load_secret(secret_path, secret_, sizeof secret_))
    {
        log("room: no waiting room (%s)", secret_[0] ? "hub url" : "no randomness");
        hub_host_[0] = 0;
        return;
    }
    invite::room_for_secret(secret_, room_);
    // A new nonce each run: only the TV in front of the person shows it.
    std::uint8_t r[12];
    if (net::secure_random(r, sizeof r))
        invite::b64url(r, sizeof r, nonce_, sizeof nonce_);
    // The console key, for this launch only: phones seal hand-offs to it (13.1.13). None: no
    // console code and no `k` in the QR (hand-offs come unsealed, as before).
    if (!seal::keygen(sk_, pk_, sizeof pk_))
    {
        pk_[0] = 0;
        log("room: no console key (no randomness); no console code");
    }
    run_ = true;
    if (pthread_create(&thread_, nullptr, main, this) != 0)
    {
        run_ = false;
        thread_ = {};
    }
}

void WaitingRoom::set_hub(const char *hub_url) noexcept
{
    char u[sizeof url_], h[sizeof hub_host_];
    std::snprintf(u, sizeof u, "%s", hub_url && *hub_url ? hub_url : kHubUrl);
    if (!invite::hub_host(u, h, sizeof h) || !std::strcmp(u, url_))
        return;
    pthread_mutex_lock(&lock_);
    std::snprintf(url_, sizeof url_, "%s", u);
    std::snprintf(hub_host_, sizeof hub_host_, "%s", h);
    pthread_mutex_unlock(&lock_);
    hub_gen_.fetch_add(1);
    log("room: the hub is now %s", h);
}

void WaitingRoom::arm() noexcept
{
    if (!room_[0])
        return;
    const std::uint64_t now = net::now_us();
    // Already open: its stretch goes on from now (the screen asks each frame while it shows, so it
    // lapses only when the app stops drawing the home screen).
    if (armed_until_.load() > now)
    {
        armed_until_ = now + kOpenForUs;
        return;
    }
    fresh_code_ = true; // opened from off: a new console code
    armed_until_ = now + kOpenForUs;
    pthread_mutex_lock(&lock_);
    view_.expired = false;
    pthread_mutex_unlock(&lock_);
}

void WaitingRoom::disarm() noexcept
{
    armed_until_ = 0;
}

void WaitingRoom::stop() noexcept
{
    disarm();
    if (run_.exchange(false) && thread_)
    {
        pthread_join(thread_, nullptr);
        thread_ = {};
    }
}

WaitingRoom::View WaitingRoom::view() noexcept
{
    pthread_mutex_lock(&lock_);
    View v = view_;
    pthread_mutex_unlock(&lock_);
    return v;
}

bool WaitingRoom::take(invite::Invite &out) noexcept
{
    pthread_mutex_lock(&lock_);
    const bool any = queued_ > 0;
    if (any)
    {
        out = queue_[0];
        for (int i = 1; i < queued_; ++i)
            queue_[i - 1] = queue_[i];
        --queued_;
    }
    pthread_mutex_unlock(&lock_);
    return any;
}

bool WaitingRoom::pick_route(invite::Invite &inv) noexcept
{
    for (int i = 0; i < inv.n_routes; ++i)
    {
        invite::Route r = inv.routes[i];
        std::snprintf(r.dial_addr, sizeof r.dial_addr, "%s", r.addr);
        r.dial_port = r.port;
        if (r.tailnet)
        {
            // Over Tailscale the app dials the helper's forward on this console.
            std::uint16_t local = 0;
            char err[32] = {};
            if (!helper::forward(r.addr, r.port, &local, err, sizeof err))
                continue;
            std::snprintf(r.dial_addr, sizeof r.dial_addr, "%s", "127.0.0.1");
            r.dial_port = local;
        }
        char body[256];
        // Any answer from an engine there will do (its guest socket refuses a plain GET at once).
        if (net::http_get(r.dial_addr, r.dial_port, r.path, body, sizeof body, 1500) > 0)
        {
            inv.routes[0] = r;
            inv.n_routes = 1;
            return true;
        }
    }
    inv.n_routes = 0;
    return false;
}

void WaitingRoom::answer(net::HubLink &l, const char *gid, bool ok, const char *why) noexcept
{
    char m[256];
    json::Writer w(m, sizeof m);
    w.raw("{\"v\":1,\"t\":\"signal\",\"to\":").str(gid).raw(",\"data\":{\"invite_ok\":").boolean(ok);
    if (why)
        w.raw(",\"why\":").str(why);
    w.raw("}}");
    if (w.ok())
        l.send_json(m);
    // That guest is done: it leaves by itself; the room stays for the next.
}

void WaitingRoom::show_code(bool on) noexcept
{
    pthread_mutex_lock(&lock_);
    if (on && code_.code[0])
    {
        std::memcpy(view_.code, code_.code, sizeof view_.code);
        proto::code_display(code_.code, view_.code_show);
    }
    else
    {
        std::memset(view_.code, 0, sizeof view_.code);
        std::memset(view_.code_show, 0, sizeof view_.code_show);
    }
    pthread_mutex_unlock(&lock_);
}

void WaitingRoom::send_code(net::HubLink &l, bool fresh) noexcept
{
    if (fresh || code_.due(net::now_us()))
    {
        // 6 characters from 32 random bytes (a byte of 248 or more is passed over: 8 in 256)
        std::uint8_t r[32];
        bool made = false;
        for (int i = 0; i < 4 && !made; ++i)
            made = net::secure_random(r, sizeof r) && code_.make(r, sizeof r, net::now_us());
        std::memset(r, 0, sizeof r);
        if (!made)
        {
            log("room: no random bytes for the console code");
            code_.clear();
        }
    }
    if (!ccode_cap_ || !pk_[0] || !l.is_open())
        return;
    char cc[23];
    char m[256];
    if (code_.code[0] && invite::console_code_key(code_.code, cc))
        std::snprintf(m, sizeof m, "{\"v\":1,\"t\":\"ccode\",\"cc\":\"%s\",\"pk\":\"%s\"}", cc, pk_);
    else
        std::snprintf(m, sizeof m, "%s", "{\"v\":1,\"t\":\"ccode\"}"); // none: the hub forgets the old one
    l.send_json(m);
    ++ccode_pending_;
    // The old code no longer finds this console: not shown while the hub takes the new one.
    if (!code_.code[0])
        show_code(false);
}

void *WaitingRoom::main(void *self) noexcept
{
    static_cast<WaitingRoom *>(self)->run();
    return nullptr;
}

void WaitingRoom::run() noexcept
{
    unsigned backoff_ms = 2000;
    while (run_.load())
    {
        if (armed_until_.load() <= net::now_us())
        {
            pthread_mutex_lock(&lock_);
            if (view_.state != View::off)
                view_.expired = armed_until_.load() != 0;
            view_.state = View::off;
            pthread_mutex_unlock(&lock_);
            // closed: its console code goes with it (a new one when it opens again)
            code_.clear();
            show_code(false);
            net::sleep_ms(200);
            continue;
        }
        const std::uint64_t t0 = net::now_us();
        const unsigned gen = hub_gen_.load();
        session();
        show_code(false); // the link is gone: its code no longer finds this console
        if (!run_.load() || armed_until_.load() <= net::now_us())
            continue;
        if (hub_gen_.load() != gen)
        {
            backoff_ms = 2000; // another hub: opened there at once
            continue;
        }
        // It dropped while wanted: again after a while (longer each time, at most 30 s).
        if (net::now_us() - t0 > 60000000)
            backoff_ms = 2000;
        for (unsigned i = 0; i < backoff_ms / 100 && run_.load() && armed_until_.load() > net::now_us() &&
                             hub_gen_.load() == gen;
             ++i)
            net::sleep_ms(100);
        backoff_ms = backoff_ms * 2 > 30000 ? 30000 : backoff_ms * 2;
    }
}

void WaitingRoom::session() noexcept
{
    const unsigned gen = hub_gen_.load();
    char url[sizeof url_];
    pthread_mutex_lock(&lock_);
    std::snprintf(url, sizeof url, "%s", url_);
    view_.state = View::connecting;
    std::snprintf(view_.room, sizeof view_.room, "%s", room_);
    std::snprintf(view_.hub_host, sizeof view_.hub_host, "%s", hub_host_);
    invite::qr_link(view_.qr, sizeof view_.qr, kPage, room_, nonce_, hub_host_, pk_);
    pthread_mutex_unlock(&lock_);
    // The console code: kept across a new link while armed (sent again once hosted), new when
    // the room was opened from off.
    ccode_cap_ = false;
    ccode_pending_ = 0;
    if (fresh_code_.exchange(false))
        code_.clear();
    static net::HubLink link; // one room, one link (its buffers are large)
    const std::uint64_t t0 = net::now_us();
    auto set = [&](View::State s) {
        pthread_mutex_lock(&lock_);
        view_.state = s;
        pthread_mutex_unlock(&lock_);
    };
    if (!link.open(url, 6000))
    {
        log("room: the hub can't be reached (%s)", link.error());
        set(View::offline);
        return;
    }
    char m[256];
    std::snprintf(m, sizeof m, "{\"v\":1,\"t\":\"host\",\"room\":\"%s\",\"secret\":\"%s\"}", room_, secret_);
    link.send_json(m);
    bool hosted = false;
    Quiet quiet;
    quiet.start(link.bytes_in, net::now_us());
    while (run_.load() && armed_until_.load() > net::now_us() && hub_gen_.load() == gen)
    {
        const auto got = link.next(500);
        if (got == net::HubLink::Got::closed)
        {
            log("room: the hub closed the room's link (%s)", link.error());
            set(View::offline);
            return;
        }
        if (quiet.gone(link.bytes_in, net::now_us(), quiet_ms_.load() * 1000ull))
        {
            // Not even the hub's ping: the link is dead without having closed. Opened again.
            log("room: nothing from the hub for %u s; opening the room again", quiet_ms_.load() / 1000);
            set(View::offline);
            link.close();
            return;
        }
        // Opened again from off while this link stayed up, or its 30 minutes are over: a new code.
        if (hosted && ccode_cap_)
        {
            const bool fresh = fresh_code_.exchange(false);
            if (fresh || code_.due(net::now_us()))
                send_code(link, fresh);
        }
        if (got != net::HubLink::Got::message)
            continue;
        json::Token toks[48];
        json::Doc d(toks, 48);
        if (!d.parse(link.text(), link.size()) || d.type(0) != json::Type::object)
            continue;
        const int t = d.get(0, "t");
        if (d.str_is(t, "hosted"))
        {
            hosted = true;
            set(View::ready);
            // The room's id is on the TV anyway (the QR code); the secret and the nonce never go
            // to the log.
            log("room: open on the hub (room %s)", room_);
            // A hub that takes console codes says so (an older one closes the link on a message
            // it doesn't know): the code goes to it now, and again on every new link.
            const int caps = d.get(0, "caps");
            if (d.type(caps) == json::Type::array)
                for (std::uint32_t i = 0; i < d.count(caps); ++i)
                    ccode_cap_ = ccode_cap_ || d.str_is(d.item(caps, i), "ccode");
            if (ccode_cap_ && pk_[0])
                send_code(link, false);
        }
        else if (d.str_is(t, "ccode"))
        {
            // The hub's answer to a `ccode`: the code shows on the TV once the newest one is taken.
            if (ccode_pending_ > 0)
                --ccode_pending_;
            if (!d.boolean(d.get(0, "ok")))
            {
                log("room: the hub did not take the console code");
                show_code(false);
            }
            else if (!ccode_pending_)
                show_code(true);
        }
        else if (d.str_is(t, "error"))
        {
            char why[32] = {};
            get_str(d, 0, "why", why, sizeof why);
            log("room: the hub said %s", why);
            if (!std::strcmp(why, "no_peer"))
                continue;
            set(View::offline);
            link.close();
            return;
        }
        else if (d.str_is(t, "signal") && hosted)
        {
            char gid[24] = {};
            get_str(d, 0, "from", gid, sizeof gid);
            std::size_t dl = 0;
            const char *data = d.raw(d.get(0, "data"), &dl);
            // A sealed hand-off (13.1.13): {"sealed": "<blob>"}, opened with this launch's console
            // key; inside, the same hand-off as an unsealed one, with the console code when the
            // phone typed it. The plaintext is wiped as soon as it is read.
            static char plain[seal::kHandoffMax + 1]; // this thread only
            bool sealed = false, opened = false;
            if (data)
            {
                json::Token st[4];
                json::Doc sd(st, 4);
                int b = -1;
                if (sd.parse(data, dl) && sd.type(0) == json::Type::object && (b = sd.get(0, "sealed")) >= 0)
                {
                    sealed = true;
                    static char blob[(1 + 65 + 12 + seal::kHandoffMax + 16) * 4 / 3 + 8];
                    opened = pk_[0] && sd.str(b, blob, sizeof blob) &&
                             seal::open_handoff(blob, room_, sk_, plain, sizeof plain);
                }
            }
            if (sealed && !opened)
            {
                if (gid[0])
                    answer(link, gid, false, "sealed");
                log("room: a sealed hand-off that doesn't open with this console's key");
                continue;
            }
            invite::Invite inv;
            const bool parsed = gid[0] && data &&
                                (sealed ? invite::parse_handoff(plain, std::strlen(plain), inv)
                                        : invite::parse_handoff(data, dl, inv));
            if (sealed)
                std::memset(plain, 0, sizeof plain);
            if (!parsed)
            {
                if (gid[0])
                    answer(link, gid, false, "link");
                continue;
            }
            // The console code counts only sealed (the hub carries the hand-off: it must not read it).
            if (!sealed)
                inv.cc[0] = 0;
            const bool by_code = inv.cc[0] && code_.matches(inv.cc);
            if (inv.cc[0] && !by_code)
            {
                // Not this console's code now (an old one, or mistyped): nothing is taken.
                std::memset(inv.password, 0, sizeof inv.password);
                answer(link, gid, false, "code");
                log("room: a hand-off with a console code that isn't the current one");
                continue;
            }
            if (busy_.load())
            {
                std::memset(inv.password, 0, sizeof inv.password);
                answer(link, gid, false, "busy");
                continue;
            }
            // The phone in front of this TV: it scanned the QR (its nonce) or typed the code shown.
            const bool from_tv = by_code || (inv.nonce[0] && nonce_[0] && !std::strcmp(inv.nonce, nonce_));
            if (from_tv && !inv.nonce[0])
                std::snprintf(inv.nonce, sizeof inv.nonce, "%s", nonce_[0] ? nonce_ : "cc");
            if (!from_tv)
                inv.nonce[0] = 0; // a push: the screen asks first
            if (inv.code[0])
            {
                // A room code typed on the phone: the hub finds its room, as the app's own code
                // keyboard does (App::join_handed_code), so there is no route to probe here.
                answer(link, gid, true, nullptr);
                log("room: a room code (%s%s, %s)", from_tv ? "the phone in front of this TV" : "sent by someone else",
                    sealed ? ", sealed" : "", inv.password[0] ? "with a password" : "no password");
                send_code(link, true); // a hand-off let through: a new console code at once
            }
            else
            {
                // The routes before answering: the phone hears at once whether this PS5 can play it.
                // An internet invite nothing direct reaches, or a Play Room (a knock on its lobby), is
                // played over the internet by this app itself, with this home's PS5Upload (the bridge,
                // docs/ROUTES.md §6) as the fallback when there is one on this network.
                const bool reach = pick_route(inv);
                // ... over its own WebRTC way, or this home's PS5Upload
                const bool internet = !reach && (inv.room[0] || inv.lobby[0]);
                answer(link, gid, reach || internet, reach || internet ? nullptr : "route");
                if (reach || internet)
                    send_code(link, true); // a hand-off let through: a new console code at once
                log("room: an invite (%s%s, %s)", from_tv ? "the phone in front of this TV" : "sent by a host",
                    sealed ? ", sealed" : "",
                    reach                       ? "reachable"
                    : internet && bridge_.load() ? "over the internet, this home's PS5Upload as the fallback"
                    : internet                   ? "over the internet, from this PS5"
                                                 : "not reachable from here");
            }
            pthread_mutex_lock(&lock_);
            if (queued_ == 2)
            {
                queue_[0] = queue_[1];
                queued_ = 1;
            }
            queue_[queued_++] = inv;
            pthread_mutex_unlock(&lock_);
        }
    }
    // Done (the screen went, or the stretch is over): close the room for good.
    link.send_json("{\"v\":1,\"t\":\"leave\"}");
    log("room: closed after %llu s (hub load: %u messages in, %u out, %llu bytes in, %llu out)",
        static_cast<unsigned long long>((net::now_us() - t0) / 1000000), link.msgs_in, link.msgs_out,
        static_cast<unsigned long long>(link.bytes_in), static_cast<unsigned long long>(link.bytes_out));
    link.close();
}
} // namespace play
