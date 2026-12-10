// PS5Upload Play - the Join list's network side (rooms_net.hpp).
// SPDX-License-Identifier: GPL-3.0-or-later
#include "rooms_net.hpp"

#include "../core/hubs.hpp"
#include "../net/net.hpp"
#include "../core/invite.hpp"
#include "../net/route_probe.hpp"
#include "log.hpp"

#include <cstdio>
#include <cstring>

namespace play
{
namespace
{
constexpr unsigned kTimeoutMs = 6000;

std::uint64_t jitter_us(std::uint64_t base_us) noexcept
{
    std::uint8_t r[2];
    net::random_bytes(r, 2);
    // up to a quarter more, so many apps don't come back at the same moment
    return base_us + base_us / 4 * (static_cast<std::uint64_t>(r[0] << 8 | r[1]) % 1000) / 1000;
}
} // namespace

void RoomsNet::init(const char *hub_ws_url) noexcept
{
    pthread_mutex_lock(&lock_);
    if (!net::http_base_of(hub_ws_url, base_, sizeof base_))
        std::snprintf(base_, sizeof base_, "%s", hubs::kOfficialHttps);
    std::snprintf(shown_base_, sizeof shown_base_, "%s", base_);
    pthread_mutex_unlock(&lock_);
}

void RoomsNet::set_hub(const char *hub_ws_url) noexcept
{
    char b[128];
    if (!net::http_base_of(hub_ws_url, b, sizeof b))
        return;
    pthread_mutex_lock(&lock_);
    if (std::strcmp(b, base_) != 0)
    {
        std::snprintf(base_, sizeof base_, "%s", b);
        std::snprintf(shown_base_, sizeof shown_base_, "%s", b);
        // nothing from the last hub stays on show: its rooms, its count, its status
        v_.state = State::idle;
        v_.list = rooms::List{};
        v_.n_friends = 0;
        v_.friends_known = false;
        v_.open_now = -1;
        v_.server = rooms::Server::checking;
        v_.server_ms = -1;
        v_.detail = Detail::none;
        v_.detail_key[0] = 0;
        want_detail_ = false;
        want_list_ = true;
        want_more_ = false;
        pages_ = 0;
        next_auto_ = 0;
        next_count_ = 0;
        next_friends_ = 0;
        hub_reset_ = true;
        rev_.fetch_add(1);
    }
    pthread_mutex_unlock(&lock_);
}

void RoomsNet::start() noexcept
{
    work_.want(true);
    work_.pump(entry, this);
}

void RoomsNet::stop() noexcept
{
    work_.want(false); // the thread sees it after its request; nobody waits for that
}

void RoomsNet::pump() noexcept
{
    work_.pump(entry, this);
}

void RoomsNet::refresh(rooms::Tab t, rooms::Sort s, const rooms::Filter &f) noexcept
{
    pthread_mutex_lock(&lock_);
    tab_ = t;
    sort_ = s;
    filter_ = f;
    want_list_ = true;
    want_more_ = false;
    pthread_mutex_unlock(&lock_);
}

void RoomsNet::more() noexcept
{
    pthread_mutex_lock(&lock_);
    if (v_.list.next > 0 && !want_list_)
        want_more_ = true;
    pthread_mutex_unlock(&lock_);
}

void RoomsNet::set_home(bool on) noexcept
{
    pthread_mutex_lock(&lock_);
    home_ = on;
    pthread_mutex_unlock(&lock_);
}

// Under lock_. A list of the default query answered: home's count is that list's, and home need
// not ask for another for kOpenCountS. No answer, a hub with rooms off or without them: not known
// (nothing shown). A 429 keeps what was known.
void RoomsNet::note_count(const rooms::List &l, bool ok, int status) noexcept
{
    if (status == 429)
        return;
    v_.open_now = ok && !l.off ? rooms::open_count(l) : -1;
    next_count_ = net::now_us() + jitter_us(static_cast<std::uint64_t>(rooms::kOpenCountS) * 1000000);
}

void RoomsNet::fetch_count() noexcept
{
    char path[320];
    // The Join list's own first ask (the same words: the hub's cache answers both).
    if (!rooms::list_query(path, sizeof path, rooms::Sort::best, rooms::Filter{}, 0))
        return;
    int st = 0;
    hub_get(path, next_list_, &st);
    static rooms::List l;
    l = rooms::List{};
    const bool ok = st == 200 && rooms::parse_list(body_, std::strlen(body_), l);
    pthread_mutex_lock(&lock_);
    const int was = v_.open_now;
    note_count(l, ok, st);
    if (st == 429)
        next_count_ = next_list_; // its turn after the hub's wait
    if (v_.open_now != was)
        rev_.fetch_add(1);
    pthread_mutex_unlock(&lock_);
    log("rooms: home count: http %d, %d open", st, ok ? rooms::open_count(l) : -1);
}

void RoomsNet::set_friends(const char *const *lobbies, const char *const *names, int n) noexcept
{
    pthread_mutex_lock(&lock_);
    bool same = n == n_lobbies_;
    for (int i = 0; i < n && same; ++i)
        same = !std::strcmp(lobbies_[i], lobbies[i]);
    n_lobbies_ = n < 8 ? n : 8;
    for (int i = 0; i < n_lobbies_; ++i)
    {
        std::snprintf(lobbies_[i], sizeof lobbies_[i], "%s", lobbies[i]);
        std::snprintf(names_[i], sizeof names_[i], "%s", names && names[i] ? names[i] : "");
    }
    if (!same)
        next_friends_ = 0; // ask now (still at the hub's pace: wait_turn)
    pthread_mutex_unlock(&lock_);
}

void RoomsNet::details(const rooms::Card &c) noexcept
{
    char key[72];
    if (c.room[0])
        std::snprintf(key, sizeof key, "%s", c.room);
    else
        std::snprintf(key, sizeof key, "%s:%u", c.addr, static_cast<unsigned>(c.port));
    pthread_mutex_lock(&lock_);
    if (std::strcmp(key, v_.detail_key) != 0 || v_.detail == Detail::none)
    {
        detail_card_ = c;
        std::snprintf(v_.detail_key, sizeof v_.detail_key, "%s", key);
        v_.detail = Detail::loading;
        v_.preview = rooms::Preview{};
        v_.measured_ms = -1;
        want_detail_ = true;
        rev_.fetch_add(1);
    }
    pthread_mutex_unlock(&lock_);
}

std::uint32_t RoomsNet::find(const char *code) noexcept
{
    char ck[23];
    if (!invite::code_key(code, ck))
        return 0;
    pthread_mutex_lock(&lock_);
    std::snprintf(find_ck_, sizeof find_ck_, "%s", ck);
    want_find_ = true;
    const std::uint32_t seq = ++find_seq_;
    v_.find_done = false;
    v_.find_seq = seq;
    rev_.fetch_add(1);
    pthread_mutex_unlock(&lock_);
    work_.want(true);
    work_.pump(entry, this);
    return seq;
}

void RoomsNet::fetch_find() noexcept
{
    pthread_mutex_lock(&lock_);
    char ck[24];
    std::snprintf(ck, sizeof ck, "%s", find_ck_);
    const std::uint32_t seq = find_seq_;
    pthread_mutex_unlock(&lock_);
    rooms::Card c;
    int retry = 0;
    rooms::Find f;
    const std::uint64_t now = net::now_us();
    if (now < next_find_)
    {
        // still the hub's wait from the last 429: said again, not asked
        f = rooms::Find::slow;
        retry = static_cast<int>((next_find_ - now) / 1000000) + 1;
    }
    else
    {
        char path[64];
        int st = -1;
        std::uint64_t next_ok = 0;
        if (rooms::find_query(path, sizeof path, ck))
            hub_get(path, next_ok, &st);
        f = rooms::parse_find(st, body_, st < 0 ? 0 : std::strlen(body_), c, &retry);
        // a hub with rooms switched off answers {"off":true}: no room is found there
        if (f == rooms::Find::failed && st == 200 && std::strstr(body_, "\"off\":true"))
            f = rooms::Find::none;
        if (f == rooms::Find::slow)
            next_find_ = net::now_us() + static_cast<std::uint64_t>(retry) * 1000000;
        log("rooms: a room by its code: http %d, %s", st,
            f == rooms::Find::found  ? "found"
            : f == rooms::Find::none ? "none"
            : f == rooms::Find::slow ? "slow down"
                                     : "no answer");
    }
    pthread_mutex_lock(&lock_);
    if (seq == find_seq_)
    {
        v_.find_done = true;
        v_.find = f;
        v_.found = c;
        v_.find_retry_s = retry;
        rev_.fetch_add(1);
    }
    pthread_mutex_unlock(&lock_);
}

void RoomsNet::clear_details() noexcept
{
    pthread_mutex_lock(&lock_);
    v_.detail = Detail::none;
    v_.detail_key[0] = 0;
    want_detail_ = false;
    pthread_mutex_unlock(&lock_);
}

RoomsNet::View RoomsNet::view() noexcept
{
    pthread_mutex_lock(&lock_);
    View v = v_;
    pthread_mutex_unlock(&lock_);
    return v;
}

void *RoomsNet::entry(void *self) noexcept
{
    auto *r = static_cast<RoomsNet *>(self);
    r->main();
    r->work_.finished();
    return nullptr;
}

bool RoomsNet::wait_turn(std::uint64_t &next_ok) noexcept
{
    return net::now_us() >= next_ok;
}

// GET base+path: the status, the body in body_. 429: the next try waits Retry-After (jittered)
// and nothing is said; other failures back off a little more each time.
int RoomsNet::hub_get(const char *path, std::uint64_t &next_ok, int *status, bool server) noexcept
{
    char url[400];
    pthread_mutex_lock(&lock_);
    std::snprintf(url, sizeof url, "%s%s", base_, path);
    pthread_mutex_unlock(&lock_);
    int retry = 0;
    const std::uint64_t asked = net::now_us();
    const int st = http_.get(url, body_, sizeof body_, kTimeoutMs, &retry);
    *status = st;
    const std::uint64_t now = net::now_us();
    if (server)
    {
        // the status line (no ask of its own: what the list's own GETs found)
        const rooms::Server s = rooms::server_status(st, body_, st < 0 ? 0 : std::strlen(body_));
        const int ms = static_cast<int>((now - asked) / 1000);
        pthread_mutex_lock(&lock_);
        if (s != v_.server || (s == rooms::Server::online && ms != v_.server_ms))
            rev_.fetch_add(1);
        v_.server = s;
        if (s == rooms::Server::online)
            v_.server_ms = ms;
        pthread_mutex_unlock(&lock_);
        if (s == rooms::Server::update)
            log("rooms: the hub turns this release away (http %d): %.80s", st, body_);
    }
    if (st == 429)
    {
        next_ok = now + jitter_us(static_cast<std::uint64_t>(retry > 0 ? retry : 5) * 1000000);
        log("rooms: the hub asks to slow down (%d s)", retry);
    }
    else if (st < 0 || st >= 500)
    {
        fails_ = fails_ < 6 ? fails_ + 1 : 6;
        next_ok = now + jitter_us(1000000ull << fails_);
        if (st < 0)
            log("rooms: %s: %s", path, http_.error());
    }
    else
        fails_ = 0;
    return st;
}

void RoomsNet::fetch_list(bool more, bool quiet) noexcept
{
    pthread_mutex_lock(&lock_);
    const rooms::Tab tab = tab_;
    const rooms::Sort s = sort_;
    const rooms::Filter f = filter_;
    // "More rooms" goes on only from a list of this tab
    const int page = more && v_.list.priv == (tab == rooms::Tab::priv) ? v_.list.next : 0;
    if (more && page <= 0)
    {
        pthread_mutex_unlock(&lock_);
        return;
    }
    // a refresh by itself shows no "Getting the rooms…": the list stays as it is until the new one
    if (!more && !quiet)
        v_.state = State::loading;
    pthread_mutex_unlock(&lock_);
    char path[320];
    if (!(tab == rooms::Tab::priv ? rooms::private_query(path, sizeof path, page)
                                  : rooms::list_query(path, sizeof path, s, f, page)))
        return;
    int st = 0;
    hub_get(path, next_list_, &st);
    const std::uint64_t again = net::now_us() + jitter_us(static_cast<std::uint64_t>(rooms::kRefreshS) * 1000000);
    if (st == 429)
    {
        // silently again later (the screen keeps what it has; a refresh by itself waits its turn)
        pthread_mutex_lock(&lock_);
        if (more)
            want_more_ = true;
        else if (!quiet)
            want_list_ = true;
        next_auto_ = again;
        pthread_mutex_unlock(&lock_);
        return;
    }
    static rooms::List l;
    pthread_mutex_lock(&lock_);
    l = more ? v_.list : rooms::List{};
    pthread_mutex_unlock(&lock_);
    const bool ok = st == 200 && rooms::parse_list(body_, std::strlen(body_), l);
    l.priv = tab == rooms::Tab::priv;
    pthread_mutex_lock(&lock_);
    // the person switched tabs while this was out: not this list (the other tab's ask is due)
    if (tab != tab_)
    {
        pthread_mutex_unlock(&lock_);
        return;
    }
    // The first page of the default Public list is home's count too (no second ask for it).
    if (tab == rooms::Tab::pub && !more && s == rooms::Sort::best && !f.any())
        note_count(l, ok, st);
    if (ok)
    {
        v_.list = l;
        v_.state = l.off ? State::off : State::ok;
        pages_ = more ? pages_ + 1 : 1;
    }
    else if (quiet && (st < 0 || st >= 500) && fails_ < 3)
    {
        // a refresh by itself that failed once or twice: the rooms on screen stay (the next try
        // backs off: hub_get)
    }
    else if (!more)
        v_.state = st == 404 ? State::off : State::unreachable;
    next_auto_ = again;
    rev_.fetch_add(1);
    pthread_mutex_unlock(&lock_);
    log("rooms: %s list page %d%s: http %d, %d rooms, %d locked", tab == rooms::Tab::priv ? "private" : "public", page,
        quiet ? " (by itself)" : "", st, ok ? l.n : -1, ok ? l.n_locked : -1);
}

void RoomsNet::fetch_friends() noexcept
{
    const char *ids[8];
    rooms::Card cards[8];
    pthread_mutex_lock(&lock_);
    const int n = n_lobbies_;
    for (int i = 0; i < n; ++i)
    {
        cards[i] = rooms::Card{};
        cards[i].group = rooms::Group::friends;
        std::snprintf(cards[i].room, sizeof cards[i].room, "%s", lobbies_[i]);
        std::snprintf(cards[i].host, sizeof cards[i].host, "%s", names_[i]);
        ids[i] = cards[i].room;
    }
    pthread_mutex_unlock(&lock_);
    if (!n)
        return;
    char path[512];
    if (!rooms::status_query(path, sizeof path, ids, n))
        return;
    int st = 0;
    hub_get(path, next_status_, &st);
    if (st != 200)
    {
        pthread_mutex_lock(&lock_);
        next_friends_ = net::now_us() + jitter_us(30000000);
        pthread_mutex_unlock(&lock_);
        return;
    }
    int every = 60;
    const int kept = rooms::parse_status(body_, std::strlen(body_), cards, n, &every);
    pthread_mutex_lock(&lock_);
    v_.n_friends = 0;
    for (int i = 0; i < kept; ++i)
        if (!cards[i].locked)
            v_.friends[v_.n_friends++] = cards[i];
    v_.friends_known = true;
    every_s_ = every < 10 ? 10 : every > 900 ? 900 : every;
    next_friends_ = net::now_us() + jitter_us(static_cast<std::uint64_t>(every_s_) * 1000000);
    rev_.fetch_add(1);
    pthread_mutex_unlock(&lock_);
}

void RoomsNet::fetch_details() noexcept
{
    pthread_mutex_lock(&lock_);
    const rooms::Card c = detail_card_;
    char key[72];
    std::snprintf(key, sizeof key, "%s", v_.detail_key);
    pthread_mutex_unlock(&lock_);
    rooms::Preview p;
    Detail d = Detail::failed;
    int measured = -1;
    if (c.addr[0] && c.port)
    {
        // A direct way (home network / Tailscale): the engine's own preview and a real round trip.
        static char buf[8192];
        const int st = net::http_get(c.addr, c.port, "/api/join/preview", buf, sizeof buf, 3000);
        if (st == 200 && rooms::parse_preview(buf, std::strlen(buf), p))
            d = Detail::ok;
        else
            d = st == 404 ? Detail::old_host : st == 409 ? Detail::gone : Detail::failed;
        static route::Probe probe;
        route::Meter m;
        bool no_socket = false;
        if (probe.open(c.addr, c.port, 2000, m, &no_socket))
        {
            for (int i = 0; i < 5 && work_.keep(); ++i)
            {
                probe.check(m, net::now_us());
                probe.poll(m, 200);
            }
            probe.poll(m, 300);
            probe.close();
        }
        const route::Reading r = m.reading(net::now_us());
        measured = r.rtt_ms;
    }
    else if (c.room[0] && c.cap_preview)
    {
        char path[96];
        std::snprintf(path, sizeof path, "/rooms/%s/preview", c.room);
        int st = 0;
        hub_get(path, next_preview_, &st, false);
        if (st == 429)
        {
            pthread_mutex_lock(&lock_);
            want_detail_ = true;
            pthread_mutex_unlock(&lock_);
            return;
        }
        if (st == 200 && rooms::parse_preview(body_, std::strlen(body_), p))
            d = Detail::ok;
        else
            d = st == 404 ? Detail::gone : st == 503 ? Detail::no_direct : st == 504 ? Detail::no_answer : Detail::failed;
    }
    else
        d = Detail::old_host;
    pthread_mutex_lock(&lock_);
    if (!std::strcmp(key, v_.detail_key))
    {
        v_.detail = d;
        v_.preview = p;
        v_.measured_ms = measured;
        rev_.fetch_add(1);
    }
    pthread_mutex_unlock(&lock_);
}

void RoomsNet::main() noexcept
{
    while (work_.keep())
    {
        pthread_mutex_lock(&lock_);
        if (hub_reset_)
        {
            // another hub: the last one's waits (a 429, a backoff) are not this one's
            hub_reset_ = false;
            next_list_ = next_status_ = next_preview_ = next_find_ = 0;
            fails_ = 0;
        }
        const bool list = want_list_, more = want_more_, detail = want_detail_, find = want_find_;
        want_find_ = false;
        const bool friends = n_lobbies_ > 0 && net::now_us() >= next_friends_;
        const bool home = home_;
        const std::uint64_t next_count = next_count_;
        const State st = v_.state;
        const int pages = pages_;
        const std::uint64_t next_auto = next_auto_;
        pthread_mutex_unlock(&lock_);
        const std::uint64_t now = net::now_us();
        if (find)
            fetch_find(); // a person waits on it: before anything else
        else if (detail && now >= next_preview_)
        {
            pthread_mutex_lock(&lock_);
            want_detail_ = false;
            pthread_mutex_unlock(&lock_);
            fetch_details();
        }
        else if ((list || more) && now >= next_list_)
        {
            pthread_mutex_lock(&lock_);
            want_list_ = want_more_ = false;
            pthread_mutex_unlock(&lock_);
            fetch_list(!list && more);
        }
        else if (friends && now >= next_status_)
            fetch_friends();
        else if (count_due(home, now, next_count, next_list_))
            fetch_count();
        else if (!home && auto_due(st, pages, now, next_auto, next_list_))
            fetch_list(false, true);
        else
            net::sleep_ms(100);
    }
}
} // namespace play
