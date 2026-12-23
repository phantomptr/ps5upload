// PS5Upload Play - host unit tests for Play Rooms (docs/ROOMS.md): the lists, sorting and
// filtering, previews, the room push, names, chat, voice framing and gating, push-to-talk on
// Create, the notice gate, engine-id pairings, the on-screen keyboard, many controllers and the
// sealed knock. make -C apps/play test.
// SPDX-License-Identifier: GPL-3.0-or-later
#include "../src/app/companion.hpp"
#include "../src/app/guest.hpp"
#include "../src/core/json.hpp"
#include "../src/app/assign_list.hpp"
#include "../src/app/host_menu.hpp"
#include "../src/app/host_start.hpp"
#include "../src/app/pick.hpp"
#include "../src/app/rooms_net.hpp"
#include "../src/app/route_pick.hpp"
#include "../src/app/stay.hpp"
#include "../src/app/waiting_room.hpp"
#include "../src/core/chat.hpp"
#include "../src/core/chord.hpp"
#include "../src/core/files.hpp"
#include "../src/core/invite.hpp"
#include "../src/core/notice.hpp"
#include "../src/core/proto.hpp"
#include "../src/core/quiet.hpp"
#include "../src/core/role.hpp"
#include "../src/core/rooms.hpp"
#include "../src/core/seats.hpp"
#include "../src/core/settings.hpp"
#include "../src/core/textkb.hpp"
#include "../src/core/voice.hpp"
#include "../src/core/worker.hpp"
#include "../src/net/net.hpp"
#include "../src/net/seal.hpp"
#include "../src/core/ws.hpp"

#include <bearssl.h>

#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <initializer_list>
#include <arpa/inet.h>
#include <netinet/in.h>
#include <poll.h>
#include <pthread.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <unistd.h>

namespace
{
int failures = 0, checks = 0;
#define CHECK(cond)                                                                            \
    do                                                                                         \
    {                                                                                          \
        ++checks;                                                                              \
        if (!(cond))                                                                           \
        {                                                                                      \
            ++failures;                                                                        \
            std::printf("FAIL %s:%d: %s\n", __FILE__, __LINE__, #cond);                       \
        }                                                                                      \
    } while (0)

using namespace play;

const char *kList = R"({"you":{"country":"DE"},"proto":{"min":2,"latest":2},"app":{"latest":"13.0.1"},
 "rooms":[
  {"room":"r1","name":"Couch chaos","host":"Sam","tag":"4F2A","game":{"title":"It Takes Two","id":"PPSA01234"},
   "proto":2,"ver":"13.0.0","caps":["web","ps5app","preview","chat","voice"],"slots":[1,2],"pw":true,
   "lang":"en","region":"eu-west","est_ms":70,"age_s":300,"pk":"AAAA"},
  {"room":"r2","name":"Sunday racers","host":"Kai","tag":"9C11","game":{"title":"Gran Turismo 7","id":"PPSA01476"},
   "proto":2,"ver":"13.0.0","caps":["ps5app"],"slots":[4,4],"pw":false,"lang":"de","region":"eu-west","est_ms":30,"age_s":60},
  {"room":"r3","name":"Old host","host":"Lee","tag":"0001","game":{"title":"ASTRO BOT","id":"PPSA02345"},
   "proto":5,"ver":"16.0.0","caps":["ps5app"],"slots":[1,4],"pw":false,"lang":"en","region":"na-east","est_ms":120,"age_s":10},
  {"room":"r4","name":"Web only","host":"Mo","tag":"7777","game":{"title":"Astro Bot","id":"PPSA02345"},
   "proto":2,"ver":"13.0.0","caps":["web"],"slots":[2,4],"pw":false,"lang":"en","est_ms":20,"age_s":5}
 ],"next":1})";

void test_list_sort_filter()
{
    rooms::List l;
    CHECK(rooms::parse_list(kList, std::strlen(kList), l));
    CHECK(l.n == 4 && l.next == 1 && l.proto_min == 2 && !std::strcmp(l.app_latest, "13.0.1") &&
          !std::strcmp(l.country, "DE"));
    const rooms::Card &a = l.cards[0];
    CHECK(!std::strcmp(a.room, "r1") && !std::strcmp(a.name, "Couch chaos") && !std::strcmp(a.tag, "4F2A"));
    CHECK(!std::strcmp(a.game_id, "PPSA01234") && a.in == 1 && a.max == 2 && a.pw && a.cap_ps5app && a.cap_voice);
    CHECK(a.est_ms == 70 && !std::strcmp(a.region, "eu-west"));
    // a second page appends, a repeat is not added twice
    CHECK(rooms::parse_list(kList, std::strlen(kList), l) && l.n == 4);
    // compatible: the protocol window and PS5 app guests welcome
    CHECK(rooms::compatible(l.cards[0]) && !rooms::compatible(l.cards[2]) && !rooms::compatible(l.cards[3]));
    rooms::Filter f; // Works with my version on by default
    CHECK(rooms::passes(l.cards[0], f) && !rooms::passes(l.cards[2], f) && !rooms::passes(l.cards[3], f));
    f.space = true;
    CHECK(!rooms::passes(l.cards[1], f));
    f = rooms::Filter{};
    f.nopw = true;
    CHECK(!rooms::passes(l.cards[0], f) && rooms::passes(l.cards[1], f));
    f = rooms::Filter{};
    std::snprintf(f.game, sizeof f.game, "%s", "astro");
    f.myver = false;
    CHECK(rooms::passes(l.cards[2], f) && rooms::passes(l.cards[3], f) && !rooms::passes(l.cards[0], f));
    std::snprintf(f.game, sizeof f.game, "%s", "PPSA01476");
    CHECK(rooms::passes(l.cards[1], f) && !rooms::passes(l.cards[0], f));
    f = rooms::Filter{};
    f.near = true;
    CHECK(rooms::passes(l.cards[1], f) && rooms::passes(l.cards[0], f) && !rooms::passes(l.cards[2], f));
    std::snprintf(f.lang, sizeof f.lang, "%s", "de");
    CHECK(rooms::passes(l.cards[1], f) && !rooms::passes(l.cards[0], f));
    CHECK(f.any() && !rooms::Filter{}.any());

    // Best for you: has space first, then the round trip
    rooms::Card c[4] = {l.cards[0], l.cards[1], l.cards[2], l.cards[3]};
    rooms::sort(c, 4, rooms::Sort::best);
    CHECK(!std::strcmp(c[0].room, "r4") && !std::strcmp(c[1].room, "r1") && !std::strcmp(c[3].room, "r2"));
    // measured beats the estimate
    c[1].measured_ms = 10;
    rooms::sort(c, 4, rooms::Sort::latency);
    CHECK(!std::strcmp(c[0].room, "r1"));
    rooms::sort(c, 4, rooms::Sort::game);
    CHECK(!std::strcmp(c[0].room, "r2") || !std::strcmp(c[0].room, "r3") || !std::strcmp(c[0].room, "r4"));
    rooms::sort(c, 4, rooms::Sort::players);
    CHECK(!std::strcmp(c[0].room, "r2"));
    rooms::sort(c, 4, rooms::Sort::newest);
    CHECK(!std::strcmp(c[0].room, "r4") && !std::strcmp(c[3].room, "r1"));
    // only the public cards move: a friend's room stays on top
    rooms::Card g[3] = {l.cards[0], l.cards[1], l.cards[3]};
    g[0].group = rooms::Group::friends;
    rooms::sort(g, 3, rooms::Sort::best);
    CHECK(!std::strcmp(g[0].room, "r1") && !std::strcmp(g[1].room, "r4"));
    bool m = false;
    CHECK(rooms::expected_ms(c[0], &m) == 20 && !m);
    rooms::Card h = l.cards[0];
    h.history_ms = 34;
    CHECK(rooms::expected_ms(h, &m) == 34 && !m);
    h.measured_ms = 28;
    CHECK(rooms::expected_ms(h, &m) == 28 && m);
    CHECK(rooms::bars_for_ms(15) == 4 && rooms::bars_for_ms(40) == 3 && rooms::bars_for_ms(70) == 2 &&
          rooms::bars_for_ms(200) == 1 && rooms::bars_for_ms(-1) == 0);
    CHECK(rooms::bars_of("excellent") == 4 && rooms::bars_of("poor") == 1 && rooms::bars_of("down") == 0);

    char q[256];
    rooms::Filter qf;
    qf.space = true;
    std::snprintf(qf.game, sizeof qf.game, "%s", "It Takes");
    std::snprintf(qf.lang, sizeof qf.lang, "%s", "en");
    CHECK(rooms::list_query(q, sizeof q, rooms::Sort::latency, qf, 2) > 0);
    CHECK(!std::strcmp(q, "/rooms?sort=latency&game=It%20Takes&free=1&proto=2&lang=en&page=2"));
    // the Public tab never asks for locked cards (they are the Private tab's)
    CHECK(rooms::list_query(q, sizeof q, rooms::Sort::best, rooms::Filter{}, 0) &&
          !std::strcmp(q, "/rooms?sort=best&proto=2"));
    CHECK(rooms::sort_from("game") == rooms::Sort::game && rooms::sort_from("x") == rooms::Sort::best);
}

// Private and Friends rooms as locked cards (`locked=1`): only a lock, the game, the players and
// how long it is open. Never a card that can be joined, whatever else the row says.
void test_locked_rooms()
{
    const char *list = R"({"rooms":[
  {"room":"r1","name":"Couch chaos","host":"Sam","tag":"4F2A","proto":2,"ver":"13.0.0","codec":"hevc","caps":["ps5app"],
   "slots":[1,4],"est_ms":20,"age_s":30,"net":"o"},
  {"lid":"AbCdEfGh12345678","locked":true,"game":{"title":"ASTRO BOT","id":"PPSA02345"},"slots":[2,4],"age_s":1500},
  {"lid":"ZZZZZZZZZZZZZZZZ","locked":true,"slots":[4,4],"age_s":7260},
  {"lid":"stray-room-id-00","locked":true,"room":"r9","name":"Sneaky","host":"Eve","tag":"0BAD","pk":"AAAA",
   "proto":2,"caps":["ps5app","knock"],"slots":[1,4],"age_s":60},
  {"lid":"short","locked":true,"slots":[1,2]},
  {"room":"r7","locked":true,"name":"No listing id","slots":[1,2],"proto":2,"caps":["ps5app"]}
 ],"next":null})";
    rooms::List l;
    CHECK(rooms::parse_list(list, std::strlen(list), l));
    // the joinable card only; every `locked` row is apart, and one without a good listing id goes
    CHECK(l.n == 1 && !std::strcmp(l.cards[0].room, "r1") && l.cards[0].net == 'o');
    CHECK(!std::strcmp(l.cards[0].codec, "hevc")); // the stream's format (13.1.11)
    CHECK(l.n_locked == 3);
    const rooms::Locked &a = l.locked[0];
    CHECK(!std::strcmp(a.lid, "AbCdEfGh12345678") && !std::strcmp(a.game_title, "ASTRO BOT") &&
          !std::strcmp(a.game_id, "PPSA02345") && a.in == 2 && a.max == 4 && a.age_s == 1500);
    CHECK(!l.locked[1].game_title[0] && l.locked[1].in == 4 && l.locked[1].max == 4);
    // a locked row with a stray room id: still only a locked card (nothing to knock on), and its
    // room never becomes a card
    CHECK(!std::strcmp(l.locked[2].lid, "stray-room-id-00"));
    for (int i = 0; i < l.n; ++i)
        CHECK(std::strcmp(l.cards[i].room, "r9") != 0 && std::strcmp(l.cards[i].room, "r7") != 0);
    // a second read of the same page adds nothing twice
    CHECK(rooms::parse_list(list, std::strlen(list), l) && l.n == 1 && l.n_locked == 3);

    char q[256];
    rooms::Filter f;
    // "Works with my connection": only a host that said its port is open, on the query too
    f.open = true;
    rooms::Card k = l.cards[0];
    k.group = rooms::Group::pub;
    CHECK(rooms::passes(k, f));
    k.net = 'm';
    CHECK(!rooms::passes(k, f));
    k.net = 0;
    CHECK(!rooms::passes(k, f));
    CHECK(rooms::list_query(q, sizeof q, rooms::Sort::best, f, 0) && std::strstr(q, "&net=o"));

    // a friend's room the list also shows locked (the lookup's `lid`): hidden as locked
    const char *status = R"({"every_s":60,"rooms":{"lobbyAAAAAAAAAAAAAAAAh":{"listed":false,"slots":[2,4],
      "proto":2,"pk":"AAAA","lid":"AbCdEfGh12345678"},"lobbyBBBBBBBBBBBBBBBBh":{"slots":[1,4],"lid":"bad id"}}})";
    rooms::Card fr[2];
    std::snprintf(fr[0].room, sizeof fr[0].room, "%s", "lobbyAAAAAAAAAAAAAAAAh");
    std::snprintf(fr[1].room, sizeof fr[1].room, "%s", "lobbyBBBBBBBBBBBBBBBBh");
    CHECK(rooms::parse_status(status, std::strlen(status), fr, 2) == 2);
    CHECK(!std::strcmp(fr[0].lid, "AbCdEfGh12345678") && !fr[1].lid[0]);
    CHECK(rooms::friend_has(a, fr, 2) && !rooms::friend_has(l.locked[1], fr, 2));

    // the settings keep the connection filter and the Join tab on lines of their own (the tab
    // only when Private); an older app's "Show private rooms" line is read as nothing
    Settings s;
    char text[8192];
    std::size_t n = s.write(text, sizeof text);
    CHECK(n && !std::strstr(text, "rooms_tab") && !std::strstr(text, "filter_open") && !std::strstr(text, "filter_locked"));
    s.rooms_private = true;
    s.f_open = true;
    n = s.write(text, sizeof text);
    Settings back;
    back.parse(text, n);
    CHECK(back.rooms_private && back.f_open);
    Settings fresh;
    const char *old = "filter=1|0|1|0|\nfilter_locked=0\n";
    fresh.parse(old, std::strlen(old));
    CHECK(!fresh.rooms_private && !fresh.f_open && fresh.f_space);
}

// The Join list's two tabs: Public asks without locked cards, Private only for them (and the
// hub's totals). A hub from before the tabs ignores `only=locked`: its public rows are left out
// and the line counts the locked cards there are.
void test_rooms_tabs()
{
    char q[256];
    CHECK(rooms::private_query(q, sizeof q, 0) && !std::strcmp(q, "/rooms?locked=1&only=locked"));
    CHECK(rooms::private_query(q, sizeof q, 24) && !std::strcmp(q, "/rooms?locked=1&only=locked&page=24"));
    // filters a person set on the Public tab never reach the Private tab's query
    rooms::Filter f;
    f.space = f.nopw = f.near = true;
    CHECK(rooms::list_query(q, sizeof q, rooms::Sort::best, f, 0) && !std::strstr(q, "locked"));

    // a hub with the tabs: only locked rows, and its totals over every page
    const char *fresh = R"({"rooms":[
  {"lid":"AbCdEfGh12345678","locked":true,"game":{"title":"ASTRO BOT","id":"PPSA02345"},"slots":[2,4],"age_s":1500},
  {"lid":"ZZZZZZZZZZZZZZZZ","locked":true,"slots":[3,4],"age_s":60}
 ],"next":2,"private":{"rooms":37,"players":91}})";
    rooms::List l;
    CHECK(rooms::parse_list(fresh, std::strlen(fresh), l) && l.n == 0 && l.n_locked == 2);
    int nr = 0, np = 0;
    rooms::private_counts(l, &nr, &np);
    CHECK(nr == 37 && np == 91 && l.next == 2);
    // a bad total is no total: counted here instead
    const char *bad = R"({"rooms":[{"lid":"AbCdEfGh12345678","locked":true,"slots":[2,4]}],"private":{"rooms":-3,"players":"x"}})";
    rooms::List lb;
    CHECK(rooms::parse_list(bad, std::strlen(bad), lb));
    rooms::private_counts(lb, &nr, &np);
    CHECK(nr == 1 && np == 2);

    // a hub from before the tabs: public rooms and locked rows mixed, no totals
    const char *old = R"({"rooms":[
  {"room":"r1","name":"Couch chaos","host":"Sam","tag":"4F2A","proto":2,"caps":["ps5app"],"slots":[1,4],"age_s":30},
  {"lid":"AbCdEfGh12345678","locked":true,"slots":[2,4],"age_s":1500},
  {"lid":"ZZZZZZZZZZZZZZZZ","locked":true,"slots":[1,2],"age_s":60}
 ],"next":null})";
    rooms::List lo;
    CHECK(rooms::parse_list(old, std::strlen(old), lo) && lo.n == 1 && lo.n_locked == 2);
    CHECK(lo.priv_rooms == -1 && lo.priv_players == -1);
    rooms::private_counts(lo, &nr, &np);
    CHECK(nr == 2 && np == 3);
    rooms::List none;
    rooms::private_counts(none, &nr, &np);
    CHECK(nr == 0 && np == 0);

    // the count line: the one forms at 1, the many forms otherwise (never "1 private games")
    {
        char line[200];
        const auto say = [&](int r, int p, const char *want) {
            rooms::private_count_line(line, sizeof line, r, p, "1 private game running now", "%d private games running now",
                                      "1 player", "%d players");
            return !std::strcmp(line, want);
        };
        CHECK(say(1, 1, "1 private game running now · 1 player"));
        CHECK(say(2, 2, "2 private games running now · 2 players"));
        CHECK(say(1, 3, "1 private game running now · 3 players"));
        CHECK(say(0, 0, "0 private games running now · 0 players"));
        char tiny[8];
        CHECK(rooms::private_count_line(tiny, sizeof tiny, 2, 2, "a", "%d b", "c", "%d d") == 0);
    }

    // "Filters on (N)": each filter that differs from a fresh one counts once
    rooms::Filter c;
    CHECK(c.count() == 0 && !c.any());
    c.space = true;
    c.myver = false;
    std::snprintf(c.lang, sizeof c.lang, "%s", "de");
    std::snprintf(c.game, sizeof c.game, "%s", "astro");
    CHECK(c.count() == 4 && c.any());
}

// "Close to you (about 70 ms or less)": the best number this PS5 has decides; with none, the
// hub's same-or-neighbouring region (`near=1`) stands.
void test_close_to_you()
{
    rooms::Filter f;
    f.near = true;
    rooms::Card k;
    k.proto = 2;
    k.cap_ps5app = true;
    k.max = 4;
    k.est_ms = 70; // a neighbouring region, as the hub estimates it
    CHECK(rooms::passes(k, f));
    k.est_ms = 100; // the same continent: further than "close"
    CHECK(!rooms::passes(k, f));
    k.est_ms = -1; // the hub kept it as near and gave no number
    CHECK(rooms::passes(k, f));
    // a real measurement wins over the estimate, both ways
    k.est_ms = 30;
    k.measured_ms = 95;
    CHECK(!rooms::passes(k, f));
    k.est_ms = 160;
    k.measured_ms = 45;
    CHECK(rooms::passes(k, f));
    // the last games with this host, before the estimate
    k.measured_ms = -1;
    k.history_ms = 65;
    CHECK(rooms::passes(k, f));
    k.history_ms = 71;
    CHECK(!rooms::passes(k, f));
    // off: no round trip is asked about
    f.near = false;
    CHECK(rooms::passes(k, f));
    char q[256];
    f.near = true;
    CHECK(rooms::list_query(q, sizeof q, rooms::Sort::best, f, 0) && std::strstr(q, "&near=1"));
}

// L1/R1 sort the list this PS5 already has: the sorts reorder the same cards (no new list).
void test_local_sort()
{
    rooms::List l;
    CHECK(rooms::parse_list(kList, std::strlen(kList), l) && l.n == 4);
    rooms::Card c[4] = {l.cards[0], l.cards[1], l.cards[2], l.cards[3]};
    for (int s = 0; s < static_cast<int>(rooms::Sort::count_); ++s)
    {
        rooms::sort(c, 4, static_cast<rooms::Sort>(s));
        int seen = 0;
        for (int i = 0; i < 4; ++i)
            for (int k = 0; k < 4; ++k)
                seen += !std::strcmp(c[i].room, l.cards[k].room);
        CHECK(seen == 4);
    }
    rooms::sort(c, 4, rooms::Sort::players);
    CHECK(c[0].in >= c[1].in && c[1].in >= c[2].in && c[2].in >= c[3].in);
}

// The Join list reads the hub again by itself, every rooms::kRefreshS seconds while it is on show:
// only a list that came, of one page (a refresh would drop the pages "More rooms" added), and
// never before a 429's wait.
void test_rooms_refresh_by_itself()
{
    using St = RoomsNet::State;
    const std::uint64_t s = 1000000;
    CHECK(rooms::kRefreshS >= 30);
    CHECK(RoomsNet::auto_due(St::ok, 1, 40 * s, 30 * s, 0));
    CHECK(!RoomsNet::auto_due(St::ok, 1, 29 * s, 30 * s, 0)); // not yet
    CHECK(!RoomsNet::auto_due(St::ok, 2, 40 * s, 30 * s, 0)); // "More rooms" pressed
    CHECK(!RoomsNet::auto_due(St::loading, 1, 40 * s, 30 * s, 0));
    CHECK(!RoomsNet::auto_due(St::unreachable, 1, 40 * s, 30 * s, 0));
    CHECK(!RoomsNet::auto_due(St::ok, 1, 40 * s, 0, 0));        // the list never came
    CHECK(!RoomsNet::auto_due(St::ok, 1, 40 * s, 30 * s, 50 * s)); // the hub said wait
}

// The rooms server's status line on the Join screen, from the answers the list's own GETs got:
// no answer, a timeout or a 5xx is unreachable; the client gate's 403 is "update"; any other
// answer (a 429, an old hub's 404) means the hub is there.
void test_server_status()
{
    using rooms::Server;
    CHECK(rooms::server_status(200, "{\"rooms\":[]}", 12) == Server::online);
    CHECK(rooms::server_status(429, "", 0) == Server::online);
    CHECK(rooms::server_status(404, "not found\n", 10) == Server::online);
    CHECK(rooms::server_status(-1, nullptr, 0) == Server::unreachable);
    CHECK(rooms::server_status(502, "", 0) == Server::unreachable);
    CHECK(rooms::server_status(503, "", 0) == Server::unreachable);
    const char *old = R"({"why":"update_app"})";
    const char *unknown = R"({"why":"unknown_client"})";
    const char *blocked = R"({"why":"blocked"})";
    CHECK(rooms::server_status(403, old, std::strlen(old)) == Server::update);
    CHECK(rooms::server_status(403, unknown, std::strlen(unknown)) == Server::update);
    CHECK(rooms::server_status(403, blocked, std::strlen(blocked)) == Server::unreachable);
    CHECK(rooms::server_status(403, "origin not allowed\n", 19) == Server::unreachable);
    CHECK(rooms::server_status(403, nullptr, 0) == Server::unreachable);

    char line[80];
    const auto say = [&](Server s, int ms) {
        return rooms::server_line(line, sizeof line, s, ms, "checking", "online", "online · %d ms", "down", "update");
    };
    CHECK(say(Server::checking, -1) && !std::strcmp(line, "checking"));
    CHECK(say(Server::online, 42) && !std::strcmp(line, "online · 42 ms"));
    CHECK(say(Server::online, -1) && !std::strcmp(line, "online"));
    CHECK(say(Server::unreachable, 42) && !std::strcmp(line, "down"));
    CHECK(say(Server::update, -1) && !std::strcmp(line, "update"));
    char tiny[4];
    CHECK(rooms::server_line(tiny, sizeof tiny, Server::online, 42, "c", "o", "online · %d ms", "d", "u") == 0 && !tiny[0]);
    // a new RoomsNet says "checking" until an answer comes
    CHECK(RoomsNet::View{}.server == Server::checking && RoomsNet::View{}.server_ms == -1);
}

