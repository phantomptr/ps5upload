// PS5Upload Play - Play Rooms: lists, previews, the room push, sorting and filtering.
// SPDX-License-Identifier: GPL-3.0-or-later
#include "rooms.hpp"

#include "chat.hpp"
#include "json.hpp"

#include <cstdio>
#include <cstring>
#include <pthread.h>

namespace play::rooms
{
namespace
{
constexpr std::uint32_t kTokens = 2048;

void copy(char *dst, std::size_t cap, const json::Doc &d, int i) noexcept
{
    if (!d.str(i, dst, cap))
        dst[0] = 0;
}

// Words somebody else chose (a room's name, a host, a game's title, a player), as they are
// drawn: the canvas reads U+E000..U+F8FF as the app's own translated words (ui/i18n.hpp), so
// those go, with control and direction marks (chat::clean_from, as chat lines' names are).
void copy_shown(char *dst, std::size_t cap, const json::Doc &d, int i) noexcept
{
    char raw[320];
    if (!d.str(i, raw, sizeof raw))
        raw[0] = 0;
    chat::clean_from(raw, dst, cap);
}

int num_or(const json::Doc &d, int i, int fallback) noexcept
{
    return d.type(i) == json::Type::number ? static_cast<int>(d.integer(i)) : fallback;
}

bool has_cap(const json::Doc &d, int caps, const char *name) noexcept
{
    for (std::uint32_t i = 0; i < d.count(caps); ++i)
        if (d.str_is(d.item(caps, i), name))
            return true;
    return false;
}

char lower(char c) noexcept
{
    return c >= 'A' && c <= 'Z' ? static_cast<char>(c - 'A' + 'a') : c;
}

// Case-insensitive "contains" over ASCII (titles and ids).
bool contains(const char *hay, const char *needle) noexcept
{
    if (!*needle)
        return true;
    for (; *hay; ++hay)
    {
        std::size_t k = 0;
        while (needle[k] && hay[k] && lower(hay[k]) == lower(needle[k]))
            ++k;
        if (!needle[k])
            return true;
    }
    return false;
}

int cmp_ci(const char *a, const char *b) noexcept
{
    for (; *a && *b; ++a, ++b)
    {
        const char x = lower(*a), y = lower(*b);
        if (x != y)
            return x < y ? -1 : 1;
    }
    return *a ? 1 : *b ? -1 : 0;
}

// `viewers: [in, max]` (13.0.8): two whole numbers, max 1-16 (13.1.12), in within it; anything
// else (none sent, an older engine or hub) is nobody may watch.
void read_viewers(const json::Doc &d, int v, int &in, int &max) noexcept
{
    in = max = 0;
    if (d.type(v) != json::Type::array || d.count(v) != 2)
        return;
    const int i = num_or(d, d.item(v, 0), -1), m = num_or(d, d.item(v, 1), -1);
    if (m < 1 || m > 16 || i < 0)
        return;
    in = i > m ? m : i;
    max = m;
}

void read_card(const json::Doc &d, int r, Card &c) noexcept
{
    copy(c.room, sizeof c.room, d, d.get(r, "room"));
    copy_shown(c.name, sizeof c.name, d, d.get(r, "name"));
    copy_shown(c.host, sizeof c.host, d, d.get(r, "host"));
    copy(c.tag, sizeof c.tag, d, d.get(r, "tag"));
    const int g = d.get(r, "game");
    copy_shown(c.game_title, sizeof c.game_title, d, d.get(g, "title"));
    copy(c.game_id, sizeof c.game_id, d, d.get(g, "id"));
    c.proto = num_or(d, d.get(r, "proto"), 1);
    copy(c.ver, sizeof c.ver, d, d.get(r, "ver"));
    const int caps = d.get(r, "caps");
    c.cap_ps5app = has_cap(d, caps, "ps5app");
    c.cap_preview = has_cap(d, caps, "preview");
    c.cap_chat = has_cap(d, caps, "chat");
    c.cap_voice = has_cap(d, caps, "voice");
    c.cap_knock = has_cap(d, caps, "knock") || c.proto >= 2;
    c.cap_viewers = has_cap(d, caps, "viewers");
    const int slots = d.get(r, "slots");
    if (d.count(slots) >= 2)
    {
        c.in = num_or(d, d.item(slots, 0), 0);
        c.max = num_or(d, d.item(slots, 1), 0);
    }
    read_viewers(d, d.get(r, "viewers"), c.v_in, c.v_max);
    c.pw = d.boolean(d.get(r, "pw"));
    c.locked = d.boolean(d.get(r, "locked"));
    copy(c.vis, sizeof c.vis, d, d.get(r, "visibility"));
    copy(c.lang, sizeof c.lang, d, d.get(r, "lang"));
    copy(c.region, sizeof c.region, d, d.get(r, "region"));
    copy(c.pk, sizeof c.pk, d, d.get(r, "pk"));
    c.est_ms = num_or(d, d.get(r, "est_ms"), -1);
    c.age_s = num_or(d, d.get(r, "age_s"), 0);
    char net[4] = {};
    copy(net, sizeof net, d, d.get(r, "net"));
    c.net = (!std::strcmp(net, "o") || !std::strcmp(net, "m") || !std::strcmp(net, "s")) ? net[0] : 0;
    char codec[8] = {};
    copy(codec, sizeof codec, d, d.get(r, "codec"));
    if (!std::strcmp(codec, "h264") || !std::strcmp(codec, "hevc"))
        std::snprintf(c.codec, sizeof c.codec, "%s", codec);
}

// The hub's listing id of a locked card: 16 base64url characters (never a room id, which is 22).
bool lid_ok(const char *s) noexcept
{
    std::size_t n = 0;
    for (; s[n]; ++n)
    {
        const char ch = s[n];
        if (!((ch >= 'a' && ch <= 'z') || (ch >= 'A' && ch <= 'Z') || (ch >= '0' && ch <= '9') || ch == '-' ||
              ch == '_'))
            return false;
    }
    return n == 16;
}

// A locked card: only what it may show is read (a stray room id or name in it is ignored).
bool read_locked(const json::Doc &d, int r, Locked &l) noexcept
{
    copy(l.lid, sizeof l.lid, d, d.get(r, "lid"));
    if (!lid_ok(l.lid))
        return false;
    const int g = d.get(r, "game");
    if (d.type(g) == json::Type::object)
    {
        copy_shown(l.game_title, sizeof l.game_title, d, d.get(g, "title"));
        copy(l.game_id, sizeof l.game_id, d, d.get(g, "id"));
    }
    const int slots = d.get(r, "slots");
    if (d.count(slots) >= 2)
    {
        l.in = num_or(d, d.item(slots, 0), 0);
        l.max = num_or(d, d.item(slots, 1), 0);
    }
    l.max = l.max < 0 ? 0 : l.max > 8 ? 8 : l.max;
    l.in = l.in < 0 ? 0 : l.in > l.max ? l.max : l.in;
    l.age_s = num_or(d, d.get(r, "age_s"), 0);
    l.age_s = l.age_s < 0 ? 0 : l.age_s;
    return true;
}
} // namespace

Vis vis_from(const char *s) noexcept
{
    if (s && !std::strcmp(s, "public"))
        return Vis::pub;
    if (s && !std::strcmp(s, "friends"))
        return Vis::friends;
    return Vis::priv;
}

const char *vis_word(Vis v) noexcept
{
    return v == Vis::pub ? "public" : v == Vis::friends ? "friends" : "private";
}

int bars_of(const char *tier) noexcept
{
    if (!tier)
        return 0;
    if (!std::strcmp(tier, "excellent"))
        return 4;
    if (!std::strcmp(tier, "good"))
        return 3;
    if (!std::strcmp(tier, "playable"))
        return 2;
    if (!std::strcmp(tier, "poor"))
        return 1;
    return 0;
}

int bars_for_ms(int ms) noexcept
{
    return ms < 0 ? 0 : ms <= 20 ? 4 : ms <= 40 ? 3 : ms <= 80 ? 2 : 1;
}

bool parse_list(const char *text, std::size_t len, List &list) noexcept
{
    static json::Token toks[kTokens]; // one reader at a time: the rooms thread's
    json::Doc d(toks, kTokens);
    if (!d.parse(text, len) || d.type(0) != json::Type::object)
        return false;
    const int rooms = d.get(0, "rooms");
    if (d.type(rooms) != json::Type::array)
        return false;
    const int pr = d.get(0, "proto");
    list.proto_min = num_or(d, d.get(pr, "min"), list.proto_min);
    list.proto_latest = num_or(d, d.get(pr, "latest"), list.proto_latest);
    const int app = d.get(0, "app");
    if (d.type(app) == json::Type::object)
        copy(list.app_latest, sizeof list.app_latest, d, d.get(app, "latest"));
    const int you = d.get(0, "you");
    if (d.type(you) == json::Type::object)
    {
        copy(list.country, sizeof list.country, d, d.get(you, "country"));
        copy(list.region, sizeof list.region, d, d.get(you, "region"));
    }
    list.off = d.boolean(d.get(0, "off"));
    list.next = num_or(d, d.get(0, "next"), -1);
    // the Private tab's totals (`only=locked`): only counts, never anything of a room
    const int pv = d.get(0, "private");
    if (d.type(pv) == json::Type::object)
    {
        const int r = num_or(d, d.get(pv, "rooms"), -1), p = num_or(d, d.get(pv, "players"), -1);
        list.priv_rooms = r >= 0 ? r : -1;
        list.priv_players = p >= 0 ? p : -1;
    }
    for (std::uint32_t i = 0; i < d.count(rooms); ++i)
    {
        const int r = d.item(rooms, i);
        // A locked card (a private or Friends room) is never a room this app can join, whatever
        // else the row says: it goes to its own list, or nowhere.
        if (d.boolean(d.get(r, "locked")))
        {
            Locked l;
            if (list.n_locked >= List::kMaxLocked || !read_locked(d, r, l))
                continue;
            bool dup = false;
            for (int k = 0; k < list.n_locked && !dup; ++k)
                dup = !std::strcmp(list.locked[k].lid, l.lid);
            if (!dup)
                list.locked[list.n_locked++] = l;
            continue;
        }
        if (list.n >= List::kMax)
            continue;
        Card c;
        read_card(d, r, c);
        if (!c.room[0])
            continue;
        // the same room twice (a page boundary moved): keep the first
        bool dup = false;
        for (int k = 0; k < list.n && !dup; ++k)
            dup = !std::strcmp(list.cards[k].room, c.room);
        if (!dup)
            list.cards[list.n++] = c;
    }
    return true;
}

int parse_status(const char *text, std::size_t len, Card *cards, int n, int *every_s) noexcept
{
    static json::Token toks[512];
    json::Doc d(toks, 512);
    if (!d.parse(text, len) || d.type(0) != json::Type::object)
        return n;
    if (every_s)
        *every_s = num_or(d, d.get(0, "every_s"), 60);
    // {"every_s": 60, "rooms": {"<id>": {...}}} (PROTOCOL.md "Rooms")
    const int root = d.type(d.get(0, "rooms")) == json::Type::object ? d.get(0, "rooms") : 0;
    int kept = 0;
    for (int i = 0; i < n; ++i)
    {
        const int r = cards[i].room[0] ? d.get(root, cards[i].room) : -1;
        if (d.type(r) != json::Type::object)
            continue; // not open now
        Card c = cards[i];
        const int slots = d.get(r, "slots");
        if (d.count(slots) >= 2)
        {
            c.in = num_or(d, d.item(slots, 0), c.in);
            c.max = num_or(d, d.item(slots, 1), c.max);
        }
        const int g = d.get(r, "game");
        if (d.type(g) == json::Type::object)
        {
            copy_shown(c.game_title, sizeof c.game_title, d, d.get(g, "title"));
            copy(c.game_id, sizeof c.game_id, d, d.get(g, "id"));
        }
        c.pw = d.boolean(d.get(r, "pw"));
        c.locked = d.boolean(d.get(r, "locked"));
        c.proto = num_or(d, d.get(r, "proto"), c.proto);
        // Only an engine with viewers sends `viewers` here (the lookup carries no capabilities):
        // the count says both that the room takes them and that its engine can admit one.
        read_viewers(d, d.get(r, "viewers"), c.v_in, c.v_max);
        c.cap_viewers = c.v_max > 0;
        if (d.type(d.get(r, "listed")) == json::Type::boolean)
            std::snprintf(c.vis, sizeof c.vis, "%s", d.boolean(d.get(r, "listed")) ? "public" : "friends");
        if (d.type(d.get(r, "pk")) == json::Type::string)
            copy(c.pk, sizeof c.pk, d, d.get(r, "pk"));
        // the locked card the list shows for this room (a hub that lists them), hidden here
        copy(c.lid, sizeof c.lid, d, d.get(r, "lid"));
        if (!lid_ok(c.lid))
            c.lid[0] = 0;
        cards[kept++] = c;
    }
    return kept;
}

const char *sort_param(Sort s) noexcept
{
    switch (s)
    {
    case Sort::latency: return "latency";
    case Sort::game: return "game";
    case Sort::players: return "players";
    case Sort::space: return "space";
    case Sort::newest: return "newest";
    default: return "best";
    }
}

Sort sort_from(const char *s) noexcept
{
    for (int i = 0; i < static_cast<int>(Sort::count_); ++i)
        if (s && !std::strcmp(s, sort_param(static_cast<Sort>(i))))
            return static_cast<Sort>(i);
    return Sort::best;
}

bool compatible(const Card &c) noexcept
{
    const int d = c.proto - kProto;
    if (d < -kProtoWindow || d > kProtoWindow)
        return false;
    // A PS5 app guest only where the host takes them (the ad's caps); nearby games and pushed
    // invites come from engines that already answered this app.
    return c.group != Group::pub || c.cap_ps5app;
}

bool full(const Card &c) noexcept
{
    return c.max > 0 && c.in >= c.max;
}

bool takes_viewers(const Card &c) noexcept
{
    return c.cap_viewers && c.v_max > 0;
}

bool watch_free(const Card &c) noexcept
{
    return takes_viewers(c) && c.v_in < c.v_max;
}

Doors doors(const Card &c) noexcept
{
    Doors d;
    if (!compatible(c))
        return d;
    d.join = !full(c);
    d.watch = watch_free(c);
    d.first = d.join ? Door::join : d.watch ? Door::watch : Door::none;
    return d;
}

Door door_for(const Doors &d, bool picked_watch) noexcept
{
    return picked_watch && d.watch ? Door::watch : d.first;
}

Reach reach_of(const Card &c) noexcept
{
    switch (c.group)
    {
    case Group::nearby: return Reach::here;
    case Group::friends:
    case Group::pub: return internet_reach();
    case Group::shared: return Reach::unknown;
    }
    return Reach::unknown;
}

void viewers_from_preview(Card &c, const Preview &p) noexcept
{
    if (!p.ok || p.v_max < 0)
        return; // the engine says nothing about viewers: the card stays as it is
    c.cap_viewers = p.cap_viewers;
    c.v_max = p.v_max;
    c.v_in = p.v_in > p.v_max ? p.v_max : p.v_in;
}

int expected_ms(const Card &c, bool *measured) noexcept
{
    if (measured)
        *measured = c.measured_ms >= 0;
    if (c.measured_ms >= 0)
        return c.measured_ms;
    if (c.history_ms >= 0)
        return c.history_ms;
    return c.est_ms;
}

bool passes(const Card &c, const Filter &f) noexcept
{
    // "Can watch" is about the viewers' places: a room full of players may still be watched, so
    // "Has space" does not hide it then (as the desktop's Rooms do, client/src/lib/room/rooms.ts).
    if (f.watch && !watch_free(c))
        return false;
    if (f.space && !f.watch && full(c))
        return false;
    if (f.nopw && c.pw)
        return false;
    if (f.myver && !compatible(c))
        return false;
    if (f.lang[0] && c.lang[0] && std::strcmp(f.lang, c.lang) != 0)
        return false;
    // Close to you: about 70 ms or less, by the best number this PS5 has (a real measurement,
    // the last games with the host, else the hub's region estimate). The hub already kept only
    // the same or a neighbouring region (`near=1`): with no number at all, that stands.
    if (f.near)
    {
        const int ms = expected_ms(c);
        if (ms > kCloseMs)
            return false;
    }
    // "Works with my connection": only a host that said its port is open (a hub from before the
    // filter sends every room)
    if (f.open && c.net != 'o')
        return false;
    if (f.game[0] && !contains(c.game_title, f.game) && !contains(c.game_id, f.game))
        return false;
    return true;
}

void private_counts(const List &l, int *rooms, int *players) noexcept
{
    if (l.priv_rooms >= 0 && l.priv_players >= 0)
    {
        *rooms = l.priv_rooms;
        *players = l.priv_players;
        return;
    }
    int p = 0;
    for (int i = 0; i < l.n_locked; ++i)
        p += l.locked[i].in;
    *rooms = l.n_locked;
    *players = p;
}

std::size_t private_count_line(char *out, std::size_t cap, int rooms, int players, const char *games_one,
                               const char *games, const char *players_one, const char *players_many) noexcept
{
    char g[160] = {}, p[96] = {};
    if (rooms == 1)
        std::snprintf(g, sizeof g, "%s", games_one);
    else
        std::snprintf(g, sizeof g, games, rooms);
    if (players == 1)
        std::snprintf(p, sizeof p, "%s", players_one);
    else
        std::snprintf(p, sizeof p, players_many, players);
    const int n = std::snprintf(out, cap, "%s · %s", g, p);
    return n > 0 && static_cast<std::size_t>(n) < cap ? static_cast<std::size_t>(n) : 0;
}

Server server_status(int status, const char *body, std::size_t len) noexcept
{
    if (status < 0 || status >= 500)
        return Server::unreachable;
    if (status != 403)
        return Server::online;
    if (!body || !len)
        return Server::unreachable;
    json::Token toks[16]; // {"why": "…"} and a little more
    json::Doc d(toks, 16);
    if (!d.parse(body, len) || d.type(0) != json::Type::object)
        return Server::unreachable;
    const int why = d.get(0, "why");
    return d.str_is(why, "update_app") || d.str_is(why, "unknown_client") ? Server::update : Server::unreachable;
}

std::size_t server_line(char *out, std::size_t cap, Server s, int ms, const char *checking, const char *online,
                        const char *online_ms, const char *unreachable, const char *update) noexcept
{
    if (!cap)
        return 0;
    int w = 0;
    switch (s)
    {
    case Server::checking: w = std::snprintf(out, cap, "%s", checking); break;
    case Server::online:
        w = ms >= 0 ? std::snprintf(out, cap, online_ms, ms) : std::snprintf(out, cap, "%s", online);
        break;
    case Server::unreachable: w = std::snprintf(out, cap, "%s", unreachable); break;
    case Server::update: w = std::snprintf(out, cap, "%s", update); break;
    }
    if (w <= 0 || static_cast<std::size_t>(w) >= cap)
    {
        out[0] = 0;
        return 0;
    }
    return static_cast<std::size_t>(w);
}

int open_count(const List &l) noexcept
{
    if (l.off)
        return 0;
    const Filter f;
    int n = 0;
    for (int i = 0; i < l.n; ++i)
        n += passes(l.cards[i], f);
    return n;
}

std::size_t open_line(char *out, std::size_t cap, int n, const char *one, const char *many) noexcept
{
    if (!cap)
        return 0;
    out[0] = 0;
    if (n <= 0)
        return 0;
    const int w = n == 1 ? std::snprintf(out, cap, "%s", one) : std::snprintf(out, cap, many, n);
    if (w <= 0 || static_cast<std::size_t>(w) >= cap)
    {
        out[0] = 0;
        return 0;
    }
    return static_cast<std::size_t>(w);
}

bool friend_has(const Locked &l, const Card *friends, int n) noexcept
{
    for (int i = 0; i < n; ++i)
        if (friends[i].lid[0] && !std::strcmp(friends[i].lid, l.lid))
            return true;
    return false;
}

namespace
{
// a before b?
bool before(const Card &a, const Card &b, Sort s) noexcept
{
    bool ma = false, mb = false;
    const int ea = expected_ms(a, &ma), eb = expected_ms(b, &mb);
    const int xa = ea < 0 ? 1 << 20 : ea, xb = eb < 0 ? 1 << 20 : eb;
    auto latency = [&]() -> int {
        if (xa != xb)
            return xa < xb ? -1 : 1;
        if (ma != mb)
            return ma ? -1 : 1; // measured beats estimated at equal values
        return 0;
    };
    switch (s)
    {
    case Sort::best:
    {
        const bool sa = !full(a), sb = !full(b);
        if (sa != sb)
            return sa;
        if (const int l = latency())
            return l < 0;
        const bool ca = compatible(a), cb = compatible(b);
        if (ca != cb)
            return ca;
        return a.age_s < b.age_s;
    }
    case Sort::latency:
        if (const int l = latency())
            return l < 0;
        return a.age_s < b.age_s;
    case Sort::game:
        if (const int g = cmp_ci(a.game_title, b.game_title))
            return g < 0;
        return latency() < 0;
    case Sort::players:
        if (a.in != b.in)
            return a.in > b.in;
        return latency() < 0;
    case Sort::space:
    {
        const int fa = a.max - a.in, fb = b.max - b.in;
        if (fa != fb)
            return fa > fb;
        return latency() < 0;
    }
    case Sort::newest:
    default:
        return a.age_s < b.age_s;
    }
}
} // namespace

void sort(Card *cards, int n, Sort s) noexcept
{
    // Stable insertion sort over the public cards only (at most a few pages).
    for (int i = 1; i < n; ++i)
    {
        if (cards[i].group != Group::pub)
            continue;
        for (int k = i; k > 0 && cards[k - 1].group == Group::pub && before(cards[k], cards[k - 1], s); --k)
        {
            const Card t = cards[k];
            cards[k] = cards[k - 1];
            cards[k - 1] = t;
        }
    }
}

std::size_t list_query(char *out, std::size_t cap, Sort s, const Filter &f, int page) noexcept
{
    char game[3 * 72 + 1] = {};
    std::size_t g = 0;
    for (const char *p = f.game; *p && g + 4 < sizeof game; ++p)
    {
        const unsigned char ch = static_cast<unsigned char>(*p);
        if ((ch >= 'a' && ch <= 'z') || (ch >= 'A' && ch <= 'Z') || (ch >= '0' && ch <= '9') || ch == '-' ||
            ch == '.' || ch == '_')
            game[g++] = static_cast<char>(ch);
        else
            g += static_cast<std::size_t>(std::snprintf(game + g, sizeof game - g, "%%%02X", ch));
    }
    // page 0 is the first: no page key (the hub's `next` names the later ones)
    char pg[24] = {};
    if (page > 0)
        std::snprintf(pg, sizeof pg, "&page=%d", page);
    // (no locked=1: the locked cards are the Private tab's, private_query)
    const int n = std::snprintf(out, cap, "/rooms?sort=%s%s%s%s%s&proto=%d%s%s%s%s%s", sort_param(s),
                                f.game[0] ? "&game=" : "", game, f.space && !f.watch ? "&free=1" : "", f.nopw ? "&nopw=1" : "",
                                kProto, f.lang[0] ? "&lang=" : "", f.lang, f.near ? "&near=1" : "", f.open ? "&net=o" : "", pg);
    return n > 0 && static_cast<std::size_t>(n) < cap ? static_cast<std::size_t>(n) : 0;
}

std::size_t private_query(char *out, std::size_t cap, int page) noexcept
{
    // `only=locked`: a hub with the tabs answers the locked cards alone and their totals; one from
    // before them ignores it and sends the public rooms too, which this tab leaves out.
    const int n = page > 0 ? std::snprintf(out, cap, "/rooms?locked=1&only=locked&page=%d", page)
                           : std::snprintf(out, cap, "/rooms?locked=1&only=locked");
    return n > 0 && static_cast<std::size_t>(n) < cap ? static_cast<std::size_t>(n) : 0;
}

std::size_t status_query(char *out, std::size_t cap, const char *const *lobbies, int n) noexcept
{
    json::Writer w(out, cap);
    w.raw("/rooms/status?r=");
    int used = 0;
    for (int i = 0; i < n && used < 16; ++i)
    {
        const char *id = lobbies[i];
        bool ok = id && *id && std::strlen(id) < 32;
        for (const char *p = id; ok && *p; ++p)
            ok = (*p >= 'a' && *p <= 'z') || (*p >= 'A' && *p <= 'Z') || (*p >= '0' && *p <= '9') || *p == '-' ||
                 *p == '_';
        if (!ok)
            continue;
        if (used++)
            w.raw(",");
        w.raw(id);
    }
    return w.ok() && used ? w.len() : 0;
}

std::size_t find_query(char *out, std::size_t cap, const char *ck) noexcept
{
    bool ok = ck && std::strlen(ck) == 22;
    for (const char *p = ck; ok && *p; ++p)
        ok = (*p >= 'a' && *p <= 'z') || (*p >= 'A' && *p <= 'Z') || (*p >= '0' && *p <= '9') || *p == '-' || *p == '_';
    if (!ok)
        return 0;
    const int n = std::snprintf(out, cap, "/rooms/find?k=%s", ck);
    return n > 0 && static_cast<std::size_t>(n) < cap ? static_cast<std::size_t>(n) : 0;
}

Find parse_find(int status, const char *text, std::size_t len, Card &c, int *retry_s) noexcept
{
    c = Card{};
    if (retry_s)
        *retry_s = 0;
    // 404: {"why":"no_room"}, or a hub before codes (its plain 404 for a route it doesn't have):
    // either way the hub knows no room by this code.
    if (status == 404)
        return Find::none;
    json::Token toks[96];
    json::Doc d(toks, 96);
    const bool parsed = text && len && d.parse(text, len) && d.type(0) == json::Type::object;
    if (status == 429)
    {
        if (retry_s)
        {
            const int r = parsed ? num_or(d, d.get(0, "retry_s"), 60) : 60;
            *retry_s = r < 1 ? 1 : r > 3600 ? 3600 : r;
        }
        return Find::slow;
    }
    if (status != 200 || !parsed)
        return Find::failed;
    read_card(d, 0, c);
    c.group = Group::friends;
    // a lobby id (22 base64url characters, as route_rtc takes it); anything else can't be knocked on
    bool ok = std::strlen(c.room) == 22;
    for (const char *p = c.room; ok && *p; ++p)
        ok = (*p >= 'a' && *p <= 'z') || (*p >= 'A' && *p <= 'Z') || (*p >= '0' && *p <= '9') || *p == '-' || *p == '_';
    if (!ok)
    {
        c = Card{};
        return Find::failed;
    }
    if (d.type(d.get(0, "listed")) == json::Type::boolean)
        std::snprintf(c.vis, sizeof c.vis, "%s", d.boolean(d.get(0, "listed")) ? "public" : "friends");
    // `find` carries no capabilities from an older card: a room's protocol 2 knocks (as read_card)
    c.cap_knock = c.cap_knock || c.proto >= 2;
    return Find::found;
}

bool parse_preview(const char *text, std::size_t len, Preview &p) noexcept
{
    static json::Token toks[512];
    json::Doc d(toks, 512);
    p = Preview{};
    if (!d.parse(text, len) || d.type(0) != json::Type::object)
        return false;
    // The hub relays it as {"data": {...}} or the engine answers it bare.
    int r = 0;
    if (d.type(d.get(0, "data")) == json::Type::object)
        r = d.get(0, "data");
    p.proto = num_or(d, d.get(r, "proto"), 1);
    const int caps = d.get(r, "caps");
    p.cap_chat = has_cap(d, caps, "chat");
    p.cap_voice = has_cap(d, caps, "voice");
    p.cap_ready = has_cap(d, caps, "ready");
    p.cap_group = has_cap(d, caps, "group");
    p.cap_viewers = has_cap(d, caps, "viewers");
    const int h = d.get(r, "host");
    copy_shown(p.host, sizeof p.host, d, d.get(h, "name"));
    copy(p.tag, sizeof p.tag, d, d.get(h, "tag"));
    copy(p.ver, sizeof p.ver, d, d.get(h, "ver"));
    p.playing_min = num_or(d, d.get(h, "playing_for_min"), -1);
    const int rm = d.get(r, "room");
    copy_shown(p.room_name, sizeof p.room_name, d, d.get(rm, "name"));
    copy(p.vis, sizeof p.vis, d, d.get(rm, "visibility"));
    copy(p.approval, sizeof p.approval, d, d.get(rm, "approval"));
    copy(p.chat, sizeof p.chat, d, d.get(rm, "chat"));
    copy(p.lang, sizeof p.lang, d, d.get(rm, "lang"));
    copy(p.region, sizeof p.region, d, d.get(rm, "region"));
    p.size = num_or(d, d.get(rm, "size"), 0);
    p.watchers = num_or(d, d.get(rm, "watchers"), 0);
    // `room.viewers: [in, max]`, max 0 when the room takes none; not there before 13.0.8
    if (const int vw = d.get(rm, "viewers"); d.type(vw) == json::Type::array && d.count(vw) == 2)
    {
        const int i = num_or(d, d.item(vw, 0), -1), m = num_or(d, d.item(vw, 1), -1);
        if (i >= 0 && m >= 0 && m <= 8)
            p.v_in = i > m ? m : i, p.v_max = m;
    }
    p.pw = d.boolean(d.get(rm, "pw"));
    const int g = d.get(r, "game");
    copy(p.game_id, sizeof p.game_id, d, d.get(g, "id"));
    copy_shown(p.game_title, sizeof p.game_title, d, d.get(g, "title"));
    copy(p.game_players, sizeof p.game_players, d, d.get(g, "players"));
    const int s = d.get(r, "stream");
    copy(p.res, sizeof p.res, d, d.get(s, "res"));
    copy(p.codec, sizeof p.codec, d, d.get(s, "codec"));
    p.fps = num_or(d, d.get(s, "fps"), 0);
    p.kbps = num_or(d, d.get(s, "kbps"), 0);
    p.hdr = d.boolean(d.get(s, "hdr"));
    const int l = d.get(r, "host_link");
    p.link_rtt = num_or(d, d.get(l, "rtt_ms"), -1);
    copy(p.link_tier, sizeof p.link_tier, d, d.get(l, "tier"));
    const int pl = d.get(r, "players");
    for (std::uint32_t i = 0; i < d.count(pl) && p.n_players < 4; ++i)
    {
        const int x = d.item(pl, i);
        auto &o = p.players[p.n_players++];
        copy_shown(o.name, sizeof o.name, d, d.get(x, "name"));
        o.seat = num_or(d, d.get(x, "seat"), 0);
        copy(o.kind, sizeof o.kind, d, d.get(x, "kind"));
        copy(o.tier, sizeof o.tier, d, d.get(x, "tier"));
        o.rtt_ms = num_or(d, d.get(x, "rtt_ms"), -1);
    }
    p.asking = num_or(d, d.get(r, "asking"), 0);
    p.ok = p.room_name[0] || p.host[0] || p.n_players > 0;
    return p.ok;
}

bool parse_room_push(const char *text, std::size_t len, RoomState &st) noexcept
{
    // Every guest socket reads its room push on its own thread (many controllers: one socket per
    // player), so the shared tokens are taken one reader at a time.
    static pthread_mutex_t push_mu = PTHREAD_MUTEX_INITIALIZER;
    struct Hold
    {
        pthread_mutex_t &m;
        explicit Hold(pthread_mutex_t &x) noexcept : m(x)
        {
            pthread_mutex_lock(&m);
        }
        ~Hold()
        {
            pthread_mutex_unlock(&m);
        }
    } hold(push_mu);
    static json::Token toks[448];
    json::Doc d(toks, 448);
    if (!d.parse(text, len) || d.type(0) != json::Type::object)
        return false;
    bool any = false;
    const int r = d.get(0, "room");
    if (d.type(r) == json::Type::object)
    {
        any = true;
        st.known = true;
        // Who watches (13.0.8): the whole list each time, like the players'.
        if (const int vs = d.get(r, "viewers"); d.type(vs) == json::Type::array)
        {
            st.n_viewers = 0;
            for (std::uint32_t i = 0; i < d.count(vs) && st.n_viewers < 16; ++i)
            {
                const int x = d.item(vs, i);
                if (d.type(x) != json::Type::object)
                    continue;
                auto &o = st.viewers[st.n_viewers++];
                o = RoomState::Viewer{};
                o.id = d.integer(d.get(x, "id"));
                copy_shown(o.name, sizeof o.name, d, d.get(x, "name"));
                o.you = d.boolean(d.get(x, "you"));
                o.paused = d.boolean(d.get(x, "paused"));
            }
        }
        st.viewers_max = num_or(d, d.get(r, "viewers_max"), st.viewers_max);
        if (d.type(d.get(r, "name")) == json::Type::string)
            copy_shown(st.name, sizeof st.name, d, d.get(r, "name"));
        st.size = num_or(d, d.get(r, "size"), st.size);
        const int pl = d.get(r, "players");
        if (d.type(pl) == json::Type::array)
        {
            // keep who was speaking (the voice message says that, not this one)
            RoomState::Player old[8];
            const int n_old = st.n_players;
            for (int i = 0; i < n_old; ++i)
                old[i] = st.players[i];
            st.n_players = 0;
            for (std::uint32_t i = 0; i < d.count(pl) && st.n_players < 8; ++i)
            {
                const int x = d.item(pl, i);
                auto &o = st.players[st.n_players++];
                o = RoomState::Player{};
                o.id = num_or(d, d.get(x, "id"), -1);
                copy_shown(o.name, sizeof o.name, d, d.get(x, "name"));
                o.seat = num_or(d, d.get(x, "seat"), num_or(d, d.get(x, "player"), 0));
                o.you = d.boolean(d.get(x, "you"));
                o.muted = d.boolean(d.get(x, "muted"));
                const int c = d.get(x, "color");
                if (d.count(c) >= 3)
                    o.color = static_cast<std::uint32_t>(num_or(d, d.item(c, 0), 0) & 255) << 16 |
                              static_cast<std::uint32_t>(num_or(d, d.item(c, 1), 0) & 255) << 8 |
                              static_cast<std::uint32_t>(num_or(d, d.item(c, 2), 0) & 255);
                for (int k = 0; k < n_old; ++k)
                    if (old[k].id >= 0 && old[k].id == o.id)
                        o.speaking = old[k].speaking;
            }
        }
        const int you = d.get(r, "you");
        if (d.type(you) == json::Type::object)
        {
            st.you_rtt = num_or(d, d.get(you, "rtt_ms"), -1);
            copy(st.you_tier, sizeof st.you_tier, d, d.get(you, "tier"));
        }
        const int link = d.get(r, "host_link");
        if (d.type(link) == json::Type::object)
        {
            st.link_rtt = num_or(d, d.get(link, "rtt_ms"), -1);
            copy(st.link_tier, sizeof st.link_tier, d, d.get(link, "tier"));
        }
        if (d.type(d.get(r, "chat")) == json::Type::string)
            copy(st.chat, sizeof st.chat, d, d.get(r, "chat"));
        if (d.type(d.get(r, "voice")) == json::Type::string)
            copy(st.voice, sizeof st.voice, d, d.get(r, "voice"));
        const int m = d.get(r, "muted");
        if (d.type(m) == json::Type::object)
        {
            st.muted_voice = d.boolean(d.get(m, "voice"));
            st.muted_chat = d.boolean(d.get(m, "chat"));
        }
        else if (d.type(m) == json::Type::boolean)
            st.muted_voice = st.muted_chat = d.boolean(m);
        // The ready check as everyone sees it ({left_s, asked: [ids], ready: [ids], all} or null).
        const int rd = d.get(r, "ready");
        if (d.type(rd) == json::Type::object)
        {
            int me = -1;
            for (int i = 0; i < st.n_players; ++i)
                if (st.players[i].you)
                    me = st.players[i].id;
            auto has = [&](int arr) {
                for (std::uint32_t i = 0; i < d.count(arr); ++i)
                    if (me >= 0 && num_or(d, d.item(arr, i), -2) == me)
                        return true;
                return false;
            };
            st.ready_left_s = num_or(d, d.get(rd, "left_s"), 0);
            st.ready_all = d.boolean(d.get(rd, "all"));
            if (me >= 0)
            {
                st.ready_asked = has(d.get(rd, "asked"));
                st.ready_said = has(d.get(rd, "ready"));
            }
        }
        else if (rd >= 0)
        {
            st.ready_left_s = -1;
            st.ready_all = st.ready_asked = st.ready_said = false;
        }
    }
    // The host asks "Ready?" ({"ready": {"left_s"}}): this player is asked, not ready yet.
    const int ra = d.get(0, "ready");
    if (d.type(ra) == json::Type::object && r < 0)
    {
        any = true;
        st.ready_left_s = num_or(d, d.get(ra, "left_s"), 30);
        st.ready_all = st.ready_said = false;
        st.ready_asked = true;
        ++st.ready_rev;
    }
    const int cm = d.get(0, "comms");
    if (d.type(cm) == json::Type::object)
    {
        any = true;
        st.comms_known = true;
        st.notice_ver = num_or(d, d.get(cm, "notice"), st.notice_ver);
        st.accepted = d.boolean(d.get(cm, "accepted"), st.accepted);
        if (d.type(d.get(cm, "chat")) == json::Type::string)
            copy(st.chat, sizeof st.chat, d, d.get(cm, "chat"));
        if (d.type(d.get(cm, "voice")) == json::Type::string)
            copy(st.voice, sizeof st.voice, d, d.get(cm, "voice"));
        const int caps = d.get(cm, "caps");
        if (d.type(caps) == json::Type::array)
        {
            st.cap_chat = has_cap(d, caps, "chat");
            st.cap_voice = has_cap(d, caps, "voice");
        }
    }
    const int rf = d.get(0, "comms_refused");
    if (d.type(rf) == json::Type::object)
    {
        any = true;
        copy(st.refused_what, sizeof st.refused_what, d, d.get(rf, "what"));
        copy(st.refused_why, sizeof st.refused_why, d, d.get(rf, "why"));
        st.retry_ms = num_or(d, d.get(rf, "retry_ms"), 0);
        if (d.type(d.get(rf, "notice")) == json::Type::number)
            st.notice_ver = num_or(d, d.get(rf, "notice"), st.notice_ver);
        ++st.refused_rev;
    }
    const int v = d.get(0, "voice");
    if (d.type(v) == json::Type::object)
    {
        any = true;
        st.you_sid = num_or(d, d.get(v, "you"), st.you_sid);
        if (d.type(d.get(v, "mic")) == json::Type::string)
            st.mic_on = d.str_is(d.get(v, "mic"), "on");
        st.ptt = d.boolean(d.get(v, "ptt"), st.ptt);
        st.stepped = d.boolean(d.get(v, "stepped"), st.stepped);
        st.kbps = num_or(d, d.get(v, "kbps"), st.kbps);
        st.frame_ms = num_or(d, d.get(v, "frame_ms"), st.frame_ms);
        const int pp = d.get(v, "people");
        if (d.type(pp) == json::Type::array)
        {
            st.n_people = 0;
            for (std::uint32_t i = 0; i < d.count(pp) && st.n_people < 8; ++i)
            {
                const int x = d.item(pp, i);
                auto &o = st.people[st.n_people++];
                o = RoomState::Person{};
                o.sid = num_or(d, d.get(x, "sid"), -1);
                copy_shown(o.name, sizeof o.name, d, d.get(x, "name"));
                o.player = num_or(d, d.get(x, "player"), 0);
                o.host = d.boolean(d.get(x, "host"));
                o.muted = d.boolean(d.get(x, "muted"));
                o.paused = d.type(d.get(x, "paused")) == json::Type::string || d.boolean(d.get(x, "paused"));
                o.mic = d.str_is(d.get(x, "mic"), "on") || d.boolean(d.get(x, "mic"));
            }
        }
        const int spk = d.get(v, "speaking");
        if (d.type(spk) == json::Type::array)
            for (int i = 0; i < st.n_people; ++i)
            {
                bool on = false;
                for (std::uint32_t k = 0; k < d.count(spk) && !on; ++k)
                    on = num_or(d, d.item(spk, k), -2) == st.people[i].sid;
                st.people[i].speaking = on;
            }
        const int sp = d.get(v, "speaking");
        if (d.type(sp) == json::Type::array)
            for (int i = 0; i < st.n_players; ++i)
            {
                bool on = false;
                for (std::uint32_t k = 0; k < d.count(sp) && !on; ++k)
                    on = st.players[i].id >= 0 && num_or(d, d.item(sp, k), -2) == st.players[i].id;
                st.players[i].speaking = on;
            }
        const int pz = d.get(v, "paused");
        if (d.type(pz) == json::Type::string)
            copy(st.paused, sizeof st.paused, d, pz);
        else if (pz >= 0)
            st.paused[0] = 0;
        if (d.type(d.get(v, "mode")) == json::Type::string)
            copy(st.voice, sizeof st.voice, d, d.get(v, "mode"));
    }
    const int mu = d.get(0, "muted");
    if (d.type(mu) == json::Type::object)
    {
        any = true;
        st.muted_voice = d.boolean(d.get(mu, "voice"), st.muted_voice);
        st.muted_chat = d.boolean(d.get(mu, "chat"), st.muted_chat);
    }
    return any;
}

namespace
{
// A code point a name may hold: letters and digits of any script, space, basic punctuation.
bool name_char(std::uint32_t c) noexcept
{
    if (c < 0x20 || c == 0x7f)
        return false;
    if (c < 0x80)
    {
        if ((c >= '0' && c <= '9') || (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || c == ' ')
            return true;
        return std::strchr("'-_.,!?()&+", static_cast<int>(c)) != nullptr;
    }
    // zero-width, bidi overrides and other format characters
    if ((c >= 0x200b && c <= 0x200f) || (c >= 0x202a && c <= 0x202e) || (c >= 0x2060 && c <= 0x206f) ||
        c == 0xfeff || c == 0x00ad || c == 0xfffd)
        return false;
    // emoji and symbols (pictographs, dingbats) are not names
    if ((c >= 0x2190 && c <= 0x2bff) || (c >= 0x1f000 && c <= 0x1faff) || (c >= 0xe000 && c <= 0xf8ff))
        return false;
    return true;
}
} // namespace

bool clean_name(const char *in, char *out, std::size_t cap) noexcept
{
    if (!cap)
        return false;
    out[0] = 0;
    if (!in)
        return false;
    const std::size_t len = std::strlen(in);
    std::size_t i = 0, o = 0;
    int chars = 0;
    bool space = false;
    // no links or handles in a name
    if (contains(in, "http") || contains(in, "www.") || std::strchr(in, '@') || contains(in, "://"))
        return false;
    while (i < len && chars < 24)
    {
        const std::size_t at = i;
        const std::uint32_t c = json::utf8_next(in, len, &i);
        if (!name_char(c))
            continue;
        if (c == ' ')
        {
            space = o > 0;
            continue;
        }
        const std::size_t n = i - at;
        if (o + n + (space ? 1 : 0) + 1 > cap)
            break;
        if (space)
        {
            out[o++] = ' ';
            ++chars;
            space = false;
        }
        std::memcpy(out + o, in + at, n);
        o += n;
        ++chars;
    }
    out[o] = 0;
    return o > 0;
}

bool password_ok(const char *pw) noexcept
{
    if (!pw)
        return false;
    const std::size_t len = std::strlen(pw);
    std::size_t i = 0;
    int chars = 0;
    while (i < len)
    {
        const std::uint32_t c = json::utf8_next(pw, len, &i);
        if (c < 0x20 || c == 0x7f)
            return false;
        ++chars;
    }
    return chars >= 4 && chars <= 64;
}
} // namespace play::rooms