// Home's "N public rooms open now": the rooms of the default list this app can join, asked for
// only on home, at most once a minute, never before a 429's wait; the line only when some are open.
void test_home_open_count()
{
    const char *body = R"({"rooms":[
  {"room":"AAAAAAAAAAAAAAAAAAAAAA","name":"Couch chaos","host":"Sam","tag":"4F2A","proto":2,"caps":["ps5app"],"slots":[1,4],"age_s":30},
  {"room":"BBBBBBBBBBBBBBBBBBBBBB","name":"Full house","host":"Ana","tag":"1A2B","proto":2,"caps":["ps5app"],"slots":[4,4],"age_s":30},
  {"room":"CCCCCCCCCCCCCCCCCCCCCC","name":"Far future","host":"Kim","tag":"9C9C","proto":9,"caps":["ps5app"],"slots":[1,4],"age_s":30},
  {"lid":"AbCdEfGh12345678","locked":true,"slots":[2,4],"age_s":1500}
 ],"next":null})";
    rooms::List l;
    CHECK(rooms::parse_list(body, std::strlen(body), l) && l.n == 3);
    // the Join list's default shows the full room too, never the one this app can't join, nor a lock
    CHECK(rooms::open_count(l) == 2);
    l.off = true;
    CHECK(rooms::open_count(l) == 0);
    CHECK(rooms::open_count(rooms::List{}) == 0);

    char line[64];
    CHECK(rooms::open_line(line, sizeof line, 0, "1 room", "%d rooms") == 0 && line[0] == 0);
    CHECK(rooms::open_line(line, sizeof line, -1, "1 room", "%d rooms") == 0 && line[0] == 0);
    CHECK(rooms::open_line(line, sizeof line, 1, "1 room", "%d rooms") && !std::strcmp(line, "1 room"));
    CHECK(rooms::open_line(line, sizeof line, 7, "1 room", "%d rooms") && !std::strcmp(line, "7 rooms"));
    char tiny[4];
    CHECK(rooms::open_line(tiny, sizeof tiny, 12, "1 room", "%d rooms") == 0 && tiny[0] == 0);

    const std::uint64_t s = 1000000;
    CHECK(rooms::kOpenCountS >= 60);
    CHECK(RoomsNet::count_due(true, 0, 0, 0));                 // home shown, never asked
    CHECK(RoomsNet::count_due(true, 61 * s, 60 * s, 0));       // a minute on
    CHECK(!RoomsNet::count_due(true, 59 * s, 60 * s, 0));      // not yet
    CHECK(!RoomsNet::count_due(false, 61 * s, 60 * s, 0));     // not on home
    CHECK(!RoomsNet::count_due(true, 61 * s, 60 * s, 90 * s)); // the hub said wait
}

void test_status_preview_push()
{
    rooms::Card f[3];
    std::snprintf(f[0].room, sizeof f[0].room, "%s", "lobbyA");
    std::snprintf(f[1].room, sizeof f[1].room, "%s", "lobbyB");
    std::snprintf(f[2].room, sizeof f[2].room, "%s", "lobbyC");
    const char *st = R"({"every_s":60,"rooms":{"lobbyA":{"listed":false,"slots":[2,4],"game":{"title":"ASTRO BOT","id":"PPSA02345"},"pw":false,"locked":false,"proto":2},
                         "lobbyC":{"listed":true,"slots":[1,3],"pw":true,"locked":true,"pk":"KEY"}}})";
    int every = 0;
    const int n = rooms::parse_status(st, std::strlen(st), f, 3, &every);
    CHECK(every == 60 && !std::strcmp(f[0].vis, "friends"));
    CHECK(n == 2 && !std::strcmp(f[0].room, "lobbyA") && f[0].in == 2 && !std::strcmp(f[0].game_title, "ASTRO BOT"));
    CHECK(!std::strcmp(f[1].room, "lobbyC") && f[1].locked && f[1].pw && !std::strcmp(f[1].pk, "KEY"));
    const char *ids[] = {"lobbyA", "bad id!", "lobbyC"};
    char q[128];
    CHECK(rooms::status_query(q, sizeof q, ids, 3) && !std::strcmp(q, "/rooms/status?r=lobbyA,lobbyC"));

    const char *pv = R"({"proto": 2, "caps": ["chat","ready","seat_move","group","preview"],
 "host": {"name": "Sam", "tag": "4F2A", "ver": "13.0.0", "playing_for_min": 42},
 "room": {"name": "Couch chaos", "visibility": "public", "size": 4, "pw": true,
          "approval": "ask", "chat": "quick", "lang": "en", "region": "eu-west", "watchers": 1},
 "game": {"id": "PPSA01234", "title": "It Takes Two", "players": "1-2", "genre": null},
 "stream": {"res": "1080p", "fps": 60, "codec": "hevc", "kbps": 15000, "hdr": false},
 "host_link": {"rtt_ms": 2, "tier": "excellent"},
 "players": [{"name": "Sam", "seat": 1, "kind": "host"},
             {"name": "Mia", "seat": 2, "kind": "ps5", "tier": "good", "rtt_ms": 31},
             {"name": "Lee", "seat": 3, "kind": "web", "tier": "playable", "rtt_ms": 74}],
 "asking": 1})";
    rooms::Preview p;
    CHECK(rooms::parse_preview(pv, std::strlen(pv), p));
    CHECK(p.ok && p.proto == 2 && p.cap_chat && !p.cap_voice && p.playing_min == 42 && p.size == 4 && p.pw);
    CHECK(!std::strcmp(p.res, "1080p") && p.fps == 60 && p.kbps == 15000 && p.link_rtt == 2);
    CHECK(p.n_players == 3 && p.players[2].rtt_ms == 74 && !std::strcmp(p.players[1].tier, "good"));
    CHECK(!std::strcmp(p.game_players, "1-2") && p.asking == 1);
    // the hub's relayed copy
    char relayed[2400];
    std::snprintf(relayed, sizeof relayed, "{\"data\":%s}", pv);
    rooms::Preview p2;
    CHECK(rooms::parse_preview(relayed, std::strlen(relayed), p2) && p2.n_players == 3);
    CHECK(!rooms::parse_preview("{}", 2, p2));

    rooms::RoomState rs;
    const char *push = R"({"room":{"name":"Couch chaos","size":4,"players":[{"id":1,"name":"Sam","color":[0,0,255]},
        {"id":2,"name":"Mia","you":true}],"you":{"rtt_ms":31,"tier":"good"},"host_link":{"rtt_ms":2,"tier":"excellent"},
        "chat":"quick","voice":"ptt","muted":{"voice":false,"chat":true}}})";
    CHECK(rooms::parse_room_push(push, std::strlen(push), rs));
    CHECK(rs.known && rs.n_players == 2 && rs.players[1].you && rs.players[0].color == 0x0000ff);
    CHECK(rs.you_rtt == 31 && !std::strcmp(rs.link_tier, "excellent") && !std::strcmp(rs.chat, "quick"));
    CHECK(rs.muted_chat && !rs.muted_voice && !std::strcmp(rs.voice, "ptt"));
    const char *vp = R"({"voice":{"speaking":[1],"paused":null,"mode":"open"}})";
    CHECK(rooms::parse_room_push(vp, std::strlen(vp), rs) && rs.players[0].speaking && !rs.players[1].speaking);
    CHECK(!std::strcmp(rs.voice, "open"));
    // a new room message keeps who is speaking
    CHECK(rooms::parse_room_push(push, std::strlen(push), rs) && rs.players[0].speaking);
    const char *mu = R"({"muted":{"voice":true,"chat":false}})";
    CHECK(rooms::parse_room_push(mu, std::strlen(mu), rs) && rs.muted_voice && !rs.muted_chat);
    const char *pz = R"({"voice":{"paused":"poor"}})";
    CHECK(rooms::parse_room_push(pz, std::strlen(pz), rs) && !std::strcmp(rs.paused, "poor"));
    CHECK(!rooms::parse_room_push("{\"status\":{}}", 13, rs));
    // the engine's chat and voice (API.md "Play Rooms chat and voice")
    rooms::RoomState cs;
    const char *cm = R"({"comms":{"notice":1,"accepted":false,"chat":"on","voice":"ptt","caps":["chat","voice"]}})";
    CHECK(rooms::parse_room_push(cm, std::strlen(cm), cs) && cs.comms_known && cs.notice_ver == 1 && !cs.accepted &&
          !std::strcmp(cs.chat, "on") && !std::strcmp(cs.voice, "ptt") && cs.cap_voice);
    const char *vs = R"({"voice":{"mode":"ptt","you":2,"mic":"on","ptt":false,"paused":null,"stepped":true,"kbps":12,
        "frame_ms":40,"speaking":[3],"people":[{"sid":0,"name":"Sam","player":1,"host":true,"muted":false,"paused":null,"mic":"on"},
        {"sid":3,"name":"Mia","player":3,"host":false,"muted":true,"paused":"poor","mic":"off"}]}})";
    CHECK(rooms::parse_room_push(vs, std::strlen(vs), cs) && cs.you_sid == 2 && cs.mic_on && cs.stepped && cs.kbps == 12 &&
          cs.frame_ms == 40 && cs.n_people == 2);
    CHECK(cs.people[0].host && cs.people[0].mic && !cs.people[0].speaking && cs.people[1].speaking &&
          cs.people[1].muted && cs.people[1].paused && !cs.people[1].mic);
    const char *sp = R"({"voice":{"speaking":[0]}})";
    CHECK(rooms::parse_room_push(sp, std::strlen(sp), cs) && cs.people[0].speaking && !cs.people[1].speaking &&
          cs.n_people == 2 && cs.kbps == 12);
    const char *rf = R"({"comms_refused":{"what":"chat","why":"slow_down","retry_ms":2500}})";
    const std::uint32_t rev = cs.refused_rev;
    CHECK(rooms::parse_room_push(rf, std::strlen(rf), cs) && cs.refused_rev == rev + 1 &&
          !std::strcmp(cs.refused_why, "slow_down") && cs.retry_ms == 2500 && !std::strcmp(cs.refused_what, "chat"));
    // The host's ready check: the ask, then the room push says who is ready (this player by `you`).
    rooms::RoomState rd;
    const char *ask = R"({"ready":{"left_s":30}})";
    CHECK(rooms::parse_room_push(ask, std::strlen(ask), rd) && rd.ready_rev == 1 && rd.ready_left_s == 30 &&
          rd.ready_asked && !rd.ready_said);
    const char *live = R"({"room":{"players":[{"name":"Alex","player":1,"host":true},{"name":"Sam","id":7,"you":true},)"
                       R"({"name":"Mia","id":8}],"ready":{"left_s":21,"asked":[7,8],"ready":[8],"all":false}},"status":{}})";
    CHECK(rooms::parse_room_push(live, std::strlen(live), rd) && rd.ready_left_s == 21 && rd.ready_asked &&
          !rd.ready_said && !rd.ready_all && rd.ready_rev == 1);
    const char *said = R"({"room":{"players":[{"name":"Sam","id":7,"you":true}],"ready":{"left_s":20,"asked":[7,8],"ready":[8,7],"all":true}}})";
    CHECK(rooms::parse_room_push(said, std::strlen(said), rd) && rd.ready_said && rd.ready_all);
    const char *over = R"({"room":{"players":[{"name":"Sam","id":7,"you":true}],"ready":null}})";
    CHECK(rooms::parse_room_push(over, std::strlen(over), rd) && rd.ready_left_s == -1 && !rd.ready_asked);
    // The host's TV: an ask from the host's own device ("It's me") and the ready check's ✓s.
    CompanionDoc doc;
    const char *hd = R"({"doc":{"paired":true,"together":{"open":true,"pending":[{"id":5,"name":"Alex","own":true}],)"
                     R"("guests":[{"id":7,"player":2,"name":"Sam"},{"id":8,"player":3,"name":"Mia"}],)"
                     R"("room":{"name":"Couch","ready":{"left_s":12,"asked":[7,8],"ready":[8],"all":false}}}}})";
    CHECK(parse_companion_doc(hd, std::strlen(hd), doc) && doc.n_asks == 1 && doc.asks[0].own && doc.n_guests == 2);
    CHECK(doc.room.ready_left_s == 12 && doc.room.ready_asked == 2 && doc.room.ready_n == 1 && !doc.room.ready_all &&
          !doc.guests[0].ready && doc.guests[1].ready);
    // Who asks, as far as PS5Upload checked: only its `friend` object is proof (never a word).
    CompanionDoc who;
    const char *wd = R"({"doc":{"paired":true,"together":{"open":true,"pending":[)"
                     R"({"id":1,"name":"Sam","came":"again","friend":{"since_unix":1,"last_unix":2,"game":"ASTRO BOT"}},)"
                     R"({"id":2,"name":"Sam","came":"friends","friend":null,"like_friend":"Sam"},)"
                     R"({"id":3,"name":"Jo","came":"friends","friend":true},{"id":4,"name":"Lee","came":"rooms"}]}}})";
    CHECK(parse_companion_doc(wd, std::strlen(wd), who) && who.n_asks == 4);
    CHECK(who.asks[0].friend_ok && !who.asks[0].like_friend[0]);
    CHECK(!who.asks[1].friend_ok && !std::strcmp(who.asks[1].like_friend, "Sam"));
    CHECK(!who.asks[2].friend_ok && !who.asks[2].like_friend[0]);
    CHECK(!who.asks[3].friend_ok);
    CompanionDoc none;
    const char *nd = R"({"doc":{"paired":true,"together":{"open":true,"room":{"name":"Couch","ready":null}}}})";
    CHECK(parse_companion_doc(nd, std::strlen(nd), none) && none.room.known && none.room.ready_left_s == -1);
    CHECK(!none.room.chat_log); // an older PS5Upload: no Chat row on the TV

    // The room's chat on the host's TV (13.1.12): the doc's room.chat_log, merged as it changes
    CompanionDoc cd;
    static Companion::ChatLines cl;
    const char *cdoc = R"({"doc":{"paired":true,"together":{"open":true,"room":{"name":"Couch","chat_log":[)"
                       R"({"id":1,"sid":2,"from":"Mia","host":false,"t":3,"quick":2},)"
                       R"({"id":2,"sid":0,"from":"Ann","host":true,"t":4,"text":"hi all"}]}}}})";
    CHECK(parse_companion_doc(cdoc, std::strlen(cdoc), cd, &cl) && cd.room.chat_log && cl.present && cl.n == 2);
    CHECK(cl.line[0].quick == 2 && !std::strcmp(cl.line[0].from, "Mia") && !cl.host[0]);
    CHECK(!std::strcmp(cl.line[1].text, "hi all") && cl.host[1]);
    chat::Log lg;
    long long last = -1;
    bool primed = false;
    std::uint64_t now = 100000000;
    CHECK(Companion::merge_chat(cl, lg, &last, &primed, now) && lg.size() == 2 && last == 2);
    CHECK(lg.unread() == 0); // already there when the TV looked: history, no toasts
    const chat::Line *recent[3];
    CHECK(lg.recent(recent, 3, now) == 0 && lg.at(1).mine);
    CHECK(!Companion::merge_chat(cl, lg, &last, &primed, now + 1000)); // the same doc again: nothing new
    const char *cdoc2 = R"({"doc":{"paired":true,"together":{"open":true,"room":{"chat_log":[)"
                        R"({"id":2,"sid":0,"from":"Ann","host":true,"text":"hi all"},)"
                        R"({"id":3,"sid":2,"from":"Mia","host":false,"text":"gg"}]}}}})";
    CHECK(parse_companion_doc(cdoc2, std::strlen(cdoc2), cd, &cl) && cl.n == 2);
    CHECK(Companion::merge_chat(cl, lg, &last, &primed, now + 2000) && lg.size() == 3 && lg.unread() == 1);
    CHECK(lg.recent(recent, 3, now + 3000) == 1 && !std::strcmp(recent[0]->text, "gg"));
    // a new room: ids start again
    const char *cdoc3 = R"({"doc":{"paired":true,"together":{"open":true,"room":{"chat_log":[)"
                        R"({"id":1,"sid":1,"from":"Lee","quick":1}]}}}})";
    CHECK(parse_companion_doc(cdoc3, std::strlen(cdoc3), cd, &cl) && cl.n == 1);
    CHECK(Companion::merge_chat(cl, lg, &last, &primed, now + 4000) && lg.size() == 1 && last == 1);
}

void test_names()
{
    char out[96];
    CHECK(rooms::clean_name("  Sam   the  Great ", out, sizeof out) && !std::strcmp(out, "Sam the Great"));
    CHECK(!rooms::clean_name("visit http://x.io", out, sizeof out));
    CHECK(!rooms::clean_name("me@mail", out, sizeof out));
    CHECK(!rooms::clean_name("\xe2\x80\x8b", out, sizeof out)); // zero-width only
    CHECK(rooms::clean_name("Sa\xe2\x80\x8bm", out, sizeof out) && !std::strcmp(out, "Sam"));
    CHECK(rooms::clean_name("Ѕаm", out, sizeof out)); // Cyrillic letters are letters
    CHECK(rooms::clean_name("abcdefghijklmnopqrstuvwxyz0123", out, sizeof out) && std::strlen(out) == 24);
    CHECK(rooms::password_ok("abcd") && !rooms::password_ok("abc") && !rooms::password_ok("ab\ncd"));
}

void test_chat()
{
    char out[1024];
    CHECK(chat::clean_text("  hi   there ", out, sizeof out, false) && !std::strcmp(out, "hi there"));
    CHECK(chat::clean_text("join ABC-DEF now", out, sizeof out, true) && !std::strcmp(out, "join now"));
    CHECK(chat::clean_text("join abc2ef now", out, sizeof out, true) && !std::strcmp(out, "join now"));
    CHECK(chat::clean_text("HELLOO there", out, sizeof out, true) && !std::strcmp(out, "HELLOO there"));
    CHECK(chat::clean_text("join ABC-DEF now", out, sizeof out, false) && !std::strcmp(out, "join ABC-DEF now"));
    char longer[400];
    std::memset(longer, 'a', 300);
    longer[300] = 0;
    CHECK(chat::clean_text(longer, out, sizeof out, false) == static_cast<std::size_t>(chat::kTextMax));
    CHECK(chat::clean_text("a\x01" "b\xe2\x80\xae" "c", out, sizeof out, false) && !std::strcmp(out, "abc"));
    CHECK(!chat::clean_text("   ", out, sizeof out, false));
    CHECK(chat::looks_like_link("www.x.com", 9) && chat::looks_like_link("bit.ly/abc", 10) &&
          chat::looks_like_link("https://a", 9) && !chat::looks_like_link("ok.", 3) &&
          !chat::looks_like_link("3.5", 3));
    chat::for_display("see example.com now", out, sizeof out, false);
    CHECK(!std::strcmp(out, "see example\xc2\xb7"
                            "com now"));
    chat::for_display("oh shit", out, sizeof out, true);
    CHECK(!std::strcmp(out, "oh ****"));
    CHECK(chat::quick_message(out, sizeof out, 5) && !std::strcmp(out, "{\"chat\":{\"quick\":5}}"));
    CHECK(!chat::quick_message(out, sizeof out, 17));
    CHECK(chat::text_message(out, sizeof out, "say \"hi\"") && !std::strcmp(out, "{\"chat\":{\"text\":\"say \\\"hi\\\"\"}}"));
    chat::Incoming in;
    const char *a = R"({"chat":{"from":"Mia","quick":3}})";
    CHECK(chat::parse(a, std::strlen(a), in) && in.quick == 3 && !std::strcmp(in.from, "Mia"));
    const char *b = R"({"chat":{"from":"Lee","text":"lag \u0007 here"}})";
    CHECK(chat::parse(b, std::strlen(b), in) && !std::strcmp(in.text, "lag here"));
    const char *c = R"({"chat":{"error":"slow"}})";
    CHECK(chat::parse(c, std::strlen(c), in) && !std::strcmp(in.error, "slow"));
    const char *d = R"({"chat":{"from":"X","quick":99}})";
    CHECK(!chat::parse(d, std::strlen(d), in));

    chat::Rate r;
    CHECK(r.take(1000000) && !r.take(2000000) && r.take(3100000));
    std::uint64_t t = 3100000;
    int ok = 0;
    for (int i = 0; i < 20; ++i)
        t += 2100000, ok += r.take(t) ? 1 : 0;
    CHECK(ok < 20 && ok >= 8); // 10 a minute at most

    chat::Log log;
    log.add("Mia", 2, "", 1000000, false);
    log.add("Mia", 2, "", 2000000, false);
    log.add("Lee", 0, "hi", 3000000, false);
    log.add("Me", 1, "", 3500000, true);
    CHECK(log.size() == 3 && log.at(0).times == 2 && log.unread() == 3);
    const chat::Line *rec[3];
    CHECK(log.recent(rec, 3, 8500000) == 2 && !std::strcmp(rec[1]->from, "Me"));
    log.read_all();
    CHECK(log.unread() == 0);
    for (int i = 0; i < 60; ++i)
        log.add("x", 0, i % 2 ? "a" : "b", 10000000 + static_cast<std::uint64_t>(i), false);
    CHECK(log.size() == chat::Log::kLines);
    // the engine's lines: ids, "x" (the same line again replaces it), the history after the notice
    chat::Log e;
    const char *h = R"({"chat_history":[{"id":1,"sid":0,"from":"Sam","quick":1},{"id":2,"sid":3,"from":"Mia","text":"hi"}]})";
    CHECK(chat::parse_history(h, std::strlen(h), e, 20000000) == 2 && e.size() == 2 && e.unread() == 0);
    CHECK(e.at(1).id == 2 && !std::strcmp(e.at(1).text, "hi"));
    const chat::Line *recent[3];
    CHECK(e.recent(recent, 3, 20000000) == 0); // history is not news over the game
    // back in the room, the same words again: counted on the history's line, which is ours now
    chat::Log again;
    chat::parse_history(h, std::strlen(h), again, 20000000);
    again.add("Mia", 0, "hi", 21000000, true);
    CHECK(again.size() == 2 && again.at(1).mine && again.at(1).times == 2);
    const char *x = R"({"chat":{"id":2,"sid":3,"from":"Mia","text":"hi","x":3}})";
    CHECK(chat::parse(x, std::strlen(x), in) && in.id == 2 && in.x == 3 && in.sid == 3);
    e.add_line(in, 21000000, false);
    CHECK(e.size() == 2 && e.at(1).times == 3 && e.unread() == 1);
}

void test_voice()
{
    std::uint8_t opus[40];
    for (int i = 0; i < 40; ++i)
        opus[i] = static_cast<std::uint8_t>(i);
    std::uint8_t f[64];
    CHECK(voice::up_frame(f, sizeof f, 0x1234, 200, opus, 40) == 44);
    CHECK(f[0] == 0x0A && f[1] == 0x12 && f[2] == 0x34 && f[3] == 200 && f[4] == 0 && f[43] == 39);
    CHECK(!voice::up_frame(f, sizeof f, 1, 1, opus, 0));
    std::uint8_t big[300];
    CHECK(!voice::up_frame(big, sizeof big, 1, 1, big, 256));

    std::uint8_t b[] = {0x0B, 2, 1, 0, 7, 3, 0xa, 0xb, 0xc, 3, 0x12, 0x34, 1, 0xd};
    voice::Item it[3];
    CHECK(voice::parse_down(b, sizeof b, it, 3) == 2);
    CHECK(it[0].speaker == 1 && it[0].seq == 7 && it[0].len == 3 && it[0].opus[2] == 0xc);
    CHECK(it[1].speaker == 3 && it[1].seq == 0x1234 && it[1].len == 1 && it[1].opus[0] == 0xd);
    b[1] = 3; // says 3, holds 2
    CHECK(voice::parse_down(b, sizeof b, it, 3) == -1);
    b[1] = 2;
    CHECK(voice::parse_down(b, sizeof b - 1, it, 3) == -1);
    b[0] = 7; // the timed video kind is not voice
    CHECK(voice::parse_down(b, sizeof b, it, 3) == -1);
    char m[64];
    CHECK(voice::mic_message(m, sizeof m, "ptt_down") && !std::strcmp(m, "{\"mic\":\"ptt_down\"}"));

    std::int16_t pcm[320] = {};
    CHECK(voice::level_of(pcm, 320) == 0);
    for (int i = 0; i < 320; ++i)
        pcm[i] = static_cast<std::int16_t>(i % 2 ? 16000 : -16000); // about -6 dBFS
    const int loud = voice::level_of(pcm, 320);
    CHECK(loud > 210 && loud < 240);
    for (int i = 0; i < 320; ++i)
        pcm[i] = static_cast<std::int16_t>(i % 2 ? 30 : -30); // about -61 dBFS
    CHECK(voice::level_of(pcm, 320) < 10);

    voice::Gate g;
    std::uint64_t now = 1000000;
    for (int i = 0; i < 50; ++i, now += 20000)
        CHECK(!g.feed(20, now)); // a quiet room never opens it
    CHECK(g.feed(220, now)); // a word
    now += 20000;
    CHECK(g.feed(20, now)); // the hangover keeps it open
    now += 300000;
    CHECK(!g.feed(20, now)); // and then it closes

    voice::Allow a;
    CHECK(!std::strcmp(voice::why_not(a), "off")); // the mic is off on every join
    a.mic_on = true;
    a.room = "ptt";
    a.silent = 0;
    CHECK(!std::strcmp(voice::why_not(a), "hold") && !voice::may_send(a));
    a.talk_held = true;
    CHECK(voice::may_send(a));
    a.in_front = false;
    CHECK(!std::strcmp(voice::why_not(a), "behind"));
    a.in_front = true;
    a.silent = 4;
    CHECK(!std::strcmp(voice::why_not(a), "mic_muted"));
    a.silent = 5;
    CHECK(!std::strcmp(voice::why_not(a), "no_mic"));
    a.silent = 0;
    a.host_muted = true;
    CHECK(!std::strcmp(voice::why_not(a), "muted"));
    a.host_muted = false;
    a.room = "off";
    CHECK(!std::strcmp(voice::why_not(a), "room_off"));
    a.room = "ptt";
    a.talk_held = false;
    a.mode = voice::Mode::open; // open mic only where the room allows it
    CHECK(!voice::may_send(a));
    a.room = "open";
    CHECK(voice::may_send(a));
    // "Mic on/off" (PS4 and PS5 alike): a mic left on sends speech only, never silence; the talk
    // key held sends every frame
    CHECK(!voice::send_frame(a, false) && voice::send_frame(a, true));
    a.talk_held = true;
    CHECK(voice::send_frame(a, false));
    a.talk_held = false;
    {
        // a quiet room through the gate: nothing goes; a word does
        voice::Gate q;
        std::uint64_t t = 1;
        int sent = 0;
        for (int i = 0; i < 100; ++i, t += 20000)
            sent += voice::send_frame(a, q.feed(30, t)) ? 1 : 0;
        CHECK(sent == 0);
        CHECK(voice::send_frame(a, q.feed(200, t)));
    }
    a.paused = true;
    CHECK(!std::strcmp(voice::why_not(a), "paused"));

    voice::Ptt p;
    CHECK(!p.update(false) && !std::strcmp(p.update(true), "ptt_down") && !p.update(true) &&
          !std::strcmp(p.update(false), "ptt_up"));

    voice::Mixer mx;
    CHECK(mx.gain_q8(3) == 256 && mx.volume(3) == 100);
    mx.set_volume(3, 150);
    mx.set_muted(4, true);
    CHECK(mx.gain_q8(3) == 384 && mx.gain_q8(4) == 0 && mx.muted(4) && !mx.muted(3));
    mx.set_volume(3, 999);
    CHECK(mx.volume(3) == 200);

    voice::Duck dk;
    int gq = 0;
    for (int i = 0; i < 40; ++i)
        gq = dk.step(true, 256); // about 200 ms
    CHECK(gq < 17500 && gq > 15500); // -6 dB
    for (int i = 0; i < 400; ++i)
        gq = dk.step(false, 256);
    CHECK(gq > 32000);
    dk.set_level(0);
    CHECK(dk.step(true, 256) > 32000);
}

void test_ptt_chord()
{
    namespace pb = proto::pad;
    Chords c;
    auto o = c.update(pb::kCreate | pb::kCross, 1000);
    CHECK((o.buttons & pb::kCreate) && !o.talk); // a plain room: Create is the game's
    c.set_ptt_on_create(true);
    o = c.update(pb::kCreate | pb::kCross, 2000);
    CHECK(!(o.buttons & pb::kCreate) && (o.buttons & pb::kCross) && o.talk);
    o = c.update(pb::kCross, 3000);
    CHECK(!o.talk && !(o.buttons & pb::kCreate));
    // the PS chord still works with push-to-talk on
    o = c.update(Chords::kBase | pb::kCreate, 4000);
    o = c.update(Chords::kBase | pb::kCreate, 4000 + Chords::kHoldUs);
    CHECK(o.ps_sent && (o.buttons & pb::kPs) && !(o.buttons & pb::kCreate) && o.talk);
    // OPTIONS + TOUCHPAD, then △: the Room menu; △ never reaches the game, and no PS press follows
    Chords m;
    o = m.update(Chords::kBase, 10000);
    o = m.update(Chords::kBase | pb::kTriangle, 20000);
    CHECK(o.room_menu && !(o.buttons & pb::kTriangle) && !(o.buttons & Chords::kBase));
    o = m.update(Chords::kBase | pb::kTriangle, 30000);
    CHECK(!o.room_menu); // once per press
    o = m.update(Chords::kBase, 20000 + Chords::kHoldUs * 2);
    CHECK(!o.ps_sent && !(o.buttons & pb::kPs));
    o = m.update(0, 20000 + Chords::kHoldUs * 3);
    o = m.update(pb::kTriangle, 20000 + Chords::kHoldUs * 3 + 1000);
    CHECK((o.buttons & pb::kTriangle) && !o.room_menu); // a plain △ is the game's
}

void test_notice()
{
    CHECK(notice::needed(notice::Need::chat, 0) && notice::needed(notice::Need::public_room, 0));
    CHECK(!notice::needed(notice::Need::private_play, 0));
    CHECK(!notice::needed(notice::Need::voice, notice::kVersion));
    CHECK(notice::needed(notice::Need::voice, notice::kVersion - 1));
}

void test_engine_ids()
{
    Settings s;
    Host *a = s.remember_id("engA", "192.168.1.5", 19113, "Desk");
    std::strcpy(a->token, "tokA");
    // the computer moved: the same row, the token kept (no surprise re-pair)
    Host *b = s.remember_id("engA", "192.168.1.9", 19113, "Desk");
    CHECK(a == b && !std::strcmp(b->addr, "192.168.1.9") && !std::strcmp(b->token, "tokA"));
    // two engines over Tailscale share one forward: never each other's token
    Host *t1 = s.remember_id("engT1", "127.0.0.1", 9182, "Laptop");
    std::strcpy(t1->token, "tokT1");
    Host *t2 = s.remember_id("engT2", "127.0.0.1", 9182, "Docker");
    CHECK(t1 != t2 && !t2->token[0] && !std::strcmp(t1->token, "tokT1"));
    CHECK(s.find_id("engT1") == t1 && s.find_id("engT2") == t2 && !s.find_id("nope"));
    // a row from before ids becomes the engine's once it answers there
    Host *old = s.remember("10.0.0.3", 19113, "Old");
    std::strcpy(old->token, "tokOld");
    Host *now = s.remember_id("engOld", "10.0.0.3", 19113, nullptr);
    CHECK(now == old && !std::strcmp(now->token, "tokOld") && !std::strcmp(now->id, "engOld"));
    s.notice = notice::kVersion;
    s.duck = 2;
    s.f_nopw = true;
    std::snprintf(s.f_lang, sizeof s.f_lang, "%s", "pt-BR");
    std::snprintf(s.sort, sizeof s.sort, "%s", "latency");
    char text[4096];
    s.write(text, sizeof text);
    Settings r;
    r.parse(text, std::strlen(text));
    CHECK(r.find_id("engA") && !std::strcmp(r.find_id("engA")->token, "tokA"));
    CHECK(r.find_id("engT2") && r.find_id("engT1") && r.find_id("engT1") != r.find_id("engT2"));
    CHECK(!std::strcmp(r.find_id("engT1")->token, "tokT1"));
    CHECK(r.notice == notice::kVersion && r.duck == 2 && r.f_nopw && r.f_myver && !std::strcmp(r.f_lang, "pt-BR"));
    CHECK(!std::strcmp(r.sort, "latency"));
}

void test_hello_rooms()
{
    char h[1024];
    proto::ClientCaps caps{"13.0.0", true, true, true, true};
    proto::HelloExtras x;
    x.device = "AAECAwQFBgcICQoLDA0ODw";
    x.knock_via = "rooms";
    x.rooms = true;
    CHECK(proto::hello_ex(h, sizeof h, "", nullptr, "Mia", caps, x));
    CHECK(std::strstr(h, "\"device\":\"AAECAwQFBgcICQoLDA0ODw\"") && std::strstr(h, "\"knock\":{\"via\":\"rooms\"}"));
    CHECK(std::strstr(h, "\"proto\":2,\"caps\":[\"rooms\""));
    // a resume never knocks again
    CHECK(proto::hello_ex(h, sizeof h, "", "tok", "Mia", caps, x) && !std::strstr(h, "\"knock\":{"));
    proto::HelloExtras g;
    g.no_media = true;
    g.group = "tok1";
    CHECK(proto::hello_ex(h, sizeof h, "", nullptr, "Sam", caps, g) && std::strstr(h, "\"media\":false") &&
          std::strstr(h, "\"group\":\"tok1\""));
    proto::GuestEvent e;
    const char *k = R"({"knock":"challenge","c":"q83vEjRWeJA","pk":"BAAA"})";
    CHECK(proto::parse_guest(k, std::strlen(k), e) && e.type == proto::GuestEvent::knock &&
          !std::strcmp(e.knock_state, "challenge") && !std::strcmp(e.challenge, "q83vEjRWeJA") && !std::strcmp(e.pk, "BAAA"));
    const char *n = R"({"knock":"no","why":"password","left":4})";
    CHECK(proto::parse_guest(n, std::strlen(n), e) && !std::strcmp(e.why, "password") && e.tries_left == 4);
    const char *t = R"x({"name_taken":{"suggest":"Sam (2)"}})x";
    CHECK(proto::parse_guest(t, std::strlen(t), e) && e.type == proto::GuestEvent::name_taken &&
          !std::strcmp(e.suggest, "Sam (2)"));
    const char *j = R"({"stage":"joined","player":2,"token":"t","lobby":"LobbyId123"})";
    CHECK(proto::parse_guest(j, std::strlen(j), e) && !std::strcmp(e.lobby, "LobbyId123"));
}

void test_keyboard()
{
    textkb::Keyboard k;
    k.reset("", 8, false);
    CHECK(k.press() == false && !std::strcmp(k.text(), "q"));
    k.move(1, 0);
    k.press();
    CHECK(!std::strcmp(k.text(), "qw"));
    k.move(0, -1); // up from row 0 wraps to the bottom row
    CHECK(k.row() == 3);
    const char *label;
    CHECK(k.key(k.row(), k.col(), &label) == textkb::k_symbols);
    k.move(1, 0);
    CHECK(k.key(k.row(), k.col(), &label) == textkb::k_space);
    k.press();
    k.move(1, 0);
    CHECK(k.key(k.row(), k.col(), &label) == textkb::k_delete);
    k.press();
    CHECK(!std::strcmp(k.text(), "qw"));
    k.move(1, 0);
    CHECK(k.key(k.row(), k.col(), &label) == textkb::k_done && k.press());
    k.move(1, 0); // wraps to Shift
    CHECK(k.key(k.row(), k.col(), &label) == textkb::k_shift);
    k.press();
    k.move(0, 1); // to row 0, a capital once
    k.press();
    k.press();
    CHECK(!std::strcmp(k.text(), "qwQq"));
    for (int i = 0; i < 10; ++i)
        k.type("x");
    CHECK(k.chars() == 8);
    k.reset("", 64, true);
    k.type("a");
    k.type("b");
    char s[64];
    k.shown(s, sizeof s, true);
    CHECK(!std::strcmp(s, "\xe2\x80\xa2"
                          "b"));
    k.shown(s, sizeof s, false);
    CHECK(!std::strcmp(s, "\xe2\x80\xa2\xe2\x80\xa2"));
    k.reset("Ж", 8, false);
    k.del();
    CHECK(!std::strcmp(k.text(), ""));
}

void test_seats()
{
    // Many controllers on one PS5 (integration design (d)): one starts, the others hold ✕ 1 s.
    seats::Seats s;
    s.pad(10, "Alex", true, 0);
    s.pad(11, "Sam", true, 0);
    s.set_primary(10);
    CHECK(s.count() == 2 && s.at(0).state == seats::State::playing && s.at(1).state == seats::State::idle);
    // a short press is nothing
    CHECK(!s.hold(11, true, 100000) && !s.hold(11, false, 400000) && s.at(1).state == seats::State::idle);
    CHECK(!s.hold(11, true, 500000));
    CHECK(s.hold(11, true, 1500000) && s.at(1).state == seats::State::asking);
    s.joined(11, 3, "tokSam");
    CHECK(s.at(1).state == seats::State::playing && s.at(1).player == 3);
    // the controller goes off: the place is kept 60 s, then left
    s.pad(11, "Sam", false, 2000000);
    CHECK(s.at(1).state == seats::State::away && !s.expired(11, 50000000));
    CHECK(s.expired(11, 63000000));
    // back in time: resumes with its token
    s.pad(11, "Sam", true, 30000000);
    CHECK(s.at(1).state == seats::State::playing && !std::strcmp(s.at(1).token, "tokSam"));
    s.left(11);
    CHECK(s.at(1).state == seats::State::idle && !s.at(1).token[0]);
    // the game is full
    s.pad(12, "Mia", true, 0);
    s.set_full(true);
    CHECK(!s.hold(12, true, 100) && !s.hold(12, true, 2000000) && s.at(2).state == seats::State::idle);
    CHECK(s.playing() == 1);
    // a new controller's group: the first player's token, or once they left (release) a seat's
    seats::Seats g;
    g.pad(11, "Sam", true, 0);
    g.pad(12, "Mia", true, 0);
    CHECK(!std::strcmp(seats::group_token(g, "tokAlex", false), "tokAlex"));
    CHECK(!seats::group_token(g, "tokAlex", true)[0]); // released, nobody else plays: none
    CHECK(g.hold(11, true, 1) == false && g.hold(11, true, 1500000));
    g.joined(11, 2, "tokSam");
    CHECK(!std::strcmp(seats::group_token(g, "tokAlex", true), "tokSam"));
    CHECK(!std::strcmp(seats::group_token(g, "tokAlex", false), "tokAlex"));
}

void test_seal()
{
    // A room key, as the host engine would make it.
    std::uint8_t room_sk[32];
    br_sha256_context h;
    br_sha256_init(&h);
    br_sha256_update(&h, "room key for tests", 18);
    br_sha256_out(&h, room_sk);
    br_ec_private_key sk{BR_EC_secp256r1, room_sk, 32};
    std::uint8_t pk[BR_EC_KBUF_PUB_MAX_SIZE];
    CHECK(br_ec_compute_pub(&br_ec_p256_m31, nullptr, pk, &sk) == 65);
    char pk64[100];
    invite::b64url(pk, 65, pk64, sizeof pk64);
    const char *challenge = "AAECAwQFBgcICQoLDA0ODw"; // 16 bytes
    char blob[1024];
    const std::size_t n = seal::seal(pk64, challenge, "g7", "hunter22", blob, sizeof blob);
    CHECK(n > 100);
    char plain[512];
    CHECK(seal::open(blob, challenge, room_sk, plain, sizeof plain));
    CHECK(!std::strcmp(plain, "{\"secret\":\"hunter22\",\"gid\":\"g7\",\"challenge\":\"AAECAwQFBgcICQoLDA0ODw\"}"));
    // a room found by its code: the code sealed with the password, or alone (docs/ROOM_CODES.md)
    {
        char cb[1024], cp[512];
        CHECK(seal::seal(pk64, challenge, "g7", "hunter22", cb, sizeof cb, "K7P2Q9"));
        CHECK(seal::open(cb, challenge, room_sk, cp, sizeof cp));
        CHECK(!std::strcmp(cp, "{\"secret\":\"hunter22\",\"code\":\"K7P2Q9\",\"gid\":\"g7\",\"challenge\":\"AAECAwQFBgcICQoLDA0ODw\"}"));
        CHECK(seal::seal(pk64, challenge, "g7", "", cb, sizeof cb, "K7P2Q9"));
        CHECK(seal::open(cb, challenge, room_sk, cp, sizeof cp));
        CHECK(!std::strcmp(cp, "{\"secret\":\"\",\"code\":\"K7P2Q9\",\"gid\":\"g7\",\"challenge\":\"AAECAwQFBgcICQoLDA0ODw\"}"));
        CHECK(seal::seal(pk64, challenge, "g7", "pw", cb, sizeof cb, "") && seal::open(cb, challenge, room_sk, cp, sizeof cp) &&
              !std::strstr(cp, "code"));
    }
    // another challenge (a replay) doesn't open
    CHECK(!seal::open(blob, "BBECAwQFBgcICQoLDA0ODw", room_sk, plain, sizeof plain));
    // a changed byte doesn't open
    blob[n / 2] = blob[n / 2] == 'A' ? 'B' : 'A';
    CHECK(!seal::open(blob, challenge, room_sk, plain, sizeof plain));
    // a bad key seals nothing
    CHECK(!seal::seal("AAAA", challenge, "g", "x", blob, sizeof blob));
    // fixed inputs give a fixed blob (the vector tests/seal_check.py opens with standard libraries)
    std::uint8_t eph[32], nonce[12];
    for (int i = 0; i < 32; ++i)
        eph[i] = static_cast<std::uint8_t>(i + 1);
    for (int i = 0; i < 12; ++i)
        nonce[i] = static_cast<std::uint8_t>(0xa0 + i);
    char b1[1024], b2[1024];
    CHECK(seal::seal_with(pk64, challenge, "g7", "pw", eph, nonce, b1, sizeof b1));
    CHECK(seal::seal_with(pk64, challenge, "g7", "pw", eph, nonce, b2, sizeof b2) && !std::strcmp(b1, b2));
    std::FILE *f = std::fopen("build/host-tests/seal-vector.txt", "w");
    if (f)
    {
        char sk64[64];
        invite::b64url(room_sk, 32, sk64, sizeof sk64);
        std::fprintf(f, "%s\n%s\n%s\n", sk64, challenge, b1);
        std::fclose(f);
    }
    std::uint8_t dec[8];
    CHECK(seal::b64url_decode("AQID", dec, sizeof dec) == 3 && dec[2] == 3);
    CHECK(seal::b64url_decode("A*", dec, sizeof dec) == -1);
}

// The sealed hand-off (13.1.13): the phone seals to the console key with the room id as the salt.
void test_seal_handoff()
{
    std::uint8_t sk[32];
    char pk[90];
    CHECK(seal::keygen(sk, pk, sizeof pk) && std::strlen(pk) == 87);
    std::uint8_t sk2[32];
    char pk2[90];
    CHECK(seal::keygen(sk2, pk2, sizeof pk2) && std::strcmp(pk, pk2)); // a new key each launch
    char again[90];
    CHECK(seal::public_key(sk, again, sizeof again) && !std::strcmp(again, pk));
    const char *room = "QmC7v41CxdU7YX73vWnXjh";
    const char *plain = R"({"invite":{"link":"http://192.168.1.20:19113/join#i=abcdefgh123"},"cc":"7KM29P"})";
    static char blob[3000], out[seal::kHandoffMax + 1];
    const std::size_t n = seal::seal_handoff(pk, room, plain, blob, sizeof blob);
    CHECK(n > 100 && std::strlen(blob) == n);
    CHECK(seal::open_handoff(blob, room, sk, out, sizeof out) && !std::strcmp(out, plain));
    // the hand-off it carries
    invite::Invite inv;
    CHECK(invite::parse_handoff(out, std::strlen(out), inv) && !std::strcmp(inv.cc, "7KM29P") && inv.key[0]);
    // another room (salt), another console's key, a changed byte: it doesn't open
    CHECK(!seal::open_handoff(blob, "QmC7v41CxdU7YX73vWnXjj", sk, out, sizeof out));
    CHECK(!seal::open_handoff(blob, room, sk2, out, sizeof out));
    char bent[3000];
    std::memcpy(bent, blob, n + 1);
    bent[n / 2] = bent[n / 2] == 'A' ? 'B' : 'A';
    CHECK(!seal::open_handoff(bent, room, sk, out, sizeof out));
    CHECK(!seal::open_handoff("AQ", room, sk, out, sizeof out) && !seal::open_handoff("", room, sk, out, sizeof out));
    CHECK(!seal::open_handoff(blob, room, sk, out, 10)); // too small a buffer
    // not the knock's seal: the knock's open (another info) doesn't open it
    CHECK(!seal::open(blob, "QmC7v41CxdU7YX73vWnXjh", sk, out, sizeof out));
    // the longest plaintext still seals and opens; one more byte doesn't seal
    static char longest[seal::kHandoffMax + 2];
    std::memset(longest, 'x', seal::kHandoffMax + 1);
    longest[seal::kHandoffMax + 1] = 0;
    CHECK(!seal::seal_handoff(pk, room, longest, blob, sizeof blob));
    longest[seal::kHandoffMax] = 0;
    CHECK(seal::seal_handoff(pk, room, longest, blob, sizeof blob) &&
          seal::open_handoff(blob, room, sk, out, sizeof out) && std::strlen(out) == seal::kHandoffMax);
    CHECK(!seal::seal_handoff(pk, room, plain, blob, 100)); // too small an out
    CHECK(!seal::seal_handoff("AAAA", room, plain, blob, sizeof blob));

    // Fixed inputs, a fixed blob: the vector tests/seal_check.py opens with standard libraries.
    std::uint8_t csk[32], eph[32], nonce[12];
    for (int i = 0; i < 32; ++i)
        csk[i] = static_cast<std::uint8_t>(0x40 + i), eph[i] = static_cast<std::uint8_t>(i + 1);
    for (int i = 0; i < 12; ++i)
        nonce[i] = static_cast<std::uint8_t>(0xa0 + i);
    char cpk[90];
    CHECK(seal::public_key(csk, cpk, sizeof cpk));
    const char *vp = R"({"code":{"code":"K7M2QX","password":"sesame"},"cc":"7KM29P"})";
    static char v1[1024], v2[1024];
    CHECK(seal::seal_handoff(cpk, room, vp, v1, sizeof v1, eph, nonce));
    CHECK(seal::seal_handoff(cpk, room, vp, v2, sizeof v2, eph, nonce) && !std::strcmp(v1, v2));
    CHECK(seal::open_handoff(v1, room, csk, out, sizeof out) && !std::strcmp(out, vp));
    std::FILE *f = std::fopen("build/host-tests/handoff-vector.txt", "w");
    if (f)
    {
        char sk64[64];
        invite::b64url(csk, 32, sk64, sizeof sk64);
        std::fprintf(f, "%s\n%s\n%s\n%s\n", sk64, room, v1, cpk);
        std::fclose(f);
    }
    std::memset(out, 0, sizeof out);
}
} // namespace

// A line's text and its sender's name can't carry the canvas's private-use references (the app's
// own translated words, drawn from U+E000..U+F8FF) or direction marks.
void test_chat_display_safe()
{
    char out[256];
    // U+E000 + 4 hex digits is how a translated run is referred to (ui/i18n.hpp)
    CHECK(chat::clean_text("hi \xee\x80\x80" "0001 there", out, sizeof out, false) && !std::strcmp(out, "hi 0001 there"));
    CHECK(chat::clean_text("a\xef\xa3\xbf" "b", out, sizeof out, false) && !std::strcmp(out, "ab")); // U+F8FF
    CHECK(chat::clean_text("a\xf3\xb0\x80\x80" "b", out, sizeof out, false) && !std::strcmp(out, "ab")); // U+F0000
    CHECK(chat::clean_text("x\xd8\x9c" "y", out, sizeof out, false) && !std::strcmp(out, "xy")); // U+061C
    CHECK(chat::clean_text("caf\xc3\xa9 \xe6\x97\xa5\xe6\x9c\xac", out, sizeof out, false) &&
          !std::strcmp(out, "caf\xc3\xa9 \xe6\x97\xa5\xe6\x9c\xac")); // ordinary letters stay
    CHECK(chat::clean_from("  Mia \xe2\x80\xae\xee\x80\x80" "0002  Lee ", out, sizeof out) && !std::strcmp(out, "Mia 0002 Lee"));
    CHECK(!chat::clean_from("\xee\x80\x80\xe2\x80\x8b", out, sizeof out) && !out[0]);
    char small[5];
    CHECK(chat::clean_from("ab\xe6\x97\xa5\xe6\x9c\xac", small, sizeof small) == 2 && !std::strcmp(small, "ab")); // whole characters
    chat::Incoming in;
    const char *a = "{\"chat\":{\"from\":\"\\u202eEvil\\ue000\\u200b\",\"text\":\"ok\\ue123 then\"}}";
    CHECK(chat::parse(a, std::strlen(a), in) && !std::strcmp(in.from, "Evil") && !std::strcmp(in.text, "ok then"));
    static chat::Log log;
    const char *h = "{\"chat_history\":[{\"from\":\"A\\ue000b\",\"id\":1,\"text\":\"x\\uf8ffy\"}]}";
    CHECK(chat::parse_history(h, std::strlen(h), log, 1) == 1);
    CHECK(log.size() == 1 && !std::strcmp(log.at(0).from, "Ab") && !std::strcmp(log.at(0).text, "xy"));
}

// A join that carries a pass, a key or a token takes a discovery answer only by engine id.
// The ways a host's "ok" names for a room found by its code (docs/ROOM_CODES.md): its home
// network first, then Tailscale (through the helper), and only addresses that are those.
void test_knock_ways()
{
    // a knock's "no" (audit D5): tries_left (or the older left), and the name offered
    {
        const char *t[] = {"{\"knock\":\"no\",\"why\":\"password\",\"tries_left\":2}",
                           "{\"knock\":\"no\",\"why\":\"password\",\"left\":1}",
                           "{\"knock\":\"no\",\"why\":\"name_taken\",\"suggest\":\"Sam (2)\"}",
                           "{\"knock\":\"no\",\"why\":\"code\"}"};
        json::Token tok[16];
        char why[24], sug[40];
        int left = 0;
        json::Doc d0(tok, 16);
        CHECK(d0.parse(t[0], std::strlen(t[0])));
        sug[0] = 0;
        read_knock_no(d0, 0, why, sizeof why, &left, sug, sizeof sug);
        CHECK(!std::strcmp(why, "password") && left == 2 && !sug[0]);
        json::Doc d1(tok, 16);
        CHECK(d1.parse(t[1], std::strlen(t[1])));
        read_knock_no(d1, 0, why, sizeof why, &left, sug, sizeof sug);
        CHECK(left == 1);
        json::Doc d2(tok, 16);
        CHECK(d2.parse(t[2], std::strlen(t[2])));
        read_knock_no(d2, 0, why, sizeof why, &left, sug, sizeof sug);
        CHECK(!std::strcmp(why, "name_taken") && !std::strcmp(sug, "Sam (2)") && left == -1);
        json::Doc d3(tok, 16);
        CHECK(d3.parse(t[3], std::strlen(t[3])));
        read_knock_no(d3, 0, why, sizeof why, &left, sug, sizeof sug);
        CHECK(!std::strcmp(why, "code") && left == -1);
    }
    // hub errors while knocking (audit D4): wait and knock again, ignore, not listed, the end
    CHECK(hub_error("rate_limited", true) == HubError::retry);
    CHECK(hub_error("rate_limited", false) == HubError::fatal);
    CHECK(hub_error("knock_pending", true) == HubError::ignore && hub_error("not_approved", true) == HubError::ignore);
    CHECK(hub_error("knocks_off", true) == HubError::not_listed && hub_error("no_lobby", false) == HubError::not_listed);
    CHECK(hub_error("no_room", true) == HubError::fatal && hub_error("", true) == HubError::fatal &&
          hub_error(nullptr, true) == HubError::fatal);
    // ... and the words the end screen goes by (13.1.10: too many guests from this network)
    CHECK(hub_error("too_many_seats", true) == HubError::fatal && hub_error("too_many_seats", false) == HubError::fatal);
    CHECK(!std::strcmp(hub_fail_why("too_many_seats"), "too_many_seats"));
    CHECK(!std::strcmp(hub_fail_why("room_full"), "room_full") && !std::strcmp(hub_fail_why("no_room"), "no_room"));
    CHECK(!std::strcmp(hub_fail_why("rate_limited"), "hub") && !std::strcmp(hub_fail_why(nullptr), "hub"));
    // the knock: a room found by its code is its own kind of entry, with the code; others as before
    {
        JoinExtras x;
        std::snprintf(x.via, sizeof x.via, "%s", "friends");
        std::snprintf(x.device, sizeof x.device, "%s", "dev1");
        char k[600];
        json::Writer w(k, sizeof k);
        knock_object(w, x, "Sam", "13.1.10");
        CHECK(w.ok() && std::strstr(k, "\"via\":\"friends\"") && !std::strstr(k, "\"code\""));
        std::snprintf(x.room_code, sizeof x.room_code, "%s", "K7P2Q9");
        json::Writer w2(k, sizeof k);
        knock_object(w2, x, "Sam", "13.1.10");
        // the code never goes in the clear (the hub forwards this part): only that there is one
        CHECK(w2.ok() && std::strstr(k, "{\"via\":\"code\",") && std::strstr(k, "\"code\":true") &&
              !std::strstr(k, "K7P2Q9") && !std::strstr(k, "password"));
        // back after a drop: with the seat's token, whole in the buffer the app gives it
        JoinExtras full = x;
        std::memset(full.device, 'd', sizeof full.device - 1);
        char token[80] = {};
        std::memset(token, 'a', 64);
        char k3[760];
        json::Writer w3(k3, sizeof k3);
        w3.raw("{\"knock\":");
        knock_object(w3, full, "\xF0\x9F\x98\x80\xF0\x9F\x98\x80\xF0\x9F\x98\x80\xF0\x9F\x98\x80\xF0\x9F\x98\x80\xF0\x9F\x98\x80", "13.1.100", token);
        w3.raw("}");
        CHECK(w3.ok() && std::strstr(k3, "\"resume\":\"aaaa"));
        json::Writer w4(k3, sizeof k3);
        knock_object(w4, x, "Sam", "13.1.10", "");
        CHECK(w4.ok() && !std::strstr(k3, "resume"));
    }
    route::Candidate w[4];
    int n = knock_ways("192.168.1.20:19113", "100.101.102.103:19113", w, 4);
    CHECK(n == 2);
    CHECK(w[0].kind == route::Kind::lan && w[0].way == route::Way::direct && !std::strcmp(w[0].addr, "192.168.1.20") &&
          w[0].port == 19113);
    CHECK(w[1].kind == route::Kind::tailscale && w[1].way == route::Way::helper &&
          !std::strcmp(w[1].addr, "100.101.102.103") && w[1].port == 19113);
    // lan first whatever the order they were read in; either alone
    n = knock_ways("", "100.64.0.9:19200", w, 4);
    CHECK(n == 1 && w[0].kind == route::Kind::tailscale && w[0].port == 19200);
    n = knock_ways("10.0.0.5:19113", nullptr, w, 4);
    CHECK(n == 1 && w[0].kind == route::Kind::lan);
    // a Tailscale name (MagicDNS)
    n = knock_ways(nullptr, "den-pc.tail1234.ts.net:19113", w, 4);
    CHECK(n == 1 && w[0].kind == route::Kind::tailscale && !std::strcmp(w[0].addr, "den-pc.tail1234.ts.net"));
    // not ways: a public address, a Tailscale address said as lan, no port, a public address as
    // ts, rubbish
    CHECK(knock_ways("8.8.8.8:19113", "8.8.4.4:19113", w, 4) == 0);
    CHECK(knock_ways("100.101.102.103:19113", "", w, 4) == 0);
    CHECK(knock_ways("192.168.1.20", "100.101.102.103", w, 4) == 0);
    CHECK(knock_ways("192.168.1.20:0", "100.101.102.103:99999", w, 4) == 0);
    CHECK(knock_ways("192.168.1.20:x", "a b:1", w, 4) == 0);
    CHECK(knock_ways(nullptr, nullptr, w, 4) == 0);
    // room for one: the home network's
    n = knock_ways("192.168.1.20:19113", "100.101.102.103:19113", w, 1);
    CHECK(n == 1 && w[0].kind == route::Kind::lan);
    // the knock-only way (a build without WebRTC) is the same lobby, knocked on only
    route::Candidate k;
    CHECK(route_knock("AbCdEfGhIjKlMnOpQrStUh", k) && k.knock_only && k.lobby && k.way == route::Way::rtc &&
          !std::strcmp(k.room, "AbCdEfGhIjKlMnOpQrStUh"));
    CHECK(!route_knock("short", k));
    CHECK(route_rtc("AbCdEfGhIjKlMnOpQrStUh", "", true, k) && !k.knock_only);
}

void test_route_candidates_by_id()
{
    net::Answer found[3] = {};
    // the host's own computer
    net::resolve("192.168.1.20", &found[0].ip_be);
    std::snprintf(found[0].info.name, sizeof found[0].info.name, "%s", "Den PC");
    std::snprintf(found[0].info.id, sizeof found[0].info.id, "%s", "id-real");
    found[0].info.port = 19113;
    // another device answering with the same name (and its own id, or none)
    net::resolve("192.168.1.66", &found[1].ip_be);
    std::snprintf(found[1].info.name, sizeof found[1].info.name, "%s", "Den PC");
    std::snprintf(found[1].info.id, sizeof found[1].info.id, "%s", "id-other");
    found[1].info.port = 19113;
    net::resolve("192.168.1.67", &found[2].ip_be);
    std::snprintf(found[2].info.name, sizeof found[2].info.name, "%s", "Den PC");
    found[2].info.port = 19113;
    route::Candidate out[8];
    // a join with nothing to keep, picked at an address: by name when no id is known
    CHECK(route_candidates(found, 3, "Den PC", "", "192.168.1.20", 19113, out, 8) == 3);
    // a name alone (no id, no address: a room from the hub with no way of its own, audit D1): no
    // engine is taken by its name
    CHECK(route_candidates(found, 3, "Den PC", "", nullptr, 0, out, 8) == 0);
    CHECK(route_candidates(found, 3, "Den PC", "", "", 0, out, 8) == 0);
    // an id known: answers with another id are not it; one without an id still goes by name
    int n = route_candidates(found, 3, "Den PC", "id-real", nullptr, 0, out, 8);
    CHECK(n == 2 && !std::strcmp(out[0].addr, "192.168.1.20") && !std::strcmp(out[1].addr, "192.168.1.67"));
    // carrying a secret: only the engine with the remembered id
    n = route_candidates(found, 3, "Den PC", "id-real", nullptr, 0, out, 8, true);
    CHECK(n == 1 && !std::strcmp(out[0].addr, "192.168.1.20"));
    // carrying a secret and no id remembered: nothing found is added, the handed address stays
    CHECK(route_candidates(found, 3, "Den PC", "", nullptr, 0, out, 8, true) == 0);
    n = route_candidates(found, 3, "Den PC", "", "10.0.0.9", 19113, out, 8, true);
    CHECK(n == 1 && !std::strcmp(out[0].addr, "10.0.0.9"));
}

// The app's files: private by mode, a temp of each write's own, nothing left behind.
void test_files()
{
    char dir[] = "/tmp/play-files-XXXXXX";
    CHECK(mkdtemp(dir) != nullptr);
    char path[96], other[128];
    std::snprintf(path, sizeof path, "%s/settings.txt", dir);
    const mode_t old = umask(0);
    CHECK(files::write_atomic(path, "token=abc\n", 10, files::kPrivate));
    struct stat st;
    CHECK(stat(path, &st) == 0 && (st.st_mode & 0777) == 0600 && st.st_size == 10);
    // written again: replaced whole, still private
    CHECK(files::write_atomic(path, "t=1\n", 4, files::kPrivate));
    CHECK(stat(path, &st) == 0 && (st.st_mode & 0777) == 0600 && st.st_size == 4);
    // a file an older version left open to everyone is closed
    std::snprintf(other, sizeof other, "%s/friends.txt", dir);
    CHECK(files::write_atomic(other, "x", 1, files::kShared));
    CHECK(stat(other, &st) == 0 && (st.st_mode & 0777) == 0644);
    files::set_mode(other, files::kPrivate);
    CHECK(stat(other, &st) == 0 && (st.st_mode & 0777) == 0600);
    umask(old);
    // the old shared temp name is not used: a link left there is not written through
    char trap[128], victim[128];
    std::snprintf(trap, sizeof trap, "%s.new", path);
    std::snprintf(victim, sizeof victim, "%s/victim", dir);
    CHECK(files::write_atomic(victim, "keep", 4, files::kPrivate));
    CHECK(symlink(victim, trap) == 0);
    CHECK(files::write_atomic(path, "t=2\n", 4, files::kPrivate));
    char buf[8] = {};
    FILE *f = std::fopen(victim, "r");
    CHECK(f && std::fread(buf, 1, 4, f) == 4 && !std::memcmp(buf, "keep", 4));
    if (f)
        std::fclose(f);
    // a folder that is not there: false, and no temp left
    std::snprintf(other, sizeof other, "%s/none/x.txt", dir);
    CHECK(!files::write_atomic(other, "x", 1, files::kPrivate));
    files::set_mode(other, files::kPrivate); // a missing file: nothing
    unlink(trap);
    unlink(victim);
    unlink(path);
    std::snprintf(other, sizeof other, "%s/friends.txt", dir);
    unlink(other);
    CHECK(rmdir(dir) == 0); // empty: no temp file was left
}

// A background thread the owner never waits for (core/worker.hpp): the freeze was a thread that
// missed its stop (off and on again between two of its checks) and a join that never came back.
struct SlowWork
{
    Worker w;
    std::atomic<int> alive{0}, most{0}, rounds{0}, started{0};
    static void *main(void *self)
    {
        auto *s = static_cast<SlowWork *>(self);
        const int a = s->alive.fetch_add(1) + 1;
        if (a > s->most.load())
            s->most.store(a);
        s->started.fetch_add(1);
        while (s->w.keep())
        {
            // a round that can't be cut short (a look, a dial), then a wait a kick ends early
            net::sleep_ms(60);
            s->rounds.fetch_add(1);
            for (int i = 0; i < 20 && s->w.keep() && !s->w.take_kick(); ++i)
                net::sleep_ms(10);
        }
        s->alive.fetch_sub(1);
        s->w.finished();
        return nullptr;
    }
};

// Pumps (as each frame does) until the work has done a round after `from`; false after 3 s.
bool worker_works(SlowWork &s, int from)
{
    for (int i = 0; i < 600 && s.rounds.load() <= from; ++i)
    {
        s.w.pump(SlowWork::main, &s);
        net::sleep_ms(5);
    }
    return s.rounds.load() > from;
}

void test_worker()
{
    static SlowWork s;
    s.w.want(true);
    CHECK(s.w.pump(SlowWork::main, &s) && s.w.busy());
    // off and on again at once, many times, as leaving a screen and coming straight back does:
    // nothing here waits for the round in progress (the old code joined a thread that had not
    // seen its stop, for ever)
    const std::uint64_t t0 = net::now_us();
    for (int i = 0; i < 200; ++i)
    {
        s.w.want(false);
        s.w.pump(SlowWork::main, &s);
        s.w.want(true);
        s.w.pump(SlowWork::main, &s);
    }
    const std::uint64_t took = net::now_us() - t0;
    CHECK(took < 60000); // not even one 60 ms round was waited for
    // whether the thread saw a stop or not, the work goes on, with one thread
    CHECK(worker_works(s, s.rounds.load()) && s.most.load() == 1);
    // off for good: it ends by itself and is reaped without a wait
    s.w.want(false);
    for (int i = 0; i < 600 && s.w.busy(); ++i)
        net::sleep_ms(5);
    CHECK(!s.w.busy() && s.alive.load() == 0);
    const int started = s.started.load();
    s.w.pump(SlowWork::main, &s); // reaps; not wanted: none started
    net::sleep_ms(30);
    CHECK(s.started.load() == started && s.alive.load() == 0);
    // wanted again after it ended: a new one
    s.w.want(true);
    CHECK(worker_works(s, s.rounds.load()) && s.started.load() == started + 1 && s.most.load() == 1);
    // on and off while the thread comes and goes, a pump each time: never two at once
    for (int i = 0; i < 400; ++i)
    {
        s.w.want(i % 3 != 0);
        s.w.pump(SlowWork::main, &s);
        net::sleep_ms(1);
    }
    s.w.want(true);
    CHECK(worker_works(s, s.rounds.load()) && s.most.load() == 1);
    // a kick ends the 200 ms wait early: rounds come one after the other while kicked
    const int r0 = s.rounds.load();
    const std::uint64_t k0 = net::now_us();
    while (s.rounds.load() < r0 + 4 && net::now_us() - k0 < 3000000)
    {
        s.w.kick();
        net::sleep_ms(5);
    }
    CHECK(s.rounds.load() >= r0 + 4 && net::now_us() - k0 < 900000); // 4 unkicked rounds take over 1 s
    s.w.stop_and_wait();
    CHECK(!s.w.busy() && s.alive.load() == 0 && s.most.load() == 1);
}

// The host's TV acts on the person chosen, not on the row or seat they were in (stay.hpp).
void test_stay()
{
    // Remove: Sam (id 7) sat in seat 2 when the question came up. Sam left and Lee (id 9) took
    // the seat before ✕: nobody is removed.
    CompanionDoc d;
    const char *a = R"({"doc":{"paired":true,"together":{"open":true,"guests":[{"id":7,"player":2,"name":"Sam"},)"
                    R"({"id":8,"player":3,"name":"Mia"}],"room":{"name":"Couch","blocked":[{"name":"Rex","tag":"AA11"},)"
                    R"({"name":"Kim","tag":"BB22"},{"name":"Old"}]}}}})";
    CHECK(parse_companion_doc(a, std::strlen(a), d));
    CHECK(stay::seat_of(d, 7) == 2 && stay::seat_of(d, 8) == 3 && stay::seat_of(d, 9) == 0);
    const char *b = R"({"doc":{"paired":true,"together":{"open":true,"guests":[{"id":9,"player":2,"name":"Lee"},)"
                    R"({"id":8,"player":2,"name":"Mia"}],"room":{"name":"Couch","blocked":[{"name":"Kim","tag":"BB22"}]}}}})";
    CompanionDoc e;
    CHECK(parse_companion_doc(b, std::strlen(b), e));
    CHECK(stay::seat_of(e, 7) == 0);  // gone: seat 2 is Lee's now
    CHECK(stay::seat_of(e, 9) == 2);
    // moved to another seat meanwhile: still them, in the seat they hold now
    CompanionDoc m = d;
    m.guests[0].player = 4;
    CHECK(stay::seat_of(m, 7) == 4);
    // Unblock: by tag, wherever the row is now; never "the row that was second"
    CHECK(stay::blocked_at(d.room, "BB22") == 1 && stay::blocked_at(e.room, "BB22") == 0);
    CHECK(stay::blocked_at(e.room, "AA11") == -1 && stay::blocked_at(d.room, "") == -1 &&
          stay::blocked_at(d.room, nullptr) == -1 && stay::blocked_at(d.room, "aa11") == -1);

    // The Room menu: 21 rows, then one per person, then Rules and Leave.
    constexpr int base = 21;
    const int three[] = {4, 6, 9};
    bool lost = false;
    stay::Cursor c = stay::mark(base + 1, base, three, 3, 1); // on person 6
    CHECK(c.kind == stay::Cursor::item && c.id == 6);
    // someone above left: the cursor follows person 6 up a row
    const int two[] = {6, 9};
    CHECK(stay::resolve(c, base + 1, base, two, 2, 2, 1, &lost) == base && !lost);
    // someone joined above: it follows down
    const int four[] = {2, 4, 6, 9};
    CHECK(stay::resolve(c, base + 1, base, four, 4, 2, 1, &lost) == base + 2 && !lost);
    // person 6 left: the row is somebody else's, and the caller is told
    const int other[] = {4, 9};
    CHECK(stay::resolve(c, base + 1, base, other, 2, 2, 1, &lost) == base + 1 && lost);
    // the same number from the other list is not the same person
    CHECK(stay::resolve(c, base + 1, base, three, 3, 2, 0, &lost) == base + 1 && lost);
    // everyone left while the cursor was on the last person: never past the last row (Leave)
    c = stay::mark(base + 2, base, three, 3, 1);
    CHECK(stay::resolve(c, base + 2, base, nullptr, 0, 2, 1, &lost) == base + 1 && lost);
    // on Leave (the second row after the people): stays on Leave as the list shrinks and grows
    c = stay::mark(base + 3 + 1, base, three, 3, 1);
    CHECK(c.kind == stay::Cursor::after && c.tail == 1);
    CHECK(stay::resolve(c, base + 4, base, two, 2, 2, 1, &lost) == base + 3 && !lost);
    CHECK(stay::resolve(c, base + 4, base, four, 4, 2, 1, &lost) == base + 5 && !lost);
    CHECK(stay::resolve(c, base + 4, base, nullptr, 0, 2, 1, &lost) == base + 1 && !lost);
    // a row above the people (the quick grid, the mic rows, "I'm ready" at -1) is left alone
    c = stay::mark(3, base, three, 3, 1);
    CHECK(c.kind == stay::Cursor::fixed && stay::resolve(c, 3, base, two, 2, 2, 1, &lost) == 3 && !lost);
    CHECK(stay::resolve(stay::Cursor{}, -1, base, two, 2, 2, 1, &lost) == -1 && !lost);
    // nothing kept and a cursor past the end (the list shrank before anything was marked): clamped
    CHECK(stay::resolve(stay::Cursor{}, base + 9, base, two, 2, 2, 1, &lost) == base + 3 && !lost);
}

// Names other people chose never draw the app's own words: U+E000 / U+E002 + 4 hex digits is how
// the canvas refers to a translated run (ui/i18n.hpp). Cleaned where they are read.
void test_names_shown()
{
#define RUN0 "\xee\x80\x80" "0001"
#define RUN2 "\xee\x80\x82" "0003"
    static rooms::List l;
    const char *list = R"({"rooms":[{"room":"r1","name":")" RUN0 R"( Couch","host":"Al)" RUN2 R"(ex","tag":"AB12",)"
                       R"("game":{"title":")" RUN0 RUN0 R"(Kart","id":"PPSA00001"},"slots":[1,4],"proto":2}],"next":0})";
    CHECK(rooms::parse_list(list, std::strlen(list), l) && l.n == 1);
    CHECK(!std::strcmp(l.cards[0].name, "0001 Couch") && !std::strcmp(l.cards[0].host, "Al0003ex") &&
          !std::strcmp(l.cards[0].game_title, "00010001Kart"));
    CHECK(!std::strstr(l.cards[0].name, "\xee\x80") && !std::strstr(l.cards[0].host, "\xee\x80") &&
          !std::strstr(l.cards[0].game_title, "\xee\x80"));
    CompanionDoc d;
    const char *doc = R"({"doc":{"paired":true,"together":{"open":true,"pending":[{"id":5,"name":")" RUN0 R"(","like_friend":"Sa)" RUN0 R"(m"}],)"
                      R"("guests":[{"id":7,"player":2,"name":"  S)" RUN2 "\xe2\x80\xae" R"(am "}],)"
                      R"("room":{"name":")" RUN0 R"(Den","game":{"title":"Kart)" RUN0 R"("},"blocked":[{"name":")" RUN2 R"(Rex","tag":"AA11"}]}}}})";
    CHECK(parse_companion_doc(doc, std::strlen(doc), d) && d.n_asks == 1 && d.n_guests == 1 && d.room.n_blocked == 1);
    CHECK(!std::strcmp(d.asks[0].name, "0001") && !std::strcmp(d.asks[0].like_friend, "Sa0001m"));
    CHECK(!std::strcmp(d.guests[0].name, "S0003am"));
    CHECK(!std::strcmp(d.room.name, "0001Den") && !std::strcmp(d.room.game, "Kart0001") &&
          !std::strcmp(d.room.blocked[0].name, "0003Rex") && !std::strcmp(d.room.blocked[0].tag, "AA11"));
    // the room push a guest gets: the room's name, the players, the people
    rooms::RoomState st;
    const char *push = R"({"room":{"name":")" RUN0 R"(Den","players":[{"name":"M)" RUN0 R"(ia","id":8}]},)"
                       R"("people":[{"sid":2,"name":")" RUN2 R"(Lee"}]})";
    CHECK(rooms::parse_room_push(push, std::strlen(push), st));
    CHECK(!std::strcmp(st.name, "0001Den") && st.n_players == 1 && !std::strcmp(st.players[0].name, "M0001ia"));
    if (st.n_people == 1)
        CHECK(!std::strcmp(st.people[0].name, "0003Lee"));
    // a computer found nearby and the host's name in the answer to a join
    proto::Found f;
    const char *found = R"({"ps5upload":1,"name":"Den)" RUN0 R"( PC","port":19113})";
    if (proto::parse_found(found, std::strlen(found), f))
        CHECK(!std::strcmp(f.name, "Den0001 PC"));
#undef RUN0
#undef RUN2
}

// Leaving the host screen never waits for the channel's thread, even inside a dial or an upgrade
// that is not answered; and a start for another computer is a new session the old thread never
// writes into.
int silent_listener(std::uint16_t *port) noexcept
{
    // accepts connections in its backlog and never says a word: an upgrade to it waits 4 s
    const int fd = socket(AF_INET, SOCK_STREAM, 0);
    sockaddr_in a{};
    a.sin_family = AF_INET;
    a.sin_addr.s_addr = htonl(INADDR_LOOPBACK);
    if (fd < 0 || bind(fd, reinterpret_cast<sockaddr *>(&a), sizeof a) != 0 || listen(fd, 8) != 0)
        return -1;
    socklen_t len = sizeof a;
    getsockname(fd, reinterpret_cast<sockaddr *>(&a), &len);
    *port = ntohs(a.sin_port);
    return fd;
}

std::atomic<int> g_tokens{0};
void count_token(const char *, std::uint16_t, const char *, void *) noexcept
{
    g_tokens.fetch_add(1);
}

void test_companion_never_waits()
{
    std::uint16_t port = 0;
    const int quiet = silent_listener(&port);
    CHECK(quiet >= 0);
    static std::uint8_t buf[64 * 1024];
    {
        Companion c(buf, sizeof buf);
        CHECK(!c.running() && !c.busy());
        std::uint64_t t0 = net::now_us();
        CHECK(c.start("127.0.0.1", port, "tok", "13.0.4", count_token, nullptr) && c.running() && c.busy());
        CHECK(c.view().phase == CompanionView::connecting);
        net::sleep_ms(150); // inside the upgrade's wait by now
        CHECK(!c.pair()); // no socket up: intents say so
        // ○ on the host screen: returns at once (the old code joined here, up to 8 s)
        t0 = net::now_us();
        c.stop();
        CHECK(net::now_us() - t0 < 20000 && !c.running());
        // the thread leaves by itself, well inside the upgrade's 4 s, and a pump reaps it
        for (int i = 0; i < 200 && c.busy(); ++i)
        {
            c.pump();
            net::sleep_ms(5);
        }
        const std::uint64_t left = net::now_us() - t0;
        CHECK(!c.busy() && left < 1000000);
        c.pump(); // not wanted: none started
        CHECK(!c.busy());

        // "Try again" and a pick of another computer while the last thread is still in its
        // upgrade: start() returns at once, the view is the new session's from that moment, and
        // what the old thread still learns never lands in it.
        CHECK(c.start("127.0.0.1", port, "tok", "13.0.4", count_token, nullptr));
        net::sleep_ms(150);
        // a port nothing listens on: the new session is refused quickly, three times -> "failed"
        std::uint16_t dead = 0;
        const int gone = silent_listener(&dead);
        close(gone);
        t0 = net::now_us();
        CHECK(c.start("127.0.0.1", dead, "", "13.0.4", count_token, nullptr));
        CHECK(net::now_us() - t0 < 20000);
        CHECK(c.view().phase == CompanionView::connecting && c.view().doc.rev == 0);
        bool swapped = false;
        for (int i = 0; i < 400 && !swapped; ++i)
        {
            c.pump();
            const CompanionView v = c.view();
            swapped = v.phase == CompanionView::retrying || v.phase == CompanionView::failed;
            net::sleep_ms(5);
        }
        // the old thread (4 s left in its upgrade) made way within the cancel slice, not 4 s
        CHECK(swapped && net::now_us() - t0 < 1500000);
        CHECK(!c.pair() && g_tokens.load() == 0);
        // off and on in a burst, a pump each time, as a held ○/✕ would: never a wait
        t0 = net::now_us();
        for (int i = 0; i < 50; ++i)
        {
            c.stop();
            c.pump();
            c.start("127.0.0.1", port, "tok", "13.0.4", count_token, nullptr);
            c.pump();
        }
        CHECK(net::now_us() - t0 < 500000);
        c.stop();
        // leaving scope: the destructor waits for the thread (tests and a tidy exit only), so it
        // never runs on a freed channel
    }
    close(quiet);
}

// A cursor kept on its row by what the row is (stay::Kept): the home screen, the computers and
// the Join list change under it with every look and every page.
void test_kept_rows()
{
    const char *before[] = {"game|10.0.0.5", "own0", "own1", "own2"};
    const char *gone[] = {"own0", "own1", "own2"};
    const char *more[] = {"game|10.0.0.9", "game|10.0.0.5", "own0", "own1", "own2"};
    const auto keys = [](const char *const *rows) {
        return [rows](int i, char *out, std::size_t cap) { std::snprintf(out, cap, "%s", rows[i]); };
    };
    const int home = 1, other = 2;
    stay::Kept k;
    bool lost = true;
    // nothing kept yet: the row number as it is, never past the last row
    CHECK(stay::keep_row(k, home, 2, 4, keys(before), &lost) == 2 && !lost);
    CHECK(stay::keep_row(k, home, 9, 4, keys(before), &lost) == 3 && !lost);
    CHECK(stay::keep_row(k, home, -3, 4, keys(before), &lost) == 0 && !lost);
    CHECK(stay::keep_row(k, home, 2, 0, keys(before), &lost) == 0 && !lost);
    // on "own1" (the third row); the game above it goes: the cursor follows its row up, where the
    // old row number would now be "own2"
    stay::mark_row(k, home, 2, 4, keys(before));
    CHECK(!std::strcmp(k.key, "own1") && k.where == home);
    CHECK(stay::keep_row(k, home, 2, 3, keys(gone), &lost) == 1 && !lost);
    // another game shows up above: it follows its row down, never onto the game
    CHECK(stay::keep_row(k, home, 2, 5, keys(more), &lost) == 3 && !lost);
    // on the game; it goes: the cursor is on another row now, and says so
    stay::mark_row(k, home, 0, 4, keys(before));
    CHECK(stay::keep_row(k, home, 0, 3, keys(gone), &lost) == 0 && lost);
    // the same key twice: the one under the cursor
    const char *twice[] = {"a", "b", "a"};
    stay::mark_row(k, home, 2, 3, keys(twice));
    CHECK(stay::keep_row(k, home, 2, 3, keys(twice), &lost) == 2 && !lost);
    // another screen's key is no key: by row number, and nothing is "lost"
    CHECK(stay::keep_row(k, other, 1, 3, keys(gone), &lost) == 1 && !lost);
    // past the rows: nothing is kept
    stay::mark_row(k, home, 7, 3, keys(gone));
    CHECK(k.where == -1 && !k.key[0]);
    // "More rooms" pressed, the page lands: the row is further down, with a room where it was
    const char *page1[] = {"card|r1", "card|r2", "row2", "row3", "row4"};
    const char *page2[] = {"card|r1", "card|r2", "card|r3", "card|r4", "row2", "row3", "row4"};
    const char *last[] = {"card|r1", "card|r2", "card|r3", "card|r4", "row3", "row4"};
    stay::mark_row(k, home, 2, 5, keys(page1));
    CHECK(stay::keep_row(k, home, 2, 7, keys(page2), &lost) == 4 && !lost);
    // the last page: no "More rooms" any more, a second press is not for the room at its place
    CHECK(stay::keep_row(k, home, 2, 6, keys(last), &lost) == 2 && lost);
    // a press that does something is not taken right after that (the thumb was already going down)
    CHECK(!stay::too_soon(0, 5000000));
    CHECK(stay::too_soon(5000000, 5000000) && stay::too_soon(5000000, 5000000 + stay::kLostPauseUs - 1));
    CHECK(!stay::too_soon(5000000, 5000000 + stay::kLostPauseUs));
    CHECK(!stay::too_soon(5000000, 4000000)); // a clock that went back holds nothing up
}

// Back from the Join list's Filter: the cursor returns to the row it was on before, not to the first
// card (where a careless ✕ watched a stranger's room); when the filter hid it, the fallback row,
// and "found" is false so a Watch picked on the old row is not carried over.
void test_back_from_filter()
{
    const auto keys = [](const char *const *rows) {
        return [rows](int i, char *out, std::size_t cap) { std::snprintf(out, cap, "%s", rows[i]); };
    };
    const int rooms_screen = 7, other = 8;
    const char *before[] = {"card|full", "card|r1", "card|r2", "row3", "row4"};
    stay::Kept from;
    bool found = true;
    // on "card|r2" when Filter opened: back on it, wherever the list put it now
    stay::mark_row(from, rooms_screen, 2, 5, keys(before));
    CHECK(stay::back_to_row(from, rooms_screen, 5, 1, keys(before), &found) == 2 && found);
    const char *moved[] = {"card|r2", "card|full", "row3", "row4"};
    CHECK(stay::back_to_row(from, rooms_screen, 4, 1, keys(moved), &found) == 0 && found);
    // the filter hid it: the fallback (the first card whose ✕ does not watch), never row 0 by default
    const char *hidden[] = {"card|full", "card|r1", "row3", "row4"};
    CHECK(stay::back_to_row(from, rooms_screen, 4, 1, keys(hidden), &found) == 1 && !found);
    // on a fixed row ("Enter a code"): back on it
    stay::mark_row(from, rooms_screen, 4, 5, keys(before));
    CHECK(stay::back_to_row(from, rooms_screen, 4, 1, keys(hidden), &found) == 3 && found);
    // nothing kept, or another screen's key: the fallback, clamped to the rows there are
    CHECK(stay::back_to_row(stay::Kept{}, rooms_screen, 4, 1, keys(hidden), &found) == 1 && !found);
    CHECK(stay::back_to_row(from, other, 4, 1, keys(hidden), &found) == 1 && !found);
    CHECK(stay::back_to_row(stay::Kept{}, rooms_screen, 4, 9, keys(hidden), &found) == 3 && !found);
    CHECK(stay::back_to_row(stay::Kept{}, rooms_screen, 0, 1, keys(hidden), &found) == 0 && !found);
}

void test_quiet()
{
    Quiet q;
    q.start(100, 1000000);
    CHECK(!q.gone(100, 1500000, 1000000));
    CHECK(q.gone(100, 2000000, 1000000));
    // a byte: alive again, and the wait starts over from there
    CHECK(!q.gone(101, 2500000, 1000000));
    CHECK(!q.gone(101, 3400000, 1000000) && q.gone(101, 3500000, 1000000));
    // no limit: never
    CHECK(!q.gone(101, 900000000, 0));
    // a clock that went back is not a long wait
    CHECK(!q.gone(101, 10, 1000000));
}

// A stand-in for the other side of a WebSocket: takes the upgrade, reads the first message, says
// `greet`, and then says nothing more and never closes (a computer switched off or unplugged).
struct Mute
{
    int listener = -1;
    std::uint16_t port = 0;
    const char *greet = "";
    std::atomic<bool> run{true};
    std::atomic<int> conns{0};
    pthread_mutex_t mu = PTHREAD_MUTEX_INITIALIZER;
    char first[4][800] = {};
    int held[8];
    int n_held = 0;
    pthread_t thread{};

    static bool wait_in(int fd, int ms) noexcept
    {
        pollfd p{fd, POLLIN, 0};
        return poll(&p, 1, ms) > 0;
    }
    void serve(int fd) noexcept
    {
        char req[2048];
        std::size_t have = 0;
        while (have < sizeof req - 1 && !ws::header_end(req, have) && wait_in(fd, 2000))
        {
            const long n = recv(fd, req + have, sizeof req - 1 - have, 0);
            if (n <= 0)
                return;
            have += static_cast<std::size_t>(n);
        }
        req[have] = 0;
        const char *k = std::strstr(req, "Sec-WebSocket-Key: ");
        if (!k)
            return;
        char cat[128];
        std::snprintf(cat, sizeof cat, "%.24s258EAFA5-E914-47DA-95CA-C5AB0DC85B11", k + 19);
        std::uint8_t dig[20];
        ws::sha1(cat, std::strlen(cat), dig);
        char acc[40], resp[256];
        ws::base64(dig, 20, acc, sizeof acc);
        const int rl = std::snprintf(resp, sizeof resp,
                                     "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\n"
                                     "Connection: Upgrade\r\nSec-WebSocket-Accept: %s\r\n\r\n",
                                     acc);
        (void)!send(fd, resp, static_cast<std::size_t>(rl), 0);
        // the first message (masked, under 64 KiB)
        std::uint8_t f[2048];
        std::size_t fl = 0;
        const auto whole = [&]() -> std::size_t {
            if (fl < 2)
                return 0;
            const std::size_t l7 = f[1] & 0x7f;
            const std::size_t hdr = l7 == 126 ? 4 : 2;
            if (fl < hdr)
                return 0;
            const std::size_t len = l7 == 126 ? static_cast<std::size_t>(f[2]) << 8 | f[3] : l7;
            return fl >= hdr + 4 + len ? hdr + 4 + len : 0;
        };
        while (!whole() && fl < sizeof f && wait_in(fd, 2000))
        {
            const long n = recv(fd, f + fl, sizeof f - fl, 0);
            if (n <= 0)
                return;
            fl += static_cast<std::size_t>(n);
        }
        if (const std::size_t w = whole())
        {
            const std::size_t hdr = (f[1] & 0x7f) == 126 ? 4 : 2;
            const std::size_t len = w - hdr - 4;
            const int at = conns.load();
            pthread_mutex_lock(&mu);
            if (at < 4)
            {
                std::size_t o = 0;
                for (; o < len && o < sizeof first[0] - 1; ++o)
                    first[at][o] = static_cast<char>(f[hdr + 4 + o] ^ f[hdr + (o & 3)]);
                first[at][o] = 0;
            }
            pthread_mutex_unlock(&mu);
        }
        const std::size_t gl = std::strlen(greet);
        std::uint8_t out[600];
        std::size_t o = 0;
        out[o++] = 0x81;
        if (gl < 126)
            out[o++] = static_cast<std::uint8_t>(gl);
        else
        {
            out[o++] = 126;
            out[o++] = static_cast<std::uint8_t>(gl >> 8);
            out[o++] = static_cast<std::uint8_t>(gl);
        }
        std::memcpy(out + o, greet, gl);
        (void)!send(fd, out, o + gl, 0);
        conns.fetch_add(1);
    }
    static void *main(void *self) noexcept
    {
        auto *m = static_cast<Mute *>(self);
        while (m->run.load())
        {
            if (!wait_in(m->listener, 50))
                continue;
            const int fd = accept(m->listener, nullptr, nullptr);
            if (fd < 0)
                continue;
            m->serve(fd);
            // kept open and never read again: silence, not a close
            if (m->n_held < 8)
                m->held[m->n_held++] = fd;
            else
                close(fd);
        }
        return nullptr;
    }
    bool start(const char *say) noexcept
    {
        greet = say;
        listener = silent_listener(&port);
        return listener >= 0 && pthread_create(&thread, nullptr, main, this) == 0;
    }
    void stop() noexcept
    {
        run = false;
        pthread_join(thread, nullptr);
        for (int i = 0; i < n_held; ++i)
            close(held[i]);
        close(listener);
    }
    bool said(int conn, const char *what) noexcept
    {
        pthread_mutex_lock(&mu);
        const bool yes = conn < 4 && std::strstr(first[conn], what) != nullptr;
        pthread_mutex_unlock(&mu);
        return yes;
    }
};

class NoSinks final : public GuestSinks
{
  public:
    void begin(bool) override {}
    void end() override { ends.fetch_add(1); }
    void video_header(const std::uint8_t *, std::size_t) override {}
    void video(const std::uint8_t *, std::size_t, std::uint64_t) override {}
    void audio_header(const std::uint8_t *, std::size_t) override {}
    void audio(std::uint16_t, const std::uint8_t *, std::size_t) override {}
    void rumble(std::uint8_t, std::uint8_t) override {}
    void light(std::uint8_t, std::uint8_t, std::uint8_t) override {}
    bool wants_keyframe() override { return false; }
    void stats(char *out, std::size_t cap) override { std::snprintf(out, cap, "\"frames\":0"); }
    std::atomic<int> ends{0};
};

// The computer goes away without a word in the middle of hosting (switched off, asleep, the
// cable out): the host's screen must not keep showing the room as it was for as long as the
// system holds the dead socket. It says it is coming back, and comes back.
void test_companion_computer_goes_quiet()
{
    static Mute pc;
    CHECK(pc.start(R"({"doc":{"paired":true,"together":{"open":true}}})"));
    static std::uint8_t buf[64 * 1024];
    {
        Companion c(buf, sizeof buf);
        c.set_quiet_ms(400);
        CHECK(c.start("127.0.0.1", pc.port, "tok", "13.0.6", count_token, nullptr));
        bool paired = false;
        for (int i = 0; i < 400 && !paired; ++i)
        {
            paired = c.view().phase == CompanionView::paired;
            net::sleep_ms(5);
        }
        CHECK(paired && pc.conns.load() == 1 && pc.said(0, "\"token\":\"tok\""));
        // nothing more from the computer: "coming back" well within a few seconds
        const std::uint64_t t0 = net::now_us();
        bool retrying = false;
        for (int i = 0; i < 600 && !retrying; ++i)
        {
            retrying = c.view().phase == CompanionView::retrying;
            net::sleep_ms(5);
        }
        CHECK(retrying && net::now_us() - t0 < 2500000);
        CHECK(!c.pair()); // and nothing is "sent" down the dead socket meanwhile
        // and it dials again by itself
        bool again = false;
        for (int i = 0; i < 1000 && !again; ++i)
        {
            again = pc.conns.load() >= 2 && c.view().phase == CompanionView::paired;
            net::sleep_ms(5);
        }
        CHECK(again);
        c.stop();
    }
    pc.stop();
}

// The same for a guest in a game: back with its token instead of a still picture.
void test_guest_host_goes_quiet()
{
    static Mute pc;
    CHECK(pc.start(R"({"stage":"joined","token":"seat-token-1","player":2,"hevc":false,"codec_warning":null})"));
    static std::uint8_t buf[64 * 1024];
    static NoSinks sinks;
    static Guest g(sinks, buf, sizeof buf);
    g.set_quiet_ms(400);
    CHECK(g.start("127.0.0.1", pc.port, "", "Sam", "13.0.6"));
    bool joined = false;
    for (int i = 0; i < 400 && !joined; ++i)
    {
        joined = g.view().phase == GuestView::joined;
        net::sleep_ms(5);
    }
    CHECK(joined && pc.conns.load() == 1 && !pc.said(0, "\"resume\""));
    // silence: the picture's end is said, and the session asks for its seat again with the token
    bool back = false;
    for (int i = 0; i < 800 && !back; ++i)
    {
        back = pc.conns.load() >= 2;
        net::sleep_ms(5);
    }
    CHECK(back && sinks.ends.load() >= 1 && pc.said(1, "\"resume\":\"seat-token-1\""));
    g.leave();
    g.join();
    pc.stop();
}

// The hub's link dies without closing (the network changed under it): the room on the TV is
// opened again instead of showing a code that no longer works until its time is up.
void test_waiting_room_hub_goes_quiet()
{
    static Mute hub;
    CHECK(hub.start(R"({"v":1,"t":"hosted"})"));
    static WaitingRoom room;
    char url[64];
    std::snprintf(url, sizeof url, "ws://127.0.0.1:%u/ws", static_cast<unsigned>(hub.port));
    room.set_quiet_ms(400);
    room.init(nullptr, url); // no secret kept: nothing is written
    CHECK(room.room()[0] != 0);
    room.arm();
    bool ready = false;
    for (int i = 0; i < 400 && !ready; ++i)
    {
        ready = room.view().state == WaitingRoom::View::ready;
        net::sleep_ms(5);
    }
    CHECK(ready && hub.conns.load() == 1 && hub.said(0, "\"t\":\"host\""));
    bool offline = false;
    for (int i = 0; i < 400 && !offline; ++i)
    {
        offline = room.view().state == WaitingRoom::View::offline;
        net::sleep_ms(5);
    }
    CHECK(offline);
    // opened again after its short wait
    bool again = false;
    for (int i = 0; i < 1000 && !again; ++i)
    {
        again = hub.conns.load() >= 2;
        net::sleep_ms(5);
    }
    CHECK(again);
    room.stop();
    hub.stop();
}

// ---- viewers (13.0.8) -------------------------------------------------------------------------
// The lists, the preview, the hub's status, the room push, the guest's messages and the host's
// doc: what an engine with viewers says is read; an older engine's (no viewer keys) leaves
// everything as before; keys nobody knows yet are passed over.
void test_viewers_parse()
{
    const char *list = R"({"rooms":[
  {"room":"v1","name":"Watch me","host":"Sam","proto":2,"caps":["ps5app","viewers"],"slots":[2,4],"viewers":[1,2],"est_ms":30},
  {"room":"v2","name":"Full","host":"Kai","proto":2,"caps":["ps5app","viewers"],"slots":[4,4],"viewers":[0,2],"est_ms":30},
  {"room":"v3","name":"Old","host":"Lee","proto":2,"caps":["ps5app","watch"],"slots":[4,4],"est_ms":30},
  {"room":"v4","name":"No caps","host":"Mo","proto":2,"caps":["ps5app"],"slots":[1,4],"viewers":[0,2],"est_ms":30},
  {"room":"v5","name":"Bad","host":"Jo","proto":2,"caps":["ps5app","viewers"],"slots":[4,4],"viewers":["x",9],"est_ms":30},
  {"room":"v6","name":"All watching","host":"Al","proto":2,"caps":["ps5app","viewers"],"slots":[4,4],"viewers":[2,2],
   "future":{"key":[1,2,3]},"est_ms":30}
 ],"next":0})";
    static rooms::List l;
    l = rooms::List{};
    CHECK(rooms::parse_list(list, std::strlen(list), l) && l.n == 6);
    const rooms::Card *c = l.cards;
    CHECK(c[0].cap_viewers && c[0].v_in == 1 && c[0].v_max == 2 && rooms::takes_viewers(c[0]) && rooms::watch_free(c[0]));
    // "watch" is not "viewers" (13.0 engines list it and admit nobody), and counts without the
    // capability are nothing
    CHECK(!rooms::takes_viewers(c[2]) && c[2].v_max == 0);
    CHECK(!rooms::takes_viewers(c[3]) && c[3].v_max == 2);
    CHECK(!rooms::takes_viewers(c[4]) && c[4].v_in == 0 && c[4].v_max == 0);
    CHECK(rooms::takes_viewers(c[5]) && !rooms::watch_free(c[5]) && !std::strcmp(c[5].name, "All watching"));
    // ✕ on a card: a seat while one is free (Watch beside it), watching when the seats are full
    rooms::Doors d = rooms::doors(c[0]);
    CHECK(d.join && d.watch && d.first == rooms::Door::join);
    CHECK(rooms::door_for(d, false) == rooms::Door::join && rooms::door_for(d, true) == rooms::Door::watch);
    d = rooms::doors(c[1]);
    CHECK(!d.join && d.watch && d.first == rooms::Door::watch && rooms::door_for(d, false) == rooms::Door::watch);
    d = rooms::doors(c[2]);
    CHECK(!d.join && !d.watch && d.first == rooms::Door::none && rooms::door_for(d, true) == rooms::Door::none);
    d = rooms::doors(c[3]); // no capability: nothing new, a seat as before
    CHECK(d.join && !d.watch && rooms::door_for(d, true) == rooms::Door::join);
    d = rooms::doors(c[5]);
    CHECK(d.first == rooms::Door::none);

    // the hub's status: only an engine with viewers sends the count
    rooms::Card f[2];
    std::snprintf(f[0].room, sizeof f[0].room, "%s", "lobbyA");
    std::snprintf(f[1].room, sizeof f[1].room, "%s", "lobbyB");
    const char *st = R"({"every_s":60,"rooms":{"lobbyA":{"slots":[4,4],"viewers":[1,3],"proto":2,"new_key":true},
                         "lobbyB":{"slots":[1,4],"proto":2}}})";
    CHECK(rooms::parse_status(st, std::strlen(st), f, 2, nullptr) == 2);
    CHECK(rooms::takes_viewers(f[0]) && f[0].v_in == 1 && f[0].v_max == 3);
    CHECK(!rooms::takes_viewers(f[1]) && f[1].v_max == 0);

    // the preview: the engine's own word (an invite or a game nearby has no card that says)
    const char *pv = R"({"proto":2,"caps":["chat","viewers"],"host":{"name":"Sam"},
        "room":{"name":"Couch","size":4,"viewers":[1,2],"watchers":1,"later":{"x":1}},"players":[]})";
    rooms::Preview p;
    CHECK(rooms::parse_preview(pv, std::strlen(pv), p) && p.cap_viewers && p.v_in == 1 && p.v_max == 2);
    rooms::Card nearby;
    nearby.proto = 2;
    nearby.cap_ps5app = true;
    nearby.max = 4;
    nearby.in = 4;
    CHECK(!rooms::takes_viewers(nearby));
    rooms::viewers_from_preview(nearby, p);
    CHECK(rooms::takes_viewers(nearby) && nearby.v_in == 1 && rooms::doors(nearby).first == rooms::Door::watch);
    // an older engine's preview says nothing about viewers: the card stays as it was
    const char *old = R"({"proto":2,"caps":["chat"],"host":{"name":"Sam"},"room":{"name":"Couch","size":4,"watchers":0}})";
    rooms::Preview po;
    CHECK(rooms::parse_preview(old, std::strlen(old), po) && !po.cap_viewers && po.v_max == -1);
    rooms::Card k2 = c[0];
    rooms::viewers_from_preview(k2, po);
    CHECK(k2.cap_viewers && k2.v_max == 2);

    // the room push: who watches beside the players
    rooms::RoomState rs;
    const char *push = R"({"room":{"name":"Couch","size":4,"players":[{"id":1,"name":"Sam"}],)"
                       R"("viewers":[{"id":9,"name":"Mia","you":true,"paused":true,"soon":1},{"id":10,"name":"Lee"},7],)"
                       R"("viewers_max":2,"unknown":{"a":[1]}}})";
    CHECK(rooms::parse_room_push(push, std::strlen(push), rs));
    CHECK(rs.n_players == 1 && rs.n_viewers == 2 && rs.viewers_max == 2);
    CHECK(rs.viewers[0].id == 9 && rs.viewers[0].you && rs.viewers[0].paused && !std::strcmp(rs.viewers[1].name, "Lee"));
    rooms::RoomState ro;
    const char *opush = R"({"room":{"name":"Couch","size":4,"players":[{"id":1,"name":"Sam"}]}})";
    CHECK(rooms::parse_room_push(opush, std::strlen(opush), ro) && ro.n_viewers == 0 && ro.viewers_max == -1);
}

void test_viewers_guest_messages()
{
    proto::GuestEvent e;
    const char *j = R"({"stage":"joined","role":"viewer","player":0,"token":"vt","viewer":{"paused":true,"why":"players","talk":false},)"
                    R"("hevc":true,"caps":["chat","viewers"],"brand_new":{"x":[1,2]}})";
    CHECK(proto::parse_guest(j, std::strlen(j), e) && e.type == proto::GuestEvent::joined);
    CHECK(!std::strcmp(e.role_word, "viewer") && e.has_viewer && e.v_paused && !std::strcmp(e.v_why, "players") &&
          !e.v_talk && e.cap_viewers && e.player == 0 && !std::strcmp(e.token, "vt"));
    // an engine from before viewers: no role, no block, no capability
    const char *o = R"({"stage":"joined","player":2,"token":"t","hevc":false})";
    CHECK(proto::parse_guest(o, std::strlen(o), e) && !e.role_word[0] && !e.has_viewer && !e.cap_viewers && e.player == 2);
    const char *r = R"({"role":{"role":"player","player":3,"was":0}})";
    CHECK(proto::parse_guest(r, std::strlen(r), e) && e.type == proto::GuestEvent::role && !std::strcmp(e.role_word, "player") &&
          e.player == 3 && e.was == 0 && !e.has_viewer);
    const char *rv = R"({"role":{"role":"viewer","player":0,"was":3},"viewer":{"paused":false,"why":null,"talk":true}})";
    CHECK(proto::parse_guest(rv, std::strlen(rv), e) && e.type == proto::GuestEvent::role && e.was == 3 && e.has_viewer &&
          e.v_talk && !e.v_paused);
    const char *v = R"({"viewer":{"paused":true,"why":"host","talk":false}})";
    CHECK(proto::parse_guest(v, std::strlen(v), e) && e.type == proto::GuestEvent::viewer && e.v_paused &&
          !std::strcmp(e.v_why, "host"));
    const char *s = R"({"status":{"player":0,"role":"viewer","viewer":{"paused":false,"why":null,"talk":false},"rtt_ms":20}})";
    CHECK(proto::parse_guest(s, std::strlen(s), e) && e.type == proto::GuestEvent::status && !std::strcmp(e.role_word, "viewer") &&
          e.has_viewer && e.rtt_ms == 20);
    const char *sp = R"({"status":{"player":2,"role":"player","viewer":null,"rtt_ms":20}})";
    CHECK(proto::parse_guest(sp, std::strlen(sp), e) && !std::strcmp(e.role_word, "player") && !e.has_viewer);
    const char *k = R"({"knock":"ok","token":"kt","role":"viewer","lobby":"L"})";
    CHECK(proto::parse_guest(k, std::strlen(k), e) && e.type == proto::GuestEvent::knock && !std::strcmp(e.token, "kt") &&
          !std::strcmp(e.role_word, "viewer"));
    const char *nv = R"({"stage":"refused","why":"no_viewers","role":"viewer"})";
    CHECK(proto::parse_guest(nv, std::strlen(nv), e) && e.type == proto::GuestEvent::refused && !std::strcmp(e.why, "no_viewers"));
    // a role message without a role word is nothing
    const char *bad = R"({"role":{"player":3}})";
    CHECK(!proto::parse_guest(bad, std::strlen(bad), e));

    // the hello: "role":"viewer" only in a new guest's own ask to watch; "viewers" always listed
    char h[1024];
    proto::ClientCaps caps{"13.0.8", true, true, true, true};
    proto::HelloExtras x;
    x.rooms = true;
    CHECK(proto::hello_ex(h, sizeof h, "", nullptr, "Mia", caps, x) && !std::strstr(h, "\"role\"") &&
          std::strstr(h, "\"viewers\""));
    x.viewer = true;
    CHECK(proto::hello_ex(h, sizeof h, "", nullptr, "Mia", caps, x) && std::strstr(h, "\"role\":\"viewer\""));
    CHECK(proto::hello_ex(h, sizeof h, "", "tok", "Mia", caps, x) && !std::strstr(h, "\"role\"")); // a resume keeps the room's
    x.group = "tok1";
    CHECK(proto::hello_ex(h, sizeof h, "", nullptr, "Mia", caps, x) && !std::strstr(h, "\"role\"")); // another controller plays
}

void test_viewers_role()
{
    using role::Note;
    role::State s;
    const auto say = [&](const char *word, int player, bool hv = false, bool paused = false, const char *why = "",
                         bool talk = false) {
        role::Said m;
        m.role = word;
        m.player = player;
        m.has_viewer = hv;
        m.paused = paused;
        m.why = why;
        m.talk = talk;
        role::apply(s, m);
    };
    // an engine from before viewers: nothing said, nothing changes, everything may go
    say("", 2);
    CHECK(!s.known && !s.viewer() && s.rev == 0 && role::may_send(s, role::Up::pad));
    // a viewer's block before any role: not for a player
    say("", 0, true, true, "players");
    CHECK(!s.known && !s.viewer() && !s.paused);
    // joined to watch, already paused: the role without a note (nothing changed for the person)
    say("viewer", 0, true, true, "players");
    CHECK(s.known && s.viewer() && s.player == 0 && s.paused && s.rev == 0);
    for (const role::Up u : {role::Up::pad, role::Up::keyframe, role::Up::ready, role::Up::release, role::Up::mic,
                             role::Up::voice})
        CHECK(!role::may_send(s, u));
    for (const role::Up u : {role::Up::chat, role::Up::ping, role::Up::stats, role::Up::leave, role::Up::notice})
        CHECK(role::may_send(s, u));
    // the status every second, the same: no new note
    say("viewer", 0, true, true, "players");
    CHECK(s.rev == 0);
    // the host paused them now (a different why): said once
    say("", 0, true, true, "host");
    CHECK(s.rev == 1 && s.note == Note::paused_host && !std::strcmp(s.why, "host"));
    say("viewer", 0, true, false, "", true);
    CHECK(s.rev == 2 && s.note == Note::resumed && !s.paused && !s.why[0] && s.talk);
    // let to talk: the mic and voice may go, the controller still not
    CHECK(role::may_send(s, role::Up::mic) && role::may_send(s, role::Up::voice) && !role::may_send(s, role::Up::pad));
    say("", 0, true, true, "players", true);
    CHECK(s.rev == 3 && s.note == Note::paused_players);
    // given a seat: Player 3, the controller goes
    say("player", 3);
    CHECK(s.rev == 4 && s.note == Note::seated && !s.viewer() && s.player == 3 && !s.paused && !s.talk);
    for (const role::Up u : {role::Up::pad, role::Up::keyframe, role::Up::ready, role::Up::release, role::Up::mic})
        CHECK(role::may_send(s, u));
    // a player's status: nothing new
    say("player", 3);
    CHECK(s.rev == 4);
    // moved to watching (the block beside it): the controller stops at once
    say("viewer", 0, true, false, "", false);
    CHECK(s.rev == 5 && s.note == Note::watching && s.viewer() && s.player == 0 && !role::may_send(s, role::Up::pad));
    // moved without a block: nothing of the seat stays
    role::State t;
    role::Said m;
    m.role = "player";
    m.player = 2;
    role::apply(t, m);
    CHECK(t.known && t.rev == 0 && t.player == 2);
    m.role = "viewer";
    m.player = 0;
    role::apply(t, m);
    CHECK(t.viewer() && t.note == Note::watching && !t.paused && !t.talk && t.rev == 1);
    // a word nobody knows is no role
    m.role = "referee";
    role::apply(t, m);
    CHECK(t.viewer() && t.rev == 1);
}

// The host's TV: viewers apart from the players, the menus' rows, and nothing about viewers for a
// PS5Upload from before them.
void test_viewers_host()
{
    const char *doc = R"({"doc":{"paired":true,"together":{"open":true,"max_guests":3,)"
                      R"("pending":[{"id":5,"name":"Kim","role":"viewer"},{"id":6,"name":"Rex","role":"player"}],)"
                      R"("guests":[{"id":7,"player":2,"name":"Sam","role":"player"},{"id":8,"player":3,"name":"Mia","group":0}],)"
                      R"("viewers":[{"id":9,"name":"Lee","state":"paused","paused":true,"pause":"players","talk":false,)"
                      R"("can_play":true,"rtt_ms":40,"tag":"AB12","muted":{"voice":false,"chat":true},"later":[1],)"
                      R"("asks_seat":true,"asks_seat_s":12},)"
                      R"({"id":10,"name":"Jo","state":"watching","paused":false,"pause":null,"talk":true,"can_play":false}],)"
                      R"("viewers_max":3,"room":{"name":"Couch","size":4}}}})";
    CompanionDoc d;
    CHECK(parse_companion_doc(doc, std::strlen(doc), d));
    CHECK(d.n_asks == 2 && d.asks[0].viewer && !d.asks[1].viewer);
    CHECK(d.n_guests == 2 && d.n_viewers == 2 && d.viewers_max == 3);
    CHECK(d.viewers[0].id == 9 && d.viewers[0].paused && !std::strcmp(d.viewers[0].pause, "players") &&
          d.viewers[0].can_play && d.viewers[0].muted_chat && d.viewers[0].rtt_ms == 40 && !std::strcmp(d.viewers[0].tag, "AB12"));
    CHECK(d.viewers[1].talk && !d.viewers[1].can_play && !d.viewers[1].pause[0]);
    CHECK(host_menu::viewers_known(d));
    // Lee asks for a seat (12 s ago); Jo does not. One whose app cannot take a seat has no ask
    // the host could answer.
    CHECK(d.viewers[0].asks_seat && d.viewers[0].asks_seat_s == 12 && host_menu::asks_seat(d.viewers[0]));
    CHECK(!d.viewers[1].asks_seat && d.viewers[1].asks_seat_s == -1 && !host_menu::asks_seat(d.viewers[1]));
    CompanionDoc::Viewer nocan = d.viewers[0];
    nocan.can_play = false;
    CHECK(!host_menu::asks_seat(nocan));
    // `can_watch` absent (Sam, Mia): true, as before it was sent
    // an older PS5Upload: no viewers, no count, nothing offered
    const char *od = R"({"doc":{"paired":true,"together":{"open":true,"max_guests":3,)"
                     R"("guests":[{"id":7,"player":2,"name":"Sam"}],"room":{"name":"Couch","size":4}}}})";
    CompanionDoc o;
    CHECK(parse_companion_doc(od, std::strlen(od), o) && o.n_viewers == 0 && o.viewers_max == -1 && !host_menu::viewers_known(o));

    using host_menu::Item;
    Item it[10];
    const auto has = [&](int n, Item::Act a, int to = 0) {
        for (int i = 0; i < n; ++i)
            if (it[i].act == a && (!to || it[i].to == to))
                return true;
        return false;
    };
    // a player: "Move to watching" while a place is free (2 of 3 taken)
    int n = host_menu::player_items(d, d.guests[0], it, 10);
    CHECK(has(n, Item::to_watch) && has(n, Item::move, 4) && !has(n, Item::move, 3) && it[n - 1].act == Item::remove);
    n = host_menu::player_items(o, o.guests[0], it, 10);
    CHECK(!has(n, Item::to_watch));
    CompanionDoc fullw = d;
    fullw.viewers_max = 2;
    n = host_menu::player_items(fullw, fullw.guests[0], it, 10);
    CHECK(!has(n, Item::to_watch));
    // not for Player 1 (the stream's own controller), nor for one of several controllers of a PS5
    CompanionDoc p1 = d;
    p1.guests[0].player = 1;
    CHECK(!has(host_menu::player_items(p1, p1.guests[0], it, 10), Item::to_watch));
    CompanionDoc grp = d;
    grp.guests[1].group = 7; // Mia plays in Sam's group
    CHECK(!has(host_menu::player_items(grp, grp.guests[0], it, 10), Item::to_watch));
    CHECK(!has(host_menu::player_items(grp, grp.guests[1], it, 10), Item::to_watch));
    // PS5Upload says this player cannot watch (their app is too old): not offered, not refused later
    CHECK(d.guests[0].can_watch && d.guests[1].can_watch);
    const char *cw = R"({"doc":{"paired":true,"together":{"open":true,"max_guests":3,)"
                     R"("guests":[{"id":7,"player":2,"name":"Sam","can_watch":false},{"id":8,"player":3,"name":"Mia","can_watch":true}],)"
                     R"("viewers":[],"viewers_max":2,"room":{"name":"Couch","size":4}}}})";
    CompanionDoc w;
    CHECK(parse_companion_doc(cw, std::strlen(cw), w) && !w.guests[0].can_watch && w.guests[1].can_watch);
    CHECK(!has(host_menu::player_items(w, w.guests[0], it, 10), Item::to_watch));
    CHECK(has(host_menu::player_items(w, w.guests[1], it, 10), Item::to_watch));
    // a viewer: pause, talk, chat, each free seat (2-4) when their app can take one, remove
    n = host_menu::viewer_items(d, d.viewers[0], it, 10);
    CHECK(it[0].act == Item::v_pause && has(n, Item::v_talk) && has(n, Item::mute_chat) && has(n, Item::v_seat, 4) &&
          !has(n, Item::v_seat, 2) && !has(n, Item::v_seat, 1) && it[n - 1].act == Item::remove);
    n = host_menu::viewer_items(d, d.viewers[1], it, 10);
    CHECK(!has(n, Item::v_seat));
    // a press on a viewer's row that just went (left, or seated meanwhile) does nothing
    CHECK(stay::viewer_of(d, 9) == &d.viewers[0] && stay::viewer_of(d, 7) == nullptr);
    const char *gone = R"({"doc":{"paired":true,"together":{"open":true,"guests":[{"id":9,"player":4,"name":"Lee"}],)"
                       R"("viewers":[{"id":10,"name":"Jo"}],"viewers_max":3}}})";
    CompanionDoc g;
    CHECK(parse_companion_doc(gone, std::strlen(gone), g) && !stay::viewer_of(g, 9) && stay::seat_of(g, 9) == 4);

    // the intents as PS5Upload takes them
    char b[128];
    CHECK(intents::seat_watch(b, sizeof b, 7) && !std::strcmp(b, "\"seat\":{\"id\":7,\"to\":\"watch\"}"));
    CHECK(intents::seat_viewer(b, sizeof b, 9, 3) && !std::strcmp(b, "\"seat\":{\"id\":9,\"to\":3}"));
    CHECK(intents::seat_viewer(b, sizeof b, 9, 1) && !std::strcmp(b, "\"seat\":{\"id\":9,\"to\":\"seat\"}")); // never Player 1
    CHECK(intents::viewer_pause(b, sizeof b, 9, true) && !std::strcmp(b, "\"viewer\":{\"id\":9,\"pause\":true}"));
    CHECK(intents::viewers_pause_all(b, sizeof b, false) && !std::strcmp(b, "\"viewer\":{\"all\":true,\"pause\":false}"));
    CHECK(intents::viewer_talk(b, sizeof b, 10, false) && !std::strcmp(b, "\"viewer\":{\"id\":10,\"talk\":false}"));
    CHECK(intents::kick_id(b, sizeof b, 9, "always") && !std::strcmp(b, "\"kick\":{\"id\":9,\"block\":\"always\"}"));
    CHECK(intents::kick_id(b, sizeof b, 9, "weird") && !std::strcmp(b, "\"kick\":{\"id\":9}"));
    CHECK(intents::mute_id(b, sizeof b, 9, false, true) && !std::strcmp(b, "\"mute\":{\"id\":9,\"voice\":false,\"chat\":true}"));
    CHECK(!intents::viewer_pause(b, 8, 9, true)); // does not fit: nothing
    // "not now" to a viewer's ask for a seat (yes is the seat move: seat_viewer with "seat")
    CHECK(intents::seat_ask_no(b, sizeof b, 9) && !std::strcmp(b, "\"viewer\":{\"id\":9,\"seat_ask\":false}"));
}

// A stand-in host engine that keeps one guest socket: answers the hello with `joined`, says what
// the test tells it to, and records every frame the guest sends (what goes up the socket is what
// the console's game could get).
struct Recorder
{
    int listener = -1, fd = -1;
    std::uint16_t port = 0;
    const char *joined = "";
    std::atomic<bool> run{true};
    pthread_mutex_t mu = PTHREAD_MUTEX_INITIALIZER;
    char hello[3][1024] = {}; // each connection's first message
    int conns = 0;
    char texts[16384] = {}; // every text after the hellos, one per line
    int pads = 0, voices = 0;
    pthread_t thread{};

    void frame_in(int op, const std::uint8_t *p, std::size_t n) noexcept
    {
        pthread_mutex_lock(&mu);
        if (op == 1)
        {
            if (conns < 3 && !hello[conns][0])
                std::snprintf(hello[conns], sizeof hello[conns], "%.*s", static_cast<int>(n), reinterpret_cast<const char *>(p));
            else
            {
                const std::size_t o = std::strlen(texts);
                std::snprintf(texts + o, sizeof texts - o, "%.*s\n", static_cast<int>(n), reinterpret_cast<const char *>(p));
            }
        }
        else if (op == 2 && n)
        {
            if (p[0] == 0x01)
                ++pads;
            else
                ++voices;
        }
        pthread_mutex_unlock(&mu);
    }
    void say(const char *t) noexcept
    {
        const std::size_t l = std::strlen(t);
        std::uint8_t out[1100];
        std::size_t o = 0;
        out[o++] = 0x81;
        if (l < 126)
            out[o++] = static_cast<std::uint8_t>(l);
        else
        {
            out[o++] = 126;
            out[o++] = static_cast<std::uint8_t>(l >> 8);
            out[o++] = static_cast<std::uint8_t>(l);
        }
        std::memcpy(out + o, t, l);
        pthread_mutex_lock(&mu);
        (void)!send(fd, out, o + l, 0);
        pthread_mutex_unlock(&mu);
    }
    static bool wait_in(int f, int ms) noexcept
    {
        pollfd p{f, POLLIN, 0};
        return poll(&p, 1, ms) > 0;
    }
    void serve() noexcept
    {
        char req[2048];
        std::size_t have = 0;
        while (have < sizeof req - 1 && !ws::header_end(req, have) && wait_in(fd, 2000))
        {
            const long r = recv(fd, req + have, sizeof req - 1 - have, 0);
            if (r <= 0)
                return;
            have += static_cast<std::size_t>(r);
        }
        req[have] = 0;
        const char *k = std::strstr(req, "Sec-WebSocket-Key: ");
        if (!k)
            return;
        char cat[128];
        std::snprintf(cat, sizeof cat, "%.24s258EAFA5-E914-47DA-95CA-C5AB0DC85B11", k + 19);
        std::uint8_t dig[20];
        ws::sha1(cat, std::strlen(cat), dig);
        char acc[40], resp[256];
        ws::base64(dig, 20, acc, sizeof acc);
        const int rl = std::snprintf(resp, sizeof resp,
                                     "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\n"
                                     "Connection: Upgrade\r\nSec-WebSocket-Accept: %s\r\n\r\n",
                                     acc);
        (void)!send(fd, resp, static_cast<std::size_t>(rl), 0);
        static std::uint8_t buf[64 * 1024];
        std::size_t fl = 0;
        bool greeted = false;
        while (run.load())
        {
            if (!wait_in(fd, 20))
                continue;
            const long r = recv(fd, buf + fl, sizeof buf - fl, 0);
            if (r <= 0)
                return;
            fl += static_cast<std::size_t>(r);
            // whole client frames (masked; 7- or 16-bit lengths)
            for (;;)
            {
                if (fl < 2)
                    break;
                const std::size_t l7 = buf[1] & 0x7f, hdr = l7 == 126 ? 4 : 2;
                if (l7 == 127 || fl < hdr)
                    break;
                const std::size_t len = l7 == 126 ? static_cast<std::size_t>(buf[2]) << 8 | buf[3] : l7;
                if (fl < hdr + 4 + len)
                    break;
                std::uint8_t pay[2048];
                for (std::size_t i = 0; i < len && i < sizeof pay; ++i)
                    pay[i] = buf[hdr + 4 + i] ^ buf[hdr + (i & 3)];
                frame_in(buf[0] & 0x0f, pay, len < sizeof pay ? len : sizeof pay);
                std::memmove(buf, buf + hdr + 4 + len, fl - (hdr + 4 + len));
                fl -= hdr + 4 + len;
                if (!greeted)
                {
                    greeted = true;
                    say(joined);
                }
            }
        }
    }
    static void *main(void *self) noexcept
    {
        // one connection at a time; a guest that comes back is served again
        auto *m = static_cast<Recorder *>(self);
        while (m->run.load())
        {
            if (!wait_in(m->listener, 50))
                continue;
            const int f = accept(m->listener, nullptr, nullptr);
            if (f < 0)
                continue;
            pthread_mutex_lock(&m->mu);
            m->fd = f;
            pthread_mutex_unlock(&m->mu);
            m->serve();
            pthread_mutex_lock(&m->mu);
            if (m->run.load())
                close(m->fd), m->fd = -1;
            ++m->conns;
            pthread_mutex_unlock(&m->mu);
        }
        return nullptr;
    }
    bool start(const char *greet) noexcept
    {
        joined = greet;
        listener = silent_listener(&port);
        return listener >= 0 && pthread_create(&thread, nullptr, main, this) == 0;
    }
    void stop() noexcept
    {
        run = false;
        pthread_join(thread, nullptr);
        if (fd >= 0)
            close(fd);
        close(listener);
    }
    int pads_now() noexcept
    {
        pthread_mutex_lock(&mu);
        const int n = pads;
        pthread_mutex_unlock(&mu);
        return n;
    }
    bool sent(const char *what) noexcept
    {
        pthread_mutex_lock(&mu);
        const bool yes = std::strstr(texts, what) != nullptr;
        pthread_mutex_unlock(&mu);
        return yes;
    }
    bool hello_has(const char *what, int conn = 0) noexcept
    {
        pthread_mutex_lock(&mu);
        const bool yes = std::strstr(hello[conn], what) != nullptr;
        pthread_mutex_unlock(&mu);
        return yes;
    }
    void forget_texts() noexcept
    {
        pthread_mutex_lock(&mu);
        texts[0] = 0;
        pthread_mutex_unlock(&mu);
    }
};

// Pictures always wanted: a player's session asks for a keyframe within a moment.
class KeySinks final : public GuestSinks
{
  public:
    void begin(bool) override {}
    void end() override {}
    void video_header(const std::uint8_t *, std::size_t) override {}
    void video(const std::uint8_t *, std::size_t, std::uint64_t) override {}
    void audio_header(const std::uint8_t *, std::size_t) override {}
    void audio(std::uint16_t, const std::uint8_t *, std::size_t) override {}
    void rumble(std::uint8_t, std::uint8_t) override {}
    void light(std::uint8_t, std::uint8_t, std::uint8_t) override {}
    bool wants_keyframe() override { return true; }
    void stats(char *out, std::size_t cap) override { std::snprintf(out, cap, "\"frames\":0"); }
};

template <class F> bool within_ms(int ms, F f)
{
    for (int i = 0; i < ms / 5; ++i)
    {
        if (f())
            return true;
        net::sleep_ms(5);
    }
    return f();
}

// The promise: while this PS5 watches, nothing that plays the game goes up its socket - no pad
// state, no keyframe ask, no ready answer, no release, and no mic or voice unless the host lets
// it talk. Moved to a seat, the controller goes at once; moved back, it stops at once.
void test_viewer_sends_no_input()
{
    static Recorder eng;
    CHECK(eng.start(R"({"stage":"joined","role":"viewer","player":0,"token":"vt-1","hevc":false,)"
                    R"("viewer":{"paused":false,"why":null,"talk":false},"caps":["chat","viewers"]})"));
    static std::uint8_t buf[64 * 1024];
    static KeySinks sinks;
    static Guest g(sinks, buf, sizeof buf);
    JoinExtras x;
    x.viewer = true;
    g.set_extras(x);
    CHECK(g.start("127.0.0.1", eng.port, "", "Mia", "13.0.8"));
    CHECK(within_ms(2000, [] { return g.view().phase == GuestView::joined; }));
    GuestView v = g.view();
    CHECK(v.asked_watch && v.engine_viewers && v.role.known && v.role.viewer() && v.player == 0);
    CHECK(eng.hello_has("\"role\":\"viewer\"") && eng.hello_has("\"viewers\""));
    proto::PadState ps;
    ps.buttons = 0x4000; // ✕ held
    bool any = false;
    for (int i = 0; i < 20; ++i)
        any = g.send_pad(ps) || any;
    CHECK(!any);
    CHECK(!g.release() && !g.send_ready() && !g.send_mic("on"));
    const std::uint8_t opus[3] = {1, 2, 3};
    CHECK(!g.send_voice(1, 9, opus, sizeof opus));
    CHECK(g.send_text("hi")); // chat is theirs
    net::sleep_ms(600);       // the keyframe ask would have gone several times by now
    CHECK(eng.pads_now() == 0 && eng.voices == 0);
    CHECK(!eng.sent("\"keyframe\"") && !eng.sent("{\"ready\"") && !eng.sent("{\"release\"") && !eng.sent("{\"mic\""));
    CHECK(eng.sent("\"chat\"") || eng.sent("hi"));

    // paused to keep the game smooth, then back: noted once each
    eng.say(R"({"viewer":{"paused":true,"why":"players","talk":false}})");
    CHECK(within_ms(1000, [] { return g.view().role.paused; }));
    CHECK(g.view().role.note == role::Note::paused_players);
    eng.say(R"({"viewer":{"paused":false,"why":null,"talk":false}})");
    CHECK(within_ms(1000, [] { return !g.view().role.paused; }));
    CHECK(g.view().role.note == role::Note::resumed);

    // the host gives a seat: Player 3, and the controller goes
    eng.say(R"({"role":{"role":"player","player":3,"was":0}})");
    CHECK(within_ms(1000, [] { return !g.view().role.viewer(); }));
    v = g.view();
    CHECK(v.player == 3 && v.role.note == role::Note::seated);
    CHECK(g.send_pad(ps));
    CHECK(within_ms(1000, [] { return eng.pads_now() >= 1; }));
    CHECK(within_ms(1000, [] { return eng.sent("\"keyframe\""); }));
    CHECK(g.send_ready());

    // back to watching: the controller stops with that message
    eng.say(R"({"role":{"role":"viewer","player":0,"was":3},"viewer":{"paused":false,"why":null,"talk":true}})");
    CHECK(within_ms(1000, [] { return g.view().role.viewer(); }));
    CHECK(g.view().role.note == role::Note::watching && g.view().player == 0);
    net::sleep_ms(150);
    eng.forget_texts();
    const int pads = eng.pads_now();
    any = false;
    for (int i = 0; i < 20; ++i)
        any = g.send_pad(ps) || any;
    CHECK(!any && !g.send_ready() && !g.release());
    CHECK(g.send_mic("on")); // the host lets this viewer talk
    net::sleep_ms(400);
    CHECK(eng.pads_now() == pads && !eng.sent("\"keyframe\"") && !eng.sent("{\"ready\"") && eng.sent("{\"mic\""));

    // a short drop: back with the token (the room keeps the role; the resume does not ask to
    // watch again), still watching, nothing new said, and still nothing from the controller
    const std::uint32_t rev = g.view().role.rev;
    g.drop_socket();
    CHECK(within_ms(4000, [] { return eng.hello_has("\"resume\":\"vt-1\"", 1); }));
    CHECK(!eng.hello_has("\"role\"", 1));
    CHECK(within_ms(2000, [] { return g.view().phase == GuestView::joined; }));
    CHECK(g.view().role.viewer() && g.view().role.rev == rev);
    CHECK(!g.send_pad(ps));
    net::sleep_ms(300);
    CHECK(eng.pads_now() == pads && !eng.sent("\"keyframe\""));
    g.leave();
    g.join();
    eng.stop();
}

// An engine from before viewers: the guest is a player as always, and nothing new is sent.
void test_viewer_old_engine()
{
    static Recorder eng;
    CHECK(eng.start(R"({"stage":"joined","player":2,"token":"t-2","hevc":false})"));
    static std::uint8_t buf[64 * 1024];
    static NoSinks sinks;
    static Guest g(sinks, buf, sizeof buf);
    CHECK(g.start("127.0.0.1", eng.port, "", "Sam", "13.0.8"));
    CHECK(within_ms(2000, [] { return g.view().phase == GuestView::joined; }));
    const GuestView v = g.view();
    CHECK(!v.asked_watch && !v.engine_viewers && !v.role.known && !v.role.viewer() && v.player == 2);
    CHECK(!eng.hello_has("\"role\""));
    proto::PadState ps;
    CHECK(g.send_pad(ps));
    CHECK(within_ms(1000, [] { return eng.pads_now() >= 1; }));
    g.leave();
    g.join();
    eng.stop();
}

// ---- 13.0.10: asking for a seat, "Can watch", the reach badge, watch by code / hand-off -------

// The seat ask's answers as the engine says them (join.rs Party::seat_ask, decline_seat_ask), and
// the Room menu's row from them.
// Seen on a PS5 Pro (13.0.10): a Friends room with nobody in said "make the room Friends or
// Public so people can find it". Only a Private room is told that.
void test_findable_hint()
{
    CompanionDoc d;
    CHECK(!host_menu::suggest_findable(d)); // an older PS5Upload names no room
    d.room.known = true;
    std::strcpy(d.room.vis, "private");
    CHECK(host_menu::suggest_findable(d));
    std::strcpy(d.room.vis, "friends");
    CHECK(!host_menu::suggest_findable(d));
    std::strcpy(d.room.vis, "public");
    CHECK(!host_menu::suggest_findable(d));
}

void test_seat_ask_logic()
{
    // the writer and the parse
    char m[32];
    CHECK(proto::seat_ask(m, sizeof m) == 17 && !std::strcmp(m, "{\"seat_ask\":true}"));
    CHECK(proto::seat_ask(m, 8) == 0);
    proto::GuestEvent e;
    const char *ok = R"({"seat_ask":{"ok":true,"shown_s":120,"later":[1]}})";
    CHECK(proto::parse_guest(ok, std::strlen(ok), e) && e.type == proto::GuestEvent::seat_ask && e.sa_ok &&
          e.sa_shown_s == 120 && e.sa_retry_s == -1);
    const char *slow = R"({"seat_ask":{"ok":false,"why":"slow_down","retry_s":17}})";
    CHECK(proto::parse_guest(slow, std::strlen(slow), e) && !e.sa_ok && !std::strcmp(e.sa_why, "slow_down") &&
          e.sa_retry_s == 17);
    const char *full = R"({"seat_ask":{"ok":false,"why":"full"}})";
    CHECK(proto::parse_guest(full, std::strlen(full), e) && !std::strcmp(e.sa_why, "full") && e.sa_retry_s == -1);
    const char *empty = R"({"seat_ask":{}})";
    CHECK(!proto::parse_guest(empty, std::strlen(empty), e));
    // the status's viewer block says whether the ask still shows
    const char *st = R"({"status":{"player":0,"role":"viewer","viewer":{"paused":false,"why":null,"talk":false,"asked_seat":true}}})";
    CHECK(proto::parse_guest(st, std::strlen(st), e) && e.has_asked_seat && e.v_asked_seat);
    const char *st_old = R"({"status":{"player":0,"role":"viewer","viewer":{"paused":false,"why":null,"talk":false}}})";
    CHECK(proto::parse_guest(st_old, std::strlen(st_old), e) && !e.has_asked_seat && !e.v_asked_seat);

    // the row
    role::State viewer;
    viewer.known = true;
    viewer.role = role::Role::viewer;
    role::State player;
    player.known = true;
    role::SeatAsk a;
    const std::uint64_t t0 = 100000000;
    CHECK(role::seat_row(a, player, true, 1, t0).row == role::SeatRow::hidden);
    CHECK(role::seat_row(a, role::State{}, true, 1, t0).row == role::SeatRow::hidden); // no role said: old engine
    CHECK(role::seat_row(a, viewer, false, 1, t0).row == role::SeatRow::hidden);       // engine without viewers
    CHECK(role::seat_row(a, viewer, true, 1, t0).can_press());
    CHECK(role::seat_row(a, viewer, true, -1, t0).can_press()); // seats not known: may ask
    CHECK(role::seat_row(a, viewer, true, 0, t0).row == role::SeatRow::no_seat);
    // ok: "Asked" while the host sees it (or until the status says it no longer shows)
    role::seat_answer(a, true, 120, "", -1, t0);
    CHECK(a.said == role::SeatAsk::Said::ok && a.rev == 1);
    CHECK(role::seat_row(a, viewer, true, 1, t0 + 5000000).row == role::SeatRow::asked);
    CHECK(role::seat_row(a, viewer, true, 1, t0 + 121000000).can_press());
    role::seat_status(a, false, t0 + 1000000); // a status from before the ask: not taken
    CHECK(a.said == role::SeatAsk::Said::ok);
    role::seat_status(a, true, t0 + 3000000);
    CHECK(a.said == role::SeatAsk::Said::ok);
    role::seat_status(a, false, t0 + 3000000); // the host no longer sees it
    CHECK(a.said == role::SeatAsk::Said::none && role::seat_row(a, viewer, true, 1, t0 + 3000000).can_press());
    // not now / slow down: "Ask again in N s", counting down, then the ask again
    role::seat_answer(a, false, 0, "not_now", 25, t0);
    CHECK(a.rev == 2 && !std::strcmp(a.why, "not_now"));
    role::SeatRowState r = role::seat_row(a, viewer, true, 1, t0);
    CHECK(r.row == role::SeatRow::wait && r.left_s == 25 && !r.can_press());
    r = role::seat_row(a, viewer, true, 1, t0 + 10500000);
    CHECK(r.row == role::SeatRow::wait && r.left_s == 15);
    CHECK(role::seat_row(a, viewer, true, 1, t0 + 25000000).can_press());
    role::seat_answer(a, false, 0, "not_now", 0, t0); // no wait left
    CHECK(role::seat_row(a, viewer, true, 1, t0).can_press());
    role::seat_answer(a, false, 0, "slow_down", 3, t0);
    CHECK(role::seat_row(a, viewer, true, 1, t0 + 1000000).left_s == 2);
    // full: "No seat free" for a while, unless the room push shows a free seat
    role::seat_answer(a, false, 0, "full", -1, t0);
    CHECK(role::seat_row(a, viewer, true, -1, t0 + 2000000).row == role::SeatRow::no_seat);
    CHECK(role::seat_row(a, viewer, true, 1, t0 + 2000000).can_press());
    CHECK(role::seat_row(a, viewer, true, -1, t0 + 11000000).can_press());
    CHECK(role::seat_row(a, viewer, true, 0, t0 + 11000000).row == role::SeatRow::no_seat);
    // an answer that says there is nothing to ask (old_client, player): no row
    role::seat_answer(a, false, 0, "old_client", -1, t0);
    CHECK(role::seat_row(a, viewer, true, 1, t0).row == role::SeatRow::hidden);
    role::seat_reset(a);
    CHECK(a.said == role::SeatAsk::Said::none && a.rev == 6 && role::seat_row(a, viewer, true, 1, t0).can_press());
}

// A viewer asks for a seat over the socket; a player, or an engine from before viewers, never does.
void test_seat_ask_guest()
{
    static Recorder eng;
    CHECK(eng.start(R"({"stage":"joined","role":"viewer","player":0,"token":"vs-1","hevc":false,)"
                    R"("viewer":{"paused":false,"why":null,"talk":false},"caps":["chat","viewers"]})"));
    static std::uint8_t buf[64 * 1024];
    static NoSinks sinks;
    static Guest g(sinks, buf, sizeof buf);
    JoinExtras x;
    x.viewer = true;
    g.set_extras(x);
    CHECK(g.start("127.0.0.1", eng.port, "", "Mia", "13.0.10"));
    CHECK(within_ms(2000, [] { return g.view().phase == GuestView::joined; }));
    CHECK(g.ask_seat());
    CHECK(within_ms(1000, [] { return eng.sent("{\"seat_ask\":true}"); }));
    eng.say(R"({"seat_ask":{"ok":true,"shown_s":120}})");
    CHECK(within_ms(1000, [] { return g.view().seat.said == role::SeatAsk::Said::ok; }));
    CHECK(g.view().seat.shown_s == 120 && g.view().seat.rev == 1);
    // the host says not now
    eng.say(R"({"seat_ask":{"ok":false,"why":"not_now","retry_s":28}})");
    CHECK(within_ms(1000, [] { return g.view().seat.rev == 2; }));
    CHECK(g.view().seat.said == role::SeatAsk::Said::wait && g.view().seat.retry_s == 28);
    // given a seat: the ask is over, and a player asks nothing
    eng.say(R"({"role":{"role":"player","player":2,"was":0}})");
    CHECK(within_ms(1000, [] { return !g.view().role.viewer(); }));
    CHECK(g.view().seat.said == role::SeatAsk::Said::none);
    eng.forget_texts();
    CHECK(!g.ask_seat());
    net::sleep_ms(200);
    CHECK(!eng.sent("seat_ask"));
    g.leave();
    g.join();
    eng.stop();

    // an engine from before viewers: no ask
    static Recorder old;
    CHECK(old.start(R"({"stage":"joined","player":2,"token":"t-3","hevc":false})"));
    static Guest g2(sinks, buf, sizeof buf);
    CHECK(g2.start("127.0.0.1", old.port, "", "Sam", "13.0.10"));
    CHECK(within_ms(2000, [] { return g2.view().phase == GuestView::joined; }));
    CHECK(!g2.ask_seat());
    net::sleep_ms(200);
    CHECK(!old.sent("seat_ask"));
    g2.leave();
    g2.join();
    old.stop();
}

// Asked to watch (a code with "Watch only", a hand-off) and the host's engine is from before
// viewers: it seats a player, so the guest leaves before the controller could reach the game.
void test_watch_code_old_engine()
{
    static Recorder eng;
    CHECK(eng.start(R"({"stage":"joined","player":2,"token":"t-4","hevc":false,"codec_warning":null})"));
    static std::uint8_t buf[64 * 1024];
    static NoSinks sinks;
    static Guest g(sinks, buf, sizeof buf);
    JoinExtras x;
    x.viewer = true;
    g.set_extras(x);
    CHECK(g.start("127.0.0.1", eng.port, "ABCDEF", "Mia", "13.0.10"));
    CHECK(within_ms(2000, [] { return g.view().phase == GuestView::refused; }));
    const GuestView v = g.view();
    CHECK(v.asked_watch && !std::strcmp(v.why, "watch_old"));
    CHECK(eng.hello_has("\"role\":\"viewer\"") && eng.hello_has("\"code\":\"ABCDEF\""));
    proto::PadState ps;
    CHECK(!g.send_pad(ps));
    CHECK(within_ms(1000, [] { return eng.sent("{\"leave\":1}"); }));
    CHECK(eng.pads_now() == 0);
    g.join();
    eng.stop();
}

// "Can watch" as the desktop's Rooms apply it (client/src/lib/room/rooms.ts matchesFilters): only
// a free viewer's place, and "Has space" no longer hides a room full of players; the hub gets no
// `free` then. The reach badge.
void test_can_watch_filter_and_reach()
{
    rooms::Card open_seat, full_watch, full_all, no_viewers;
    open_seat.proto = full_watch.proto = full_all.proto = no_viewers.proto = rooms::kProto;
    open_seat.cap_ps5app = full_watch.cap_ps5app = full_all.cap_ps5app = no_viewers.cap_ps5app = true;
    open_seat.in = 1, open_seat.max = 4, open_seat.cap_viewers = true, open_seat.v_in = 0, open_seat.v_max = 2;
    full_watch.in = 4, full_watch.max = 4, full_watch.cap_viewers = true, full_watch.v_in = 1, full_watch.v_max = 2;
    full_all.in = 4, full_all.max = 4, full_all.cap_viewers = true, full_all.v_in = 2, full_all.v_max = 2;
    no_viewers.in = 1, no_viewers.max = 4;
    rooms::Filter f;
    f.space = true;
    CHECK(rooms::passes(open_seat, f) && !rooms::passes(full_watch, f) && rooms::passes(no_viewers, f));
    f.watch = true;
    CHECK(f.any());
    CHECK(rooms::passes(open_seat, f) && rooms::passes(full_watch, f));
    CHECK(!rooms::passes(full_all, f) && !rooms::passes(no_viewers, f));
    f.nopw = true;
    full_watch.pw = true;
    CHECK(!rooms::passes(full_watch, f)); // the other filters still hold
    char q[256];
    rooms::Filter g;
    g.space = true;
    CHECK(rooms::list_query(q, sizeof q, rooms::Sort::best, g, 0) && std::strstr(q, "&free=1"));
    g.watch = true;
    CHECK(rooms::list_query(q, sizeof q, rooms::Sort::best, g, 0) && !std::strstr(q, "free="));
    CHECK(!rooms::Filter{}.any());

    // kept with the other filters, on its own line (an older app reads the filter line as it was)
    Settings s;
    s.f_watch = true;
    char text[8192];
    const std::size_t n = s.write(text, sizeof text);
    CHECK(n && std::strstr(text, "filter_watch=1\n"));
    Settings back;
    back.parse(text, n);
    CHECK(back.f_watch);
    Settings none;
    none.parse("filter=1|0|1|0|\n", 16);
    CHECK(!none.f_watch && none.f_space);

    // how this PS5 gets there
    rooms::Card k;
    k.group = rooms::Group::nearby;
    CHECK(rooms::reach_of(k) == rooms::Reach::here);
    k.group = rooms::Group::pub;
    CHECK(rooms::reach_of(k) == rooms::Reach::here); // over the internet from this PS5 itself
    k.group = rooms::Group::friends;
    CHECK(rooms::reach_of(k) == rooms::Reach::here); // over the internet from this PS5 itself
    k.group = rooms::Group::shared;
    CHECK(rooms::reach_of(k) == rooms::Reach::unknown);
    CHECK(rooms::internet_reach() == rooms::Reach::here);

    // the ways for an internet invite: this app's own first, the bridge after it (docs/ROUTES.md)
    {
        invite::Invite inv;
        std::snprintf(inv.room, sizeof inv.room, "%s", "AbCdEfGhIjKlMnOpQrSt_-");
        std::snprintf(inv.fp, sizeof inv.fp, "%s", "AB:CD:EF");
        route::Candidate w[route::Selector::kMax];
        int nw = invite_ways(inv, "192.168.1.9", 19113, w, route::Selector::kMax);
        CHECK(nw == 2 && w[0].way == route::Way::rtc && w[0].kind == route::Kind::internet && !w[0].lobby &&
              !std::strcmp(w[0].room, inv.room) && !std::strcmp(w[0].fp, inv.fp) && w[1].way == route::Way::bridge);
        nw = invite_ways(inv, nullptr, 0, w, route::Selector::kMax);
        CHECK(nw == 1 && w[0].way == route::Way::rtc); // no PS5Upload here: still playable
        Friend fr;
        std::snprintf(fr.addr, sizeof fr.addr, "%s", "10.0.0.5");
        fr.port = 19113;
        Friends::set_link(fr, inv.room, inv.fp, "key12");
        nw = again_ways(fr, false, nullptr, 0, w, route::Selector::kMax);
        CHECK(nw == 1 && w[0].way == route::Way::rtc && !std::strcmp(w[0].room, inv.room));
        nw = again_ways(fr, true, "192.168.1.9", 19113, w, route::Selector::kMax);
        CHECK(nw == 3 && w[0].way == route::Way::direct && w[1].way == route::Way::rtc && w[2].way == route::Way::bridge);
        route::Candidate c;
        CHECK(route_rtc(inv.room, "", true, c) && c.lobby && c.way == route::Way::rtc);
        CHECK(!route_rtc(inv.room, "", false, c)); // an invite needs the certificate it is checked with
        CHECK(!route_rtc("short", "AB:CD", false, c));
        CHECK(route::through_hub(route::Way::rtc) && route::through_hub(route::Way::bridge) &&
              !route::through_hub(route::Way::direct) && !route::through_hub(route::Way::helper));
    }

    // this home's PS5Upload by its name (the badge's "Through <name>"), its address when it has none
    net::Answer a[2] = {};
    a[0].ip_be = htonl(0xC0A80105); // 192.168.1.5
    a[0].info.port = 19113;
    std::snprintf(a[0].info.version, sizeof a[0].info.version, "%s", "13.0.9");
    std::snprintf(a[0].info.name, sizeof a[0].info.name, "%s", "Living room phone");
    char addr[64], name[72];
    std::uint16_t port = 0;
    CHECK(own_engine(a, 1, addr, sizeof addr, &port, name, sizeof name) && !std::strcmp(name, "Living room phone") &&
          !std::strcmp(addr, "192.168.1.5") && port == 19113);
    a[0].info.name[0] = 0;
    CHECK(own_engine(a, 1, addr, sizeof addr, &port, name, sizeof name) && !std::strcmp(name, "192.168.1.5"));
    CHECK(own_engine(a, 1, addr, sizeof addr, &port)); // no name asked
}

// The phone's hand-off carries an optional role: "viewer" (Watch on my PS5); none is a player.
void test_handoff_role()
{
    invite::Invite inv;
    const char *lobby = "https://ps5upload.phantomptr.com/join/#lobby=AAAAAAAAAAAAAAAAAAAAAh&hub=hub.phantomptr.com&n=Sam&watch=1";
    char msg[600];
    std::snprintf(msg, sizeof msg, R"({"invite":{"link":"%s","t":"abcdefgh","role":"viewer"}})", lobby);
    CHECK(invite::parse_handoff(msg, std::strlen(msg), inv) && inv.viewer && inv.watch_ok && inv.lobby[0]);
    std::snprintf(msg, sizeof msg, R"({"invite":{"link":"%s","t":"abcdefgh"}})", lobby);
    CHECK(invite::parse_handoff(msg, std::strlen(msg), inv) && !inv.viewer && inv.watch_ok);
    std::snprintf(msg, sizeof msg, R"({"invite":{"link":"%s","role":"referee"}})", lobby);
    CHECK(invite::parse_handoff(msg, std::strlen(msg), inv) && !inv.viewer);
    std::snprintf(msg, sizeof msg, R"({"invite":{"link":"%s","role":7}})", lobby);
    CHECK(invite::parse_handoff(msg, std::strlen(msg), inv) && !inv.viewer);
    // watch=2 (watching was picked) also says the room takes viewers; no watch: it doesn't say
    const char *picked = "https://ps5upload.phantomptr.com/join/#lobby=AAAAAAAAAAAAAAAAAAAAAh&hub=hub.phantomptr.com&watch=2";
    std::snprintf(msg, sizeof msg, R"({"invite":{"link":"%s","role":"viewer"}})", picked);
    CHECK(invite::parse_handoff(msg, std::strlen(msg), inv) && inv.viewer && inv.watch_ok);
    const char *plain = "https://ps5upload.phantomptr.com/join/#lobby=AAAAAAAAAAAAAAAAAAAAAh&hub=hub.phantomptr.com&watch=9";
    std::snprintf(msg, sizeof msg, R"({"invite":{"link":"%s","role":"viewer"}})", plain);
    CHECK(invite::parse_handoff(msg, std::strlen(msg), inv) && inv.viewer && !inv.watch_ok);
    // an invite link (a key): the role is read the same way
    const char *key = "http://192.168.1.20:19113/join#i=abcdefgh123&n=Desk";
    std::snprintf(msg, sizeof msg, R"({"invite":{"link":"%s","role":"viewer"}})", key);
    CHECK(invite::parse_handoff(msg, std::strlen(msg), inv) && inv.viewer && inv.key[0] && !inv.watch_ok);
}

// "Host a room" (host_start.hpp, 13.0.10): the `host` intent, what the doc says about it, and the
// second-user check.
void test_host_start()
{
    // A PS5Upload that takes it says so, with the PS5 users Remote Play is paired as.
    const char *doc = R"({"doc":{"paired":true,"engine":{"name":"Desk"},"session":{"state":"idle","user":null},
        "console":{"owner":"Alex"},"together":{"open":false,"settings":{"max_players":2}},
        "remote_play":{"paired":true,"host":true,"users":[{"name":"Alex","chosen":true},{"name":"Bea","chosen":false},
        {"name":"","chosen":false}]}}})";
    CompanionDoc d;
    CHECK(parse_companion_doc(doc, std::strlen(doc), d) && d.can_host && d.n_rp_users == 2);
    CHECK(!std::strcmp(d.rp_users[0].name, "Alex") && d.rp_users[0].chosen && !d.rp_users[1].chosen);
    // an older PS5Upload says neither: no "Host a room"
    const char *old = R"({"doc":{"paired":true,"remote_play":{"paired":true}}})";
    CompanionDoc o;
    CHECK(parse_companion_doc(old, std::strlen(old), o) && !o.can_host && o.n_rp_users == 0);
    // the host's voice on the TV (13.1.13): only where PS5Upload says it takes it
    CHECK(!d.host_voice && !o.host_voice);
    const char *hv = R"({"doc":{"paired":true,"remote_play":{"paired":true,"host":true,"host_voice":true}}})";
    CompanionDoc h;
    CHECK(parse_companion_doc(hv, std::strlen(hv), h) && h.host_voice);

    // the room as it was is the first guess
    host_start::Plan p = host_start::from_doc(d);
    CHECK(p.vis == 0 && p.players == 2 && p.viewers == 0 && p.pw == 0 && !p.user[0]);
    char b[420];
    CHECK(host_start::intent(b, sizeof b, p, false) &&
          !std::strcmp(b, R"("host":{"set":{"visibility":"private","size":3,"viewers":0},"start_helper":true})"));
    // private, a password, two may watch, another user: all in one intent (the password escaped)
    p.vis = 0;
    p.players = 1;
    p.viewers = 2;
    p.pw = 1;
    std::snprintf(p.password, sizeof p.password, "a\"b\\cd");
    std::snprintf(p.user, sizeof p.user, "Bea");
    CHECK(host_start::intent(b, sizeof b, p, false) &&
          !std::strcmp(b, R"("host":{"set":{"visibility":"private","size":2,"viewers":2,"password":"a\"b\\cd"},"user":"Bea","start_helper":true})"));
    // no password: the room's old one is cleared only when it has one
    p.pw = 2;
    p.user[0] = 0;
    // a Friends room from an older PS5Upload (13.0 to 13.1.9) is Private now, and 1 is never sent as friends
    CHECK(host_start::vis_of("friends") == 0 && !std::strcmp(host_start::vis_word(1), "private"));
    p.vis = 2;
    CHECK(host_start::intent(b, sizeof b, p, true) && std::strstr(b, R"("visibility":"public")") &&
          std::strstr(b, R"("password":"")"));
    CHECK(host_start::intent(b, sizeof b, p, false) && !std::strstr(b, "password"));
    CHECK(!host_start::intent(b, 20, p, false)); // does not fit: nothing

    // The second-user check: Remote Play would sign in Alex (the chosen user), who plays here.
    const char *couch[] = {"alex ", "Kid"};
    host_start::Plan q = host_start::from_doc(d);
    CHECK(!std::strcmp(host_start::rp_user(d, q), "Alex") && host_start::on_couch(host_start::rp_user(d, q), couch, 2));
    // Bea is paired too and not on the couch: offered, and once picked there is no clash
    CHECK(host_start::other_user(d, couch, 2) == 1);
    host_start::pick_user(d, q, host_start::next_user(d, q, 1));
    CHECK(!std::strcmp(q.user, "Bea") && !host_start::on_couch(host_start::rp_user(d, q), couch, 2));
    // round again: the chosen user is left to PS5Upload (nothing asked of it)
    host_start::pick_user(d, q, host_start::next_user(d, q, 1));
    CHECK(!q.user[0] && !std::strcmp(host_start::rp_user(d, q), "Alex"));
    // nobody else paired: nothing to offer
    const char *alone[] = {"Alex", "Bea"};
    CHECK(host_start::other_user(d, alone, 2) == -1);
    // a stream already running: its user is the one, whatever was picked
    d.playing = true;
    std::snprintf(d.stream_user, sizeof d.stream_user, "Bea");
    std::snprintf(q.user, sizeof q.user, "Alex");
    CHECK(!std::strcmp(host_start::rp_user(d, q), "Bea"));
    // names that are no one never clash
    CHECK(!host_start::on_couch("", couch, 2) && !host_start::same_name(" ", " "));

    // the one-time viewers reminder is kept
    Settings s;
    s.viewers_note = true;
    char text[8192];
    const std::size_t n = s.write(text, sizeof text);
    Settings back;
    back.parse(text, n);
    CHECK(back.viewers_note && !Settings{}.viewers_note);
}

// Picking on the TV is off (13.1.11): the host gives each player a PS5 user from My room. The doc
// says the PS5's users, the host's own, who waits and who has which; the list follows PS5Upload's
// player card (the host's own never, in use with who has it, signed out greyed, last time's
// first); the intent names the player by id.
void test_assign_user()
{
    const char *doc = R"({"doc":{"paired":true,"together":{"open":true,"viewers_max":2,"viewers":[],
      "guests":[
        {"id":5,"player":2,"name":"Alex","wait_profile":true,"wait_why":"none","user":null,"user_gone":false,
         "last_user":{"id":12288,"name":"Cy"},"stream_seat":false,"can_watch":true},
        {"id":6,"player":3,"name":"Bea","wait_profile":false,"user":{"id":8192,"name":"User2"},"stream_seat":false},
        {"id":7,"player":4,"name":"Kai","wait_profile":true,"wait_why":"not_seated","user":{"id":16384,"name":"User4"}}],
      "ps5_users":{"users":[
        {"id":4096,"name":"Me","signed_in":true,"foreground":true},
        {"id":8192,"name":"User2","signed_in":true,"foreground":false},
        {"id":12288,"name":"Cy","signed_in":true,"foreground":false},
        {"id":16384,"name":"User4","signed_in":true,"foreground":false},
        {"id":20480,"name":"Dee","signed_in":false,"foreground":false},
        {"id":24576,"name":"","signed_in":true,"foreground":false}],
        "host":{"id":4096,"name":"Me","chosen":true}}}}})";
    static CompanionDoc d;
    d = CompanionDoc{};
    CHECK(parse_companion_doc(doc, std::strlen(doc), d) && d.assign_known && d.n_users == 6 && d.host_user == 4096);
    const auto &alex = d.guests[0];
    CHECK(alex.wait_profile && !alex.seating && alex.user == 0 && alex.last_user == 12288);
    CHECK(d.guests[1].user == 8192 && !std::strcmp(d.guests[1].user_name, "User2"));
    CHECK(d.guests[2].seating && d.guests[2].user == 16384);
    // Alex's list: free first (Cy), then in use (User2 by Bea, User4 by Kai), then signed out;
    // never the host's own, never one with no name
    assign::Option o[16];
    const int n = assign::options(d, alex, o, 16);
    CHECK(n == 4);
    CHECK(o[0].id == 12288 && o[0].why == assign::Option::free);
    CHECK(o[1].id == 8192 && o[1].why == assign::Option::playing && !std::strcmp(o[1].by, "Bea"));
    CHECK(o[2].id == 16384 && o[2].why == assign::Option::playing && !std::strcmp(o[2].by, "Kai"));
    CHECK(o[3].id == 20480 && o[3].why == assign::Option::signed_out);
    // last time's user is offered first (a ✕ still gives it)
    CHECK(assign::preselect(o, n, alex) == 0);
    CHECK(assign::need(d, alex) == assign::Need::choose);
    CHECK(assign::need(d, d.guests[1]) == assign::Need::none);
    CHECK(assign::need(d, d.guests[2]) == assign::Need::seating);
    // Cy signed out meanwhile: nothing free; they may watch instead
    d.users[2].signed_in = false;
    CHECK(assign::need(d, alex) == assign::Need::no_free && host_menu::may_watch(d, alex));
    CHECK(assign::preselect(o, assign::options(d, alex, o, 16), alex) == -1);
    d.users[2].signed_in = true;
    // the user given signed out on the PS5: choose again
    d.guests[1].user_gone = true;
    CHECK(assign::need(d, d.guests[1]) == assign::Need::signed_out);
    // the host's own user not known: nothing can be given yet
    d.host_user = 0;
    CHECK(assign::need(d, alex) == assign::Need::host_unknown);
    // the users not read yet: the list asks (no "nothing free")
    d.host_user = 4096;
    d.n_users = -1;
    CHECK(assign::need(d, alex) == assign::Need::choose);
    // the intent, by id
    char b[96];
    const std::size_t len = intents::assign(b, sizeof b, 5, 12288);
    CHECK(len && !std::strcmp(b, "\"assign\":{\"id\":5,\"user\":12288}"));
    // an older PS5Upload (no ps5_users): nothing to give, nothing asked of the host
    const char *old = R"({"doc":{"paired":true,"together":{"open":true,"guests":[{"id":5,"player":2,"name":"Alex"}]}}})";
    static CompanionDoc od;
    od = CompanionDoc{};
    CHECK(parse_companion_doc(old, std::strlen(old), od) && !od.assign_known && od.n_users == -1);
    CHECK(assign::need(od, od.guests[0]) == assign::Need::none);
    // ps5_users null (not read yet) still says this PS5Upload takes the intent
    const char *unread = R"({"doc":{"paired":true,"together":{"open":true,"ps5_users":null,"guests":[]}}})";
    od = CompanionDoc{};
    CHECK(parse_companion_doc(unread, std::strlen(unread), od) && od.assign_known && od.n_users == -1);
}

// Quick Play (13.1.12): players choose who they are on the PS5's own picker; the host's row says
// where each is in one line, the player's menu takes the controller back or gives it again (and a
// PS5 user only as an option), the intents name the player by id, the guest's own screen says
// what to do, and the big "To press PS" card shows until it was done once.
void test_quick_play()
{
    using pick::Pick;
    const char *doc = R"({"doc":{"paired":true,"together":{"open":true,"viewers_max":2,"viewers":[],
      "host_fix":{"user":"Sam"},"users_full":true,
      "guests":[
        {"id":5,"player":2,"name":"Alex","pick":"picking","stream_seat":false,"can_watch":true},
        {"id":6,"player":3,"name":"Bea","pick":"playing","picked_user":{"id":9000,"name":null}},
        {"id":7,"player":4,"name":"Kai","pick":"queued","queue_pos":2},
        {"id":8,"player":5,"name":"Lu","pick":"stopped","host_picks":3}],
      "ps5_users":{"users":[{"id":4096,"name":"Me","signed_in":true},{"id":8192,"name":"Cy","signed_in":true}],
        "host":{"id":4096,"name":"Me"}}}}})";
    static CompanionDoc d;
    d = CompanionDoc{};
    CHECK(parse_companion_doc(doc, std::strlen(doc), d) && d.n_guests == 4);
    CHECK(d.host_fix && !std::strcmp(d.host_fix_user, "Sam") && d.users_full);
    CHECK(!std::strcmp(d.guests[0].pick, "picking"));
    CHECK(d.guests[1].picked_id == 9000 && d.guests[1].picked_quick && !d.guests[1].picked_name[0]);
    CHECK(d.guests[2].queue_pos == 2 && d.guests[3].host_picks == 3);
    // an older PS5Upload: no pick, no host_fix
    const char *old = R"({"doc":{"paired":true,"together":{"open":true,"host_fix":null,"guests":[{"id":5,"player":2,"name":"Alex"}]}}})";
    static CompanionDoc od;
    od = CompanionDoc{};
    CHECK(parse_companion_doc(old, std::strlen(old), od) && !od.host_fix && !od.guests[0].pick[0] && !od.users_full);
    CHECK(pick::parse(od.guests[0].pick) == Pick::none && pick::parse(nullptr) == Pick::none);

    // the host's lines, in plain words
    char b[300];
    pick::host_line(Pick::picking, "Alex", "", false, false, 0, false, b, sizeof b);
    CHECK(!std::strcmp(b, "Alex is choosing who they are on the PS5…"));
    pick::host_line(Pick::queued, "Kai", "", false, false, 1, false, b, sizeof b);
    CHECK(!std::strcmp(b, "Kai is waiting their turn"));
    pick::host_line(Pick::queued, "Kai", "", false, false, 2, false, b, sizeof b);
    CHECK(!std::strcmp(b, "Kai is waiting their turn (number 2 in line)"));
    pick::host_line(Pick::playing, "Bea", "", true, false, 0, false, b, sizeof b);
    CHECK(!std::strcmp(b, "Bea plays as a Quick Play guest"));
    pick::host_line(Pick::playing, "Bea", "Cy", false, false, 0, false, b, sizeof b);
    CHECK(!std::strcmp(b, "Bea plays as Cy."));
    pick::host_line(Pick::user, "Bea", "Guest 2", false, true, 0, false, b, sizeof b);
    CHECK(!std::strcmp(b, "Bea plays as Guest 2 (left free by an earlier player)"));
    pick::host_line(Pick::host_pick, "Alex", "", false, false, 0, false, b, sizeof b);
    CHECK(!std::strcmp(b, "Alex picked your profile. PS5Upload put their controller back; they're choosing again."));
    pick::host_line(Pick::stopped, "Lu", "", false, false, 0, false, b, sizeof b);
    CHECK(!std::strcmp(b, "Lu picked your profile 3 times. Their controller is off until you give it back."));
    pick::host_line(Pick::taken_back, "Lu", "", false, false, 0, false, b, sizeof b);
    CHECK(!std::strcmp(b, "You took Lu's controller back. They can still watch."));
    pick::host_line(Pick::timed_out, "Lu", "", false, false, 0, false, b, sizeof b);
    CHECK(!std::strcmp(b, "Lu hasn't picked yet"));
    pick::host_line(Pick::stream_seat, "Lu", "", false, false, 0, false, b, sizeof b);
    CHECK(!b[0]);
    pick::host_line(Pick::none, "Alex", "", false, false, 0, true, b, sizeof b);
    CHECK(!std::strcmp(b, "Alex waits for a PS5 user. Give one from their menu."));

    // the player's menu: the controller first, a PS5 user only as an option, no "Choose a user"
    host_menu::Item it[16];
    auto has = [&](int n, host_menu::Item::Act a) {
        for (int i = 0; i < n; ++i)
            if (it[i].act == a)
                return true;
        return false;
    };
    int n = host_menu::player_items(d, d.guests[0], it, 16);
    CHECK(it[0].act == host_menu::Item::pad_take && has(n, host_menu::Item::give_user) && !has(n, host_menu::Item::pad_give));
    n = host_menu::player_items(d, d.guests[3], it, 16);
    CHECK(it[0].act == host_menu::Item::pad_give && !has(n, host_menu::Item::pad_take) && !has(n, host_menu::Item::give_user));
    std::snprintf(d.guests[3].pick, sizeof d.guests[3].pick, "timed_out");
    n = host_menu::player_items(d, d.guests[3], it, 16);
    CHECK(it[0].act == host_menu::Item::retry && it[1].act == host_menu::Item::pad_take);
    // every row fits (retry, take back, a user, mutes, seats, watch, remove)
    CHECK(n <= 16);
    // an older PS5Upload: no controller rows, no user to give
    n = host_menu::player_items(od, od.guests[0], it, 16);
    CHECK(!has(n, host_menu::Item::pad_take) && !has(n, host_menu::Item::pad_give) && !has(n, host_menu::Item::give_user));
    // the optional list says what is there whether or not they wait for one
    CHECK(assign::offer(d, d.guests[0]) == assign::Need::choose);
    CHECK(assign::need(d, d.guests[0]) == assign::Need::none); // nothing asked of the host
    d.users[1].signed_in = false;
    CHECK(assign::offer(d, d.guests[0]) == assign::Need::no_free);
    CHECK(assign::offer(od, od.guests[0]) == assign::Need::none);

    // the intents, by id
    CHECK(intents::by_id(b, sizeof b, "take_back", 5) && !std::strcmp(b, "\"take_back\":{\"id\":5}"));
    CHECK(intents::by_id(b, sizeof b, "give_back", 8) && !std::strcmp(b, "\"give_back\":{\"id\":8}"));
    CHECK(intents::by_id(b, sizeof b, "retry_pick", 7) && !std::strcmp(b, "\"retry_pick\":{\"id\":7}"));
    CHECK(!intents::by_id(b, 8, "take_back", 5));

    // the guest's own status and words
    const char *st = R"({"status":{"player":2,"pick":"queued","queue_pos":3,"host_pick":1,"free_guest":"Guest 2"}})";
    proto::GuestEvent e;
    CHECK(proto::parse_guest(st, std::strlen(st), e) && !std::strcmp(e.pick, "queued") && e.queue_pos == 3 && e.host_pick == 1 &&
          !std::strcmp(e.free_guest, "Guest 2"));
    const char *st2 = R"({"status":{"player":2,"pick":null,"host_pick":true}})";
    CHECK(proto::parse_guest(st2, std::strlen(st2), e) && !e.pick[0] && e.queue_pos == 0 && e.host_pick == 1 && !e.free_guest[0]);
    CHECK(!std::strcmp(pick::guest_line(Pick::picking, 0, "", b, sizeof b),
                       "Hold OPTIONS + TOUCHPAD to press PS, then choose Quick Play."));
    CHECK(!std::strcmp(pick::guest_line(Pick::picking, 0, "Guest 2", b, sizeof b),
                       "Choose Guest 2 on the PS5 (a free guest), or Quick Play."));
    CHECK(!std::strcmp(pick::guest_line(Pick::queued, 1, "", b, sizeof b), "You're next: getting you ready to play…"));
    CHECK(!std::strcmp(pick::guest_line(Pick::queued, 3, "", b, sizeof b), "You're number 3 in line."));
    CHECK(!std::strcmp(pick::guest_line(Pick::host_pick, 0, "", b, sizeof b), "That's the host's profile. Choose Quick Play."));
    CHECK(!std::strcmp(pick::guest_line(Pick::taken_user, 0, "", b, sizeof b), "That user is taken. Choose Quick Play."));
    CHECK(pick::guest_line(Pick::playing, 0, "", b, sizeof b) == nullptr && pick::guest_line(Pick::none, 0, "", b, sizeof b) == nullptr);
    // the big card: seated, the picker theirs, never done on this PS5; else the reminder line
    CHECK(pick::ps_card(Pick::picking, true, false, false).big && !pick::ps_card(Pick::picking, true, false, false).line);
    CHECK(pick::ps_card(Pick::host_pick, true, true, false).line && !pick::ps_card(Pick::host_pick, true, true, false).big);
    CHECK(!pick::ps_card(Pick::picking, false, false, false).big && !pick::ps_card(Pick::picking, false, false, false).line);
    CHECK(!pick::ps_card(Pick::playing, true, false, false).big && !pick::ps_card(Pick::queued, true, false, false).line);

    // 13.1.13: the PS5's picker may be up. The top banner: never the host's profile (named when
    // known), or the ✕ held back there; nothing for a viewer or with no picker.
    using pick::Warn;
    CHECK(pick::picker_warn(true, true, false) == Warn::never_host && pick::picker_warn(true, true, true) == Warn::blocked);
    CHECK(pick::picker_warn(true, false, true) == Warn::none && pick::picker_warn(false, true, true) == Warn::none);
    CHECK(!std::strcmp(pick::warn_line(Warn::never_host, "Yun", b, sizeof b),
                       "Never pick Yun's profile: it ends the game for everyone. Choose Add User › Play quickly."));
    CHECK(!std::strcmp(pick::warn_line(Warn::never_host, "", b, sizeof b),
                       "Never pick the host's profile: it ends the game for everyone. Choose Add User › Play quickly."));
    CHECK(!std::strcmp(pick::warn_line(Warn::blocked, "Yun", b, sizeof b),
                       "✕ was held back: you may be on Yun's profile, and picking it ends the game for everyone. "
                       "Press left a few times to reach Add User, then press ✕."));
    CHECK(!std::strcmp(pick::warn_line(Warn::blocked, nullptr, b, sizeof b),
                       "✕ was held back: you may be on the host's profile, and picking it ends the game for everyone. "
                       "Press left a few times to reach Add User, then press ✕."));
    CHECK(pick::warn_line(Warn::none, "Yun", b, sizeof b) == nullptr);
    // the middle stays clear while it may be up: no Controls sheet, no big card (its line instead)
    CHECK(!pick::middle_free(true, true) && pick::middle_free(true, false) && pick::middle_free(false, true));
    const pick::Card big = pick::ps_card(Pick::picking, true, false, false);
    CHECK(!pick::ps_card_clear(big, false).big && pick::ps_card_clear(big, false).line);
    CHECK(pick::ps_card_clear(big, true).big && !pick::ps_card_clear(big, true).line);
    CHECK(!pick::ps_card_clear(pick::ps_card(Pick::playing, true, false, false), false).line);
    // the sheet owed at a join: after the first status (or 3 s from an older PS5Upload), never
    // while the picker may be up
    CHECK(!pick::sheet_may_open(true, false, 0, 0) && pick::sheet_may_open(true, false, 1, 0));
    CHECK(pick::sheet_may_open(true, false, 0, pick::kSheetWaitUs));
    CHECK(!pick::sheet_may_open(true, true, 5, 60000000) && pick::sheet_may_open(false, true, 1, 0));
    // the chord the card names is the one the pad thread knows: OPTIONS + TOUCHPAD held 1 s
    Chords ch;
    const std::uint32_t base = proto::pad::kOptions | proto::pad::kTouchpad;
    CHECK(!ch.update(base, 1).ps_sent && ch.update(base, 1 + Chords::kHoldUs).ps_sent);

    // both remembered on this PS5
    Settings s;
    s.pad_help_seen = true;
    s.ps_card_done = true;
    char text[8192];
    const std::size_t len = s.write(text, sizeof text);
    Settings back;
    back.parse(text, len);
    CHECK(back.pad_help_seen && back.ps_card_done && !Settings{}.pad_help_seen && !Settings{}.ps_card_done);
}

// Up to 16 viewers (13.1.12; 4 before): the cards, the host's doc and the room push take them all,
// a viewer past the 16th is never kept, and a max past 16 is nothing (as any count that isn't).
void test_viewers_16()
{
    rooms::Card f[1];
    std::snprintf(f[0].room, sizeof f[0].room, "%s", "lobbyA");
    const char *st = R"({"every_s":60,"rooms":{"lobbyA":{"slots":[4,4],"viewers":[12,16],"proto":2}}})";
    CHECK(rooms::parse_status(st, std::strlen(st), f, 1, nullptr) == 1);
    CHECK(rooms::takes_viewers(f[0]) && f[0].v_in == 12 && f[0].v_max == 16 && rooms::watch_free(f[0]));
    const char *st17 = R"({"every_s":60,"rooms":{"lobbyA":{"slots":[4,4],"viewers":[1,17],"proto":2}}})";
    CHECK(rooms::parse_status(st17, std::strlen(st17), f, 1, nullptr) == 1 && f[0].v_max == 0);
    // the host's doc: 17 said, 16 kept; each found again by id
    char doc[6000];
    int o = std::snprintf(doc, sizeof doc, R"({"doc":{"paired":true,"together":{"open":true,"viewers_max":16,"guests":[],"viewers":[)");
    for (int i = 0; i < 17; ++i)
        o += std::snprintf(doc + o, sizeof doc - static_cast<std::size_t>(o), R"(%s{"id":%d,"name":"V%d","state":"watching"})",
                           i ? "," : "", 100 + i, i);
    std::snprintf(doc + o, sizeof doc - static_cast<std::size_t>(o), "]}}}");
    static CompanionDoc d;
    d = CompanionDoc{};
    CHECK(parse_companion_doc(doc, std::strlen(doc), d) && d.viewers_max == 16 && d.n_viewers == 16);
    CHECK(stay::viewer_of(d, 115) && !std::strcmp(stay::viewer_of(d, 115)->name, "V15") && !stay::viewer_of(d, 116));
    // "Host a room" keeps a 16
    CHECK(host_start::from_doc(d).viewers == 16);
}

int main()
{
    test_viewers_16();
    test_quick_play();
    test_assign_user();
    test_host_start();
    test_findable_hint();
    test_seat_ask_logic();
    test_seat_ask_guest();
    test_watch_code_old_engine();
    test_can_watch_filter_and_reach();
    test_handoff_role();
    test_kept_rows();
    test_back_from_filter();
    test_quiet();
    test_companion_computer_goes_quiet();
    test_guest_host_goes_quiet();
    test_waiting_room_hub_goes_quiet();
    test_stay();
    test_names_shown();
    test_companion_never_waits();
    test_chat_display_safe();
    test_route_candidates_by_id();
    test_knock_ways();
    test_files();
    test_worker();
    test_list_sort_filter();
    test_locked_rooms();
    test_rooms_tabs();
    test_close_to_you();
    test_local_sort();
    test_rooms_refresh_by_itself();
    test_server_status();
    test_home_open_count();
    test_status_preview_push();
    test_names();
    test_chat();
    test_voice();
    test_ptt_chord();
    test_notice();
    test_engine_ids();
    test_hello_rooms();
    test_keyboard();
    test_seats();
    test_seal();
    test_seal_handoff();
    test_viewers_parse();
    test_viewers_guest_messages();
    test_viewers_role();
    test_viewers_host();
    test_viewer_sends_no_input();
    test_viewer_old_engine();
    std::printf("rooms: %d checks, %d failed\n", checks, failures);
    return failures ? 1 : 0;
}
